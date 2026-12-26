# Lessons

What this loop has learned, newest first. Every stage reads this file before it starts.
Only the report stage adds to it, one short line per lesson, with the cycle it came from.

- (setup) Compare recall with this loop's baseline. Both runs use the same SIF encoder rebuilt by `bench/train_encoder.py`.

## Dead ends

Ideas already tried that did not hold up. Propose skips them unless it says what is different.
The report stage adds every reverted experiment and every proposal a human closed.

- (setup) Changing only the Python engine always fails the parity check. Every recall change goes in smartware/ and packages/core/src/ together.
- (setup) Editing the benchmark, a baseline, a test, or the test split's data is always reverted (frozen), and so is weakening a competitor.
