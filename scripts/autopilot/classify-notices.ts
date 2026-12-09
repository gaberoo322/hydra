#!/usr/bin/env -S npx tsx
/**
 * classify-notices.ts — stamp `notice_model_exhaustion` on the turn's
 * `completion` events (issue #5955).
 *
 * Usage: classify-notices.ts <events.json>
 *
 * `turn.sh` runs this before `decide.py`, which reads the boolean and holds no
 * notice wording of its own. Every `completion` event with a string `notice`
 * is stamped (bare list or `{"events": [...]}` wrapper). The file is replaced
 * atomically, and only when there is something to stamp. A non-zero exit
 * leaves it untouched; the caller proceeds without the stamp.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isModelExhaustionNotice } from "../../src/cost/token-math.ts";

function main(path: string | undefined): number {
  if (!path) {
    console.error("[classify-notices] usage: classify-notices.ts <events.json>");
    return 2;
  }
  const doc = JSON.parse(readFileSync(path, "utf-8"));
  const events: unknown = Array.isArray(doc) ? doc : doc?.events;
  if (!Array.isArray(events)) {
    console.error(`[classify-notices] no event list in ${path}`);
    return 1;
  }
  const nowMs = Date.now();
  let stamped = 0;
  for (const ev of events) {
    if (ev?.type !== "completion" || typeof ev.notice !== "string") continue;
    ev.notice_model_exhaustion = isModelExhaustionNotice(ev.notice, nowMs);
    stamped++;
  }
  if (stamped > 0) {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(doc));
    renameSync(tmp, path);
  }
  return 0;
}

try {
  process.exit(main(process.argv[2]));
} catch (err) {
  console.error(`[classify-notices] failed on ${process.argv[2]}: ${String(err).split("\n")[0]}`);
  process.exit(1);
}
