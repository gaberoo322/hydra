/**
 * scripts/qa/packet.ts — hydra-qa steps 7.0 / 7.0a / 7.0b in ONE call (issue
 * #5269, ADR-0046 Decision 7).
 *
 *   node --experimental-strip-types scripts/qa/packet.ts --preflight <file> [--repo owner/name] [--target <id> [--allow-onboarding]]
 *
 * A PURE READ of the repo and the PR: it writes only temp files and prints
 * `{reviewPacketPath, standardsPacketPath, standardsFound, specInputPath,
 * priorFindings, rereviewDiffBase, mergeDanger, degraded[]}`. The review packet
 * text is byte-identical to the playbook bash it replaces (the `Diff
 * (<sha12>…<head12>):` header, the `===== <f> @ <head12> =====` sections, the
 * deleted-file sentinel, the appended re-review context and the informational
 * Merge-danger line). The packet NEVER carries the standards text — that goes
 * only to the Standards prompts (the Spec axis must not see it), followed there
 * by the informational Baseline-raise verdict (#5928). An unreadable
 * standards catalog exits 1 BEFORE anything is written, so no reviewer is
 * spawned on a packet missing its rule set.
 *
 *   node --experimental-strip-types scripts/qa/packet.ts --pre-pr --issue <N> [--body-file <file> | --arm-only]
 *
 * The pre-PR mode (ADR-0046 pre-PR review trial) needs no PR: it resolves the trial arm
 * (`src/qa/pre-pr-trial.ts`) and, for the trial arm only, builds the packet from the committed HEAD.
 * It can never block a PR: every failure exits 0 with the arm, the `ran=no` record line and a degraded
 * reason. `--arm-only` prints the arm and the record lines without building anything.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGithubRepo } from "../../src/github/repo-handle.ts";
import {
  UsageError,
  createProductionPorts,
  flagValue,
  hasFlag,
  intFlag,
  isEntrypoint,
  runCli,
  tryParse,
  DEFAULT_API_BASE,
  type CmdResult,
  type PlumbingPorts,
} from "./_lib.ts";
import {
  PacketResultSchema,
  PreflightResultSchema,
  PrePrPacketResultSchema,
  type PacketResult,
  type PreflightResult,
  type PrePrPacketResult,
} from "../../src/schemas/qa-plumbing-cli.ts";
import { renderPrePrRecord, resolvePrePrArm, type PrePrReviewValue } from "../../src/qa/pre-pr-trial.ts";
import { loadRolloutSwitches } from "../../src/qa/rollout-switches.ts";
import { ensurePrHead } from "../../src/qa/pr-head.ts";
import { compareMergeDanger, parseMergeDangerField } from "../../src/qa/change-shape.ts";
import { isMechanicalCompanion } from "../../src/scope-section.ts";
import { detectOneWayDoor, type OneWayDoorInput } from "../../src/qa/one-way-door.ts";
import { InvalidArgumentError, GateInvariantError } from "../../src/errors.ts";
import { loadRiskSurface, parseTargetFlags, resolveCliTarget } from "../target/target-risk-surface.ts";
import { loadCodingStandards, type LoadResult } from "../../src/qa/standards-loader.ts";
import {
  evaluateBaselineRaise,
  formatPacketUnavailable,
  formatPacketVerdict,
  withRegistryPolarity,
  type FixturePair,
} from "../ci/baseline-raise-check.ts";

export const NO_STANDARDS_SENTINEL =
  "No CODING_STANDARDS.md at repo root — judge against the Fowler battery and the remaining Hydra checks only";
const DELETED_SENTINEL = "(file deleted or absent at the PR head — see the diff above)";
/** `git show` stderr for a path that is not in that revision (any other failure is an unreadable input). */
const PATH_ABSENT_RE = /does not exist|exists on disk, but not in/i;

/** What bash command substitution does to a captured stdout: drop trailing newlines. */
const chomp = (s: string): string => s.replace(/\n+$/, "");

export interface PacketDeps {
  loadStandards: (root: string) => Promise<LoadResult>;
  /** Where the packet files go; a fresh temp dir by default. */
  outDir?: string;
  /** The dispatch Target's resolved risk surface; absent for an Orchestrator PR (no `--target`). */
  riskSurface?: OneWayDoorInput["riskSurface"];
}

