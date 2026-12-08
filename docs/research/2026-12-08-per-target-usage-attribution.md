# Can usage be attributed to a Target per dispatch? (#5967)

Wayfinder map #5965. Code read at `5a30f0862`; host data measured 2026-12-08 over the trailing 7 days. Fact-gathering for the allocation-unit decision (#5969). It does not pick the unit.

## Answers

1. **Tokens per dispatch can be measured accurately from transcripts, but not from what Hydra records today.** The reap-time figure is the size of the dispatch's last message context, about 3% of what the dispatch consumed.
2. **Dispatch count and wall-clock are exact, but they are not proxies for usage.** The unit changes which side holds the majority.
3. **No Target tag exists.** It has to start on the plan action and travel in the dispatch sentinel, the slot, the two reap ledgers and the transcript fold.

## 1. What Hydra records today

| Source | What it holds | Per dispatch? | Fit for a share |
|---|---|---|---|
| Reap token surrogate (`hydra:metrics:tokens:*`, `src/cost/surrogate.ts`) | Day, skill and cycle counters | Cycle key only | No: final-context size |
| Dispatch cost join (`hydra:cost:dispatch-join:*`, `src/redis/cost.ts:247`) | issue, class, skill, tokens, 30d TTL | Yes | No: same figure, keyed by bare issue number |
| Dispatch outcome record (`src/redis/dispatch-outcomes.ts:67`) | tokens, `durationMs`, class, anchor | Only classes with a cycle record | Tokens no, duration yes |
| Transcript fold (`src/cost/transcript-fold.ts`) | Full deduped usage by file, model, skill | By file | Yes, with the nested-subagent fix below |
| OAuth meter (`src/cost/oauth-meter-shape.ts`) | Account-wide utilization percent | No | Quota truth, but no per-session dimension |
| OTel span ledger (`src/redis/otel-spans.ts`, #5177) | Per-agent request tokens, 7d TTL | Yes | No data: zero `hydra:otel:*` keys on this host |

### The reap figure is not consumption

The autopilot copies the harness notification's `total_tokens` into the completion event (`docs/operator-playbooks/hydra-autopilot.md`, "Events"), and reap posts it to both ledgers (`scripts/autopilot/reap.py:1153`, `:1270`). Joining 238 dispatches to their transcripts by dispatch id:

- 226 of 238 recorded values are within 5% of the **last assistant message's** input + output + cache tokens (median ratio 1.00).
- Recorded / transcript sum is 0.044 at the median and 0.032 in aggregate.

The `DispatchCostJoinRecord` docstring (`src/redis/cost.ts:217`) calls this "own-session usage". That does not match the data. The transcript recovery path (`reap.py:912`) only runs on a zero figure, and `tokensForSession` rejects ids that are not UUIDs (`src/cost/transcript-scan.ts`), which Agent-tool hashes are not.

### Transcripts are accurate, with three gaps

- **Inflation is fixed.** Summing every line over-counts by 1.91x on this window; the fold keeps one line per `message.id` (#5141, `dedupeByMessageId`).
- **Nested subagents lose their parent.** The fold attributes each file from its own first message (`transcript-scan.ts`, `sessionIdFromPath` is the file stem), and a nested subagent carries no sentinel. 139 of 598 dispatches spawned children, holding 33.8% of all dispatch tokens. They land outside the dispatching skill. The sidecar `agent-*.meta.json` has `toolUseId`, which links each child to its parent.
- **Tokens are not quota.** Quota Weights are uncalibrated on this host (`quotaWeightCalibrated: false` on `GET /api/usage`). The meter also carries model-scoped weekly limits (#5174), so one blended share can hide a single family's cap.

### Where the 7 days went

| Bucket | Raw tokens | List-price weighted |
|---|---|---|
| Dispatches, including nested children | 62.4% | 75.1% |
| Autopilot parent sessions | 21.7% | 7.6% |
| Subagents with no dispatch root | 7.6% | 10.5% |
| Other top-level sessions | 8.4% | 6.7% |

The parent loop is not chargeable to any Target. It belongs in the exempt-overhead list from #5970.

## 2. Unit comparison

The same 598 dispatches, split by today's only discriminator (skill prefix `hydra-target-` versus the rest):

| Unit | Orchestrator | Target |
|---|---|---|
| Dispatch count | 56.2% | 43.8% |
| Wall-clock (first to last transcript line) | 72.0% | 28.0% |
| Raw tokens, full transcript | 57.9% | 42.1% |
| List-price weighted tokens | 41.6% | 58.4% |
| Final-context tokens (what reap records) | 59.2% | 40.8% |

- **Count** is known before dispatch and needs no measurement. Dispatch size varies widely: median raw tokens run from 0.31M (`hydra-doctor`) to 4.4M (`hydra-retro`), and `hydra-target-build` alone spans about 0 to 7.5M from p10 to p90.
- **Wall-clock** is recorded (`durationMs` on 264 of 277 outcome records) but measures waiting too: median `hydra-dev` runs 33 minutes, `hydra-qa` 2 minutes, at similar token medians (2.3M and 2.0M).
- **Tokens** are only known after a dispatch ends. A share enforced on them is a rolling-window correction, and a pre-dispatch estimate would have to come from class history.

List-price weighting is a sensitivity check, not a quota measurement: no source here shows that the meter weights models like the price list.

## 3. The Target tag

No dispatch, slot or ledger row names a Target ([single-Target inventory](./2026-12-07-single-target-assumption-inventory.md)). Charging "by anchor repo" (#5970) cannot rely on the anchor alone: only 3 of 185 anchored cost-join rows in the window are `dev_target`, and the live `dev_target` slot carries no `anchor`.

The tag is one value per dispatch (a Target registry id, #5972, or `orchestrator`), chosen by `decide.py` and carried through:

| Stamp point | Change | Why it is needed |
|---|---|---|
| Plan action and `make_dispatch_sentinel` (`scripts/autopilot/decide.py:1553`) | Add `target=` | The only carrier that covers every dispatch, including signal classes, and that stays in the transcript. Sentinel fields are read independently, so an extra field is safe. |
| Slot (`scripts/autopilot/stamp-slot.py:106`) | `slot.target` | Reap reads the slot. Signal classes have no slot, so reap needs a task-id lookup for them. |
| Reap snapshot and posts (`reap.py:1675`, `:1270`) | Forward `target` | Both ledgers are written here. |
| `DispatchCostJoinBodySchema` (`src/schemas/usage.ts:34`), `DispatchCostJoinRecord`, `DispatchOutcomeRecord` | Add the field | The body schema is a non-strict `z.object`, so an undeclared field is silently dropped. |
| Cost-join key (`src/redis/cost.ts:247`) | Key by repo and issue | Issue numbers collide across repos. |
| `parseSentinel` (`src/cost/token-breakdown.ts:133`) and `FileAttribution` (`src/cost/transcript-fold.ts:138`) | Parse `target`, inherit it to nested children, add a by-Target cross-tab, bump `TRANSCRIPT_PARSE_VERSION` | This is the accurate token source. |

An "actual share" built on tokens therefore comes from the transcript fold, not from the reap ledgers, unless reap is changed to record the full transcript sum.

## Method and limits

- Transcripts: every `~/.claude/projects/**/*.jsonl` modified in the window (1,329 files), usage deduped by `message.id`. Whole files are counted, so totals run slightly above the tracker's line-timestamp window.
- Dispatch roots are subagent files with a `hydra-dispatch` sentinel; children are folded in through `meta.toolUseId`.
- Join: `hydra:autopilot:dispatch-outcomes:index` rows matched on dispatch id or agent hash. 322 dispatches had no outcome row, mostly classes that write no cycle record.
- List prices per MTok (input / output / cache read), cache write at 1.25x input: Fable 5.2 8 / 40 / 0.20, Opus 5.5 4 / 20 / 0.20, Sonnet 5.5 2 / 10 / 0.10, Haiku 5.5 0.10 / 0.50 / 0.01 (base tier; the Haiku cache-read rate is assumed at 0.1x input).
- One 7-day window on one host. Work on non-Anthropic providers (the GLM lane) is outside these figures; the tracker reported zero foreign tokens for the window.
