---
name: hydra-digest
description: Generate a daily or on-demand summary of Hydra system activity — merges, failures, test growth, cost, backlog flow, and priority progress.
when_to_use: "When the user says 'digest', 'summary', 'what happened', 'daily report', 'overnight report', or wants to understand recent system activity."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*)
arguments: [period]
---

# Hydra Digest

Concise summary of recent Hydra system activity. Aggregates cycle metrics, test growth, cost, backlog flow, and priority progress.

## Parameters

`$period`: `24h` (default), `12h`, `48h`, or `7d`.

## Process

### 1. Collect

```bash
cd ~/hydra && npx tsx scripts/ops-collect.ts --collectors cycles,cost-by-class,scheduler,board,alerts,today,target-git,kill-chain,reframe-saves --window-hours 24 --count 50 || echo "ops-collect unavailable"
git -C ~/hydra log --oneline --since="24 hours ago"
```

Set `--window-hours` and `--since` to `$period` (`7d` is 168 hours); raise `--count` for longer. The first command prints one JSON document with a result per collector; field meanings: `npx tsx scripts/ops-collect.ts --help`. `ops-collect unavailable` is a crash (its cause prints just before): report it under Operator Actions Needed.

- A result with `ok: false` has no data: print `n/a (<code>: <reason>)` for the rows it feeds and keep going. One missing collector never blanks the rest of the digest.
- `target.resolved: false` is worth a line under Operator Actions Needed; the Target collectors are then `skipped`.
- The collector reads committed Target files and never regenerates the wiring ledger.

### 2. Compute

Every number comes from a collector field; the only arithmetic left is cost per merge (`cycles.totalCostUsd` over `cycles.merged`, `n/a` when the cost is null or `merged` is 0).

| Section | Read |
|---------|------|
| Headline, Cycle Performance | `cycles`: `cycles`, `merged`, `mergeRatePct`, `failed`, `totalCostUsd`, `anchors` |
| Per-class cost | `cost-by-class`: `source`, `classes` |
| Test Suite | `cycles`: `testsFirst`, `testsLast`, `testsDelta` |
| What Was Built | `today.merges` (when `mergesUnavailable`, print `n/a (<mergesNote>)`; when `mergesTruncated`, the list is a floor), `target-git.commitSample` (a capped sample; `commits` is the true count), the `git log` lines |
| What Failed | `cycles`: `failed`, `abandoned`, the non-merged entries of `recent`, `repeatedTasks` |
| Backlog Flow | `board.byLabel` (`board.truncated` makes every count a floor) |
| Kill-chain | `reframe-saves`: `count`, `undateable`; `kill-chain`: `verdict`, `ledger`, `baseline` |
| Alerts & Issues | `alerts.active`, `today.issuesOpened`, `today.issuesClosed` (when null, quote `issuesClosedNote`) |
| Operator Actions Needed | `board.samples` for the blocked and ready-for-human lanes; `scheduler` when `running` is false or `consecutiveErrors` is above 0 |

`cycles.coverage.classesNotRecorded` lists classes that write no cycle record: their absence from the counts is not a zero. `recent` holds only the newest few cycles: report failures beyond it as a count. `repeatedTasks` is retry context (titles seen more than once, merged or not), not a failure list. Give a failure reason only when the output carries one.

### 3. Format

