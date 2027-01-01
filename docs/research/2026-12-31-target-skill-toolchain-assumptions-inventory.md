# What the Target skills assume about a Target's toolchain

Ticket #6269, wayfinder map #6263. Read-only against `origin/master` at `e800f8c0d` (2026-12-31). Question: for a Target whose verify commands are not npm-based (a Python research repo with pytest and a type checker), which `_target` classes and `hydra-target-*` skills still work? For each assumption, is it in the manifest (**swappable**), in a declared Target capability (**optional**), or **hardcoded** in a playbook or script?

Paths are in the Hydra repo. The non-npm Target is hypothetical; nothing was run against one. Verdicts come from reading the code.

## The two seams that already exist

- **Target Manifest** (`.hydra/manifest.json`, ADR-0026, `src/schemas/target-manifest.ts`). Strict schema: `verify.{install,test,typecheck,build,lint?,appSubdir}` are free command strings, plus `riskCritical.{surface,mutationKillFloor}`. Nothing in the schema names npm or Node. `scripts/target/print-target-facts.ts --sh` exports them as `TARGET_VERIFY_*`. Every Target playbook reads them through one preamble. Onboarding (`scripts/target/onboard-target.ts:252`, `:267`) refuses to guess verify commands and writes a Lean manifest from flags.
- **Target capabilities** (`scripts/target/target-capabilities.ts`, `CAPABILITY_PROBES`). Ten optional probes, exported as `TARGET_CAP_*`, each absent-safe with a logged skip. Every probe that reads toolchain files reads `package.json` scripts or knip config files (`e2eSmoke`, `deadcodeCheck`, `deadcodeUpdate`, `wiringLedgerGenerator` via `scriptProbe`; `knipConfig` from `KNIP_CONFIG_FILES`). The docs probes (`agentInstructions`, `domainDocs`, `contextDoc`) and the `healthRoute` probe are not npm-specific, though `healthRoute` looks for Next.js `app/api/health` directories.

So the manifest covers build/verify, and capabilities cover "nice to have". Both seams are generic in shape. The leaks are in what surrounds them.

## Verdict per class

| Skill / class | Non-npm Target | Where it breaks |
|---|---|---|
| `hydra-target-build` (`dev_target`) | **Works with two edits** | Install-step and lockfile assumptions (T1, T2) |
| `hydra-target-qa` (`qa_target`) | **Works; UI rung skips** | Visual QA is gated on optional capabilities (T7) |
| `hydra-target-cleanup` | **Skips cleanly** | knip is JS-only; no capability means no scan (T6) |
| Risk-critical mutation check (build Step 6.6) | **Broken** | Mutators, skip patterns and test command are JS/vitest (T3) |
| `hydra-target-discover` | **Partly** | Route crawl is Next.js `page.tsx`; health probes are optional (T8) |
| `hydra-target-incident` | **Mostly** | Service and journald assumptions; one Node error grep (T9) |
| `hydra-target-experiment` | **Works if Target serves the route** | A Target-owned HTTP route, not a toolchain (T10) |
| `hydra-target-onboard` | **Works** | Manifest and CI workflow are command-driven (T11) |
| `hydra-target-sweep`, `hydra-target-research` | **Works** | No toolchain reference found |

## Findings

### Manifest-driven (swappable), no change needed

- **Verify ladder.** Build Step 1 and Step 6 run `eval "$TARGET_VERIFY_TEST"`, `_TYPECHECK`, `_BUILD`, and `_LINT` when declared (`docs/operator-playbooks/hydra-target-build.md:238-247`, `:569-596`). `pytest` and `mypy` fit. A Target with no build step still has to declare a non-empty `build` string (schema `min(1)`), for example a no-op command.
- **`appSubdir`.** Empty string is valid for a repo-root Target (schema comment, playbook `:245`).
- **Risk surface.** `riskCritical.surface` globs are path-based and language-neutral (`src/target/risk-critical.ts`). QA depth routing and the scope gate read it and nothing else (`scripts/target/target-qa-verdict.ts`, `target-design-concept.ts`).
- **CI scaffold.** `renderCiWorkflow` (`scripts/target/onboard-target.ts:411`) emits one job that runs the manifest's commands verbatim. It has no `setup-node` step and runs on `self-hosted`, so a Python Target's toolchain must already be on the runner.
- **Gate scripts run on Hydra's Node.** The mirrored gate (`scripts/sync-target-gate.sh`) executes under Hydra's own runtime, not the Target's, so the Target needs no Node at all for Hydra's gates.

