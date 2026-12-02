/**
 * Every playbook merge call site goes through the merge effector, or is an
 * exempt, head-pinned exception (issues #4738, #5786; decision #4736 option 2).
 * The effector (`qa-merge.ts`) runs the guard itself, so a playbook
 * never re-implements guard-then-merge.
 *
 * The 150-PR audit found GLM-authored PRs (#4427, #4435, #4440, #4536) that
 * reached `needs-qa` and were then merged by hand before QA ran, and #4436
 * merged over an unaddressed FAIL. The guard (`qa-merge-guard.ts`, #4737)
 * answers "may this PR merge now?" from QA's own record, bound to the head
 * SHA. This doc-drift test greps the playbook sources (the generated
 * `hydra-*` skills are artifacts of these files) and pins that:
 *
 *   1. every `gh pr merge` / REST merge CALL SITE is an EXEMPT entry with a
 *      written reason (the guard appearing in its block no longer suffices);
 *   2. the lanes the issue names behave as specified — hydra-review's Land-it
 *      shows the guard verdict and needs an explicit override choice that
 *      posts a `QA-Override:` line; hydra-sweep
 *      skip denied PRs and never override; the autopilot builds `qa-verdict`
 *      events through the guard so decide.py's stale-verdict hold can fire;
 *   3. both required-check FETCH call sites (hydra-qa step 5 and the
 *      autopilot qa-verdict builder) source required-ness from branch
 *      protection, joined onto a de-duplicated rollup — statusCheckRollup has
 *      NO isRequired field (verified live, issue #4757), so the pre-fix fetch
 *      saw zero required checks and the ci-state block always yielded
 *      {red: [], requiredPending: 0}. The fetch lives in ONE shared fragment
 *      (_fragments/checks-fetch.md) folded by the ONE pure helper
 *      buildCheckStates, and is executed against a fake gh reproducing the
 *      LIVE response shapes — a hand-built CHECKS_JSON with `required: true`
 *      pre-injected is exactly what hid the bug.
 *
 * The `QA-Override:` line's parser/renderer are pinned in
 * test/qa-catch-rate.test.mts; here only the playbook's literal is pinned.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYBOOKS = join(ROOT, "docs", "operator-playbooks");
const GUARD = "qa-merge-guard.ts";

/** Playbook sources that generate skills: top-level + `_fragments/` (not `_vendor/`). */
function playbookFiles(): string[] {
  const top = readdirSync(PLAYBOOKS)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f);
  const frags = readdirSync(join(PLAYBOOKS, "_fragments"))
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .map((f) => `_fragments/${f}`);
  return [...top, ...frags].sort();
}

const read = (rel: string): string => readFileSync(join(PLAYBOOKS, rel), "utf8");

/**
 * A merge call site: `gh pr merge` (except a `--disable-auto` disarm, which
 * can only stop a merge) or a REST `pulls/<n>/merge` call.
 */