/**
 * Resolve the dispatch Target's risk surface from `--target <id>` (ADR-0048 D7).
 * Never implicit: without `--target` there is NO surface, so an Orchestrator PR
 * is never judged against a Target's. The surface comes from the named Target's
 * registry workspace, never from TARGET_MANIFEST_ROOT. A bare `--target`, an unknown / retired /
 * onboarding id (unless `--allow-onboarding`) or an unreadable manifest throws,
 * and the caller runs this BEFORE any packet file is written.
 */
export function resolvePacketRiskSurface(argv: readonly string[]): OneWayDoorInput["riskSurface"] {
  const flags = parseTargetFlags(argv);
  if (flags.targetId === undefined) return undefined;
  if (flags.targetId === null) throw new InvalidArgumentError("--target needs a Target id");
  const unresolved = (errors: string[]) =>
    new GateInvariantError(`cannot resolve the risk surface for Target '${flags.targetId}': ${errors.join("; ")}`);
  const cli = resolveCliTarget({ targetId: flags.targetId, allowOnboarding: flags.allowOnboarding });
  if (cli.ok === false) throw unresolved(cli.errors);
  const loaded = loadRiskSurface({ ...cli.selector, root: cli.workspace });
  if (loaded.ok === false) throw unresolved(loaded.errors);
  return { surface: loaded.surface, appSubdir: loaded.appSubdir };
}