### Hardcoded npm or JavaScript assumptions

**T1. Install flags are npm-only (build Step 6).** `eval "$TARGET_VERIFY_INSTALL --no-audit --no-fund"` (`hydra-target-build.md:592`) appends npm flags to whatever the manifest declares. `pip install -r requirements.txt --no-audit` fails on an unknown option. The manifest value is swappable; the appended suffix is not. This is the one place a manifest-declared command is mutated.

**T2. The install decision is npm-shaped (build Step 6).** `git diff … -- package.json package-lock.json` (`:583`) is the lockfile trigger, so a change to `pyproject.toml`, `uv.lock` or `requirements.txt` never triggers an install. `scripts/target/verify-install-decision.ts` checks for `node_modules` (including the symlink abort that guards the #4175 incident) and a module-resolution failure regex that names `Cannot find module`, `ERR_MODULE_NOT_FOUND` and Next.js (`:66`). For a Python Target neither trigger can fire (read from the code, not run), so the leaf would never ask for an install. A Python worktree with a fresh dependency would run tests against stale dependencies unless the Target's test command installs them itself. The leaf is a pure function with a CLI wrapper, so the fix is a manifest-declared lockfile list, not a playbook rewrite.

**T3. The mutation gate is TypeScript/vitest only (build Step 6.6).** Three separate assumptions:
- Per-mutant test command is `npx vitest related --run --passWithNoTests <files>` (`scripts/target/mutation-check.ts:230`). It ignores `verify.test`. An empty file list falls back to a literal `npm test` (`:229`), and `runMutationTests` defaults to `npm test` (`src/mutation.ts:411`).
- The four mutators are regexes over JS/TS syntax: `return true;`, `if (…) {`, `===` style comparisons, `return x;` with a semicolon (`src/mutation.ts:177-212`). Three of the four cannot match Python (semicolons, braces, `===`). Only the bare `<`/`>` swap could. Expect almost no mutants and a no-signal result (not run against a Python file; read from the regexes). The floor would then not be enforced while the risk surface still claims protection.
- Mutant validity uses `typescript.transpileModule` (`src/mutation.ts:223`, `:431`), and `SKIP_PATTERNS` lists `.test.[jt]sx?`, `.config.[jt]s` and `drizzle/` only (`:53-64`). A Python `test_*.py` is not skipped.
This is the largest gap. The CSB inventory (#6267) found CSB is all TypeScript, so the gate was never exercised against another language.

**T5. The test-count pitfall is npm-specific.** `hydra-target-build.md:238` and `hydra-target-incident.md:42-47` warn that a Target's bare `npm test` may be a count gate. This is advice, not code. It does not break a non-npm Target; the manifest's declared command is what runs.

**T6. Cleanup is knip-only and capability-gated.** `hydra-target-cleanup.md:30-38` skips with a printed reason when `TARGET_CAP_DEADCODE_CHECK`/`_UPDATE` or `TARGET_CAP_KNIP_CONFIG` is empty, so a Python Target gets a clean "skipped", not a failure. The detector itself is `npx knip --reporter json` and `scripts/ci/hydra-target-cleanup-emit.ts` parses the knip report shape (`scripts/ci/hydra-knip-source.ts`). `vulture` or `deadcode` would need a new report reader, and the probes look for `knip.json`-style files and npm script names. Optional today, with no Python equivalent.

**T7. QA's visual rung is capability-gated; its core is language-neutral.** Standards + Spec review reads the Target's own agent-instruction file and docs through `TARGET_CAP_*` (`hydra-target-qa.md:80-119`). Visual QA needs `TARGET_CAP_E2E_SMOKE` (an npm script run as `npm run "$TARGET_CAP_E2E_SMOKE"`, `:177`), a route-smoke spec at `e2e/route-smoke.spec.ts`, and a design-language ADR; when any is absent it prints `visual-qa: skipped` (`:124`, `:173`). A research repo has no UI, so this is the right outcome. The skip path exists, so QA works.

**T8. Discover assumes a web Target.** `hydra-target-discover.md` curls `$TARGET_WEB_URL/api/health`, checks `$TARGET_SERVICE` under `systemctl --user`, and runs `scripts/ci/target-route-crawl.ts`. The crawler discovers routes from Next.js app-router `page.tsx` files with a nav-registry fallback. The health route is a capability (`healthRoute`, optional and printed as skipped). The service and web URL come from the Target Registry, and a Target with no service leaves them empty. I did not check whether the crawler has a capability guard; with no `page.tsx` files it would find no routes. Expect a near-empty discover pass.

**T9. Incident assumes a long-running service.** `hydra-target-incident.md:68,130-168` reads `systemctl --user status "$TARGET_SERVICE"` and `journalctl -u`, and greps for `MODULE_NOT_FOUND|Cannot find|ERR_MODULE` (`:133`), which is a Node error vocabulary. Health routes are capability-gated. The post-merge watcher (`scripts/target/post-merge-health.ts`) probes `/api/health/full` and `/api/health` and degrades to an explicit "unreachable" line when the Target serves neither. A batch-job research Target would see no post-merge alarm, which means nothing breaks, but nothing is watched either.

**T10. Experiment needs a Target-owned HTTP route.** `hydra-target-experiment.md:11,24` reads `$TARGET_WEB_URL/api/experiment-loop/status`. The orchestrator holds no budget number (ADR-0013), so the route is the Target's contract. It is a Target Output in the sense of the map's cross-Target decision, not a toolchain. A Python Target must serve that route or the class has nothing to read. Whether that is acceptable belongs to the grilling ticket #6322.

**T11. Onboarding is command-driven.** The manifest step needs the operator to supply all four verify commands and refuses otherwise (`onboard-target.ts:293-295`). The CI step embeds them as shell. The readiness check (`scripts/target/readiness-check.ts`) validates the manifest with `loadManifest` and nothing npm-specific.

## Summary of where each assumption lives

| Assumption | Home |
|---|---|
| test / typecheck / build / lint / install commands | **Manifest** |
| app subdirectory, risk surface, kill floor | **Manifest** |
| e2e smoke, dead-code, knip, wiring ledger, docs, health route | **Capability** (npm script names and JS config files) |
| `--no-audit --no-fund` on install (T1) | **Hardcoded**, build playbook |
| lockfile names, `node_modules`, Next.js resolution error (T2) | **Hardcoded**, playbook + `verify-install-decision.ts` |
| vitest-scoped mutant command, JS mutators, TS validity check, skip patterns (T3) | **Hardcoded**, `src/mutation.ts` + `mutation-check.ts` |
| knip report format (T6) | **Hardcoded**, cleanup emit runner |
| Next.js `page.tsx` route discovery (T8) | **Hardcoded**, `target-route-crawl.ts` |
| Node error grep, `systemctl`/`journalctl` (T9) | **Hardcoded**, incident playbook |
| experiment loop-status route (T10) | **Target-owned HTTP contract** |

## What this means for the map

- A Python Target can be built, QA'd and onboarded today if its verify commands are declared in the manifest and its runner has Python. Three hardcoded points would bite in practice, in this order: the mutation gate silently proving nothing (T3), the install suffix (T1), and the stale-install miss (T2).
- T1 and T2 are small, local fixes that move the assumption into the manifest (an optional install-flags field and a lockfile list) or into a leaf the playbook already delegates to.
- T3 is a real design choice, not a patch: either declare a per-language mutation runner, make the gate manifest-driven (a `mutation` command block, optional), or state that the risk-critical mutation gate is TypeScript-only and a non-TS Target relies on its own tests plus QA depth routing. The risk floor would then be acknowledged off, as the Lean manifest already allows (`acknowledgedNoRiskSurface`).
- Cleanup, visual QA, discover and incident already degrade to an explicit skip. They are optional capabilities, not blockers.
- Ticket #6322 (may the equity research Target be Python) can use this table directly.