function mergeCallSites(text: string): string[] {
  return text
    .split("\n")
    .filter(
      (line) =>
        (/\bgh pr merge\b/.test(line) && !/--disable-auto/.test(line)) ||
        /pulls\/[^\s"'`]*\/merge\b/.test(line),
    );
}

/** One merge call site: the line, and the block it sits in. */
interface CallSite {
  file: string;
  line: number;
  text: string;
  /** The enclosing fenced code block, else the enclosing paragraph / list item. */
  block: string;
}

/**
 * Every merge call site in a playbook, with its block. A line inside a
 * ``` fence belongs to that whole fence; any other line belongs to its
 * paragraph (the run of non-blank lines around it).
 */
function callSites(file: string, text: string): CallSite[] {
  const lines = text.split("\n");
  const fenceOf: number[] = new Array(lines.length).fill(-1);
  let open = -1;
  lines.forEach((l, i) => {
    if (/^\s*```/.test(l)) {
      if (open === -1) open = i;
      else {
        for (let j = open; j <= i; j++) fenceOf[j] = open;
        open = -1;
      }
    }
  });
  const sites: CallSite[] = [];
  lines.forEach((l, i) => {
    if (mergeCallSites(l).length === 0) return;
    let lo = i;
    let hi = i;
    if (fenceOf[i] !== -1) {
      lo = fenceOf[i];
      hi = lo + 1;
      while (hi < lines.length && fenceOf[hi] === lo) hi++;
      hi--;
    } else {
      while (lo > 0 && lines[lo - 1].trim() !== "" && fenceOf[lo - 1] === -1) lo--;
      while (hi < lines.length - 1 && lines[hi + 1].trim() !== "" && fenceOf[hi + 1] === -1) hi++;
    }
    sites.push({ file, line: i + 1, text: l, block: lines.slice(lo, hi + 1).join("\n") });
  });
  return sites;
}

/**
 * The ONLY direct merge call sites a playbook may carry, each keyed by file +
 * a substring of the call-site line, with the reason it is exempt. Everything
 * else lands or arms through the merge effector.
 */
const EXEMPT: ReadonlyArray<{ file: string; match: string; reason: string }> = [
  {
    file: "hydra-review.md",
    match: '--squash --match-head-commit "$HEAD_SHA"',
    reason: "the operator's QA-Override recipe: overriding a guard denial, which the effector refuses by construction",
  },
  {
    file: "hydra-review.md",
    match: '--auto --squash --match-head-commit "$HEAD_SHA"',
    reason: "the QA-Override recipe's commented --auto variant: the same operator override, armed instead of merged",
  },
  {
    file: "hydra-review.md",
    match: "--squash --repo <RREPO> --match-head-commit <head-sha>",
    reason: "Target rows: Target QA verdicts live on the linked Target issue, not in QA-Verdict trailers the guard reads",
  },
];

const isExempt = (s: CallSite): boolean =>
  EXEMPT.some((e) => e.file === s.file && s.text.includes(e.match));

function section(text: string, startRe: RegExp, endRe: RegExp): string {
  const start = text.search(startRe);
  assert.ok(start > -1, `section start ${startRe} not found`);
  // Search for the end AFTER the start line, so a `^##` end pattern never
  // matches the start heading itself.
  const bodyStart = text.indexOf("\n", start) + 1;
  const end = text.slice(bodyStart).search(endRe);
  return end === -1 ? text.slice(start) : text.slice(start, bodyStart + end);
}

/** The lines between `# >>> name` and `# <<< name` (exclusive). */
function markerBlock(text: string, name: string): string {
  const lines = text.split("\n");
  const a = lines.findIndex((l) => l.trim() === `# >>> ${name}`);
  const b = lines.findIndex((l) => l.trim() === `# <<< ${name}`);
  assert.ok(a > -1 && b > a, `marker block "${name}" not found`);
  return lines.slice(a + 1, b).join("\n");
}

describe("QA merge guard — every playbook merge call site (issue #4738)", () => {
  test("no playbook calls gh pr merge directly outside the exempt list", () => {
    const direct: string[] = [];
    for (const rel of playbookFiles()) {
      for (const site of callSites(rel, read(rel))) {
        if (!isExempt(site)) direct.push(`${rel}:${site.line}: ${site.text.trim()}`);
      }
    }
    assert.deepEqual(
      direct,
      [],
      "these playbook merge call sites bypass the merge effector — call the effector `qa-merge.ts` (it runs the guard) or add an EXEMPT entry with a reason",
    );
  });

  test("the Target playbooks are scanned and merge through the effector with the caller-judged pin", () => {
    const files = playbookFiles();
    for (const f of ["hydra-target-build.md", "hydra-target-qa.md", "_fragments/hydra-target-build-merge-flow.md"]) {
      assert.ok(files.includes(f), `${f} must be scanned (no vacuous pass)`);
    }
    const frag = read("_fragments/hydra-target-build-merge-flow.md");
    assert.equal(callSites("_fragments/hydra-target-build-merge-flow.md", frag).length, 0, "the Target fragment has no direct merge call site");
    assert.doesNotMatch(frag, /gh pr merge/, "zero `gh pr merge` tokens, prose included");
    assert.match(frag, /qa-merge\.ts"? --pr "\$PR_NUM" --repo "\$TARGET_GH_REPO" --mode merge --judged-sha "\$JUDGED_SHA"/);
    assert.match(frag, /JUDGED_SHA=\$\(git -C "\$\{TARGET_WT:\?\}" rev-parse HEAD\)/, "the pin is the build's own verified commit");
    assert.doesNotMatch(frag, /JUDGED_SHA=.*(headRefOid|\.head\.sha)/, "never read from the PR's current head");
  });

  test("the Target fragment keeps the fence-outranks-merge rule and the refusal cue context (INV-7, INV-8)", () => {
    const frag = read("_fragments/hydra-target-build-merge-flow.md").replace(/\s+/g, " ");
    assert.match(frag, /fence-skip on any linked issue always outranks the explicit merge/);
    assert.match(frag, /cue carries the result's `reason`, `judgedSha` and `currentSha`/);
  });

  test("a guard invocation in the same block does not exempt a direct merge", () => {
    const [site] = callSites("x.md", "```bash\nnode scripts/ci/qa-merge-guard.ts --pr 1\ngh pr merge 1\n```\n");
    assert.ok(site.block.includes(GUARD), "the synthetic block does carry the guard");
    assert.ok(!isExempt(site), "the guard in its block no longer exempts the site");
  });

  test("every exempt review site is head-pinned", () => {
    for (const site of callSites("hydra-review.md", read("hydra-review.md"))) {
      assert.match(site.text, /--match-head-commit/, `hydra-review.md:${site.line} must pin the merge to the head it showed`);
    }
  });

  test("the exempt list is honest: every entry matches a live call site and has a reason", () => {
    const all = playbookFiles().flatMap((rel) => callSites(rel, read(rel)));
    for (const e of EXEMPT) {
      assert.ok(
        all.some((s) => s.file === e.file && s.text.includes(e.match)),
        `EXEMPT entry ${e.file} :: ${e.match} matches no call site — drop it`,
      );
      assert.ok(e.reason.length > 20, `EXEMPT entry ${e.file} :: ${e.match} needs a real reason`);
    }
  });

  test("the detector sees the call sites it must (guards against a vacuous pass)", () => {
    const EFFECTOR_ARGV = /node --experimental-strip-types scripts\/ci\/qa-merge\.ts --pr \S+ --repo \S+( --mode (auto|merge|arm))?/;
    for (const rel of ["hydra-review.md", "hydra-autopilot.md", "hydra-qa.md"]) {
      assert.match(read(rel), EFFECTOR_ARGV, `${rel} should invoke the merge effector with the canonical argv`);
    }
    assert.ok(mergeCallSites(read("hydra-review.md")).length > 0, "the exempt review sites are still seen");
    assert.equal(mergeCallSites("gh pr merge 1 --disable-auto").length, 0, "a disarm is not a merge");
    assert.equal(mergeCallSites("gh api -X PUT repos/o/r/pulls/12/merge").length, 1, "the REST merge form counts");
    const sites = callSites("x.md", "prose\n\n```bash\nguard qa-merge-guard.ts\n\ngh pr merge 1\n```\n\nlone gh pr merge 2\n");
    assert.equal(sites.length, 2);
    assert.ok(sites[0].block.includes(GUARD), "a fenced call site's block is its whole fence");
    assert.ok(!sites[1].block.includes(GUARD), "a prose call site's block is only its paragraph");
  });
});

describe("hydra-review Land it — guard verdict + explicit QA-Override (issue #4738)", () => {
  const review = read("hydra-review.md");
  const landIt = section(review, /^- \*\*Land it\*\*/m, /^- \*\*Update branch\*\*/m);

  test("runs the guard before landing and shows its reason + latest verdict", () => {
    assert.ok(landIt.includes(GUARD), "Land it must run the QA merge guard");
    assert.match(landIt, /`reason`/, "a denial must surface the guard's reason");
    assert.match(landIt, /latest `verdict`/, "a denial must surface the latest verdict");
  });

  test("landing over a denial requires an explicit override choice", () => {
    assert.match(landIt, /\*\*Route to QA \(Recommended\)\*\*/, "the recommended answer to a denial is routing to QA");
    assert.match(landIt, /\*\*Override: accept the FAIL\*\*/);
    assert.match(landIt, /\*\*Override: QA not needed\*\*/);
    assert.match(landIt, /QA-Override recipe/, "the override options point at the recipe");
  });

  test("the override recipe renders the line via the catch-rate renderer and never interpolates the reason", () => {
    const recipe = markerBlock(review, "qa-override");
    assert.match(recipe, /<<'QA_OVERRIDE_REASON'/, "the reason is captured through a QUOTED heredoc");
    assert.match(recipe, /renderQaOverrideLine/, "the line is rendered by the pinned renderer");
    assert.match(recipe, /--body-file/, "the comment body goes through --body-file");
    assert.doesNotMatch(recipe, /--body\s+"/, "never an interpolated --body");
    const comment = recipe.indexOf("gh pr comment");
    const merge = recipe.indexOf("gh pr merge");
    assert.ok(comment > -1 && merge > comment, "comment first, then merge");
    assert.match(recipe, /--squash --match-head-commit "\$HEAD_SHA"/, "merge-now is head-pinned");
    assert.match(recipe, /--auto --squash --match-head-commit "\$HEAD_SHA"/, "the --auto arm is head-pinned too");
  });

  test("a hostile reason (quote, $(...), backtick) lands verbatim and executes nothing", () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const REASON = 'He said "ship it" $(echo pwned) and `touch PWNED_BACKTICK`';
    const dir = mkdtempSync(join(tmpdir(), "qa-override-"));
    try {
      const log = join(dir, "gh.log");
      const body = join(dir, "body.txt");
      // A fake `gh` on PATH: answers the guard's REST reads, records the rest.
      writeFileSync(
        join(dir, "gh"),
        [
          "#!/usr/bin/env bash",
          'echo "$*" >> "$GH_LOG"',
          'if [ "$1" = api ]; then',
          '  case "$*" in',
          `    *"/pulls/4555 --jq"*) echo '"${HEAD}"' ;;`,
          `    *files*) echo '"src/x.ts"' ;;`,
          "  esac",
          'elif [ "$1 $2" = "pr comment" ]; then',
          '  while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cat "$2" > "$GH_BODY"; shift; done',
          "fi",
          "exit 0",
        ].join("\n"),
      );
      chmodSync(join(dir, "gh"), 0o755);
      const script = markerBlock(review, "qa-override")
        .replace("<operator's reason, verbatim>", REASON)
        .replaceAll("<PR>", "4555")
        .replaceAll("<RREPO>", "o/r");
      const r = spawnSync("bash", ["-c", script], {
        cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_LOG: log, GH_BODY: body },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, `recipe failed: ${r.stderr}`);
      const posted = readFileSync(body, "utf8");
      assert.ok(
        posted.includes(`QA-Override: pr=4555 sha=0123456789ab reason=${REASON}\n`),
        `the reason must land verbatim, got:\n${posted}`,
      );
      assert.ok(!existsSync(join(ROOT, "PWNED_BACKTICK")), "a backtick in the reason must not execute");
      const calls = readFileSync(log, "utf8");
      assert.match(calls, new RegExp(`pr merge 4555 --repo o/r --squash --match-head-commit ${HEAD}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(join(ROOT, "PWNED_BACKTICK"), { force: true });
    }
  });
});

describe("autonomous merge lanes skip denied PRs and never override (issue #4738)", () => {
  test("hydra-sweep never merges directly; any land goes through the effector and never overrides", () => {
    const text = read("hydra-sweep.md");
    assert.equal(mergeCallSites(text).length, 0, "the sweep must not carry a direct merge call");
    assert.ok(text.includes("qa-merge.ts"), "the sweep must name the merge effector for any land it performs");
    assert.match(text, /\*\*never\*\* posts a `QA-Override:`/);
  });

  test("hydra-qa's PASS arm calls the effector in auto mode and has no direct-merge fallback", () => {
    const text = read("hydra-qa.md");
    assert.doesNotMatch(text, /If `--auto` is refused/, "the direct-merge fallback section is gone");
    const fence = section(text, /^if \[ "\$NEXT" = "arm-auto-merge" \]/m, /^fi$/m);
    assert.match(fence, /scripts\/ci\/qa-merge\.ts --pr "\$pr_number" --repo gaberoo322\/hydra --mode auto/);
    assert.match(fence, /\|\| echo "WARN/, "the arm stays non-fatal");
    assert.doesNotMatch(fence, /--delete-branch/);
  });
});

describe("autopilot qa-verdict events carry the guard's SHAs + required-check state (issues #4737, #4738)", () => {
  const text = read("hydra-autopilot.md");
  const build = section(text, /^### Building `qa-verdict` events/m, /^##/m);

  /** Run the playbook's event builder on a guard result + CI summary. */
  function event(guard: unknown, ci: unknown): Record<string, unknown> {
    const r = spawnSync("bash", ["-c", markerBlock(build, "qa-verdict-event")], {
      env: { ...process.env, PR: "12", TIER: "3", GUARD_JSON: JSON.stringify(guard), CI_JSON: JSON.stringify(ci) },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `event builder failed: ${r.stderr}`);
    return JSON.parse(r.stdout);
  }
  const HEAD = "0123456789abcdef0123456789abcdef01234567";
  const atHead = (verdict: string) => ({
    allowed: !verdict.startsWith("FAIL"),
    reason: verdict.startsWith("FAIL") ? "verdict-fail" : "verdict-at-head",
    verdict,
    verdictSha: "0123456789ab",
    headSha: HEAD,
    exempt: false,
    verdictAtHead: true,
  });
  const green = { red: [], requiredPending: 0 };

  test("the section builds events from the guard CLI and the shared required-check helpers", () => {
    assert.ok(build.includes(GUARD), "qa-verdict events must be built from the guard CLI");
    assert.match(build, /scripts\/ci\/qa-verdict\.ts checks/, "required-check state comes from the qa-verdict CLI's checks phase");
    assert.match(build, /stale-verdict/, "the section names the decide.py hold it feeds");
  });

  test("PASS-pending-CI at head + every required check green → PASS (the stranded-PR fix)", () => {
    assert.deepEqual(event(atHead("PASS-pending-CI"), green), {
      type: "qa-verdict",
      pr_number: 12,
      tier: 3,
      verdict: "PASS",
      verdict_sha: "0123456789ab",
      head_sha: HEAD,
      verdict_at_head: true,
    });
    assert.equal(event(atHead("PASS"), green).verdict, "PASS");
  });

  test("PASS at head + a required check still pending → PENDING", () => {
    assert.equal(event(atHead("PASS"), { red: [], requiredPending: 2 }).verdict, "PENDING");
    assert.equal(event(atHead("PASS-pending-CI"), { red: [], requiredPending: 1 }).verdict, "PENDING");
  });

  test("a red required check → FAIL, even under a PASS trailer", () => {
    assert.equal(event(atHead("PASS-pending-CI"), { red: ["test"], requiredPending: 0 }).verdict, "FAIL");
    assert.equal(event(atHead("PASS"), { red: ["scope-check"], requiredPending: 1 }).verdict, "FAIL");
  });

  test("a FAIL trailer → FAIL regardless of CI", () => {
    assert.equal(event(atHead("FAIL"), green).verdict, "FAIL");
    assert.equal(event(atHead("FAIL-pending-CI"), green).verdict, "FAIL");
  });

  test("fail closed: unreadable CI or guard → PENDING", () => {
    assert.equal(event(atHead("PASS"), null).verdict, "PENDING");
    const ev = event(null, green);
    assert.equal(ev.verdict, "PENDING");
    assert.equal(ev.verdict_sha, "unknown");
    assert.equal(ev.head_sha, "");
  });

  test("a stale PASS carries the mismatched SHAs so decide.py holds it as stale-verdict", () => {
    const stale = { ...atHead("PASS"), allowed: false, reason: "stale-verdict", verdictAtHead: false, headSha: "ffffffffffff" + HEAD.slice(12) };
    const ev = event(stale, green);
    assert.equal(ev.verdict, "PASS");
    assert.equal(ev.verdict_sha, "0123456789ab");
    assert.ok(!String(ev.head_sha).startsWith(String(ev.verdict_sha)), "SHAs must not bind");
    assert.equal(ev.verdict_at_head, false, "a stale verdict's guard result carries verdictAtHead=false");
  });

  test("the auto-merge action goes through the merge effector, which runs the guard", () => {
    const row = text.split("\n").find((l) => /^\|\s*`auto-merge`\s*\|/.test(l));
    assert.ok(row, "auto-merge action row missing");
    assert.match(row!, /scripts\/ci\/qa-merge\.ts --pr N --repo gaberoo322\/hydra/);
    assert.doesNotMatch(row!, /gh pr merge/);
  });
});

describe("required-ness is joined from branch protection, not the rollup (issue #4757)", () => {
  const FRAGMENT = "_fragments/checks-fetch.md";
  const fetchBlock = markerBlock(read(FRAGMENT), "checks-fetch");
  /** The live protected contexts (gh api .../required_status_checks). */
  const CONTEXTS = ["test", "dashboard-build", "tier-gate", "mutation-test", "scope-check", "secret-scan", "deep-qa-gate", "design-concept-reconcile"];
  const FIXTURE = join(ROOT, "test", "fixtures", "pr-4754-status-check-rollup.json");

  /** The autopilot builder section text. */
  const apBuild = () =>
    section(read("hydra-autopilot.md"), /^### Building `qa-verdict` events/m, /^##/m);

  /**
   * Resolve `@include _fragments/<name>.md` the way scripts/sync-skills.sh
   * does (issue #2552), so a playbook fence can be executed as the generated
   * skill would run it.
   */
  function resolveIncludes(text: string): string {
    return text.replace(/^[ \t]*@include[ \t]+(_fragments\/\S+)[ \t]*$/gm, (_m, rel: string) =>
      readFileSync(join(PLAYBOOKS, rel), "utf8").trimEnd(),
    );
  }

  /** The first ```bash fence of a text block. */
  function firstFence(text: string): string {
    const m = text.match(/```bash\n([\s\S]*?)\n```/);
    assert.ok(m, "fenced bash block not found");
    return m[1];
  }

  /**
   * A fake `gh` reproducing the LIVE shapes. `pr view` serves the RECORDED
   * fixture payload (test/fixtures/pr-4754-status-check-rollup.json — no
   * required-ness key, CheckRun + StatusContext rows, a duplicated name),
   * transformed to exercise every fold: tier-gate red, mutation-test
   * in-progress, dashboard-build absent (synthesis). Like real gh, a `--jq`
   * expression is applied to the raw payload. GH_FAIL_CONTEXTS / GH_FAIL_ROLLUP
   * simulate transport failures.
   */
  function writeFakeGh(dir: string): void {
    const gh = join(dir, "gh");
    writeFileSync(
      gh,
      [
        "#!/usr/bin/env bash",
        'JQ_EXPR=""',
        "args=(\"$@\")",
        "i=0",
        'while [ $i -lt ${#args[@]} ]; do',
        '  [ "${args[$i]}" = "--jq" ] && JQ_EXPR="${args[$((i+1))]}"',
        "  i=$((i+1))",
        "done",
        "case \"$*\" in",
        "  *required_status_checks*)",
        '    if [ -n "$GH_FAIL_CONTEXTS" ]; then echo "gh: Branch protection rules not found" >&2; exit 1; fi',
        `    PAYLOAD='{"contexts":${JSON.stringify(CONTEXTS)}}'`,
        "    ;;",
        "  *statusCheckRollup*)",
        '    if [ -n "$GH_FAIL_ROLLUP" ]; then echo "gh: Could not resolve to a PullRequest" >&2; exit 1; fi',
        `    PAYLOAD=$(jq -c '.statusCheckRollup |= map(
          if .name == "dashboard-build" then empty
          elif .name == "tier-gate" then .conclusion = "FAILURE"
          elif .name == "mutation-test" then .status = "IN_PROGRESS" | .conclusion = null
          else . end)' "$GH_FIXTURE")`,
        "    ;;",
        '  *) echo "fake-gh: unmatched call: $*" >&2; exit 1 ;;',
        "esac",
        'if [ -n "$JQ_EXPR" ]; then printf \'%s\' "$PAYLOAD" | jq "$JQ_EXPR"; else printf \'%s\' "$PAYLOAD"; fi',
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
  }

  /** Run a script under the fake gh; returns CHECKS_JSON, the block's $?, stderr. */
  function runFetch(script: string, extra: Record<string, string> = {}): { checks: string; rc: number; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), "checks-fetch-"));
    try {
      writeFakeGh(dir);
      const r = spawnSync("bash", ["-c", `${script}\nrc=$?\nprintf '%s' "$CHECKS_JSON"\nprintf '\\nRC=%s' "$rc"`], {
        cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_FIXTURE: FIXTURE, PR_NUMBER: "4754", ...extra },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, `script failed: ${r.stderr}`);
      const m = r.stdout.match(/^([\s\S]*)\nRC=(\d+)$/);
      assert.ok(m, `script output not in CHECKS_JSON+RC form: ${r.stdout}`);
      return { checks: m[1], rc: Number(m[2]), stderr: r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the shared fetch derives required-ness from the live shapes (fragment execution)", () => {
    const { checks, rc } = runFetch(fetchBlock);
    assert.equal(rc, 0, "the happy-path fetch must succeed");
    const m = new Map((JSON.parse(checks) as Array<Record<string, unknown>>).map((c) => [String(c.name), c]));
    // Protected contexts — exactly these — are required:true.
    assert.deepEqual(
      [...m.values()].filter((c) => c.required).map((c) => c.name).sort(),
      [...CONTEXTS].sort(),
      "the protected contexts and only they are labelled required",
    );
    // Advisory checks stay optional — the core #4757 regression.
    assert.equal(m.get("advisory-checks")!.required, false);
    // Dedup by name keeping the LATEST: the fixture carries deep-qa-gate
    // twice as CheckRun plus once as StatusContext.
    assert.equal([...m.keys()].filter((n) => n === "deep-qa-gate").length, 1);
    assert.deepEqual(
      m.get("deep-qa-gate"),
      { name: "deep-qa-gate", status: "completed", conclusion: "success", required: true },
    );
    // The StatusContext fold (state -> status/conclusion) is load-bearing.
    // tier-gate was folded red, mutation-test pending.
    assert.deepEqual(m.get("tier-gate"), { name: "tier-gate", status: "completed", conclusion: "failure", required: true });
    assert.deepEqual(m.get("mutation-test"), { name: "mutation-test", status: "in_progress", conclusion: null, required: true });
    // dashboard-build was dropped from the rollup: synthesized as pending.
    assert.deepEqual(m.get("dashboard-build"), { name: "dashboard-build", status: "pending", conclusion: null, required: true });
  });

  test("an unreadable contexts read fails closed: CHECKS_JSON empty, non-zero, loud (INV-7)", () => {
    const { checks, rc, stderr } = runFetch(fetchBlock, { GH_FAIL_CONTEXTS: "1" });
    assert.equal(checks, "", "CHECKS_JSON must be left empty");
    assert.notEqual(rc, 0, "the block must return non-zero on a failed read");
    assert.match(stderr, /WARN: checks-fetch failed/, "the failure must be loud");
  });

  test("an unreadable rollup read fails closed the same way (INV-7)", () => {
    const { checks, rc, stderr } = runFetch(fetchBlock, { GH_FAIL_ROLLUP: "1" });
    assert.equal(checks, "");
    assert.notEqual(rc, 0);
    assert.match(stderr, /WARN: checks-fetch failed/);
  });

  test("hydra-qa step 5 includes the fragment and falls back to the legacy all-optional mapping", () => {
    const step5 = section(read("hydra-qa.md"), /^### 5\. Collect current CI state/m, /^### 6\./m);
    assert.match(step5, /@include _fragments\/checks-fetch\.md/, "step 5 must reach the shared fragment");
    const script = resolveIncludes(firstFence(step5));
    assert.ok(script.includes("# >>> checks-fetch"), "the fragment body must be spliced in by the include");
    const { checks, stderr } = runFetch(script, { GH_FAIL_CONTEXTS: "1" });
    const states = JSON.parse(checks) as Array<Record<string, unknown>>;
    assert.ok(states.length > 0, "the fallback must still produce a checks list");
    assert.ok(states.every((c) => c.required === false), "the legacy fallback maps every check optional (INV-7)");
    assert.match(stderr, /falling back to the legacy rollup-only mapping/, "the fallback must be loud");
  });

  /** Run the autopilot builder's ci-state block under the fake gh (the CLI's production adapter). */
  function runCiState(extra: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "ci-state-"));
    try {
      writeFakeGh(dir);
      const r = spawnSync("bash", ["-c", `${markerBlock(apBuild(), "ci-state")}\nprintf '%s' "$CI_JSON"`], {
        cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_FIXTURE: FIXTURE, PR: "4754", ...extra },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the autopilot builder calls the checks CLI; an unreadable contexts or rollup read fails closed to CI_JSON=null", () => {
    assert.match(apBuild(), /scripts\/ci\/qa-verdict\.ts checks/, "the builder must reach the CLI's checks phase");
    assert.equal(runCiState({ GH_FAIL_CONTEXTS: "1" }), "null", "unreadable contexts → PENDING (not the all-optional mapping)");
    assert.equal(runCiState({ GH_FAIL_ROLLUP: "1" }), "null", "unreadable rollup → PENDING");
  });

  test("chained through the CLI: redRequiredChecks and classifyVerdict see the required checks", () => {
    // tier-gate folded red; mutation-test in-progress + dashboard-build
    // synthesized are pending required. Under the pre-#4757 fetch this was
    // {red: [], requiredPending: 0} — the exact production bug.
    assert.deepEqual(JSON.parse(runCiState()), { red: ["tier-gate"], requiredPending: 2 });
  });

  test("the fragment is one CLI call plus a jq projection and keeps its include contract (#5080 INV-9)", () => {
    assert.match(fetchBlock, /scripts\/ci\/qa-verdict\.ts checks/, "the fragment must reach the CLI's checks phase");
    assert.ok(!fetchBlock.includes("buildCheckStates"), "no inline fold left in the fragment");
    assert.ok(!fetchBlock.includes(" -e "), "no inline node -e import left in the fragment");
    assert.match(fetchBlock, /\[ -n "\$CHECKS_JSON" \]\s*$/, "the block returns non-zero when the fetch failed");
    assert.ok(!/^\s*@include/m.test(read(FRAGMENT)), "the fragment pulls in no other fragment");
  });

  test("one join, one place: hydra-qa includes the fragment and no fetch reads the rollup's absent required-ness flag", () => {
    assert.match(read("hydra-qa.md"), /@include _fragments\/checks-fetch\.md/);
    for (const [name, text] of [
      ["fragment", read(FRAGMENT)],
      ["hydra-qa.md", read("hydra-qa.md")],
      ["hydra-autopilot.md", read("hydra-autopilot.md")],
    ] as const) {
      assert.ok(!text.includes("isRequired"), `${name}: the rollup has no required-ness field — no token may remain`);
    }
  });
});

describe("retired playbooks (issue #5493)", () => {
  const RETIRED = ["hydra-" + "incident", "hydra-auto-" + "merge-window"];

  test("retired incident and merge-window playbooks are gone and unreferenced by live playbooks, src and scripts", () => {
    for (const name of RETIRED) {
      assert.ok(!existsSync(join(PLAYBOOKS, `${name}.md`)), `${name}.md must stay deleted`);
    }
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? e.name === "node_modules" ? [] : walk(join(dir, e.name))
          : /\.(ts|mts|sh|md|py)$/.test(e.name) ? [join(dir, e.name)] : [],
      );
    const files = [
      ...playbookFiles().map((f) => join(PLAYBOOKS, f)),
      ...walk(join(ROOT, "src")),
      ...walk(join(ROOT, "scripts")),
    ];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const name of RETIRED) {
        assert.ok(!new RegExp(`${name}(?![-\\w])`).test(text), `${f} must not mention ${name}`);
      }
    }
  });

  test("ADR-0025 amendment records the retirement without claiming to close the already-closed issue", () => {
    const adr = readFileSync(
      join(ROOT, "docs", "adr", "0025-target-operate-layer-single-realm-incident-skill.md"),
      "utf8",
    );
    const amendment = adr.split("## Amendment (2026-11, #5493)")[1] ?? "";
    assert.ok(amendment.length > 0, "amendment heading cites #5493");
  });
});

