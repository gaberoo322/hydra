Adds `npm run ratchets:tighten`: walks the Ratchet registry and lowers every ceiling baseline to the measured tree, per row, never raising a count or adding a row. `Ratchet` gains a `tighten(root?)` method (reusing the module-private diff/serialise/read/write helpers and the `loosening` gate); `scripts/ci/ratchets-tighten.ts` is the thin registry walker.

Tier: 3 (operator-review change (scripts/ci/ratchet.ts, scripts/ci/ratchets-tighten.ts, package.json, +3 more))
Merge danger: two-way — adds an operator command and a Ratchet method; nothing runs it in CI, and revert restores the prior state.

Glossary impact: none
ADR impact: none

## Files in scope

- `scripts/ci/ratchets-tighten.ts`
- `scripts/ci/ratchet.ts`
- `scripts/ci/ratchets.ts`
- `package.json`
- `test/ratchets-tighten.test.mts`
- `test/ratchet.test.mts`
- `docs/quality-gates.md`

## Acceptance criteria

- [x] Running the command on a tree with slack lowers the baselines and a second run changes nothing — verified by: `npm run test:file -- test/ratchet.test.mts` exits 0 (slack lowered, second run writes nothing)
- [x] A raised count leaves that row untouched and exits non-zero naming it — verified by: `npm run test:file -- test/ratchets-tighten.test.mts` exits 0 (blocked row named, exit 1)
- [x] Covered by a test over a fixture registry, not the live tree — verified by: `git diff --name-only origin/master...HEAD` includes test/ratchets-tighten.test.mts
- [x] `npm test`, `npm run typecheck` and `npm run typecheck:test` pass
- [x] Baseline rows edited in this PR — verified by: `git diff --name-only origin/master...HEAD` includes test/fixtures/suite-count-baseline.json

## Design-concept reconciliation

Artifact: `24a014b33ee2`

- INV-1: "INV-1 A ceiling never rises: for every baseline file tighten writes" — verified by: `file-contains: scripts/ci/ratchet.ts :: loosening(d, "ceiling").loosened.length > 0`
- INV-2: "INV-2 Idempotent: a second run on an unchanged tree writes no file" — verified by: `file-contains: scripts/ci/ratchet.ts :: result.lowered.length + result.removed.length === 0`
- INV-3: "INV-3 Per-row, not all-or-nothing: a key whose count rose or that is new is left at its baseline value" — verified by: `test: test/ratchet.test.mts :: "a raised or new key is left at its baseline value and named, while other stale rows still lower"`
- INV-4: "INV-4 Only registry rows of kind 'ratchet' with polarity 'ceiling' are ever written" — verified by: `test: test/ratchets-tighten.test.mts :: "external, fixture and floor rows are skipped and never tightened"`
- INV-5: "INV-5 verdict(), main(), --write-baseline and baseline-raise-check are behaviourally unchanged" — verified by: `file-contains: scripts/ci/ratchet.ts :: return { policy, verdict, tighten, main };`
- INV-6: "INV-6 tighten never throws (STD-VERIFY-NEVER-THROW)" — verified by: `test: test/ratchet.test.mts :: "a measure failure and a corrupt baseline come back crashed, never thrown"`
- INV-7: "INV-7 The written file has the exact on-disk form writeBaselineJson produces" — verified by: `file-contains: scripts/ci/ratchet.ts :: await writeBaselineJson(path, payload);`
- INV-8: "INV-8 A stale: 'fail' ratchet is tightened like any other" — verified by: `test: test/ratchet.test.mts :: "a set baseline drops vanished rows and never adds a new one"`
- INV-9: "INV-9 No Verifier Core file is touched; the command is not added to ci.yml" — verified by: `file-lacks: .github/workflows/ci.yml :: ratchets:tighten`

Closes #5774
