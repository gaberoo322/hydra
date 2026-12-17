/**
 * allocation — reader and consistency check for `config/fleet/allocation.yaml`,
 * the operator-set usage shares.
 *
 * Every function is synchronous and NEVER throws: a missing file, bad YAML, a
 * schema failure and an inconsistent registry all come back as result objects,
 * and callers discriminate on `code`, never on message text.
 *
 * Import rule: only `node:`, `src/config-yaml.ts`, `src/schemas/allocation.ts`
 * and types from `src/target-registry.ts`. No logger, Redis or target-config.
 * No memoization and no env override.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseConfigYaml } from "./config-yaml.ts";
import { AllocationSchema, ORCHESTRATOR_LINE, type Allocation } from "./schemas/allocation.ts";
import type { TargetLifecycle } from "./target-registry.ts";

/** Repo-relative home of the allocation file. */
export const ALLOCATION_FILE = "config/fleet/allocation.yaml";

export type AllocationLoadFailureCode = "allocation-unreadable" | "allocation-unparseable" | "allocation-invalid";

export type LoadAllocationResult =
  | { ok: true; allocation: Allocation }
  | { ok: false; code: AllocationLoadFailureCode; errors: string[] };

/** The checked-in file, resolved relative to this module (not cwd). */
function defaultAllocationPath(): string {
  return fileURLToPath(new URL("../" + ALLOCATION_FILE, import.meta.url));
}

/** Load and validate the allocation file. Never throws. */
export function loadAllocation(path: string = defaultAllocationPath()): LoadAllocationResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err: any) {
    /* intentional: folded into the result's `errors` for the caller to report */
    return { ok: false, code: "allocation-unreadable", errors: [`cannot read ${path}: ${err?.message ?? err}`] };
  }
  const parsed = parseConfigYaml(raw, { topKey: "lines", scalarKeys: ["concurrencyCap"] });
  if (!parsed.ok) return { ok: false, code: "allocation-unparseable", errors: parsed.errors };
  const checked = AllocationSchema.safeParse({
    concurrencyCap: parsed.value.scalars?.concurrencyCap,
    lines: parsed.value.entries,
  });
  if (!checked.success) {
    return {
      ok: false,
      code: "allocation-invalid",
      errors: checked.error.issues.map((i) => `${i.path.join(".") || "allocation"}: ${i.message}`),
    };
  }
  return { ok: true, allocation: checked.data };
}

export type AllocationConsistencyCode =
  | "unknown-target-line"
  | "retired-target-line"
  | "retired-target-share"
  | "reserved-line-name";

export interface AllocationConsistencyIssue {
  code: AllocationConsistencyCode;
  line: string;
  message: string;
}

export type AllocationConsistencyResult = { ok: true } | { ok: false; issues: AllocationConsistencyIssue[] };

/**
 * Check the allocation against the Target Registry entries. An `onboarding`
 * Target may hold a line; an `active` Target with no line is Mothballed (0%); a
 * `retired` Target may hold none. Never throws.
 */
export function checkAllocationConsistency(
  allocation: Allocation,
  targets: ReadonlyArray<{ id: string; lifecycle: TargetLifecycle }>,
): AllocationConsistencyResult {
  const issues: AllocationConsistencyIssue[] = [];
  for (const target of targets) {
    if (target.id === ORCHESTRATOR_LINE) {
      issues.push({
        code: "reserved-line-name",
        line: target.id,
        message: `registry Target id '${target.id}' collides with the reserved '${ORCHESTRATOR_LINE}' line`,
      });
    }
  }
  for (const entry of allocation.lines) {
    if (entry.line === ORCHESTRATOR_LINE) continue;
    const target = targets.find((t) => t.id === entry.line);
    if (target === undefined) {
      issues.push({ code: "unknown-target-line", line: entry.line, message: `line '${entry.line}' names no registry Target` });
    } else if (target.lifecycle === "retired") {
      issues.push(
        entry.share > 0
          ? { code: "retired-target-share", line: entry.line, message: `retired Target '${entry.line}' holds a ${entry.share}% share` }
          : { code: "retired-target-line", line: entry.line, message: `retired Target '${entry.line}' still has a line` },
      );
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
