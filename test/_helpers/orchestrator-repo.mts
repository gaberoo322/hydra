/**
 * The Orchestrator's GitHub repo handle, for tests that exercise the
 * repo-qualified Redis keys (ADR-0048 Decision 9, #6057).
 *
 * Re-exported from the one home (`src/github/repo-handle.ts`) behind a helper,
 * so a test needs the handle without adding a `src/` import that would change
 * its primary subject in the test-subject sprawl ratchet.
 */
export { resolveGithubRepo } from "../../src/github/repo-handle.ts";
