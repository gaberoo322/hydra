// Thin renderer for a resolved PR reference (issue #6076). The repo resolution
// lives in lib/github-links.ts; this only picks link vs plain text. A PR whose
// repo cannot be resolved (directory unknown, scope `both`) is plain text,
// never a link guessed at the Orchestrator repo.
//
// @param {{ pr: null | { number: number, url: string | null }, className?: string, testId?: string }} props
export default function PrLink({ pr, className, testId }) {
  if (!pr) return null;
  if (!pr.url) {
    return (
      <span className="text-zinc-400" data-testid={testId} title="repository unresolved">
        #{pr.number}
      </span>
    );
  }
  return (
    <a href={pr.url} className={className} target="_blank" rel="noreferrer" data-testid={testId}>
      #{pr.number}
    </a>
  );
}
