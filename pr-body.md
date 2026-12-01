Tier: 3 (operator-review change)
Merge danger: two-way — playbook prose plus an additive loader CLI; `git revert` plus redeploy restores the prior behaviour.

## Summary

The Target QA Standards reviewer now loads the Target's root `CODING_STANDARDS.md` through the one repo-agnostic loader (`src/qa/standards-loader.ts`), which gains an additive `--repo-root` CLI and an injectable `log` port. The playbook inlines the catalog into the Standards reviewer only and tells it to cite rule IDs; an absent file is a logged skip, an unreadable one aborts before any reviewer is spawned.

## Files in scope

- `docs/operator-playbooks/hydra-target-qa.md`
- `src/qa/standards-loader.ts`
- `test/standards-loader.test.mts`

## Acceptance criteria

- [x] Playbook states the Standards reviewer reads the Target standards file via the loader and cites rule IDs — verified by: `git diff --name-only origin/master...HEAD` includes docs/operator-playbooks/hydra-target-qa.md
- [x] A test pins root-file resolution and that absence is a logged skip — verified by: `npm run test:file -- test/standards-loader.test.mts` exits 0
- [ ] The Target root CODING_STANDARDS.md exists (Target-board ticket; out of scope here)

Glossary impact: none
ADR impact: none

## Design-concept reconciliation

Artifact: `ef3d8d2cf9de`

- INV-1: "One loader: the Target catalog is read ONLY through loadCodingStandards(repoRoot)" — verified by: `file-contains: docs/operator-playbooks/hydra-target-qa.md :: npx tsx src/qa/standards-loader.ts --repo-root "$TARGET_WS"`
- INV-2: "LoadResult shape is unchanged ({ok:true,found:true,...} | {ok:true,found:false,path}" — verified by: `test: test/standards-loader.test.mts :: "LoadResult shape for an absent file is unchanged"`
- INV-3: "Absence is a logged skip, never an error and never a FAIL: a Target with no root CODING_STANDARDS.md" — verified by: `test: test/standards-loader.test.mts :: "absence is a logged skip, exit 0 with found:false"`
- INV-4: "A non-ENOENT read failure fails closed BEFORE any reviewer is spawned" — verified by: `test: test/standards-loader.test.mts :: "a non-ENOENT read failure fails closed with exit 1 and logs no skip"`
- INV-5: "The catalog is read from the Target's base checkout ($TARGET_WS" — verified by: `file-contains: docs/operator-playbooks/hydra-target-qa.md :: never the PR-head`
- INV-6: "The catalog reaches the Standards reviewer only. Spec and the two adversarial refutation reviewers" — verified by: `file-contains: docs/operator-playbooks/hydra-target-qa.md :: reviewer's prompt ONLY`
- INV-7: "Citation grammar matches the orchestrator Standards reviewer: a catalog finding's text BEGINS" — verified by: `file-contains: docs/operator-playbooks/hydra-target-qa.md :: BEGINS with the rule ID token`
- INV-8: "Out-of-scope files stay untouched: src/untouchable.ts and scripts/qa/reviewer-commit.ts." — verified by: `file-exists: src/untouchable.ts`
- INV-9: "The PR adds in-diff baseline rows only (STD-BASELINE-EDIT-ROWS)" — verified by: `manual: baseline rows edited by hand for in-diff files only; see Baseline-raise lines if any`

Baseline-raise: scripts/ci/skill-size-baseline.json docs/operator-playbooks/hydra-target-qa.md — new standards-catalog load step in the Target QA playbook (+172 words)

Baseline-raise: test/fixtures/test-subject-baseline.json src/qa/standards-loader.ts — the issue-mandated test/standards-loader.test.mts joins the existing coding-standards-integrity test for the same subject

Baseline-raise: scripts/ci/playbook-vocabulary-baseline.json docs/operator-playbooks/hydra-target-qa.md	shell-lines — the new standards-load bash block adds 2 shell lines

Closes #5833
