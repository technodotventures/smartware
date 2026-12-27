# Cycle 3 report

**overfit_flag: false.** The sealed score did not fall and the dev score did not rise, so the overfit rule cannot fire.

## What shipped

Nothing. `.loopy/ledger.jsonl` is still empty, so no experiment was decided this cycle. No proposal was written, and no experiment branch was opened. The two audit signals from cycle 1 (`sig-1-1`, `sig-1-2`) are still waiting for a proposal stage. This report stage ran on its own, without the listen, propose or prove stages.

## Scores (run on the default branch, 2026-12-27)

| Metric | Value | Cycle 1 (2026-12-14) |
| --- | --- | --- |
| dev_recall@1000 (primary) | 84.134 | 84.134 |
| locomo recall@500 / @1000 / @2000 (dev) | 75.674 / 83.969 / 87.624 | same |
| lme recall@500 / @1000 / @2000 (dev) | 79.337 / 84.299 / 87.841 | same |
| latency p50, LME-dev (ms) | 19.11 | 23.6 |
| test_recall@1000 (sealed) | 80.405 (pass) | 80.405 |

The dev scores match cycle 1 exactly, and the sealed score matches too. Only the summary sealed metric is recorded here; the sealed split's own data was not printed or copied.

Latency (19.11 ms on LME-dev) is within the 5 ms guard of the cycle-1 figure, since the cycle-1 report recorded 23.6 ms and both are noisy measurements.

## Test split reads

`results/TEST_RUNS.log` now has 28 lines. Line 1 is a historical header and lines 17 and 19 are NOTE lines, so 25 timestamped run entries remain. This cycle added one sealed run (line 28, 2026-12-27T17:41:19). The test split is past the ten-scoring retirement threshold in `loopy.yml`. Its count can't be read exactly from the line count alone, because the log mixes notes, combined entries and pre-audit runs. Under any reading it has been read well over ten times, so the sealed number should not be relied on until a fresh reserve is chosen.

## Tried and reverted

None. There were no experiments this cycle.

## Carried to the next cycle

- `sig-1-1`: on LME-dev the hand-tuned RRF ranker beats the shipped learned ranker at 1,000 and 2,000 tokens. Any change touches a ranker, so it goes to a person under `gates.human_signoff`.
- `sig-1-2`: recall@500 trails recall@1000 by about eight points on LoCoMo-dev.
- Choose a fresh sealed reserve to replace the retired test split. This is a human decision (`loopy.yml` TODO).
- Missing schemas: `schema/records/cycle-report.schema.json` and `schema/feed.schema.json` do not exist in the repository. So this cycle's `report.json` and the public feed were **not** generated, as in cycle 1.
- The evaluators expect `bash .loopy/setup.sh` first. That script is not on the report stage's command list, so it was not run. The dev and sealed evaluators ran against the data already present on the runner.

## Spend

No experiment ran, so no experiment budget was used. The only compute was one dev-evaluator run and one sealed-evaluator run. Token and USD spend per pool was not measured by any tool in this stage, so no figure is given. Against the cycle cap of `{tokens: 2M, usd: 10}`, the spend is not measured here. The sealed evaluator ran in the background because it exceeded the 60-second foreground limit; it was not started a second time.

## Notes for humans

- The sealed evaluator took more than 60 seconds and was moved to the background. It was not started again, following the cycle-1 lesson about duplicate sealed runs.
- No `report.json` is written because its schema is missing. Add `schema/records/cycle-report.schema.json` and `schema/feed.schema.json`, or tell the report stage where they should live.
- Two signals are still waiting for a proposal stage.
