#!/usr/bin/env -S npx tsx
/**
 * record-dispatch-agent — write one dispatch-agent record (issue #6063, ADR-0048 Decision 4).
 *
 *   npx tsx scripts/autopilot/record-dispatch-agent.ts --agent <id> --dispatch <id> --class <c>
 *       --run <runId> [--anchor <ref>] [--target <id>]
 *
 * Called best-effort by stamp-slot.py after the Agent tool returns. Prints one JSON line.
 * Exit codes: 0 recorded/deduped, 1 attribution refused (the code is printed; the dispatch's
 * events land in overhead as 'unresolved'), 2 usage error or an agent id that does not normalise.
 */
import { parseArgs } from "node:util";
import { attributeDispatch } from "../../src/allocation/ledger.ts";
import { recordDispatchAgent } from "../../src/redis/dispatch-agents.ts";
import { closeRedisConnections } from "../../src/redis/connection.ts";
import { normalizeAgentId } from "../../src/schemas/otel.ts";
import { lookupTarget, resolveCurrentTarget } from "../../src/target-registry.ts";

async function main(argv: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        agent: { type: "string" },
        dispatch: { type: "string" },
        class: { type: "string" },
        run: { type: "string" },
        anchor: { type: "string" },
        target: { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`[record-dispatch-agent] usage error: ${(err as Error).message}`);
    return 2;
  }
  if (!values.agent || !values.dispatch || !values.class || values.run === undefined) {
    console.error("[record-dispatch-agent] usage: --agent <id> --dispatch <id> --class <c> --run <runId> [--anchor <ref>] [--target <id>]");
    return 2;
  }
  const norm = normalizeAgentId(values.agent);
  if (norm === null) {
    console.log(JSON.stringify({ ok: false, code: "invalid-agent-id" }));
    return 2;
  }
  const attr = attributeDispatch(
    { className: values.class, targetHint: values.target ?? null },
    { lookupTarget: (id) => lookupTarget(id), resolveCurrentTarget: () => resolveCurrentTarget() },
  );
  if (attr.ok === false) {
    console.log(JSON.stringify({ ok: false, code: attr.code }));
    return 1;
  }
  const outcome = await recordDispatchAgent({
    agentId: norm.agentId,
    dispatchId: values.dispatch,
    class: values.class,
    anchorRepo: attr.anchorRepo,
    targetId: attr.targetId,
    anchor: values.anchor ?? null,
    runId: values.run,
    stampedMs: Date.now(),
  });
  console.log(JSON.stringify({ ok: true, outcome, agentId: norm.agentId }));
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    closeRedisConnections();
    process.exitCode = code;
  })
  .catch((err) => {
    console.error("[record-dispatch-agent] failed:", err);
    closeRedisConnections();
    process.exitCode = 2;
  });
