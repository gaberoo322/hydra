import { useApi } from "../../../hooks/useApi.js";
import { derivePageStatus } from "../../../hooks/usePageItems.js";
import LocalTimestamp from "../../LocalTimestamp.jsx";
import { allocationView, trustPayload, UNKNOWN_VALUE } from "../../../lib/allocation-view.ts";

/**
 * AllocationPanel: how usage is split between Hydra's own work and each Target,
 * against the operator's set shares (issue #6069, ADR-0048 Decision 6).
 *
 * Reads `/allocation` only. Every line's share and deficit is the server's;
 * lib/allocation-view.ts formats them.
 *
 * Trust seam: a failed first load, a malformed payload and an unmetered payload
 * all derive `unknown` through derivePageStatus. The unmetered one still has set
 * shares, lifecycle and pauses to show, so its table renders with the measured
 * columns greyed. The more-than-1-hour alert is raised by the server and shows
 * in AlertsPanel.
 */

/** Categorical slots in fixed order, by the line's place in the payload; lines past the last slot share the neutral. */
const LINE_COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const colorAt = (i) => LINE_COLORS[i] ?? "#71717a";

/** `missing` captions a bar that has nothing to draw. */
function ShareBar({ testId, label, rows, share, text, missing = null }) {
  return (
    <div className="flex items-center gap-3">
      <div className="w-12 shrink-0 text-xs text-zinc-400">{label}</div>
      <div data-testid={testId} className="flex h-4 min-w-0 flex-1 gap-0.5 overflow-hidden rounded bg-zinc-800">
        {missing === null &&
          rows.map((r, i) =>
            r[share] > 0 ? (
              <div
                key={r.line}
                style={{ width: `${r[share]}%`, backgroundColor: colorAt(i) }}
                title={`${r.line}: ${r[text]} ${label.toLowerCase()}`}
              />
            ) : null,
          )}
      </div>
      {missing !== null && <div className="shrink-0 text-xs text-zinc-500">{missing}</div>}
    </div>
  );
}

function PauseFlag({ paused }) {
  if (paused === true) {
    return (
      <span className="rounded border border-violet-400/50 bg-violet-500/15 px-1.5 py-0.5 text-[11px] font-bold text-violet-200">
        PAUSED
      </span>
    );
  }
  if (paused === null) return <span className="text-zinc-500">pause unknown</span>;
  return null;
}

const TH = "px-2 py-1.5 text-right font-normal";
const TH_LEFT = "py-1.5 text-left font-normal";
const TD = "whitespace-nowrap px-2 py-1.5 text-right tabular-nums";

function LinesTable({ view }) {
  const measured = view.metered ? "text-zinc-200" : "text-zinc-600";
  const { overhead } = view;
  return (
    <div className="overflow-x-auto">
      <table data-testid="allocation-table" className="w-full text-sm">
        <thead>
          <tr className="border-b border-zinc-700 text-xs text-zinc-500">
            <th className={`${TH_LEFT} pr-2`}>Line</th>
            <th className={TH}>Set</th>
            <th className={TH} title="Share of the usage charged to lines, overhead excluded">Actual 7d</th>
            <th className={TH} title="Usage at list price; nothing is billed per request">Cost 7d</th>
            <th className={TH} title="Deficit over expected usage while the line was active">Deficit</th>
            <th className={TH}>In flight</th>
            <th className={TH} title="Time held back only by the concurrency cap, median / 95th percentile">Slot wait p50 / p95</th>
            <th className={`${TH_LEFT} pl-2`}>State</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-800">
          {view.rows.map((r, i) => (
            <tr key={r.line} data-testid={`allocation-row-${r.line}`}>
              <th scope="row" className="whitespace-nowrap py-1.5 pr-2 text-left font-medium text-zinc-200">
                <span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: colorAt(i) }} aria-hidden />
                {r.line}
              </th>
              <td className={`${TD} text-zinc-200`}>{r.set}</td>
              <td className={`${TD} ${r.actual === UNKNOWN_VALUE ? "text-zinc-600" : "text-zinc-200"}`}>{r.actual}</td>
              <td className={`${TD} ${measured}`}>{r.cost}</td>
              <td className={`${TD} ${measured}`}>{r.deficit}</td>
              <td className={`${TD} ${r.inFlight === UNKNOWN_VALUE ? "text-zinc-600" : "text-zinc-200"}`}>{r.inFlight}</td>
              <td className={`${TD} ${r.slotWait === UNKNOWN_VALUE ? "text-zinc-600" : "text-zinc-200"}`}>{r.slotWait}</td>
              <td className="whitespace-nowrap py-1.5 pl-2 text-left text-zinc-400">
                {r.lifecycle} <PauseFlag paused={r.paused} />
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr data-testid="allocation-overhead" className="border-t border-zinc-700 text-zinc-400">
            <th scope="row" className="whitespace-nowrap py-1.5 pr-2 text-left font-medium">Overhead</th>
            <td className={TD} />
            <td className={`${TD} ${measured}`} title="Share of all usage, lines and overhead together">
              {overhead.share}
              {view.metered && <span className="text-zinc-500"> of total</span>}
            </td>
            <td className={`${TD} ${measured}`}>{overhead.cost}</td>
            <td colSpan={4} className="py-1.5 pl-2 text-left text-xs text-zinc-500">
              {overhead.byTarget.map((t) => `${t.target} ${t.cost}`).join(" · ")}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export default function AllocationPanel() {
  const { data, error, loading } = useApi("/allocation", { poll: 60_000 });
  const trust = trustPayload(data);
  const read = { error, loading, itemsLen: 1, freshnessMs: 10 * 60 * 1000 };
  const status = derivePageStatus({ ...read, data: trust });
  // An unmetered payload is unknown by design; whether the read itself is aged is a separate question.
  const stale = derivePageStatus({ ...read, data: trust && { generatedAt: trust.generatedAt } }) === "stale";
  const unknown = status === "loading" || status === "unknown";
  const view = allocationView(data);

  return (
    <section data-testid="allocation-panel" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm uppercase tracking-wide text-zinc-400">Allocation</h2>
        {trust && (
          <div className="text-xs text-zinc-500">
            {stale && <span className="text-amber-400">stale · </span>}
            as of <LocalTimestamp ts={trust.generatedAt} stale={stale} />
          </div>
        )}
      </div>

      {unknown && (
        <div>
          <div data-testid="allocation-status" className="text-2xl font-bold text-zinc-500">
            UNKNOWN
          </div>
          {view && !view.metered && (
            <p data-testid="allocation-unmetered" className="text-sm text-zinc-400">
              {view.unmeteredSince ? (
                <>
                  unmetered since <LocalTimestamp ts={view.unmeteredSince} />
                </>
              ) : (
                "unmetered, start time not recorded"
              )}
              : {view.reason}. Dispatch continues.
            </p>
          )}
        </div>
      )}

      {view && (
        <>
          {view.concurrencyCap !== null && (
            <div className="text-sm text-zinc-300" data-testid="allocation-cap">
              {view.inFlightTotal ?? UNKNOWN_VALUE} of {view.concurrencyCap} slots in use
            </div>
          )}
          {view.rows.length > 0 && (
            <>
              <div className="space-y-1.5">
                <ShareBar testId="allocation-bar-set" label="Set" rows={view.rows} share="setShare" text="set" />
                <ShareBar testId="allocation-bar-actual" label="Actual" rows={view.rows} share="actualShare" text="actual" missing={view.noActual} />
              </div>
              <LinesTable view={view} />
            </>
          )}
        </>
      )}
    </section>
  );
}
