Retro `promote` now holds the `hitl-grill` cap per filing, and `ledger` keeps run-pass and Target counters apart. The list limit has one home.

Tier: 3 (operator-review change (.changelog/6236-retro-record-emit-cap-scoping.md, scripts/autopilot/turn-snapshot.ts, scripts/retro/record-emit.ts, +1 more))
Merge danger: two-way — code and tests only; `git revert` restores it. Existing Redis counters are left as they are (no migration).
Glossary impact: none
ADR impact: none

## Files in scope

- scripts/retro/record-emit.ts
- test/retro-record-emit.test.mts
- scripts/autopilot/turn-snapshot.ts (one-word `export` of `DEFAULT_GH_LIST_LIMIT`, named in the design concept)
- .changelog/6236-retro-record-emit-cap-scoping.md

## Acceptance criteria

- [x] Cases 1 to 4 exist in the record-emit test file — verified by: `npm run test:file -- test/retro-record-emit.test.mts` exits 0
- [x] `npm test` and `npm run typecheck:test` pass — verified by: `npm run typecheck:test` exits 0 (full `npm test`: only `test/target-design-concept.test.mts` failed in this `.claude/worktrees` checkout; it passes at this HEAD in a `/dev/shm` worktree and on master)

## Design-concept reconciliation

Artifact: `3e6e52c74cfe1767`

- INV-1: "INV-1 (cap per filing): runPromote reads ports.openHitlGrillCount() before EVERY candidate filing" — verified by: `file-contains: scripts/retro/record-emit.ts :: filedThisRun`
- INV-2: "INV-2 (held back): the first refusal (hitl-grill-lane-full or hitl-grill-count-unreadable) stops the loop." — verified by: `file-contains: scripts/retro/record-emit.ts :: heldBack.push({ cue: candidate.cue })`
- INV-3: "INV-3 (refusal shape): a refused non-dry-run promote prints ONE JSON line carrying ok:false" — verified by: `test: test/retro-record-emit.test.mts :: "a refused promote still prints candidates, skipped, promoted, failures and heldBack beside the code"`
- INV-4: "INV-4 (one promote shape): every promote result (dry run, clean run, refused run) carries candidates" — verified by: `test: test/retro-record-emit.test.mts :: "both modes answer with the same fields"`
- INV-5: "INV-5 (ledger seen scoping): ledger without --target returns as seenCues only keys that are neither" — verified by: `test: test/retro-record-emit.test.mts :: "ledger without --target returns only run-pass seen cues, dropping Target-scoped and promotion keys"`
- INV-6: "INV-6 (recurrence scoping): ledger --target <id> bumps targetSeenCue(id, cue) in the existing recurrence hash" — verified by: `test: test/retro-record-emit.test.mts :: "ledger --target bumps the Target-scoped counter, never the bare cue, and returns its counters stripped"`
- INV-7: "INV-7 (no migration): existing recurrence counters are left as they are" — verified by: `file-lacks: scripts/retro/record-emit.ts :: hydra:retro:recurrence`
- INV-8: "INV-8 (list limit one home): record-emit.ts declares no list-limit literal." — verified by: `file-contains: scripts/retro/record-emit.ts :: DEFAULT_GH_LIST_LIMIT`
- INV-9: "INV-9 (unchanged surfaces): the issue, pr, recheck and targets verbs" — verified by: `manual: verbs, exit codes and the seenCues/recurrence output keys are untouched; the existing issue, pr, recheck and targets cases pass unedited`
- INV-10: "INV-10 (tests): test/retro-record-emit.test.mts gains one case per behaviour" — verified by: `test: test/retro-record-emit.test.mts :: "promote re-reads the lane before each filing and holds back what the cap no longer admits"`
- INV-11: "INV-11 (gates): npm test and npm run typecheck:test pass" — verified by: `manual: npm run typecheck and npm run typecheck:test exit 0; the one npm test failure is environmental (see acceptance criteria)`

Closes #6236

🤖 Generated with [Claude Code](https://claude.com/claude-code)