export function readPreflight(path: string): PreflightResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    console.error(`[qa-plumbing] cannot read preflight file ${path}:`, err);
    throw new UsageError(`cannot read --preflight file ${path}`);
  }
  const parsed = PreflightResultSchema.safeParse(tryParse(raw));
  if (!parsed.success) {
    throw new UsageError(`--preflight is not a valid preflight result: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  return parsed.data;
}

/**
 * Run the shared decider over the changed baseline fixtures, both sides read
 * with `git show` (never the worktree's disk). Any input that cannot be read (a
 * show failing for a reason other than an absent path included) is `ok: false`.
 */
async function checkBaselineRaises(
  ports: PlumbingPorts,
  input: { fixedSha: string; headSha: string; changedNames: string[]; body: CmdResult },
): Promise<{ ok: true; block: string } | { ok: false; reason: string }> {
  const { fixedSha, headSha, changedNames, body } = input;
  if (!body.ok) return { ok: false, reason: "PR body unreadable" };
  const guarded = changedNames
    .map((path) => withRegistryPolarity({ path, base: null, head: null }))
    .filter((pair) => pair.polarity !== undefined);
  const mergeBaseRes = await ports.git(["merge-base", fixedSha, headSha]);
  const mergeBase = (mergeBaseRes.ok && mergeBaseRes.stdout.trim()) || fixedSha;
  const fixtures: FixturePair[] = [];
  for (const pair of guarded) {
    const texts: (string | null)[] = [];
    for (const sha of [mergeBase, headSha]) {
      const shown = await ports.git(["show", `${sha}:${pair.path}`]);
      if (!shown.ok && !PATH_ABSENT_RE.test(shown.stderr)) {
        return { ok: false, reason: `show ${sha.slice(0, 12)}:${pair.path} failed: ${shown.stderr.slice(0, 120).trim()}` };
      }
      texts.push(shown.ok ? shown.stdout : null);
    }
    fixtures.push({ ...pair, base: texts[0] ?? null, head: texts[1] ?? null });
  }
  const result = evaluateBaselineRaise({ fixtures, changedFiles: changedNames, prBody: body.stdout });
  return { ok: true, block: formatPacketVerdict(result) };
}

export async function runPacket(
  pre: PreflightResult,
  repo: string,
  ports: PlumbingPorts,
  deps: PacketDeps,
): Promise<PacketResult> {
  if (!pre.ok || pre.pr === null || pre.fixedSha === null) {
    throw new UsageError(`preflight stage '${pre.stage}' has no review to build a packet for`);
  }
  const { fixedSha } = pre;
  const prNumber = pre.pr.number;
  const headSha = pre.pr.headSha;
  const headSha12 = headSha.slice(0, 12);
  const degraded: string[] = [];

  // Standards-axis only (ADR-0046 Decision 3). Load FIRST: a failed read must
  // exit before any packet file exists (S5's pre-spawn exit, preserved).
  const standards = await deps.loadStandards(process.cwd());
  if (!standards.ok) {
    throw new Error(`standards catalog read failed: ${(standards as { message: string }).message}`);
  }

  // Every revision below is the PR head sha, never the worktree's HEAD (#5520).
  const head = await ensurePrHead(ports.git, prNumber, headSha);
  if (!head.ok) throw new Error(head.reason);

  // 7.0 the shared review packet, captured ONCE.
  const diff = await ports.git(["diff", `${fixedSha}...${headSha}`]);
  if (!diff.ok) throw new Error(`git diff failed: ${diff.stderr}`);
  const diffText = chomp(diff.stdout);
  const names = await ports.git(["diff", "--name-only", `${fixedSha}...${headSha}`]);
  if (!names.ok) throw new Error(`git diff --name-only failed: ${names.stderr}`);
  let changedFilesPacket = "";
  for (const f of names.stdout.split("\n")) {
    if (f === "") continue;
    const shown = await ports.git(["show", `${headSha}:${f}`]);
    let body: string;
    if (shown.ok) body = chomp(shown.stdout);
    else if (PATH_ABSENT_RE.test(shown.stderr)) body = DELETED_SENTINEL;
    else {
      // Not a missing path: a transient error must not read as a deleted file.
      console.error(`[hydra-qa] WARN: show ${headSha12}:${f} failed — packet entry unavailable:`, shown.stderr.slice(0, 300));
      degraded.push("changed-file-unreadable");
      body = `(file contents unavailable — show failed: ${shown.stderr.slice(0, 120)})`;
    }
    changedFilesPacket += `===== ${f} @ ${headSha12} =====\n${body}\n\n`;
  }
  let packet = `Diff (${fixedSha.slice(0, 12)}…${headSha12}):\n\n${diffText}\n\nFull contents of every changed file at ${headSha12}:\n\n${changedFilesPacket}`;

  // 7.0a re-review context after a FAIL — every failure means no context.
  let priorFindings = "";
  let rereviewDiffBase = "";
  try {
    const ctx = await ports.phase("prior-context", { pr: prNumber, tier: pre.tier.num });
    if (ctx.context.includeFindings) priorFindings = ctx.priorFindings;
    if (ctx.context.includeDiff && ctx.context.baseSha !== null) rereviewDiffBase = ctx.context.baseSha;
  } catch (err) {
    console.error("[hydra-qa] WARN: prior-context call failed — no re-review context:", err);
    degraded.push("prior-context");
  }
  if (priorFindings !== "") {
    packet += `\n\nRE-REVIEW CONTEXT — the previous QA round FAILed with the findings below. Review the FULL change above as usual. In your report, first state fixed/not-fixed for each prior finding; for anything new, prefer medium+ and say why it wasn't visible before.\n\n${priorFindings}`;
    if (rereviewDiffBase !== "") {
      const since = await ports.git(["diff", "--no-renames", rereviewDiffBase, headSha]);
      if (!since.ok) {
        console.error("[hydra-qa] WARN: since-prior-verdict diff failed:", since.stderr.slice(0, 300));
        degraded.push("since-diff");
      }
      packet += `\n\nChanges since the prior verdict (${rereviewDiffBase}..${headSha12}), context only:\n\n${since.ok ? chomp(since.stdout) : "(since-diff unavailable — diff failed)"}`;
    }
  } else {
    rereviewDiffBase = "";
  }

  // 7.0c mechanical companions (#5528): gate-forced regenerations are never scope
  // creep. Filters the changed-file list read in 7.0 through `isMechanicalCompanion`,
  // the same strict predicate the scope gate's classifyScope applies to companions.
  const changedNames = names.stdout.split("\n").filter((l) => l !== "");
  const hits = changedNames.filter(isMechanicalCompanion);
  const companionPaths = hits.length > 0 ? hits.join(", ") : "none";
  packet += `\n\nMechanical companions in this diff (gate-forced regenerations — never scope creep; ratchet direction is still reviewed): ${companionPaths}`;

  // The PR body, read ONCE: only the 7.0b and 7.0d evaluators ever see it.
  const bodyRes = await ports.gh(["pr", "view", String(prNumber), "--repo", repo, "--json", "body", "--jq", ".body"]);

  // 7.0b merge danger (#5258, escalate-only): declared field vs the detector.
  let mdFinding: unknown = null;
  let mdGap: string | null = null;
  try {
    const pathsRes = await ports.git(["diff", "--no-renames", "--name-only", `${fixedSha}...${headSha}`]);
    if (!bodyRes.ok || !pathsRes.ok) throw new Error("merge-danger inputs unreadable");
    const paths = pathsRes.stdout.split("\n").filter((l) => l !== "");
    const det = detectOneWayDoor({ paths, diff: diffText, riskSurface: deps.riskSurface });
    const field = parseMergeDangerField(bodyRes.stdout);
    const check = compareMergeDanger(field, det, { pr: String(prNumber), sha: headSha });
    mdFinding = check.finding ?? null;
    mdGap = check.gapLine ?? null;
    packet += `\n\nMerge danger check (informational): declared=${field.declared ?? "none"} detector=${det.door} outcome=${check.outcome} classes=${(det.classes ?? []).join(",")}`;
  } catch (err) {
    console.error("[hydra-qa] WARN: merge danger check unavailable — skipped:", err);
    degraded.push("merge-danger");
  }

  // 7.0d baseline raises (#5928): standards-packet material, so never in `packet`.
  const raises = await checkBaselineRaises(ports, { fixedSha, headSha, changedNames, body: bodyRes });
  if ("reason" in raises) {
    console.error(`[hydra-qa] WARN: baseline-raise check unavailable — no rows named: ${raises.reason}`);
    degraded.push("baseline-raise");
  }
  const baselineBlock = "reason" in raises ? formatPacketUnavailable(raises.reason) : raises.block;

  // Write the files — the only side effect.
  const dir = deps.outDir ?? mkdtempSync(join(tmpdir(), "qa-packet-"));
  const reviewPacketPath = join(dir, "review-packet.txt");
  writeFileSync(reviewPacketPath, packet);
  const standardsFound = standards.found === true;
  const standardsPacketPath = join(dir, "standards-packet.txt");
  const catalog = standardsFound ? (standards as { text: string }).text : NO_STANDARDS_SENTINEL;
  writeFileSync(standardsPacketPath, `${catalog}\n\n${baselineBlock}\n`);
  let specInputPath: string | null = null;
  if (pre.spec.input !== null && pre.spec.input !== undefined) {
    specInputPath = join(dir, "spec-input.json");
    writeFileSync(specInputPath, JSON.stringify(pre.spec.input));
  }
  return {
    reviewPacketPath,
    standardsPacketPath,
    standardsFound,
    specInputPath,
    priorFindings,
    rereviewDiffBase,
    mergeDanger: { finding: mdFinding, gapLine: mdGap },
    degraded,
  };
}

