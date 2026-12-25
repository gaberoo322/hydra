/**
 * The Operator Channel's one per-kind table (ADR-0045 Decision 3, issues #5045 /
 * #5389; epic #5388).
 *
 * `KIND_TABLE` is the ONLY place a kind's disposition (page, notice or brief; a
 * function of the payload may pick page or brief), dashboard-alert flag and
 * severity, dedupKey derivation, links and Morning Brief line renderer are
 * declared. `PAGE_KINDS`,
 * `ALERT_TYPES` and `BRIEF_KINDS` are DERIVED from it at module load. The
 * channel — never the producer — decides severity: a Page is an event whose
 * row says so; a Notice is sent once, immediately; everything else is a Morning Brief item. Adding a kind is one
 * row here. Bus-backed rows reference `NOTIFICATION_EVENT_TYPES` so a typo is a
 * compile error; the rest are string literals the operator-notify CLI emits.
 * (The file name is historical; it holds the whole table.)
 *
 * Import direction is one-way: this module imports only the vocabulary,
 * `./message.ts` and a TYPE from `../notification/alert-grammar.ts`.
 *
 * Every briefLine renderer returns PLAIN TEXT; HTML escaping happens exactly
 * once, in `brief-render.ts` (ADR-0045 Decision 5).
 */

import {
  NOTIFICATION_EVENT_TYPES as E,
  type NotificationEventType,
} from "../event-bus-vocabulary.ts";
import type { AlertSeverity } from "../notification/alert-grammar.ts";
import type { OperatorLink, OperatorMessage } from "./message.ts";

type Payload = Record<string, unknown>;

/**
 * A stored brief item: the {@link OperatorMessage} the channel's brief path appended
 * plus the `at` stamp it added (`hydra:operator-channel:brief:items`).
 */
export interface BriefItem extends OperatorMessage {
  at: number;
}

export type BriefLineRenderer = (item: BriefItem) => string;

/** The value of the fact labelled `label`, or `undefined`. */
export function fact(item: BriefItem, label: string): string | undefined {
  const f = item.facts.find((x) => x.label === label);
  return f?.value;
}

const sha7 = (v: string | undefined) => (v ? v.slice(0, 7) : "?");
const num = (v: string | undefined) => (v === undefined || v === "" ? "—" : v);

/** `label=value` pairs for every fact, for the generic fallback line. */
function factsSummary(item: BriefItem): string {
  return item.facts.map((f) => `${f.label}=${f.value}`).join(", ");
}

/** The generic `kind — title (facts)` line for a kind with no renderer. */
export function genericBriefLine(item: BriefItem): string {
  const facts = factsSummary(item);
  const title = item.title && item.title !== item.kind ? ` — ${item.title}` : "";
  return `${item.kind}${title}${facts ? ` (${facts})` : ""}`;
}

/** One kind's routing + presentation row. */
export interface KindRow {
  /**
   * Page, Notice or Morning Brief item; a function decides page vs brief from
   * the payload. A notice is sent once, immediately, with no dedup state
   * (ADR-0045 Decision 3).
   */
  disposition: "page" | "notice" | "brief" | ((payload: Payload) => "page" | "brief");
  /** Whether the event also raises a dashboard alert (payload-aware when a function). */
  alert: boolean | ((payload: Payload) => boolean);
  /** Dashboard alert severity override; default is error for a page, info for a brief. */
  alertSeverity?: AlertSeverity;
  /** Edge-trigger identity derivation; default is the kind. */
  dedupKey?: (payload: Payload) => string;
  /**
   * Page title renderer (the page-side twin of `briefLine`), for a page kind
   * whose title is not `formatAlertMessage` (non-alert kinds). Must not throw on
   * an empty payload. Default: `formatAlertMessage` for an alert kind, else the kind.
   */
  title?: (payload: Payload) => string;
  /** Links rendered under the message, derived from the payload. Must not throw on an empty payload. */
  links?: (payload: Payload) => OperatorLink[];
  /** Morning Brief line. Required when the disposition is the literal "brief" or a function. */
  briefLine?: BriefLineRenderer;
}

const PAGE = { disposition: "page", alert: false } as const;

const str = (v: unknown, fallback: string): string => (v === undefined || v === null || v === "" ? fallback : String(v));

/** Page title for the launch-flow signals (the watchdog's former hand-built text). */
const launchTitle =
  (suffix: string) =>
  (p: Payload): string =>
    `Launch flow '${str(p.signal, "?")}' sustained ${str(p.durationMs, "?")}ms (>= ${str(p.thresholdMs, "?")}ms)${suffix}`;
