# Cycle 1 report

**overfit_flag: false.** No earlier report exists to compare against, so the sealed-versus-dev check could not fire. Treat this as "not assessed", not "clean".

## Scores (default branch, commit a9fdd0e)

- Dev recall@1000 (primary, `recall.py`): **84.134**
  - LoCoMo-dev: R@500 75.674, R@1000 83.969, R@2000 87.624, MRR 62.641, p50 latency 13.64 ms
  - LME-dev: R@500 79.337, R@1000 84.299, R@2000 87.841, MRR 67.08, p50 latency 30.254 ms
- Sealed recall@1000 (`sealed.py`, test split): **80.405**
  - LoCoMo-test: R@500 74.215, R@1000 79.344, R@2000 85.4
  - LME-test: R@500 74.219, R@1000 81.466, R@2000 84.9
- The sealed run appended one line to `results/TEST_RUNS.log`.

The guard and parity evaluators were not run in this report. Only the primary and the sealed score were requested.

## What shipped

Nothing. The ledger is empty and no proposals or experiments exist for this cycle, so there is no experiment PR to link and no metric change to report.

## Tried and reverted

Nothing was tried. There are no reverted experiments and no closed proposals to add to the dead-ends list.

## Carried to cycle 2

Two audit signals from cycle 1 are open:

- **sig-1-1**: on LME-dev, the hand-tuned RRF ranker beat the shipped learned ranker at 1,000 and 2,000 tokens. Today's dev run matches that: LME R@1000 is 84.299 here. The learned ranker wins on LoCoMo.
- **sig-1-2**: most recall is lost at small budgets. LoCoMo-dev drops 8.3 points from R@1000 to R@500.

## Concerns for a human

- **Sealed split is past its retirement point.** `results/TEST_RUNS.log` now has 24 lines, and this run is one of them. Per the `loopy.yml` TODO, the 10-scoring rule means the test split should be retired before the sealed number is relied on. The log does not record which split each earlier run used, so the count of test-split reads is at most 24 and could be lower. A fresh reserve is needed.
- **The feed could not be regenerated.** `schema/feed.schema.json` and `schema/records/cycle-report.schema.json` are not in the repository, so no feed was written.
- **Spend is not measured.** This report was run by hand, outside the scheduled workflow. No per-pool spend was recorded.
- **Schedule.** `loopy.yml` starts cycle 1 on 2026-12-07. This report was produced on 2026-12-06 by a manual run.