export interface PrePrPacketInput {
  issue: number;
  /** The PR body as it will be submitted (the Baseline-raise check reads it); null in arm-only form. */
  body: string | null;
  switchValue: PrePrReviewValue;
  armOnly: boolean;
}

function prePrResult(arm: PrePrPacketResult["arm"], degraded: string[], over: Partial<PrePrPacketResult> = {}): PrePrPacketResult {
  return {
    arm,
    recordLineNotRun: renderPrePrRecord(arm, false),
    recordLineRan: arm === "trial" ? renderPrePrRecord(arm, true) : null,
    reviewPacketPath: null,
    standardsPacketPath: null,
    standardsFound: false,
    specInputPath: null,
    specSkippedReason: null,
    degraded,
    ...over,
  };
}

/**
 * The pre-PR packet: arm resolution plus, for the trial arm, the review / standards / spec material
 * for the committed HEAD against its merge-base with origin/master. A pure read that writes only temp
 * files and makes no GitHub write. NEVER throws and never fails the dev flow: anything that cannot be
 * built is a named `degraded` reason with null paths (the caller then opens the PR with `ran=no`).
 */
export async function runPrePrPacket(
  input: PrePrPacketInput,
  ports: PlumbingPorts,
  deps: PacketDeps,
): Promise<PrePrPacketResult> {
  const arm = resolvePrePrArm(input.switchValue, input.issue);
  if (arm !== "trial" || input.armOnly) return prePrResult(arm, []);
  const degraded: string[] = [];
  try {
    const standards = await deps.loadStandards(process.cwd());
    if (!standards.ok) {
      console.error("[hydra-dev] WARN: pre-PR review skipped — standards catalog unreadable:", (standards as { message: string }).message);
      return prePrResult(arm, ["standards-unreadable"]);
    }
    const headRes = await ports.git(["rev-parse", "HEAD"]);
    const baseRes = await ports.git(["merge-base", "origin/master", "HEAD"]);
    if (!headRes.ok || !baseRes.ok) {
      console.error("[hydra-dev] WARN: pre-PR review skipped — cannot resolve HEAD / merge-base:", headRes.ok ? baseRes.stderr : headRes.stderr);
      return prePrResult(arm, ["git-unresolved"]);
    }
    const headSha = headRes.stdout.trim();
    const baseSha = baseRes.stdout.trim();
    const head12 = headSha.slice(0, 12);
    const diff = await ports.git(["diff", `${baseSha}...${headSha}`]);
    const names = await ports.git(["diff", "--name-only", `${baseSha}...${headSha}`]);
    if (!diff.ok || !names.ok) {
      console.error("[hydra-dev] WARN: pre-PR review skipped — git diff failed:", diff.ok ? names.stderr : diff.stderr);
      return prePrResult(arm, ["git-diff-failed"]);
    }
    const changedNames = names.stdout.split("\n").filter((l) => l !== "");
    let filesPacket = "";
    for (const f of changedNames) {
      const shown = await ports.git(["show", `${headSha}:${f}`]);
      let body: string;
      if (shown.ok) body = chomp(shown.stdout);
      else if (PATH_ABSENT_RE.test(shown.stderr)) body = DELETED_SENTINEL;
      else {
        console.error(`[hydra-dev] WARN: show ${head12}:${f} failed — packet entry unavailable:`, shown.stderr.slice(0, 300));
        degraded.push("changed-file-unreadable");
        body = `(file contents unavailable — show failed: ${shown.stderr.slice(0, 120)})`;
      }
      filesPacket += `===== ${f} @ ${head12} =====\n${body}\n\n`;
    }
    const companions = changedNames.filter(isMechanicalCompanion);
    const packet = `Diff (${baseSha.slice(0, 12)}…${head12}):\n\n${chomp(diff.stdout)}\n\nFull contents of every changed file at ${head12}:\n\n${filesPacket}\n\nMechanical companions in this diff (gate-forced regenerations — never scope creep; ratchet direction is still reviewed): ${companions.length > 0 ? companions.join(", ") : "none"}`;

    const bodyRes: CmdResult = input.body === null ? { ok: false, stderr: "no PR body file" } : { ok: true, stdout: input.body };
    const raises = await checkBaselineRaises(ports, { fixedSha: baseSha, headSha, changedNames, body: bodyRes });
    if ("reason" in raises) {
      degraded.push("baseline-raise");
    }
    const baselineBlock = "reason" in raises ? formatPacketUnavailable(raises.reason) : raises.block;

    let specInput: unknown = null;
    let specSkippedReason: string | null = null;
    const res = await ports.http(`/api/design-concepts/${input.issue}/resolve`);
    const parsed = res ? tryParse(res.body) : undefined;
    if (parsed !== null && typeof parsed === "object" && (parsed as { found?: unknown }).found === true && (parsed as { concept?: unknown }).concept != null) {
      specInput = (parsed as { concept: unknown }).concept;
    } else {
      specSkippedReason = "no design-concept artifact for the issue (Spec half skipped)";
      degraded.push("spec-skipped");
    }

    const dir = deps.outDir ?? mkdtempSync(join(tmpdir(), "qa-prepr-packet-"));
    const reviewPacketPath = join(dir, "review-packet.txt");
    writeFileSync(reviewPacketPath, packet);
    const standardsFound = standards.found === true;
    const standardsPacketPath = join(dir, "standards-packet.txt");
    writeFileSync(
      standardsPacketPath,
      `${standardsFound ? (standards as { text: string }).text : NO_STANDARDS_SENTINEL}\n\n${baselineBlock}\n`,
    );
    let specInputPath: string | null = null;
    if (specInput !== null) {
      specInputPath = join(dir, "spec-input.json");
      writeFileSync(specInputPath, JSON.stringify(specInput));
    }
    return prePrResult(arm, degraded, { reviewPacketPath, standardsPacketPath, standardsFound, specInputPath, specSkippedReason });
  } catch (err) {
    console.error("[hydra-dev] WARN: pre-PR packet build crashed — the PR opens with ran=no:", err);
    return prePrResult(arm, [...degraded, "packet-crashed"]);
  }
}

