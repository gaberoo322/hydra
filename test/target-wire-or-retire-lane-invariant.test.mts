/**
 * Regression test for issue #3726 (design-concept artifact `issue-3726`,
 * hash `f4c573e3d22e7a70089826b347dc2fbae2b47ad...`) — pins the
 * `needs-triage` + `wire-or-retire` **pairing invariant**:
 *
 *   `wire-or-retire` is a QUALIFIER on the `needs-triage` lane, never a lane
 *   of its own, and `hydra-wire-or-retire` (the resolver) is the ONLY writer
 *   permitted to retire the pairing. Every other board writer — above all
 *   `hydra-target-sweep` — must treat an open `wire-or-retire` item as
 *   not-its-work and leave both labels alone.
 *
 * The live defect this fixed: `hydra-target-sweep`'s triage step (Step 2)
 * auto-promoted ANY well-described `needs-triage` issue to `ready-for-agent`,
 * stripping `needs-triage` off it — and exempted no label class. A
 * wire-or-retire decision item names a specific module file plus ledger
 * context, so it legitimately passes the "well-described" test and got
 * `needs-triage` stripped, zeroing
 * the co-presence predicate (`wire-or-retire` AND `needs-triage`, now in
 * src/autopilot/turn-snapshot/target-scan-boards.ts) that
 * `wire_or_retire_target_available` depends on — silently disabling the
 * `hydra-wire-or-retire` handoff (confirmed live on hydra-betting#760, #626,
 * #631).
 *
 * This suite pins three things that were previously UNPINNED:
 *   (a) the sweep PLAYBOOK's triage step contains the wire-or-retire
 *       exemption instruction, ordered before the well-described test;
 *   (b) the co-presence predicate's NEGATIVE case — a row carrying
 *       `wire-or-retire` WITHOUT `needs-triage` yields
 *       `wire_or_retire_target_available=false` (the positive case already
 *       has incidental coverage as a #3710 truncation fixture, now ported to
 *       test/turn-snapshot-target-board.test.mts, but the negative case — the
 *       exact contract this issue is about — had zero coverage);
 *   (c) the resolver PLAYBOOK's WIRE/RETIRE transitions remove BOTH labels,
 *       while its UNCLEAR transition removes only `needs-triage` (keeping
 *       `wire-or-retire` so the operator can see the decision class) — and
 *       the resolver's own work-finding query requires co-presence so it
 *       never re-matches its own adjudicated UNCLEAR output.
 *
 * Two hard constraints (per the approved design-concept artifact):
 *   - reads the in-repo PLAYBOOK (`docs/operator-playbooks/*.md`), NEVER the
 *     generated skill artifact under `~/.claude/skills/` — only one SKILL.md is tracked
 *     in this repo (`git ls-files | grep -c SKILL.md` == 1), so a
 *     generated-artifact assertion would read a file that doesn't exist in a
 *     fresh worktree (the known worktree-local doc-drift flake class);
 *   - makes NO `gh api` call — a live label read would burn the `gh` quota a
 *     running autopilot shares and go ambiently red.
 *
 * New top-level `describe`s in their own file (not grafted onto the
 * target-board suite — now test/turn-snapshot-target-board.test.mts — which
 * owns the co-presence POSITIVE case only incidentally as a #3710 truncation
 * fixture) per this repo's sibling-teardown / shared-state flake authoring
 * rule.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { classifyTargetScan } from "../src/autopilot/turn-snapshot/target-scan-boards.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const SWEEP_PLAYBOOK = join(REPO_ROOT, "docs", "operator-playbooks", "hydra-target-sweep.md");
const WOR_PLAYBOOK = join(REPO_ROOT, "docs", "operator-playbooks", "hydra-wire-or-retire.md");

const sweepSrc = readFileSync(SWEEP_PLAYBOOK, "utf-8");
const worSrc = readFileSync(WOR_PLAYBOOK, "utf-8");

describe("hydra-target-sweep playbook — wire-or-retire exemption (issue #3726)", () => {
  test("Step 2 (triage lane) names the wire-or-retire exemption explicitly", () => {
    assert.match(
      sweepSrc,
      /### 2\. Process triage lane/,
      "the triage-lane step heading must still exist for the exemption to be anchored under it",
    );
    assert.match(
      sweepSrc,
      /wire-or-retire/i,
      "the sweep playbook must mention wire-or-retire at all — previously it had ZERO matches, which is exactly what let the sweep strip needs-triage off these items unexamined",
    );
  });

  test("the exemption is a distinct numbered step, not a parenthetical", () => {
    const triageSection = sweepSrc.slice(
      sweepSrc.indexOf("### 2. Process triage lane"),
      sweepSrc.indexOf("### 3. Process blocked lane"),
    );
    assert.match(
      triageSection,
      /^\d+\.\s+\*\*Wire-or-retire exemption\*\*/m,
      "the exemption must be its own numbered list item inside the triage-lane step, not folded into a parenthetical aside on the well-described test",
    );
  });

  test("the exemption is ordered BEFORE the well-described auto-promote test", () => {
    const triageSection = sweepSrc.slice(
      sweepSrc.indexOf("### 2. Process triage lane"),
      sweepSrc.indexOf("### 3. Process blocked lane"),
    );
    const exemptionIdx = triageSection.search(/\*\*Wire-or-retire exemption\*\*/);
    const wellDescribedIdx = triageSection.search(/\*\*Well-described\?\*\*/);
    assert.ok(exemptionIdx > -1, "exemption bullet not found");
    assert.ok(wellDescribedIdx > -1, "well-described bullet not found");
    assert.ok(
      exemptionIdx < wellDescribedIdx,
      "the exemption must run BEFORE the well-described test — the whole failure mode is that a wire-or-retire item legitimately PASSES that test on its merits, so gating after it is too late",
    );
  });

  test("the exemption instructs leaving BOTH labels untouched, not stripping needs-triage", () => {
    const triageSection = sweepSrc.slice(
      sweepSrc.indexOf("### 2. Process triage lane"),
      sweepSrc.indexOf("### 3. Process blocked lane"),
    );
    const exemptionLine = triageSection
      .split("\n")
      .find((l) => /\*\*Wire-or-retire exemption\*\*/.test(l));
    assert.ok(exemptionLine, "could not isolate the exemption bullet line");
    assert.match(
      exemptionLine!,
      /leave both labels|leave.*untouched/i,
      "the exemption must explicitly say to leave both labels alone — the old failure was removing needs-triage while adding ready-for-agent",
    );
    assert.doesNotMatch(
      exemptionLine!,
      /--remove-label needs-triage/,
      "the exemption bullet itself must not carry a needs-triage-stripping command",
    );
  });
});

