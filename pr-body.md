Demote 20 unused exports in `src/watchdog` (liveness, origin-identity, ports) to module-private. Each is still referenced within its own file; no external references.

Tier: 3 (operator-review change (src/watchdog/liveness.ts, src/watchdog/origin-identity.ts, src/watchdog/ports.ts, +1 more))

Merge danger: two-way — export-keyword-only change; revert plus redeploy restores the world.

Design concept: none (404 on /api/design-concepts/issue-5753; issue is design-concept-exempt).

Glossary impact: none
ADR impact: none

## Files in scope

- `src/watchdog/liveness.ts`
- `src/watchdog/origin-identity.ts`
- `src/watchdog/ports.ts`

## Acceptance criteria

- [x] All 20 checklist items demoted — verified by: `git diff --stat origin/master...HEAD` shows 20 lines changed across the three files
- [x] `npm test` passes — verified by: `npm test` exits 0
- [x] Typecheck passes — verified by: `npm run typecheck` and `npm run typecheck:test` exit 0
- [x] No new knip finding — verified by: `npx knip` lists none of the 20 symbols

Closes #5753

🤖 Generated with [Claude Code](https://claude.com/claude-code)
