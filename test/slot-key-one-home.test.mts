/**
 * Slot-key one-home scan: taxonomy.py is the only file under scripts/autopilot/
 * that splits a slot key for its class part or tests a Target id by hand.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { listAutopilotPySources, scanSlotKeyOneHome } from "../scripts/ci/slot-key-one-home-scan.ts";

const planted = (text: string) => scanSlotKeyOneHome([{ file: "scripts/autopilot/planted.py", text }]);

describe("slot-key one-home scan", () => {
  test("the autopilot tree has no hand-rolled class-part split or Target-id test", () => {
    const findings = scanSlotKeyOneHome(listAutopilotPySources());
    assert.deepEqual(
      findings.map((f) => `${f.file}:${f.line} ${f.rule}`),
      [],
    );
  });

  test("a planted split_slot_key(...)[0] is flagged with its file and line, nested brackets included", () => {
    const hits = planted('x = 1\ncls = taxonomy.split_slot_key(a["slot"])[0]\n');
    assert.deepEqual(hits, [{ file: "scripts/autopilot/planted.py", line: 2, rule: "slot-class-split" }]);
  });

  test("a planted hand-rolled Target-id test is flagged with its file and line", () => {
    const hits = planted("a = 1\nb = 2\nif isinstance(target_id, str) and target_id:\n    pass\n");
    assert.deepEqual(hits, [{ file: "scripts/autopilot/planted.py", line: 3, rule: "target-id-test" }]);
  });

  test("the same idiom on an anchor and a tuple-unpack split are not flagged", () => {
    assert.deepEqual(planted("if isinstance(anchor, str) and anchor:\n    pass\n"), []);
    assert.deepEqual(planted("cls, tid = taxonomy.split_slot_key(key)\n"), []);
  });
});
