/**
 * Schemas for the OTLP/http-json logs ingest boundary (issue #6058, epic #6055).
 *
 * `POST /api/otel/v1/logs` receives Claude Code's `api_request` log events
 * (ADR-0048 Decision 4). This module owns the parse (ADR-0011 Schemas seam) AND
 * the pure record extraction, so the route and the Redis accessor stay thin.
 *
 * Strict where we read (the KeyValue/AnyValue attribute shape), loose
 * elsewhere (resource/scope/record envelope fields evolve with the OTel SDK and
 * must not 400 on a version bump).
 *
 * Extraction is an ALLOW-LIST: the stored row is built from a fixed set of
 * record attributes only. No resource attribute and no other record attribute is
 * ever read, so identity fields (`user.email`, `user.id`, `user.account_uuid`,
 * `user.account_id`, `organization.id`, `session.id`) cannot reach Redis.
 */
import { z } from "zod";
import { isAgentIdShaped, parseLabelledAgentIdHex } from "../transcript-store.ts";

/** OTLP AnyValue — only the scalar arms we read are typed; the rest pass as unknown. */
const AnyValueSchema = z
  .object({
    stringValue: z.string().optional(),
    // OTLP/JSON encodes int64 as a decimal string; some SDKs emit a number.
    intValue: z.union([z.string(), z.number()]).optional(),
    doubleValue: z.number().optional(),
    boolValue: z.boolean().optional(),
    bytesValue: z.string().optional(),
    arrayValue: z.unknown().optional(),
    kvlistValue: z.unknown().optional(),
  })
  .strict();

const KeyValueSchema = z
  .object({
    key: z.string(),
    value: AnyValueSchema,
  })
  .strict();

const LogRecordSchema = z
  .object({
    // OTLP/JSON encodes fixed64 as a decimal string; some SDKs emit a number.
    timeUnixNano: z.union([z.string(), z.number()]).optional(),
    observedTimeUnixNano: z.union([z.string(), z.number()]).optional(),
    body: AnyValueSchema.optional(),
    attributes: z.array(KeyValueSchema).optional(),
  })
  .passthrough();

const ScopeLogsSchema = z.object({ logRecords: z.array(LogRecordSchema).optional() }).passthrough();

const ResourceLogsSchema = z
  .object({ scopeLogs: z.array(ScopeLogsSchema).optional() })
  .passthrough();

/** Body accepted by `POST /api/otel/v1/logs` (OTLP ExportLogsServiceRequest, JSON). */
export const OtlpLogsExportBodySchema = z
  .object({ resourceLogs: z.array(ResourceLogsSchema).optional() })
  .passthrough();

export type OtlpLogsExportBody = z.infer<typeof OtlpLogsExportBodySchema>;

/** Retention window of the usage store (ADR-0048 Decision 5). */
export const OTEL_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REQUEST_ID_LENGTH = 128;

export interface NormalizedAgentId {
  /** Base agent id (bare hex). */
  agentId: string;
  /** True when the input was a labelled variant (e.g. `acompact-<hex>`) folded into its base. */
  labelled: boolean;
}

/**
 * Normalise an OTel `agent_id`. Bare hex passes through; a labelled variant
 * (`acompact-3f2c1b4d5e6f7a80`) folds into its base `a<hex>` and is flagged;
 * anything else returns null. Pure.
 */
export function normalizeAgentId(raw: string): NormalizedAgentId | null {
  const v = raw.trim();
  if (isAgentIdShaped(v)) return { agentId: v, labelled: false };
  const hex = parseLabelledAgentIdHex(v);
  if (hex !== null) return { agentId: `a${hex}`, labelled: true };
  return null;
}

/** One `api_request` log record reduced to the allow-listed stored row. */
export interface ApiRequestRow {
  requestId: string;
  /** Event time (epoch ms) — decides the per-day key and the retention. */
  tsMs: number;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  costUsdMicros: number;
  agentId: string | null;
  parentAgentId: string | null;
}

export interface ExtractedLogs {
  rows: ApiRequestRow[];
  /** Records that are not a recordable api_request (other events, no request id, bad time). */
  ignored: number;
}

type Attr = z.infer<typeof KeyValueSchema>;
type AnyValue = z.infer<typeof AnyValueSchema>;

