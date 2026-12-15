---
status: superseded by ADR-0048
---

# One target per orchestrator instance; fleet later via systemd

> **Superseded by [ADR-0048](./0048-multi-target-fleet-with-operator-set-usage-allocation.md) (map #5965).** One orchestrator and one autopilot brain now serve many Targets, with the Target id as a dispatch parameter; a per-Target fleet was considered and rejected again, for the reasons in ADR-0048 Decision 1. Kept for history.

The orchestrator builds one **Target** at a time. To build another target, run a second orchestrator instance (eventually as a systemd unit per target). Multi-target inside one orchestrator — Redis namespacing per target, shared scheduler, per-target budgets — is rejected.

Today this commits us to de-hardcoding the ~20 `hydra-betting` references in `src/` so `HYDRA_PROJECT_WORKSPACE` is the real switch, plus the hardcoded `gaberoo322/hydra-betting` GitHub URL in `src/digest.ts`, `src/notify.ts`, and `src/proposals.ts`. The fleet model (multiple orchestrator services) is future work, not current scope.

## Considered options

Multi-target inside one orchestrator was considered and rejected: it forces invasive namespacing across Redis keys, schedulers, and budgets for capability we may never use, and systemd already gives cheap fleet semantics. Going from single-swappable to multi-instance is "add another unit file"; going to multi-tenant is a quarter of refactoring.
