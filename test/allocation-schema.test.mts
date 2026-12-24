/**
 * Allocation schema, reader and consistency check (`src/schemas/allocation.ts`,
 * `src/allocation.ts`) for the operator-set `config/fleet/allocation.yaml`.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  AllocationSchema,
  ORCHESTRATOR_LINE,
  ORCHESTRATOR_MIN_SHARE,
  ALLOCATION_SHARE_MAX,
  ALLOCATION_SHARE_TOTAL,
} from "../src/schemas/allocation.ts";
import { ALLOCATION_FILE, checkAllocationConsistency, loadAllocation } from "../src/allocation.ts";
import { loadTargetRegistry } from "../src/target-registry.ts";
import { classifyChange } from "../src/tier-classifier.ts";
import { isVerifierCore } from "../src/untouchable.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function valid(over: Record<string, unknown> = {}) {
  return {
    concurrencyCap: 8,
    lines: [
      { line: ORCHESTRATOR_LINE, share: 25 },
      { line: "csb", share: ALLOCATION_SHARE_TOTAL - 25 },
    ],
    ...over,
  };
}

function messages(input: unknown): string {
  const r = AllocationSchema.safeParse(input);
  return r.success ? "" : r.error.issues.map((i) => i.message).join(" | ");
}

describe("AllocationSchema", () => {
  test("a well-formed allocation parses", () => {
    assert.equal(AllocationSchema.safeParse(valid()).success, true);
  });

  test("a missing orchestrator line fails", () => {
    const input = valid({ lines: [{ line: "csb", share: 100 }] });
    assert.match(messages(input), /'orchestrator' line is required/);
  });

  test("an orchestrator share below the minimum fails", () => {
    const input = valid({
      lines: [
        { line: ORCHESTRATOR_LINE, share: ORCHESTRATOR_MIN_SHARE - 1 },
        { line: "csb", share: ALLOCATION_SHARE_TOTAL - ORCHESTRATOR_MIN_SHARE + 1 },
      ],
    });
    assert.match(messages(input), /share must be at least/);
  });

  test("an orchestrator share of exactly the minimum passes", () => {
    const input = valid({
      lines: [
        { line: ORCHESTRATOR_LINE, share: ORCHESTRATOR_MIN_SHARE },
        { line: "csb", share: ALLOCATION_SHARE_TOTAL - ORCHESTRATOR_MIN_SHARE },
      ],
    });
    assert.equal(AllocationSchema.safeParse(input).success, true);
  });

  test("shares that do not sum to the total fail", () => {
    const input = valid({ lines: [{ line: ORCHESTRATOR_LINE, share: 25 }, { line: "csb", share: 50 }] });
    assert.match(messages(input), /must sum to/);
  });

  test("a non-integer share fails", () => {
    const input = valid({ lines: [{ line: ORCHESTRATOR_LINE, share: 25.5 }, { line: "csb", share: 74.5 }] });
    assert.match(messages(input), /integer/);
  });

  test("a share above the maximum fails", () => {
    const input = valid({ lines: [{ line: ORCHESTRATOR_LINE, share: ALLOCATION_SHARE_MAX + 1 }, { line: "csb", share: 0 }] });
    const r = AllocationSchema.safeParse(input);
    assert.equal(r.success, false);
    assert.ok(
      !r.success && r.error.issues.some((i) => i.code === "too_big" && i.path.join(".") === "lines.0.share"),
    );
    assert.ok(!r.success && !r.error.issues.some((i) => i.code === "too_small" && i.path.join(".") === "lines.0.share"));
  });

  test("a negative share fails", () => {
    const input = valid({ lines: [{ line: ORCHESTRATOR_LINE, share: 60 }, { line: "csb", share: 50 }, { line: "other", share: -10 }] });
    const r = AllocationSchema.safeParse(input);
    assert.equal(r.success, false);
    assert.ok(
      !r.success && r.error.issues.some((i) => i.code === "too_small" && i.path.join(".") === "lines.1.share"),
    );
    assert.ok(!r.success && !r.error.issues.some((i) => i.code === "too_big" && i.path.join(".") === "lines.1.share"));
  });

  test("a duplicate line name fails", () => {
    const input = valid({
      lines: [
        { line: ORCHESTRATOR_LINE, share: 25 },
        { line: "csb", share: 50 },
        { line: "csb", share: 25 },
      ],
    });
    assert.match(messages(input), /duplicate line 'csb'/);
  });

  test("an unknown top-level key fails", () => {
    assert.equal(AllocationSchema.safeParse(valid({ extra: 1 })).success, false);
  });

  test("an unknown key on a line item fails", () => {
    const input = valid({ lines: [{ line: ORCHESTRATOR_LINE, share: 25, note: "x" }, { line: "csb", share: 75 }] });
    assert.equal(AllocationSchema.safeParse(input).success, false);
  });

  test("a missing concurrencyCap fails", () => {
    const { concurrencyCap: _omit, ...rest } = valid();
    assert.equal(AllocationSchema.safeParse(rest).success, false);
  });

  test("a zero concurrencyCap fails", () => {
    assert.equal(AllocationSchema.safeParse(valid({ concurrencyCap: 0 })).success, false);
  });
});

describe("loadAllocation", () => {
  function tmpFile(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), "alloc-"));
    const file = join(dir, "allocation.yaml");
    writeFileSync(file, text);
    return file;
  }

  test("the default path resolves against the module, not the cwd", () => {
    const prev = process.cwd();
    process.chdir(tmpdir());
    try {
      assert.equal(loadAllocation().ok, true);
    } finally {
      process.chdir(prev);
    }
  });

  test("an unreadable path returns allocation-unreadable", () => {
    const r = loadAllocation(join(tmpdir(), "no-such-allocation-file.yaml"));
    assert.equal(r.ok === false && r.code, "allocation-unreadable");
  });

  test("malformed YAML returns allocation-unparseable", () => {
    const r = loadAllocation(tmpFile("concurrencyCap: 8\nbogus line\n"));
    assert.equal(r.ok === false && r.code, "allocation-unparseable");
  });

  test("a schema violation returns allocation-invalid", () => {
    const r = loadAllocation(tmpFile("concurrencyCap: 8\nlines:\n  - line: csb\n    share: 100\n"));
    assert.equal(r.ok === false && r.code, "allocation-invalid");
  });

  test("a valid file loads with its cap and lines", () => {
    const r = loadAllocation(tmpFile("concurrencyCap: 4\nlines:\n  - line: orchestrator\n    share: 100\n"));
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.allocation.concurrencyCap, 4);
      assert.equal(r.allocation.lines[0].line, ORCHESTRATOR_LINE);
    }
  });
});

describe("checkAllocationConsistency", () => {
  const allocation = (lines: Array<{ line: string; share: number }>) => ({ concurrencyCap: 8, lines });
  const codes = (r: ReturnType<typeof checkAllocationConsistency>) => (r.ok === false ? r.issues.map((i) => i.code) : []);

  test("a line naming no registry Target is unknown-target-line", () => {
    const r = checkAllocationConsistency(
      allocation([{ line: ORCHESTRATOR_LINE, share: 25 }, { line: "ghost", share: 75 }]),
      [{ id: "csb", lifecycle: "active" }],
    );
    assert.deepEqual(codes(r), ["unknown-target-line"]);
  });

  test("a retired Target holding a 0% line is retired-target-line", () => {
    const r = checkAllocationConsistency(
      allocation([{ line: ORCHESTRATOR_LINE, share: 100 }, { line: "csb", share: 0 }]),
      [{ id: "csb", lifecycle: "retired" }],
    );
    assert.deepEqual(codes(r), ["retired-target-line"]);
  });

  test("a retired Target holding a share above 0 is retired-target-share", () => {
    const r = checkAllocationConsistency(
      allocation([{ line: ORCHESTRATOR_LINE, share: 25 }, { line: "csb", share: 75 }]),
      [{ id: "csb", lifecycle: "retired" }],
    );
    assert.deepEqual(codes(r), ["retired-target-share"]);
  });

  test("a registry Target named like the orchestrator line is reserved-line-name", () => {
    const r = checkAllocationConsistency(allocation([{ line: ORCHESTRATOR_LINE, share: 100 }]), [
      { id: ORCHESTRATOR_LINE, lifecycle: "active" },
    ]);
    assert.deepEqual(codes(r), ["reserved-line-name"]);
  });

  test("an onboarding Target may hold a line", () => {
    const r = checkAllocationConsistency(
      allocation([{ line: ORCHESTRATOR_LINE, share: 25 }, { line: "csb", share: 75 }]),
      [{ id: "csb", lifecycle: "onboarding" }],
    );
    assert.deepEqual(r, { ok: true });
  });

  test("an active Target with no line is Mothballed and passes", () => {
    const r = checkAllocationConsistency(allocation([{ line: ORCHESTRATOR_LINE, share: 100 }]), [
      { id: "csb", lifecycle: "active" },
    ]);
    assert.deepEqual(r, { ok: true });
  });
});

describe("checked-in allocation", () => {
  test("the real allocation and registry files load and are consistent", () => {
    const allocation = loadAllocation(resolve(REPO_ROOT, ALLOCATION_FILE));
    assert.equal(allocation.ok, true, JSON.stringify(allocation));
    const registry = loadTargetRegistry(resolve(REPO_ROOT, "config/fleet/targets.yaml"));
    assert.equal(registry.ok, true, JSON.stringify(registry));
    if (allocation.ok && registry.ok) {
      assert.deepEqual(checkAllocationConsistency(allocation.allocation, registry.targets), { ok: true });
    }
  });

  test("the allocation file is Verifier Core and classifies as T4", () => {
    assert.equal(isVerifierCore(ALLOCATION_FILE), true);
    assert.equal(classifyChange([ALLOCATION_FILE]).tier, 4);
  });
});