function findAttr(attrs: readonly Attr[], key: string): AnyValue | null {
  const a = attrs.find((x) => x.key === key);
  return a ? a.value : null;
}

function attrString(attrs: readonly Attr[], key: string): string | null {
  const v = findAttr(attrs, key);
  return v && typeof v.stringValue === "string" ? v.stringValue : null;
}

function rawNumber(v: AnyValue | null): number | null {
  if (!v) return null;
  const raw = v.intValue ?? v.doubleValue ?? v.stringValue;
  if (raw === undefined) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Non-negative safe-integer token count; anything else is 0. */
function attrCount(attrs: readonly Attr[], key: string): number {
  const n = rawNumber(findAttr(attrs, key));
  if (n === null) return 0;
  const f = Math.floor(n);
  return f > 0 && Number.isSafeInteger(f) ? f : 0;
}

/** `cost_usd_micros` when present, else round(`cost_usd` * 1e6), else 0. */
function attrCostMicros(attrs: readonly Attr[]): number {
  const micros = rawNumber(findAttr(attrs, "cost_usd_micros"));
  let n = 0;
  if (micros !== null) {
    n = micros;
  } else {
    const usd = rawNumber(findAttr(attrs, "cost_usd"));
    if (usd !== null) n = usd * 1e6;
  }
  const r = Math.round(n);
  return r > 0 && Number.isSafeInteger(r) ? r : 0;
}

function nanoToMs(raw: string | number | undefined): number | null {
  if (raw === undefined) return null;
  try {
    const nanos = BigInt(typeof raw === "number" ? Math.trunc(raw) : raw.trim());
    if (nanos <= 0n) return null;
    return Number(nanos / 1_000_000n);
  } catch {
    // intentional: an unparseable timestamp is an ignored record, counted in `ignored`
    return null;
  }
}

function isApiRequest(attrs: readonly Attr[], body: AnyValue | undefined): boolean {
  const name = attrString(attrs, "event.name");
  if (name === "api_request" || name === "claude_code.api_request") return true;
  return body?.stringValue === "claude_code.api_request";
}

function agentIdOrNull(raw: string | null): string | null {
  if (raw === null) return null;
  const norm = normalizeAgentId(raw);
  return norm ? norm.agentId : null;
}

/**
 * Walk a parsed export body and reduce it to recordable rows. Pure.
 * Records whose event time falls outside `[now - 30d, now + 1d]` are ignored,
 * so a client cannot write a row that outlives the retention window.
 */
export function extractApiRequests(body: OtlpLogsExportBody, nowMs: number): ExtractedLogs {
  const rows: ApiRequestRow[] = [];
  let ignored = 0;
  const lo = nowMs - OTEL_RETENTION_DAYS * DAY_MS;
  const hi = nowMs + DAY_MS;
  for (const rl of body.resourceLogs ?? []) {
    for (const sl of rl.scopeLogs ?? []) {
      for (const rec of sl.logRecords ?? []) {
        const attrs = rec.attributes ?? [];
        if (!isApiRequest(attrs, rec.body)) {
          ignored++;
          continue;
        }
        const requestId = attrString(attrs, "request_id");
        const tsMs = nanoToMs(rec.timeUnixNano) ?? nanoToMs(rec.observedTimeUnixNano);
        if (
          requestId === null ||
          requestId === "" ||
          requestId.length > MAX_REQUEST_ID_LENGTH ||
          tsMs === null ||
          tsMs < lo ||
          tsMs > hi
        ) {
          ignored++;
          continue;
        }
        rows.push({
          requestId,
          tsMs,
          model: attrString(attrs, "model"),
          input: attrCount(attrs, "input_tokens"),
          output: attrCount(attrs, "output_tokens"),
          cacheRead: attrCount(attrs, "cache_read_tokens"),
          cacheCreation: attrCount(attrs, "cache_creation_tokens"),
          costUsdMicros: attrCostMicros(attrs),
          agentId: agentIdOrNull(attrString(attrs, "agent_id")),
          parentAgentId: agentIdOrNull(attrString(attrs, "parent_agent_id")),
        });
      }
    }
  }
  return { rows, ignored };
}
