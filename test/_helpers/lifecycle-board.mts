/**
 * In-memory board for the lifecycle seam (epic #5796, issue #5797).
 *
 * One object that is an issue board, a PR store, a comment store, a journal
 * and a clock, and that builds a COMPLETE `SeamDeps` from them. A test seeds
 * issues, labels, PRs and journal entries, calls the seam, then reads the board
 * back; it asserts the resulting state, not what a stub recorded.
 *
 * Dumb storage, no policy: the board imports only types from `src/` (plus the
 * one claim-mismatch constant) and never asks what a state label means. If a
 * case needs state semantics it goes through the seam under test.
 *
 * Faults are values, never throws: each one is a member of the production
 * adapter's own result union, toggled through {@link Board.faults}.
 */
import type {
  BlockerRecord,
  CommentRecord,
  Fetched,
  QaLivePr,
  SeamDeps,
} from "../../src/lifecycle/index.ts";
import type { DesignConceptRecord, PrRecord } from "../../src/lifecycle/gates.ts";
import type { TimedBody, TimelineLabelEvent } from "../../src/lifecycle/caps.ts";
import type { IssueRow } from "../../src/github/issues.ts";
import type { ReconcileDeps } from "../../src/lifecycle/reconcile.ts";
import { CLAIM_OWNER_MISMATCH } from "../../src/redis/lifecycle-journal.ts";
import type { DispatchClaim, LifecycleJournalEntry } from "../../src/redis/lifecycle-journal.ts";

/** Every injectable failure. A fault stays on for the board's lifetime unless the test deletes it. */
export type Fault =
  | "view"
  | "edit"
  | "edit-unreflected"
  | "close"
  | "reopen"
  | "comment"
  | "designConcept"
  | "pr"
  | "commentRecord"
  | "stateEntry"
  | "issueComments"
  | "timeline"
  | "prBodies"
  | "qaLive"
  | "blockers"
  | "journalAppend"
  | "journalRead"
  | "journalExpire"
  | "journalPersist"
  | "claimOpen"
  | "claimClose"
  | "claimRead"
  | "claimList";

export interface SeedComment {
  /** Allocated from the board's counter when omitted. */
  id?: number;
  body: string;
  /** Defaults to the board clock at seed time. */
  createdAtMs?: number;
}

export interface IssueSeed {
  number: number;
  labels?: string[];
  state?: "OPEN" | "CLOSED";
  body?: string;
  /** A `/pull/` URL makes the row read as a PR (the seam refuses `not-an-issue`). */
  url?: string;
  title?: string;
  /** Pre-existing label events (entry-clock cases). */
  timeline?: TimelineLabelEvent[];
  comments?: SeedComment[];
  /** Start with the close-retention clock running. */
  journalExpired?: boolean;
}

export interface PrSeed {
  number: number;
  /** Upper-cased `OPEN | MERGED | CLOSED`. */
  state: string;
  body?: string;
  isDraft?: boolean;
  mergeStateStatus?: string;
  headSha?: string;
  checks?: QaLivePr["checks"];
  comments?: SeedComment[];
  reviews?: Array<{ body: string; tsMs: number | null }>;
}

export type WriteRecord =
  | { kind: "edit"; issue: number; remove: string[]; add: string[] }
  | { kind: "close"; issue: number; reason: string }
  | { kind: "reopen"; issue: number }
  | { kind: "comment"; issue: number; body: string };

export interface BoardComment {
  id: number;
  number: number;
  createdAtMs: number;
  body: string;
}

export interface IssueSnapshot {
  labels: string[];
  state: string;
  body: string;
  url: string;
  /** The reason the last `close` write carried; null while never closed. */
  closeReason: string | null;
}