const PAGE_ALERT = { disposition: "page", alert: true } as const;

/** Strip ONE trailing `.service` so `@%n` and `@%n.service` resolve alike (the single copy; scripts/operator-notify.ts imports it). */
export function stripUnitSuffix(unit: string): string {
  return unit.endsWith(".service") ? unit.slice(0, -".service".length) : unit;
}

/** Per-unit episode identity + title for the service-failed rows (hydra-redis-backup and hydra-pg-backup dedup independently). */
const SERVICE_EPISODE = {
  dedupKey: (p: Payload): string => `service:${stripUnitSuffix(str(p.unit, "?"))}`,
  title: (p: Payload): string => `Service failed: ${stripUnitSuffix(str(p.unit, "?"))}`,
} as const;
const SERVICE_PAGE = { ...PAGE, ...SERVICE_EPISODE } as const;

const ROWS = {
  // ---- Infra alarms --------------------------------------------------------
  [E.INFRA_NODE_MODULES_WIPED]: PAGE_ALERT,
  // A self-healed origin identity (payload.repair === "repaired") needs no
  // operator action: a brief item with its own line and no dashboard alert.
  // Every other repair state pages with an alert.
  [E.INFRA_ORIGIN_IDENTITY_WRONG]: {
    disposition: (p: Payload): "page" | "brief" => (p.repair === "repaired" ? "brief" : "page"),
    alert: (p: Payload): boolean => p.repair !== "repaired",
    briefLine: (item: BriefItem): string =>
      `~/hydra origin identity auto-repaired: ${fact(item, "reason") || "wrong"} — origin ${fact(item, "url") || "unknown"} -> ${fact(item, "newUrl") || "canonical"}, fetch ${fact(item, "fetch") || "ok"}`,
  },
  "infra:redis_backup_stale": {
    ...PAGE,
    title: (p: Payload): string => {
      const h = Number(p.thresholdMs) / 3_600_000;
      return `Redis backup ${str(p.reason, "stale")} (threshold ${Number.isFinite(h) ? h : "?"}h)`;
    },
  },
  // /tmp or /dev/shm inode/space use over the watchdog threshold (issue #5327;
  // the 2026-10-31 inode-full outage was silent). Watchdog-only, out-of-band.
  "infra:tmpfs_exhausted": {
    ...PAGE,
    // One episode per mount: the dedupKey carries the path and the level (#5390).
    dedupKey: (p: Payload): string => `infra:tmpfs_exhausted:${str(p.path, "?")}:critical`,
    title: (p: Payload): string =>
      `${str(p.path, "?")} critical: ${str(p.over, "over threshold")} — temp-file writes fail with ENOSPC at 100%`,
  },
  // The watchdog CLI itself cannot boot (broken node_modules / strip-types error
  // / node missing) so EVERY ported check is disarmed (issue #5099). Redis-free,
  // raised from hydra-watchdog.sh via operator-notify; never rides the bus.
  "infra:watchdog_cli_failed": {
    ...PAGE,
    title: (p: Payload): string => `Watchdog CLI failed to start (${str(p.reason, "?")})`,
  },
  [E.LAUNCH_QUOTA_STRETCH]: PAGE_ALERT,
  [E.LAUNCH_LATENCY_BREACH]: PAGE_ALERT,
  // Deliberately NOT an alert: a deliberate overnight operator pause must never
  // leave a lingering unread dashboard alert (issue #3848).
  [E.LAUNCH_PAUSE_FORGOTTEN]: { ...PAGE, title: launchTitle("") },
  [E.GLM_DRAINER_STERILE]: PAGE_ALERT,
  // Launch-flow fail-safe / meter-dark (watchdog-only, out-of-band: the
  // orchestrator may be down, so they never ride the bus — issue #5046).
  "launch:fail_safe": { ...PAGE, title: launchTitle(" — Orchestrator may be down") },
  "launch:meter_dark": { ...PAGE, title: launchTitle(" — Orchestrator may be down") },
  // The notification consumer is dead, deduped per consumer name.
  [E.CONSUMER_DEAD]: {
    disposition: "page",
    alert: true,
    dedupKey: (p: Payload): string => `consumer:dead:${String(p.consumer ?? "unknown")}`,
  },
  // An Outcome Holdback revert failed (the on-wire spelling src/holdback.ts
  // publishes — issue #5047)
  [E.HOLDBACK_REVERT_FAILED]: PAGE,
  // Orchestrator, autopilot, tunnel or backup service failures
  "service:orchestrator_failed": SERVICE_PAGE,
  "service:autopilot_failed": SERVICE_PAGE,
  "service:tunnel_failed": SERVICE_PAGE,
  "service:backup_failed": SERVICE_PAGE,
  // The /hydra-review pickup set going non-empty
  [E.REVIEW_PICKUP_READY]: PAGE,
  // No Morning Brief delivered for 26h (ADR-0045 Decision 8, issue #5048):
  // raised by the watchdog from the Redis last-sent key, independent of the
  // scheduler's running state — a silent channel must itself be noticeable.
  "brief:missing": { ...PAGE, title: (p: Payload): string => `No Morning Brief delivered for ${str(p.ageH, "?")}h` },

  // ---- Notices -------------------------------------------------------------
  // A workflow published a page for the operator to read (an artifact link).
  // Raised through `operator-notify report --kind artifact:ready`.
  "artifact:ready": {
    disposition: "notice",
    alert: false,
    title: (p: Payload): string => `${str(p.name, "An artifact")} is ready`,
    links: (p: Payload): OperatorLink[] =>
      typeof p.url === "string" && p.url !== "" ? [{ label: `Open ${str(p.name, "it")}`, url: p.url }] : [],
  },
  // ---- Morning Brief kinds -------------------------------------------------
  [E.CYCLE_COMPLETED]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string => {
      const merged = fact(item, "merged") === "true";
      const rolledBack = fact(item, "rolledBack") === "true";
      const state = merged ? "merged" : rolledBack ? "rolled back" : "completed";
      const title = fact(item, "title") ?? fact(item, "cycleId") ?? item.title;
      const sha = fact(item, "commitSha");
      return `Cycle ${state}: ${title}${sha ? ` (${sha7(sha)})` : ""}`;
    },
  },
  [E.DLQ_ALERT]: {
    disposition: "brief",
    alert: true,
    dedupKey: (p: Payload): string =>
      `dlq:${String(p.originalStream ?? "unknown")}:${String(p.eventType ?? "unknown")}`,
    briefLine: (item: BriefItem): string =>
      `Dead-letter alert: ${fact(item, "eventType") ?? "?"} from ${fact(item, "originalStream") ?? "?"} (delivery ${num(fact(item, "deliveryCount"))})`,
  },
  [E.DLQ_ENTRY]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string =>
      `Dead-letter entry: ${fact(item, "eventType") ?? "?"} from ${fact(item, "originalStream") ?? "?"}`,
  },
  [E.HOLDBACK_REVERTED]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string =>
      `Outcome Holdback auto-revert of ${sha7(fact(item, "commitSha"))}${fact(item, "prNumber") ? ` (PR #${fact(item, "prNumber")})` : ""} — leading outcomes regressed after self-mod`,
  },
  [E.HOLDBACK_CAP_REACHED]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string =>
      `Outcome Holdback per-day revert cap reached — regression on ${sha7(fact(item, "commitSha"))} suppressed`,
  },
  [E.MODEL_FALLBACK]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string =>
      `Model fallback ${fact(item, "from") ?? "?"} → ${fact(item, "to") ?? "?"} (${fact(item, "reason") ?? "no reason"})${fact(item, "until") ? ` until ${fact(item, "until")}` : ""}`,
  },
  [E.AUTOPILOT_PAUSED]: {
    disposition: "brief",
    alert: false,
    briefLine: (): string => "Autopilot paused by the operator",
  },
  [E.AUTOPILOT_RESUMED]: {
    disposition: "brief",
    alert: false,
    briefLine: (): string => "Autopilot resumed",
  },
  [E.BUILDER_HEALTH_STAGNATION]: {
    disposition: "brief",
    alert: false,
    briefLine: (item: BriefItem): string =>
      `Builder-health stagnation: ${fact(item, "signal") ?? "?"} [${fact(item, "realm") ?? "?"}] now ${num(fact(item, "current"))} vs baseline ${num(fact(item, "baseline"))}, sustained ${num(fact(item, "sustainedCycles"))} cycles`,
  },
  // The scheduler fails open while unmetered, so this never pages: a dashboard
  // alert plus one brief line per episode (issue #6069, ADR-0048 Decision 6).
  [E.ALLOCATION_UNMETERED]: {
    disposition: "brief",
    alert: true,
    alertSeverity: "warning",
    briefLine: (item: BriefItem): string => `Usage allocation unmetered for over 1 hour: ${fact(item, "reason") ?? "unknown reason"}`,
  },
  // The disk check's warn level (issue #5327): an episode-keyed Morning Brief
  // item appended through `briefOnce` (report()'s brief path appends on EVERY
  // call, which would spam the brief each watchdog tick).
  "infra:tmpfs_pressure": {
    disposition: "brief",
    alert: false,
    dedupKey: (p: Payload): string => `infra:tmpfs_pressure:${str(p.path, "?")}:warn`,
    briefLine: (item: BriefItem): string => `Tmpfs pressure: ${item.title}${fact(item, "free") ? ` (${fact(item, "free")} free)` : ""}`,
  },
  // The watchdog's per-unit failure brief item (operator-notify service-failed
  // path for a unit with no page row).
  "service:unit_failed": {
    disposition: "brief",
    alert: false,
    ...SERVICE_EPISODE,
    briefLine: (item: BriefItem): string => genericBriefLine(item),
  },
} as const;