/**
 * The pre-PR CLI body after argument parsing. Never throws (INV-6): a failure anywhere (switch load,
 * ports construction, schema parse) degrades with a named reason, so the CLI exits 0 and the PR opens; the arm survives
 * a crash once the switch has loaded, and `off` only when the switch itself cannot be read.
 */
export async function runPrePrCli(
  input: { issue: number; body: string | null; armOnly: boolean },
  buildPorts: () => Promise<PlumbingPorts>,
): Promise<PrePrPacketResult> {
  // The arm is resolved first so a later crash keeps it: a crashed trial-arm PR still gets its ran=no record line (INV-6).
  let arm: PrePrPacketResult["arm"] = "off";
  try {
    // HYDRA_QA_ROLLOUT_ROOT: the repo root whose qa-rollout.json decides the arm (tests point it at a fixture).
    const switches = await loadRolloutSwitches(process.env.HYDRA_QA_ROLLOUT_ROOT || process.cwd());
    arm = resolvePrePrArm(switches["pre-pr-review"], input.issue);
    const ports = await buildPorts();
    return PrePrPacketResultSchema.parse(
      await runPrePrPacket({ ...input, switchValue: switches["pre-pr-review"] }, ports, { loadStandards: loadCodingStandards }),
    );
  } catch (err) {
    console.error("[hydra-dev] WARN: pre-PR packet mode crashed — the PR opens with ran=no:", err);
    return PrePrPacketResultSchema.parse(prePrResult(arm, ["packet-crashed"]));
  }
}

