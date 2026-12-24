/**
 * scripts/autopilot/admission.py — the ONE dispatch-admission verdict (#5478).
 * Table test at the module's interface: each gate alone, then gate order for
 * pairs of simultaneously failing gates.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const DIR = resolve(import.meta.dirname, "../scripts/autopilot");

interface Case {
  cls?: string;
  dispatch_blocked?: boolean;
  shed?: string[];
  slots?: Record<string, unknown>;
  freed?: string[];
  scope?: string;
  burned?: string[];
  paused?: boolean;
  mothballed?: boolean;
  capped?: boolean;
}

const ROWS = [
  { name: "dev_orch", scope: "orch" },
  { name: "dev_target", scope: "target" },
  { name: "health", scope: "both" },
];

function admit(c: Case): string | null {
  return admitFull(c).gate;
}

function admitFull(c: Case): { gate: string | null; order: string[] } {
  const payload = JSON.stringify({ rows: ROWS, ...c });
  const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify(DIR)})
import admission
c = json.loads(sys.stdin.read())
v = admission.admit(
    c.get("cls", "dev_orch"),
    dispatch_blocked=c.get("dispatch_blocked", False),
    shed_classes=set(c.get("shed", [])),
    slots=c.get("slots", {}),
    freed_slots=set(c.get("freed", [])),
    scope=c.get("scope", "all"),
    burned_classes=set(c.get("burned", [])),
    rows=c["rows"],
    target_paused=c.get("paused", False),
    line_mothballed=c.get("mothballed", False),
    concurrency_capped=c.get("capped", False),
)
print(json.dumps({'gate': v.gate, 'order': admission.GATE_ORDER}))
`;
  const r = spawnSync("python3", ["-I", "-c", code], { input: payload, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

const FAIL: Record<string, Case> = {
  usage_dispatch_blocked: { dispatch_blocked: true },
  usage_shed: { shed: ["dev_orch"] },
  target_paused: { paused: true },
  line_mothballed: { mothballed: true },
  slot_busy: { slots: { dev_orch: "agent-1" } },
  scope_excluded: { scope: "target-only" },
  burned: { burned: ["dev_orch"] },
  concurrency_cap: { capped: true },
};
const ORDER = Object.keys(FAIL);

describe("admission.admit", () => {
  test("admits a class with no failing gate", () => {
    assert.equal(admit({}), null);
  });

  for (const [gate, c] of Object.entries(FAIL)) {
    test(`gate alone: ${gate}`, () => {
      assert.equal(admit(c), gate);
    });
  }

  test("slot gate: a free slot, an absent slot and a freed slot all pass", () => {
    assert.equal(admit({ slots: { dev_orch: null } }), null);
    assert.equal(admit({ slots: { other: "x" } }), null);
    assert.equal(admit({ slots: { dev_orch: "a" }, freed: ["dev_orch"] }), null);
  });

  test("the declared gate order is exactly the gates this table covers", () => {
    assert.deepEqual(admitFull({}).order, ORDER);
  });

  test("gate order: first failing gate wins for every pair", () => {
    for (let i = 0; i < ORDER.length; i++) {
      for (let j = i + 1; j < ORDER.length; j++) {
        const merged = { ...FAIL[ORDER[i]!], ...FAIL[ORDER[j]!] };
        assert.equal(admit(merged), ORDER[i], `${ORDER[i]} before ${ORDER[j]}`);
      }
    }
  });
});
