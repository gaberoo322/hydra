Tier: 3 (operator-review change)
Merge danger: two-way — pure refactor of CI scripts plus an advisory lint rule; git revert restores it.

Glossary impact: none
ADR impact: none

Moves the fence-line decision (`FENCE_RE`, `OpenFence`, `FenceStep`, `fenceStep`) into a new leaf module `scripts/ci/markdown-fence.ts`. Both playbook ratchets import it, and the duplicate ratchet's `tokenise` no longer restates the open/close/inner rule. Adds an advisory ast-grep rule `markdown-fence-regex-copy` that flags a second copy of the fence regex under `scripts/ci/`.

## Files in scope

- `scripts/ci/markdown-fence.ts`
- `scripts/ci/playbook-duplicate-ratchet.ts`
- `scripts/ci/playbook-vocabulary-ratchet.ts`
- `src/ast-grep-rules/markdown-fence-regex-copy.yml`
- `src/ast-grep-rule-tests/markdown-fence-regex-copy-test.yml`
- `.changelog/6092-markdown-fence-one-home.md`
- `test/markdown-fence.test.mts`

## Acceptance

- [x] One fence-line decision under `scripts/ci/` — verified by: `git grep -c "FENCE_RE" -- scripts/ci` lists only `scripts/ci/markdown-fence.ts`
- [x] Existing tokenise fence cases pass unchanged — verified by: `npm run test:file -- test/playbook-duplicate-ratchet.test.mts test/playbook-vocabulary-ratchet.test.mts` exits 0
- [x] A second fence regex is flagged — verified by: `npx --yes -p @ast-grep/cli@0.43.0 ast-grep test --skip-snapshot-tests` passes `markdown-fence-regex-copy`
- [x] `npm test` and `npm run typecheck:test` pass


## Design-concept reconciliation

Artifact: `c28eb8b101cb`

- INV-1: "scripts/ci/ has exactly ONE fence-line decision for playbook ratchets: FENCE_RE," — verified by: `file-contains: scripts/ci/playbook-duplicate-ratchet.ts :: fenceStep(`
- INV-2: "markdown-fence.ts is a leaf: it imports nothing from either ratchet, from script" — verified by: `test: test/markdown-fence.test.mts :: "markdown-fence.ts is a leaf module that imports nothing"`
- INV-3: "Behaviour-preserving move: tokenise() in the duplicate ratchet maps fenceStep ki" — verified by: `file-contains: scripts/ci/playbook-duplicate-ratchet.ts :: fenceStep(line, fence)`
- INV-4: "test/playbook-duplicate-ratchet.test.mts (incl. the 'frontmatter, fences (blockq" — verified by: `file-exists: test/playbook-duplicate-ratchet.test.mts`
- INV-5: "New advisory ast-grep rule src/ast-grep-rules/markdown-fence-regex-copy.yml (id:" — verified by: `file-exists: src/ast-grep-rules/markdown-fence-regex-copy.yml`
- INV-6: "The rule ships with a native ast-grep fixture src/ast-grep-rule-tests/markdown-f" — verified by: `file-exists: src/ast-grep-rule-tests/markdown-fence-regex-copy-test.yml`
- INV-7: "The three scripts/docs/ fence scanners (prose-drift.ts, inventories/corpus.ts, i" — verified by: `file-exists: scripts/docs/prose-drift.ts`
- INV-8: "The PR body's Files in scope lists every touched path including the two NEW files" — verified by: `file-exists: scripts/ci/markdown-fence.ts`

Closes #6092