if (isEntrypoint(import.meta.url)) {
  await runCli("qa-packet", async () => {
    const argv = process.argv.slice(2);
    if (hasFlag(argv, "--pre-pr")) {
      const issue = intFlag(argv, "--issue");
      if (issue === undefined) throw new UsageError("usage: packet.ts --pre-pr --issue <N> [--body-file <file> | --arm-only]");
      const armOnly = hasFlag(argv, "--arm-only");
      const bodyFile = flagValue(argv, "--body-file");
      let body: string | null = null;
      if (bodyFile !== undefined) {
        try {
          body = readFileSync(bodyFile, "utf8");
        } catch (err) {
          // The pre-PR mode never blocks a PR: an unreadable body only disables the Baseline-raise check.
          console.error(`[hydra-dev] WARN: cannot read --body-file ${bodyFile}:`, err);
        }
      } else if (!armOnly) {
        throw new UsageError("--pre-pr needs --body-file <file> or --arm-only");
      }
      return await runPrePrCli(
        { issue, body, armOnly },
        async () => (armOnly ? ({} as PlumbingPorts) : createProductionPorts(resolveGithubRepo(), process.env.HYDRA_API_BASE || DEFAULT_API_BASE)),
      );
    }
    const file = flagValue(argv, "--preflight");
    if (file === undefined) throw new UsageError("usage: packet.ts --preflight <file> [--repo owner/name] [--target <id> [--allow-onboarding]]");
    const repo = flagValue(argv, "--repo") ?? resolveGithubRepo();
    const riskSurface = resolvePacketRiskSurface(argv);
    const pre = readPreflight(file);
    const ports = await createProductionPorts(repo, process.env.HYDRA_API_BASE || DEFAULT_API_BASE);
    return PacketResultSchema.parse(await runPacket(pre, repo, ports, { loadStandards: loadCodingStandards, riskSurface }));
  });
}