export interface Board {
  /** The complete seam deps over this board. A plain mutable object: a case may override ONE member for a shape the board cannot express. */
  deps: SeamDeps;
  repo: string;
  /** Plain number read by `deps.now()`. */
  now: number;
  tick: (ms: number) => void;
  faults: Set<Fault>;
  env: Record<string, string | undefined>;
  seedIssue: (seed: IssueSeed) => void;
  seedPr: (seed: PrSeed) => void;
  seedComment: (number: number, comment: SeedComment) => BoardComment;
  seedDesignConcept: (issue: number, record: DesignConceptRecord) => void;
  seedClaim: (issue: number, claim: DispatchClaim) => void;
  seedJournal: (issue: number, entries: LifecycleJournalEntry[]) => void;
  issue: (n: number) => IssueSnapshot;
  /** Every seeded issue as a list row, in seed order; `state` narrows to OPEN or CLOSED. */
  rows: (state?: "OPEN" | "CLOSED") => IssueRow[];
  comments: (n: number) => BoardComment[];
  journal: (n: number) => LifecycleJournalEntry[];
  claim: (n: number) => DispatchClaim | null;
  /** Journal rows the seam asked to index as unsanctioned hold exits. */
  holdExitIndex: Array<{ issue: number; entry: LifecycleJournalEntry }>;
  journalExpired: (n: number) => boolean;
  /** Ordered write ledger, for ADR-0047's write-count and ordering invariants only. */
  writes: WriteRecord[];
}

interface IssueRecord {
  row: IssueRow;
  closeReason: string | null;
  timeline: TimelineLabelEvent[];
}

const FAILED = { ok: false } as const;

