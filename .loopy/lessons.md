# Lessons

What this loop has learned, newest first. Every stage reads this file before it starts.
Only the report stage adds to it, one short line per lesson, with the cycle it came from.

- (cycle 1) The test split has been read 22 times per results/TEST_RUNS.log, past the 10-scoring rule. Retire it or pick a fresh reserve before relying on the sealed score again. Test: the sealed score is reported only as an aggregate.
- (cycle 1) On LME-dev at 1,000 tokens, hand-tuned RRF (85.3) beats the shipped learned ranker (84.3). Test: a change that closes this gap must keep LoCoMo-dev at or above 84.0.
- (cycle 1) recall@500 trails recall@1000 by about 8 points on LoCoMo-dev (75.7 vs 84.0). Test: a packing change must raise recall@500 by at least 0.1 without costing recall@1000 more than its 0.5 tolerance.
- (setup) Recall numbers come from an encoder rebuilt by bench/train_encoder.py, not the shipped results/cache/dense.pkl, so they differ slightly from results/RESULTS.md. Compare only against this loop's own baseline.

<!-- Example:
- (cycle 3) Query splitting helps temporal questions; it hurt single-hop recall by 0.2.
- (cycle 2) Index sharding broke determinism in the test suite. Don't retry without a seed fix.
-->

## Dead ends

Ideas already tried that did not hold up. Propose skips them unless it says what is different.
The report stage adds every reverted experiment and every proposal a human closed.

- (setup) Changing only the Python engine always fails the parity check. Every recall change goes in smartware/ and packages/core/src/ together.
- (setup) Editing the benchmark, a baseline, a test, or the test split's data is always reverted (frozen), and so is weakening a competitor.

<!-- Example:
- (cycle 2) Cache the tokenizer per worker. Reverted at regression: p95 latency 41 -> 47 ms (tolerance 2).
-->
