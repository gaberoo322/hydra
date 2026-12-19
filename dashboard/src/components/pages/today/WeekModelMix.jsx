import { SkillModelCrossTab } from "./SkillModelCrossTab.jsx";

/**
 * "This week so far" per-model mix line (issue #691).
 *
 * Reads `byModel` (7d window) from `/api/usage` and renders the opus /
 * sonnet / haiku share of total tokens as a headline. The percentages are
 * derived in the view from `byModel[f].total / tokensLast7d.total` so the
 * tracker stays raw-counts-only.
 */
export function WeekModelMix({ usage }) {
  const byModel = usage?.byModel;
  const total = usage?.tokensLast7d?.total ?? 0;

  if (!byModel) return null;

  const pct = (family) => {
    if (total <= 0) return 0;
    return Math.round(((byModel[family]?.total ?? 0) / total) * 100);
  };

  const hasUnknown = (byModel.unknown?.total ?? 0) > 0;

  return (
    <div className="bg-zinc-800/50 rounded-lg border border-zinc-700 p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-sm uppercase tracking-wide text-zinc-400 mb-1">
            This week so far
          </h2>
          {total > 0 ? (
            <p className="text-lg font-semibold text-zinc-100">
              {pct("opus")}% opus
              <span className="text-zinc-500 mx-2">/</span>
              {pct("sonnet")}% sonnet
              <span className="text-zinc-500 mx-2">/</span>
              {pct("haiku")}% haiku
              {hasUnknown && (
                <>
                  <span className="text-zinc-500 mx-2">/</span>
                  {pct("unknown")}% unknown
                </>
              )}
            </p>
          ) : (
            <p className="text-lg font-semibold text-zinc-500">No tokens recorded yet</p>
          )}
        </div>
      </div>
      <SkillModelCrossTab
        bySkillByModel={usage?.bySkillByModel}
        bySkillWoW={usage?.bySkillWoW}
        byDispatchKind={usage?.byDispatchKind}
        attributedPercent={usage?.attributedPercent}
      />
    </div>
  );
}