describe("hydra-wire-or-retire playbook — co-presence work-finding query (issue #3726)", () => {
  test("the resolution loop's board read requires co-presence of both labels", () => {
    const loopSection = worSrc.slice(
      worSrc.indexOf("## The resolution loop"),
      worSrc.indexOf("### 1. Verify first"),
    );
    assert.match(
      loopSection,
      /labels=wire-or-retire,needs-triage/,
      "the resolution loop's gh api read must filter on labels=wire-or-retire,needs-triage (REST comma == AND) so it never re-matches an item whose needs-triage was already retired",
    );
    assert.doesNotMatch(
      loopSection,
      /labels=wire-or-retire(?!,needs-triage)/,
      "the resolution loop must not filter on wire-or-retire ALONE — that re-matches the resolver's own UNCLEAR / risk-carve-out output forever",
    );
  });

  test("the command-reference block agrees with the resolution loop (no drift between the two queries)", () => {
    assert.match(
      worSrc,
      /labels=wire-or-retire,needs-triage/g,
      "at least the reference block's query must require co-presence",
    );
    const occurrences = (worSrc.match(/labels=wire-or-retire,needs-triage/g) ?? []).length;
    assert.ok(
      occurrences >= 2,
      `expected the co-presence query to appear at least twice (resolution loop + command reference), found ${occurrences} — a single occurrence means the two queries have drifted apart again`,
    );
  });
});

