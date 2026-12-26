# Cycle 1 report

**overfit_flag: false.** There is no earlier report to compare against, so the rule (sealed score falls while dev rises) cannot fire this cycle.

## What shipped

Nothing. This cycle produced no proposals, no experiment branches and no ledger entries. `.loopy/ledger.jsonl` is empty, and `.loopy/proposals/` holds only its placeholder file. The listen stage's two audit signals (`sig-1-1`, `sig-1-2`) were not proposed on.

## Scores (run on the default branch, 2026-12-14)

| Metric | Value |
| --- | --- |
| dev_recall@1000 (primary, mean of LoCoMo-dev and LME-dev, x100) | 84.134 |
| locomo recall@500 / @1000 / @2000 (dev) | 75.674 / 83.969 / 87.624 |
| lme recall@500 / @1000 / @2000 (dev) | 79.337 / 84.299 / 87.841 |
| latency p50, LME-dev | 23.6 ms (the tool output reports 23.572) |
| test_recall@1000 (sealed) | 80.405 (pass) |

These numbers are from the current `smartware` engine on the current encoder. They are not comparable with `results/RESULTS.md` (see the setup lesson).

## Test split reads

`results/TEST_RUNS.log` has 25 lines. Line 1 is a historical header, so there are 24 run records. Two of those records are from this cycle:

- 02:59:40 (line 24): the sealed run I intended.
- 03:00:40 (line 25): a second sealed run I started by mistake while the first was still in the background. I stopped it, but the log shows it was recorded, so it counts as a read.

The test split has therefore been read 24 times in the log, and this cycle added two. `loopy.yml` already marks it for retirement under the 10-scoring rule. A fresh reserve should be chosen before the sealed number is relied on again.

## Tried and reverted

None. There were no experiments.

## Carried to cycle 2

- `sig-1-1`: on LME-dev the hand-tuned RRF ranker beats the shipped learned ranker at 1,000 and 2,000 tokens (audit figures: 85.3 vs 84.3 and 88.6 vs 87.8). The learned ranker is the likely cause. Any change here touches a ranker, so it goes to a person.
- `sig-1-2`: recall@500 trails recall@1000 by about 8 points on LoCoMo-dev. Packing is the likeliest lever at small budgets.
- Choose a fresh sealed reserve to replace the retired test split.
- The schema files that the report stage needs are not in the repository: `schema/records/cycle-report.schema.json` and `schema/feed.schema.json` do not exist. So `report.json` and the public feed were **not** generated this cycle.

## Spend

No experiment ran, so no experiment budget was used. The only compute was the two sealed-evaluator runs (one of them the accidental duplicate) and one dev-evaluator run. Token and USD spend per pool was not measured by any tool in this session, so no figure is given. The setup script (`.loopy/setup.sh`) was not run by this stage, because it is not on the report stage's command list.

## Notes for humans

- The duplicate sealed run is a process error on the report agent's side. It is recorded here, not hidden.
- Two signals are waiting for a proposal stage: `sig-1-1` and `sig-1-2`.