/** The one table, keyed by kind. */
export const KIND_TABLE: Record<string, KindRow> = ROWS;

type Rows = typeof ROWS;

/** Kinds whose disposition is the literal "brief". */
type LiteralBriefKey = {
  [K in keyof Rows]: Rows[K]["disposition"] extends "brief" ? K : never;
}[keyof Rows];

/** Kinds whose disposition is the literal "notice". */
type LiteralNoticeKey = {
  [K in keyof Rows]: Rows[K]["disposition"] extends "notice" ? K : never;
}[keyof Rows];

/** A kind that can page (literal "page" or payload-aware). */
export type PageKind = Exclude<keyof Rows, LiteralBriefKey | LiteralNoticeKey>;

/** A brief-severity vocabulary member. */
export type BriefKind = Extract<NotificationEventType, LiteralBriefKey>;

/** The row for `kind`, or undefined. Own-property lookup so "constructor" is not a kind. */
export function rowOf(kind: string): KindRow | undefined {
  return Object.hasOwn(KIND_TABLE, kind) ? KIND_TABLE[kind] : undefined;
}

/** Resolve a row's disposition for a payload. */
export function resolveDisposition(row: KindRow, payload?: Payload | null): "page" | "notice" | "brief" {
  return typeof row.disposition === "function" ? row.disposition(payload ?? {}) : row.disposition;
}

