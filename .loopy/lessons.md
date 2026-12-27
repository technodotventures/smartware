# Lessons

What this loop has learned, newest first. Every stage reads this file before it starts.
Only the report stage adds to it, one short line per lesson, with the cycle it came from.

- (cycle 3) The sealed evaluator takes longer than the 60-second foreground limit. Run it in the background and wait on its output file; do not start a second copy, which adds a logged read.
- (cycle 3) The report stage cannot write report.json or the public feed until `schema/records/cycle-report.schema.json` and `schema/feed.schema.json` exist. Add them, or the next cycle will repeat this gap.
- (cycle 3) With an empty ledger, dev recall@1000 stayed at 84.134 and sealed at 80.405, the same as cycle 1. Test one lever before the next cycle: packing for recall@500 (sig-1-2), since the ranker change (sig-1-1) needs a person.
- (cycle 1) LoCoMo-dev recall@500 trails recall@1000 by about eight points. Test packing changes for at least a 0.1 gain at 500 tokens with at most a 0.5 loss at 1,000 tokens.
- (cycle 1) Check for a running sealed evaluator before starting another. The second launch on December 14 also counts as a read.
- (cycle 1) The sealed split has passed the ten-scoring retirement threshold. Choose a fresh reserve before relying on the sealed score. The run log includes notes and combined entries, so its line count alone cannot measure reads.
- (cycle 1) Compare sealed recall@1000 with the loop’s sealed baseline. The same commit measured 84.134 on dev and 80.405 on the sealed split.
- (cycle 1) Test the LME-dev RRF lead over the learned ranker in both engines (85.3 versus 84.3 at 1,000 tokens, signal sig-1-1). Keep LoCoMo-dev recall@1000 at or above 84.0 and preserve the other guards.
- (setup) Compare recall with this loop's baseline. Both runs use the same SIF encoder rebuilt by `bench/train_encoder.py`.

## Dead ends

Ideas already tried that did not hold up. Propose skips them unless it says what is different.
The report stage adds every reverted experiment and every proposal a human closed.

- (setup) Changing only the Python engine always fails the parity check. Every recall change goes in smartware/ and packages/core/src/ together.
- (setup) Editing the benchmark, a baseline, a test, or the test split's data is always reverted (frozen), and so is weakening a competitor.
