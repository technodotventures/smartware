#!/usr/bin/env python3
"""The loop's sealed score: evidence recall on the TEST split of LoCoMo and LME.

Runs once a cycle, at report time, on the default branch (SPEC.md section 8). Never in
prove or decide, and never shown to the prove agents. bench/run.py appends every
test-split run to results/TEST_RUNS.log, so the number of times the sealed set has been
read is on record; the report counts them toward the 10-scoring retirement rule.

This file is frozen. Only the approvers in loopy.yml can change it.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import recall  # noqa: E402

if __name__ == "__main__":
    sys.exit(recall.main(split="test"))