/** Whether a row raises a dashboard alert for a payload. */
export function resolveAlert(row: KindRow, payload?: Payload | null): boolean {
  return typeof row.alert === "function" ? row.alert(payload ?? {}) : row.alert;
}

/** Edge-trigger identity for `kind` + payload (default: the kind). */
export function dedupKeyOf(kind: string, payload?: Payload | null): string {
  const row = rowOf(kind);
  return row?.dedupKey ? row.dedupKey(payload ?? {}) : kind;
}

/** Whether a row can page: a literal "page" or a payload-aware disposition. */
function canPage(row: KindRow): boolean {
  return row.disposition !== "brief" && row.disposition !== "notice";
}

/** Every kind that can page (literal "page" or payload-aware disposition). */
export const PAGE_KINDS: readonly PageKind[] = Object.entries(KIND_TABLE)
  .filter(([, row]) => canPage(row))
  .map(([kind]) => kind as PageKind);

/** Every kind whose disposition is the literal "notice". */
export const NOTICE_KINDS: readonly string[] = Object.entries(KIND_TABLE)
  .filter(([, row]) => row.disposition === "notice")
  .map(([kind]) => kind);

/** Every vocabulary member whose disposition is the literal "brief". */
export const BRIEF_KINDS: readonly BriefKind[] = (Object.values(E) as NotificationEventType[]).filter(
  (k): k is BriefKind => rowOf(k)?.disposition === "brief",
);

/** Event types that carry an alert flag (literal true or payload-aware). */
export const ALERT_TYPES: ReadonlySet<string> = new Set<string>(
  Object.entries(KIND_TABLE)
    .filter(([, row]) => row.alert !== false)
    .map(([kind]) => kind),
);

export function isPageKind(kind: string): kind is PageKind {
  const row = rowOf(kind);
  return !!row && canPage(row);
}

/**
 * Event-aware page decision (#5065 QA round 2): the row's disposition resolved
 * against the payload. An unknown kind is never a page.
 */
export function isPageEvent(kind: string, payload?: Payload | null): boolean {
  const row = rowOf(kind);
  return !!row && resolveDisposition(row, payload) === "page";
}
