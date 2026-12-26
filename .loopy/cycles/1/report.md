# Cycle 1 report

overfit_flag: false (no experiments were kept or reverted this cycle, and there is no earlier sealed score to compare against)

## Summary

Cycle 1 produced no experiments. The listen stage left two audit signals from 2026-12-01 (sig-1-1, sig-1-2) and one research intake (sig-research-lexical-bm25-fts5-raw-events). The ledger is empty, so no proposal reached prove, and nothing shipped. Nothing changed on the metrics because nothing was merged.

## Scores on the default branch (main)

| Score | Value |
| --- | --- |
| Dev recall@1000 (primary, mean of LoCoMo-dev and LME-dev, x100) | 84.134 |
| LoCoMo-dev recall@1000 | 83.969 |
| LME-dev recall@1000 | 84.299 |
| Sealed test recall@1000 (mean, x100) | 80.405 |

The sealed figure is the aggregate only. It was scored once for this report, and its per-benchmark values are not published here.

There is no earlier cycle report and no earlier sealed score, so the overfit check cannot compare against a previous value. Dev did not rise this cycle, because no change was kept.

## Test split reads

`results/TEST_RUNS.log` has 24 lines. Three are not runs: the header line and two NOTE lines. The other 21 lines record 22 invocations, since one line holds two. This report's sealed run added the last line. The log does not record which split each run used, so 22 is the log's count, not a verified count of test-split reads. Either way it is past the 10-scoring retirement rule in `loopy.yml`. Retiring the test split, or choosing a fresh reserve, is due before the sealed score is relied on.

## Shipped

Nothing shipped in cycle 1.

## Tried and reverted

None. The ledger has no experiment records for this cycle.

## Not tried, carried to cycle 2

- **sig-1-1** (LME-dev at 1,000 tokens: hand-tuned RRF 85.3 vs learned ranker 84.3). A candidate for a proposal: test whether the learned ranker underweights a signal that matters in long haystacks. Any ranker-data change goes to a person under `human_signoff`.
- **sig-1-2** (recall@500 trails recall@1000 by about 8 points on LoCoMo-dev). A candidate for a proposal on packing at small budgets. It must pass all budget guards.
- **sig-research-lexical-bm25-fts5-raw-events** (research intake). Its testable part is a lexical channel fused into both engines, judged by dev recall@1000. Its headline figures are LLM-judged accuracy and cost, not recall, so they cannot be compared with this benchmark. The engine source has not been checked for an existing lexical channel, so that check comes first.

## Spend against the cap

- Experiments this cycle: 0. Ledger: empty.
- Token spend: not recorded by this stage. The loop's per-cycle cap is 2M tokens and $10, and the pool cap is $40 per month.
- Evaluator runs in this stage: one dev run and one sealed run, both local, with no model calls.

## Gaps in this report

- `schema/records/cycle-report.schema.json` and `schema/feed.schema.json` are not in the repository. `report.json` and the public feed were not written, so there is nothing to validate against.
- Spend is not measured by this stage, so the spend figures above are not verified.
