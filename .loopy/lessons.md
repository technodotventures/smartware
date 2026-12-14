# Lessons

What this loop has learned, newest first. Every stage reads this file before it starts.
Only the report stage adds to it, one short line per lesson, with the cycle it came from.

- (cycle 1) Check for a running sealed-evaluator task before starting another. A second start during cycle 1 added a test-split read that the report had to record.
- (cycle 1) On LME-dev the hand-tuned RRF ranker beats the learned ranker by about 1 point at 1,000 tokens (audit signal sig-1-1). Test it in both engines before proposing a change to the learned ranker.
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
