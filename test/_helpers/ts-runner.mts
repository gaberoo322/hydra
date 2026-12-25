/**
 * The ONE argv a test spawns a TypeScript script with. `node --experimental-strip-types`
 * loads a script in ~0.2s where `npx tsx` costs ~0.95s, which dominates the serial
 * test pool. Python twin: scripts/autopilot/ts_runner.py; shell twin: scripts/lib/ts-run.sh.
 */
export const TS_RUNNER_BIN = "node";
export const TS_RUNNER_ARGS: readonly string[] = ["--experimental-strip-types", "--no-warnings"];
