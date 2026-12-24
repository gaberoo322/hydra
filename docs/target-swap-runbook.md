# Changing what Hydra builds

The single-Target swap (edit env vars, reset Redis, restart) is retired. One Hydra instance now builds every `active` Target in `config/fleet/targets.yaml`, so changing Target is an edit to that registry and to the Usage Allocation, not a swap ([ADR-0048](./adr/0048-multi-target-fleet-with-operator-set-usage-allocation.md)). Each edit is a PR. A running service keeps the registry it read at start, so the edit takes effect when the merge deploys, because the deploy restarts the service. There is no restart to do by hand and no Redis reset.

## Start building a Target

Onboard it. ADR-0048 Decision 2 is the procedure, and it is done by hand for now: the onboarding tooling is planned in issue #6078. In short:

1. Commit the Target's `.hydra/manifest.json` and its `.hydra/direction/` docs in the Target's own repo.
2. Add its registry entry with `lifecycle: onboarding`. Hydra holds its host resources and dispatches nothing to it.
3. Give it a line in `config/fleet/allocation.yaml`. The lines sum to 100, so another line shrinks in the same PR.
4. When ADR-0048 Decision 2's readiness list holds (checkout, manifest, vision and outcomes, labelled board, CI with a required `test` check and its runner), set `lifecycle: active`.

After the registry change deploys, `scripts/setup-claude-hooks.sh` (the deploy runs it) rewrites the write fence's Target roots.

## Stop building a Target

- **At once, reversible:** set its pause flag ([`docs/reference.md`](./reference.md), "Target pause").
- **Longer:** give its allocation line 0%. It keeps its registry entry and is dispatched nothing.
- **For good:** with its line at 0% or removed, set `lifecycle: retired`.