export function inMemoryBoard(opts: { repo?: string; now?: number } = {}): Board {
  const repo = opts.repo ?? "o/r";
  const issues = new Map<number, IssueRecord>();
  const prs = new Map<number, PrSeed>();
  const commentsByNumber = new Map<number, BoardComment[]>();
  const designConcepts = new Map<number, DesignConceptRecord>();
  const journals = new Map<string, LifecycleJournalEntry[]>();
  const claims = new Map<string, DispatchClaim>();
  const expired = new Set<string>();
  let nextCommentId = 1000;

  const key = (r: string, n: number) => `${r}#${n}`;
  const has = (f: Fault) => board.faults.has(f);

  const timed = (n: number): TimedBody[] => [
    ...(commentsByNumber.get(n) ?? []).map((c) => ({ body: c.body, tsMs: c.createdAtMs })),
    ...(prs.get(n)?.reviews ?? []).map((r) => ({ body: r.body, tsMs: r.tsMs })),
  ];

  const deps: SeamDeps = {
    repo,
    view: async (n) => {
      const rec = issues.get(n);
      if (has("view") || !rec) return { ok: false, code: "gh-failed" };
      return { ok: true, row: { ...rec.row, labels: [...rec.row.labels] } };
    },
    edit: async (n, l) => {
      board.writes.push({ kind: "edit", issue: n, remove: [...l.remove], add: [...l.add] });
      const rec = issues.get(n);
      if (has("edit") || !rec) return { ok: false, code: "gh-failed", stderr: "boom" };
      if (has("edit-unreflected")) return { ok: true };
      const before = rec.row.labels;
      for (const name of l.remove) {
        if (before.includes(name)) rec.timeline.push({ event: "unlabeled", label: name, tsMs: board.now });
      }
      const kept = before.filter((x) => !l.remove.includes(x));
      for (const name of l.add) {
        if (!kept.includes(name)) kept.push(name);
        rec.timeline.push({ event: "labeled", label: name, tsMs: board.now });
      }
      rec.row.labels = kept;
      return { ok: true };
    },
    close: async (n, reason) => {
      board.writes.push({ kind: "close", issue: n, reason });
      const rec = issues.get(n);
      if (has("close") || !rec) return { ok: false, code: "gh-failed", stderr: "boom" };
      rec.row.state = "CLOSED";
      rec.closeReason = reason;
      return { ok: true };
    },
    reopen: async (n) => {
      board.writes.push({ kind: "reopen", issue: n });
      const rec = issues.get(n);
      if (has("reopen") || !rec) return { ok: false, code: "gh-failed", stderr: "boom" };
      rec.row.state = "OPEN";
      return { ok: true };
    },
    comment: async (n, body) => {
      board.writes.push({ kind: "comment", issue: n, body });
      if (has("comment")) return { ok: false, code: "gh-failed", stderr: "boom" };
      board.seedComment(n, { body });
      return { ok: true };
    },
    env: () => board.env,
    fetch: {
      designConcept: async (n): Promise<Fetched<DesignConceptRecord>> => {
        if (has("designConcept")) return FAILED;
        return { ok: true, value: designConcepts.get(n) ?? { exists: false, status: "" } };
      },
      pr: async (n): Promise<Fetched<PrRecord>> => {
        const pr = prs.get(n);
        if (has("pr") || !pr) return FAILED;
        return { ok: true, value: { number: pr.number, state: pr.state, body: pr.body ?? "" } };
      },
      comment: async (id): Promise<Fetched<CommentRecord>> => {
        if (has("commentRecord")) return FAILED;
        for (const list of commentsByNumber.values()) {
          const c = list.find((x) => x.id === id);
          if (c) return { ok: true, value: { id: c.id, repo, issue: c.number, createdAtMs: c.createdAtMs, body: c.body } };
        }
        return FAILED;
      },
      stateEntry: async (n, state) => {
        const rec = issues.get(n);
        if (has("stateEntry") || !rec) return FAILED;
        const labeled = rec.timeline.filter((e) => e.event === "labeled" && e.label === state).map((e) => e.tsMs);
        return { ok: true, value: { enteredAtMs: labeled.length ? Math.max(...labeled) : null } };
      },
      issueComments: async (n) => {
        if (has("issueComments")) return FAILED;
        return { ok: true, value: (commentsByNumber.get(n) ?? []).map((c) => c.body) };
      },
      timeline: async (n) => {
        const rec = issues.get(n);
        if (has("timeline") || !rec) return FAILED;
        return { ok: true, value: rec.timeline.map((e) => ({ ...e })) };
      },
      prBodies: async (n) => {
        if (has("prBodies")) return FAILED;
        return { ok: true, value: timed(n) };
      },
      qaLive: async (n): Promise<Fetched<QaLivePr>> => {
        const pr = prs.get(n);
        if (has("qaLive") || !pr) return FAILED;
        const all = timed(n);
        return {
          ok: true,
          value: {
            number: pr.number,
            state: pr.state,
            isDraft: pr.isDraft ?? false,
            mergeStateStatus: pr.mergeStateStatus ?? "CLEAN",
            headSha: pr.headSha ?? "",
            checks: pr.checks ?? "green",
            bodies: all.map((t) => t.body),
            timedBodies: all.map((t) => ({ body: t.body, createdAtMs: t.tsMs })),
          },
        };
      },
      blockers: async (refs): Promise<Fetched<BlockerRecord[]>> => {
        if (has("blockers")) return FAILED;
        const value = refs.map((number): BlockerRecord => {
          const pr = prs.get(number);
          if (pr) return { number, state: pr.state === "MERGED" ? "merged" : pr.state === "OPEN" ? "open" : "unknown" };
          const rec = issues.get(number);
          if (!rec) return { number, state: "unknown" };
          return { number, state: rec.row.state === "CLOSED" ? "closed" : "open" };
        });
        return { ok: true, value };
      },
    },
    journal: {
      append: async (r, n, entry, index) => {
        if (has("journalAppend")) return { ok: false, error: "journal append failed" };
        const list = journals.get(key(r, n)) ?? [];
        list.push(entry);
        journals.set(key(r, n), list);
        if (index?.holdExit === true) board.holdExitIndex.push({ issue: n, entry });
        return { ok: true };
      },
      read: async (r, n) => {
        if (has("journalRead")) return { ok: false, error: "journal read failed" };
        return { ok: true, entries: [...(journals.get(key(r, n)) ?? [])] };
      },
      expireOnClose: async (r, n) => {
        if (has("journalExpire")) return { ok: false, error: "journal expire failed" };
        expired.add(key(r, n));
        return { ok: true };
      },
      persist: async (r, n) => {
        if (has("journalPersist")) return { ok: false, error: "journal persist failed" };
        expired.delete(key(r, n));
        return { ok: true };
      },
      openClaim: async (r, n, claim) => {
        if (has("claimOpen")) return { ok: false, code: "redis-failed", error: "claim open failed" };
        const existing = claims.get(key(r, n));
        if (existing) return { ok: false, code: "claim-held", existing };
        claims.set(key(r, n), claim);
        return { ok: true, claim };
      },
      closeClaim: async (r, n, expectedDispatchId) => {
        if (has("claimClose")) return { ok: false, error: "claim close failed" };
        const held = claims.get(key(r, n));
        if (held && held.dispatchId !== expectedDispatchId) return { ok: false, error: CLAIM_OWNER_MISMATCH };
        claims.delete(key(r, n));
        return { ok: true, prior: held ?? null };
      },
      readClaim: async (r, n) => {
        if (has("claimRead")) return { ok: false, error: "claim read failed" };
        return { ok: true, claim: claims.get(key(r, n)) ?? null };
      },
      listClaims: async (r) => {
        if (has("claimList")) return { ok: false, error: "claim list failed" };
        const prefix = `${r}#`;
        return {
          ok: true,
          claims: [...claims.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([k, claim]) => ({ issue: Number(k.slice(prefix.length)), claim })),
        };
      },
    },
    now: () => board.now,
  };

  const board: Board = {
    deps,
    repo,
    now: opts.now ?? 1000,
    tick: (ms) => {
      board.now += ms;
    },
    faults: new Set<Fault>(),
    env: {},
    holdExitIndex: [],
    writes: [],
    seedIssue: (s) => {
      issues.set(s.number, {
        closeReason: null,
        timeline: (s.timeline ?? []).map((e) => ({ ...e })),
        row: {
          number: s.number,
          title: s.title ?? "t",
          url: s.url ?? "u",
          createdAt: "",
          body: s.body ?? "",
          labels: [...(s.labels ?? [])],
          state: s.state ?? "OPEN",
        },
      });
      for (const c of s.comments ?? []) board.seedComment(s.number, c);
      if (s.journalExpired) expired.add(key(repo, s.number));
    },
    seedPr: (s) => {
      prs.set(s.number, { ...s });
      for (const c of s.comments ?? []) board.seedComment(s.number, c);
    },
    seedComment: (number, c) => {
      const rec: BoardComment = { id: c.id ?? nextCommentId++, number, createdAtMs: c.createdAtMs ?? board.now, body: c.body };
      commentsByNumber.set(number, [...(commentsByNumber.get(number) ?? []), rec]);
      return rec;
    },
    seedDesignConcept: (issue, record) => {
      designConcepts.set(issue, record);
    },
    seedClaim: (issue, claim) => {
      claims.set(key(repo, issue), claim);
    },
    seedJournal: (issue, entries) => {
      journals.set(key(repo, issue), [...entries]);
    },
    issue: (n) => {
      const rec = issues.get(n);
      if (!rec) throw new Error(`board has no issue #${n}`);
      return { labels: [...rec.row.labels], state: rec.row.state, body: rec.row.body, url: rec.row.url, closeReason: rec.closeReason };
    },
    rows: (state) =>
      [...issues.values()].filter((r) => state === undefined || r.row.state === state).map((r) => ({ ...r.row, labels: [...r.row.labels] })),
    comments: (n) => [...(commentsByNumber.get(n) ?? [])],
    journal: (n) => [...(journals.get(key(repo, n)) ?? [])],
    claim: (n) => claims.get(key(repo, n)) ?? null,
    journalExpired: (n) => expired.has(key(repo, n)),
  };
  return board;
}

/**
 * The reconcile pass's ports over a board: the list reads come from board storage, persist and report are
 * no-op successes. A case overrides ONE port (a list that fails, a closed-set the board cannot express).
 */
export function boardReconcileDeps(board: Board, over: Partial<Omit<ReconcileDeps, "seam">> = {}): ReconcileDeps {
  return {
    seam: board.deps,
    listOpenIssues: async () => ({ ok: true, rows: board.rows("OPEN") }),
    listOpenPrs: async () => ({ ok: true, value: [] }),
    listRecentlyClosed: async () => ({ ok: true, rows: board.rows("CLOSED") }),
    persistJournal: async () => ({ ok: true }),
    writeReport: async () => ({ ok: true }),
    ...over,
  };
}
