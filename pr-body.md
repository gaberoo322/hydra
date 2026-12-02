Fixes the tmp reaper's vanished-child ENOENT tolerance: the enumeration `find` now runs under `LC_ALL=C`, so its stderr uses ASCII quotes and matches the unchanged tolerance regex.

## Files in scope
- scripts/reap-stale-tmp.sh
- test/reap-stale-tmp.test.mts

Tier: 3
Merge danger: two-way — script-only change; git revert plus redeploy restores prior behaviour

Glossary impact: none
ADR impact: none

## Design-concept reconciliation

Artifact: `a57a5f2b14a700a8`

- INV-1: "The top-level enumeration find in scripts/reap-stale-tmp.sh (the -mind" — verified by: `file-contains: scripts/reap-stale-tmp.sh :: LC_ALL=C find "$ROOT" -mindepth 1`
- INV-2: "The tolerance predicate stays exactly as #5850 wrote it: ASCII single " — verified by: `file-contains: scripts/reap-stale-tmp.sh :: grep -v -E "^find: '${ROOT%/}/[^/]+': No such file or directory$"`
- INV-3: "Every other fail-closed path is unchanged: EACCES, ENOMEM or any other" — verified by: `test: test/reap-stale-tmp.test.mts :: "any other find error still fails closed with enum=failed and exit 1"`
- INV-4: "The locale pin does not change the listing at all: -printf '%f/' print" — verified by: `manual: diff only adds the LC_ALL=C prefix; -printf, -user, -mmin, -type, -xdev untouched`
- INV-5: "is_quiet's find and the rm call are NOT changed: is_quiet fails closed" — verified by: `file-contains: scripts/reap-stale-tmp.sh :: if ! recent=$(find "$1" -xdev`
- INV-6: "The systemd unit (scripts/systemd/hydra-tmp-reaper.service) is NOT cha" — verified by: `manual: diff touches no file under scripts/systemd/`
- INV-7: "Regression test: the existing findStub in test/reap-stale-tmp.test.mts" — verified by: `test: test/reap-stale-tmp.test.mts :: "a vanished child (ENOENT) keeps the listing: enum=ok and the reap proceeds"`
- INV-8: "The script's comment above the enumeration (~lines 159-165) gains one " — verified by: `manual: comment at scripts/reap-stale-tmp.sh lines 166-168 states the find runs under LC_ALL=C and why`

## Acceptance criteria
- [ ] Vanished-child ENOENT tolerated under a UTF-8 locale — verified by: `npm run test:file -- test/reap-stale-tmp.test.mts` exits 0
- [ ] Typecheck clean — verified by: `npm run typecheck:test` exits 0

Closes #5882
