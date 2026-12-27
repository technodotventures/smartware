"""Blind QA v3 on official LongMemEval-S (results/qa3/PREREGISTRATION.md).

  python -m bench.qa3 sample                 # fix the 150 questions (seed 3) -> results/qa3/questions.json
  python -m bench.qa3 export SYSTEM          # one system's contexts -> results/qa3/ctx/SYSTEM.json ("oracle" = gold turns)
  python -m bench.qa3 batches                # shuffle all, hide systems -> batches/bNNN.json + _key.json
  python -m bench.qa3 judge                  # answers -> judge/jNN.json (+ judge2/ seeded 20% second pass)
  python -m bench.qa3 score                  # -> results/qa3_blind.json
"""
from __future__ import annotations

import os
import random
import sys
from collections import defaultdict

import numpy as np

from . import qa_round
from .files import read_json, write_json
from .qa_blind import load_verdicts

QA = qa_round._dir("qa3")
N = 150


def sample():
    tasks = qa_round._tasks("qa3")
    by = defaultdict(list)
    for qid, t in sorted(tasks.items()):
        by[t.queries[0].category].append(qid)
    rng = random.Random(qa_round.SEED)
    tot = sum(len(v) for v in by.values())
    out = []
    for c, v in sorted(by.items()):
        rng.shuffle(v)
        out += v[: max(1, round(N * len(v) / tot))]
    out = sorted(out[:N])
    write_json(os.path.join(QA, "questions.json"), out, indent=0)
    print(len(out), {c: sum(1 for q in out if q in v) for c, v in by.items()})


def export(system):
    qa_round.export("qa3", system)


def batches():
    qa_round.batches("qa3")


def judge(size=150):
    qa_round.judge("qa3", size)


def score(source="claude"):
    key = read_json(os.path.join(QA, "_key.json"))
    v = load_verdicts(QA, key, source)
    v2 = {} if source == "external" else load_verdicts(QA, judge_dir="judge2")
    if source == "claude" and (len(v2) != len(key) // 5 or not v2.keys() <= key.keys()):
        raise ValueError("expected second judge verdicts for the 20% sample")
    out = qa_round.paired_scores(key, v, "smartware")
    out["smartware_minus"] = out.pop("ref_minus")
    both = [u for u in v2 if u in v]
    a = np.array([v[u] for u in both])
    b = np.array([v2[u] for u in both])
    po = float((a == b).mean()) if len(both) else None
    pe = float(a.mean() * b.mean() + (1 - a.mean()) * (1 - b.mean())) if len(both) else None
    kappa = (po - pe) / (1 - pe) if len(both) and pe < 1 else None
    out["judge_agreement"] = {"n": len(both), "agreement": po, "kappa": kappa}
    out["tokens"] = {s: float(np.mean([k["tokens"] for k in key.values() if k["system"] == s]))
                     for s in out["accuracy"]}
    if source == "external":
        out["run"] = read_json(os.path.join(QA, "external", "run_info.json"))
    filename = "qa3_blind.json" if source == "claude" else "qa3_blind_external.json"
    write_json(os.path.join(qa_round.ROOT, "results", filename), out, indent=1)
    qa_round.print_scores(out["accuracy"], out["smartware_minus"], "Smartware")
    print("judge agreement", out["judge_agreement"])
    return out


if __name__ == "__main__":
    f = {"sample": sample, "export": export, "batches": batches, "judge": judge, "score": score}[sys.argv[1]]
    f(*sys.argv[2:])