describe("hydra-wire-or-retire playbook — WIRE/RETIRE vs UNCLEAR label transitions (issue #3726)", () => {
  function decideSection(): string {
    const start = worSrc.indexOf("### 4. Decide");
    const end = worSrc.indexOf("## Standard RETIRE-task body template");
    assert.ok(start > -1 && end > start, "could not locate the '### 4. Decide' section");
    return worSrc.slice(start, end);
  }

  test("WIRE moves needs-triage to ready-for-agent, then removes wire-or-retire", () => {
    const section = decideSection();
    const wireBullet = section.slice(section.indexOf("**(a) WIRE**"), section.indexOf("**(b) RETIRE**"));
    assert.match(wireBullet, /target-board-move\.ts" \$ANCHOR_NUM ready-for-agent/);
    assert.match(wireBullet, /--remove-label wire-or-retire/);
    assert.doesNotMatch(wireBullet, /--drop-label|--add-label|--remove-label needs-triage/);
    assert.ok(wireBullet.indexOf("target-board-move.ts") < wireBullet.indexOf("--remove-label wire-or-retire"), "move precedes the flag removal");
  });

  test("RETIRE moves needs-triage to ready-for-agent, then removes wire-or-retire", () => {
    const section = decideSection();
    const retireBullet = section.slice(section.indexOf("**(b) RETIRE**"), section.indexOf("**(c) UNCLEAR**"));
    assert.match(retireBullet, /target-board-move\.ts" \$ANCHOR_NUM ready-for-agent/);
    assert.match(retireBullet, /--remove-label wire-or-retire/);
    assert.doesNotMatch(retireBullet, /--drop-label|--add-label|--remove-label needs-triage/);
    assert.ok(retireBullet.indexOf("target-board-move.ts") < retireBullet.indexOf("--remove-label wire-or-retire"), "move precedes the flag removal");
  });

  test("UNCLEAR moves to ready-for-human via the board move — wire-or-retire is deliberately kept", () => {
    const section = decideSection();
    const unclearBullet = section.slice(section.indexOf("**(c) UNCLEAR**"));
    assert.match(unclearBullet, /target-board-move\.ts" \$ANCHOR_NUM ready-for-human/);
    assert.doesNotMatch(
      unclearBullet!,
      /--remove-label wire-or-retire/,
      "UNCLEAR must NOT remove wire-or-retire — dropping it here would erase the operator-visible decision-class marker and (worse) let the item re-enter the sweep's promotable set",
    );
  });
});

describe("Turn Snapshot target-scan-boards — wire-or-retire co-presence predicate, negative case (issue #3726)", () => {
  /**
   * The scan-board classifier (ADR-0043 slice 4) — the two wire-or-retire
   * fields as the Turn Snapshot carries them: the triage count, and
   * `wire_or_retire_target_available` = count > 0 (json-snapshot.ts).
   */
  function runLaneEmitter(rows: readonly { labels: string[] }[]): Record<string, string> {
    const signals = classifyTargetScan(rows, { limit: 100 });
    return {
      wire_or_retire_target_triage: String(signals.wireOrRetireTriage),
      wire_or_retire_target_available: String(signals.wireOrRetireTriage > 0),
    };
  }

  test("a row carrying wire-or-retire WITHOUT needs-triage does NOT arm the signal", () => {
    const out = runLaneEmitter([{ labels: ["wire-or-retire", "ready-for-human"] }]);
    assert.equal(
      out.wire_or_retire_target_available,
      "false",
      "an item the resolver already adjudicated (UNCLEAR: wire-or-retire kept, needs-triage removed) must not re-arm wire_or_retire_target",
    );
    assert.equal(out.wire_or_retire_target_triage, "0");
  });

  test("a row carrying BOTH labels DOES arm the signal (positive control)", () => {
    const out = runLaneEmitter([{ labels: ["wire-or-retire", "needs-triage"] }]);
    assert.equal(out.wire_or_retire_target_available, "true");
    assert.equal(out.wire_or_retire_target_triage, "1");
  });

  test("mixed board: only co-present rows count toward the triage total", () => {
    const out = runLaneEmitter([
      { labels: ["wire-or-retire", "needs-triage"] },
      { labels: ["wire-or-retire"] },
      { labels: ["wire-or-retire", "ready-for-human"] },
      { labels: ["needs-triage"] },
    ]);
    assert.equal(
      out.wire_or_retire_target_triage,
      "1",
      "only the single co-present row should count — the two label-stripped wire-or-retire rows and the bare needs-triage row must not",
    );
    assert.equal(out.wire_or_retire_target_available, "true");
  });
});
