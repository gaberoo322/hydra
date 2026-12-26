Tier: 3 (operator-review change; classifier verdict for the 8 changed files)
Merge danger: two-way — adds one unmetered reason and a pure predicate; revert plus redeploy restores the old behaviour, no stored state or schema row changes.

Closes #6182

A usage ledger that stopped filling while dispatches ran stayed `metered: true` for about a week. `computeAllocation` now reports it as unmetered with reason `ledger-stalled`; the existing scheduler fallback, panel treatment and alert pick it up unchanged.

## Files in scope

- `src/allocation/deficit.ts`
- `src/allocation/snapshot.ts`
- `src/scheduler/tick-unmetered-alert.ts`
- `test/allocation-deficit.test.mts`

scope-justification: `src/schemas/allocation-query.ts` (the reason enum), `dashboard/src/lib/allocation-view.ts` (reason text), `docs/reference.md` and the ADR-0048 fail-open bullet (describe the new behaviour), `.changelog/6182-ledger-stalled.md`; all named by the design concept. `snapshot.ts` needed no change.

Glossary impact: none. ADR impact: ADR-0048 Decision 5 fail-open bullet names the stalled case.

## Acceptance

- [x] Dispatches recorded well after the newest usage event are reported as stalled — verified by: `npm run test:file -- test/allocation-deficit.test.mts` exits 0
- [x] An idle system with no recent dispatches is not reported as stalled — verified by: same file, case "old usage with no newer dispatch stays metered"
- [x] The alert fires without waiting for the window to empty — verified by: same file, case "a stalled ledger whose window still holds events opens an episode"
- [x] npm test, typecheck, typecheck:test pass — verified by: `npm run typecheck:test` exits 0

## Design-concept reconciliation

Artifact: `bf6aa536c5ed5880`

- INV-1: "UNMETERED_REASONS in src/schemas/allocation-query.ts gains exactly one" — verified by: `file-contains: src/schemas/allocation-query.ts :: "ledger-stalled"`
- INV-2: "The stall predicate lives only in computeAllocation (src/allocation/de" — verified by: `file-contains: src/allocation/deficit.ts :: nowMs - r.stampedMs >= LEDGER_STALL_AFTER_MS`
- INV-3: "LEDGER_STALL_AFTER_MS is one exported constant in src/allocation/defic" — verified by: `file-contains: src/allocation/deficit.ts :: export const LEDGER_STALL_AFTER_MS = 30 * 60 * 1000`
- INV-4: "Reason precedence is unchanged for the existing reasons and 'ledger-st" — verified by: `test: test/allocation-deficit.test.mts :: "an empty window with newer dispatches stays ledger-empty"`
- INV-5: "Silence alone is never a stall. With no dispatch record newer than las" — verified by: `test: test/allocation-deficit.test.mts :: "old usage with no newer dispatch stays metered"`
- INV-6: "While stalled the object behaves exactly like every other unmetered re" — verified by: `test: test/allocation-deficit.test.mts :: "a dispatch recorded after the newest usage event and a full grace period ago reads as ledger-stalled"`
- INV-7: "A usage event newer than every dispatch record makes the object metere" — verified by: `test: test/allocation-deficit.test.mts :: "a usage event newer than the dispatch restores metered"`
- INV-8: "The alert path is unchanged in behaviour. emitTickUnmeteredAlert opens" — verified by: `test: test/allocation-deficit.test.mts :: "a stalled ledger whose window still holds events opens an episode and alerts once past the alert threshold"`
- INV-9: "Fail open. A stalled ledger never pauses, refuses or delays a dispatch" — verified by: `file-lacks: scripts/autopilot/decide_allocation.py :: ledger-stalled`
- INV-10: "computeAllocation and readAllocation still never throw; the result is " — verified by: `file-contains: test/allocation-deficit.test.mts :: AllocationSnapshotSchema.parse(snap);`
- INV-11: "The dashboard REASON_TEXT map (dashboard/src/lib/allocation-view.ts) h" — verified by: `file-contains: dashboard/src/lib/allocation-view.ts :: "ledger-stalled":`
- INV-12: "Tests in test/allocation-deficit.test.mts, one behaviour each: (a) a d" — verified by: `file-contains: test/allocation-deficit.test.mts :: computeAllocation — stalled ledger`
- INV-13: "Every doc line describing the old behaviour is fixed in the same PR: t" — verified by: `file-contains: docs/reference.md :: ledger-stalled`

Baseline-raise: test/fixtures/adr-area-baseline.json src/target-config.ts — ADR-0048 fail-open bullet names the stalled-ledger case (+92 bytes)
Baseline-raise: test/fixtures/adr-area-baseline.json src/target/direction.ts, config/orchestrator/ — same ADR-0048 edit (+92 bytes)

🤖 Generated with [Claude Code](https://claude.com/claude-code)
