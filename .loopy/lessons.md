# Lessons

What this loop has learned, newest first. Every stage reads this file before it starts.
Only the report stage adds to it, one short line per lesson, with the cycle it came from.

- (cycle 1) The sealed test split has been logged 24 times in `results/TEST_RUNS.log`, past the 10-scoring retirement rule. Retire it and pick a fresh reserve before relying on `recall-sealed`.
- (cycle 1) Dev recall@1000 is 84.1 and sealed test recall@1000 is 80.4 on the same commit. Only compare a candidate's sealed number with this loop's own baseline, never with dev.
- (cycle 1) On LME-dev the learned ranker trails the hand-tuned RRF ranker at 1,000 tokens (84.3 vs 85.3, audit sig-1-1). A testable proposal: close that gap without losing LoCoMo-dev R@1000 (84.0), guards held.
- (setup) Compare recall with this loop's baseline. Both runs use the same SIF encoder rebuilt by `bench/train_encoder.py`.

## Dead ends

Ideas already tried that did not hold up. Propose skips them unless it says what is different.
The report stage adds every reverted experiment and every proposal a human closed.

- (setup) Changing only the Python engine always fails the parity check. Every recall change goes in smartware/ and packages/core/src/ together.
- (setup) Editing the benchmark, a baseline, a test, or the test split's data is always reverted (frozen), and so is weakening a competitor.