```
## Hydra Digest — <period> ending <date>

### Headline
<1-2 sentences: X merges, Y% rate, Z test growth, $W spent>

### Cycle Performance
| Metric | Value |
|--------|-------|
| Total cycles | N |
| Merged | N (X%) |
| Failed | N |
| Total cost | $X.XX |
| Cost per merge | $X.XX |

### Per-class cost (24h)
| Class | Tokens | Share |
|--------|--------|-------|
| dev-orch | N | X% |
| qa | N | X% |
| interactive | N | X% |
| research | N | X% |
| cleanup | N | X% |
<Render from `classes`, which arrives sorted by tokens. Include the `interactive`
row only when non-zero. With `source` reading `transcript-24h`, `Share` is a true
fraction of real burn across every session. If `source` reads `dispatch-surrogate`,
coverage is partial: do NOT rank classes on it.>

### Test Suite
| Metric | Value |
|--------|-------|
| Start of period | N tests |
| End of period | N tests |
| Net growth | +N |

### What Was Built (merged)
<bulleted list, recent first, max 15>

### What Failed
<bulleted list with reasons, max 5>

### Backlog Flow
| Lane | Count |
|------|-------|
| `needs-triage` | N |
| `ready-for-agent` | N |
| `in-progress` | N |
| `blocked` | N |
| `needs-qa` | N |

### Kill-chain
| Signal | Value |
|--------|-------|
| Reframe-saves (period) | N prevented build cycle(s) |
| Wire-or-retire ledger rows | N (oldest Xd past grace) |
| Deadcode baseline | unusedExports=N · unreachable=N · testOnly=N |
| Soft SLO (>30d wire-or-retire, no verdict) | clean / N breach(es) |
<Soft-SLO breaches (`kill-chain.verdict` reading `FLAG`) are surfaced-only — never
CI-blocking. Omit this section entirely when `kill-chain` is skipped.>

### Priority Progress
<Compare priorities.md tasks against merged work — which got closer to done?>

### Alerts & Issues
- Active alerts: N
- GitHub issues opened: N
- GitHub issues closed: N

### Operator Actions Needed
<accumulated items needing input — blocked, ready-for-human>
```

### 4. Output

Print the text digest to conversation only.

### 5. Publish the visual digest

When the `Artifact` and `ArtifactData` tools are available, also refresh three pages and send each link to the operator's phone; without them, skip this and the text digest stands alone. Each page has its own script, which shapes its data file and holds its address and dataset id: `scripts/digest-artifact.ts` for the digest page, `scripts/builder-health-artifact.ts` for the builder-health page and `scripts/usage-quota-artifact.ts` for the usage-against-quota page. Run the steps below for the digest page, then again for each other page; skip a page when its build reports the config missing (not published yet); any other failure on one page goes under Operator Actions Needed and never stops the other pages' refresh.

```bash
cd ~/hydra && npx tsx scripts/digest-artifact.ts build --window-hours 24
```

Pass the same `--window-hours` as the Collect step. It runs the collectors again, writes the page's data file to a fresh temp directory, and prints the page's address, its dataset id and the data file as JSON. A non-zero exit leaves the page as it was: add the error under Operator Actions Needed and stop that page's refresh.

The builder-health page builds with this call instead. It reads the builder-health and class-stats routes and prints the same fields plus a one-line `summary`.

```bash
cd ~/hydra && npx tsx scripts/builder-health-artifact.ts build
```

The usage page builds with this call instead. It reads the cost, cost-by-class, burn and quota routes and prints the same fields plus a one-line `summary`. A non-zero exit means the page's config is missing (not published yet: skip this page) or every read failed (report it under Operator Actions Needed); it writes no data file either way.

```bash
cd ~/hydra && npx tsx scripts/usage-quota-artifact.ts build
```

1. Upload the data file: `Artifact` publish with the printed address as `url`, the printed data file as `file_path`, and `asset: true`. The result names the upload's `/_blob/` address.
2. Print the dataset fields that point the page at that upload (for the builder-health and usage pages, use their scripts in place of the digest's). A non-zero exit means the address is not an upload address: copy it again from the upload result.

   ```bash
   cd ~/hydra && npx tsx scripts/digest-artifact.ts patch --blob-url "<the /_blob/ address the upload returned>"
   ```

3. `ArtifactData` get the printed dataset id from the `datasets` collection, then `update` it with the printed fields as `data` and the version you read as `if_version`.
4. The document you read named the previous upload's `/_blob/` address: remove that upload with `Artifact` delete, the page's address as `url` and the id after `/_blob/` as `path`.
5. Send the page's link to the operator's phone: the Headline as the summary for the digest page, the printed `summary` for the builder-health and usage pages (again with their own scripts). It prints the channel's result; a delivery problem shows there and never exits non-zero.

   ```bash
   cd ~/hydra && npx tsx scripts/digest-artifact.ts notify --summary "<the Headline sentence>"
   ```

6. Put the digest page's address on the digest's first line, so the operator can open the charts.

## Variants
- `/hydra-digest` — default 24h
- `/hydra-digest 12h` — mid-day check
- `/hydra-digest 7d` — weekly summary, more aggregated, includes trend lines
