"""Blind QA pipeline helpers (the reading and judging is done by LLM agents following the briefs in bench/qa_briefs/).

  python -m bench.qa_blind batches   # results/qa/batch_*.json -> results/qa/batches/bNNN.json (15 items, no question twice per batch)
  python -m bench.qa_blind judge     # answers -> results/qa/judge/jNN.json (question, gold, answer; no system info)
  python -m bench.qa_blind score     # verdicts -> results/qa_blind.json (accuracy, paired bootstrap CIs, per category)

Items come from bench.qa_export (same test questions for every system, context packed at a fixed budget with the
primary packer). Readers see only {uid, question, asked_on, context}; judges see only {uid, question, gold, answer}.
The key in results/qa/_key.json stays hidden from readers and judges.
"""
from __future__ import annotations

import glob
import json
import os
import random
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

from .files import read_json, write_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
QA = os.path.join(ROOT, "results", "qa")


def batches(size: int = 15):
    items = []
    for f in sorted(glob.glob(os.path.join(QA, "batch_*.json"))):
        items += read_json(f)
    key = read_json(os.path.join(QA, "_key.json"))
    random.Random(11).shuffle(items)
    write_batches(QA, items, key, size)


def validate_items(items, key):
    if not items or len(items) != len(key) or {item["uid"] for item in items} != key.keys():
        raise ValueError("reader items must match the blind key exactly once")


def write_batches(directory, items, key, size):
    """Keep contexts for the same question in separate reader batches."""
    if size < 1:
        raise ValueError("batch size must be positive")
    validate_items(items, key)
    out, pending = [], items
    while pending:
        b, qs, rest = [], set(), []
        for it in pending:
            qid = key[it["uid"]]["qid"]
            if len(b) < size and qid not in qs:
                b.append(it)
                qs.add(qid)
            else:
                rest.append(it)
        out.append(b)
        pending = rest
    os.makedirs(os.path.join(directory, "batches"), exist_ok=True)
    for i, b in enumerate(out):
        write_json(os.path.join(directory, "batches", f"b{i:03d}.json"), b, indent=0)
    print(len(items), "items,", len(out), "batches")


def load_entries(directory, pattern, expected=None):
    """Refuse duplicate or stale answers and grades before pairing systems."""
    entries = {}
    for path in sorted(Path(directory).glob(pattern)):
        batch = read_json(path)
        if entries.keys() & batch.keys():
            raise ValueError(f"duplicate item IDs in {path}")
        entries.update(batch)
    if expected is not None and entries.keys() != expected.keys():
        raise ValueError(f"missing or unexpected item IDs in {directory}")
    return entries


def load_verdicts(directory, key=None, source="claude", judge_dir="judge"):
    directory = Path(directory)
    if source == "external":
        entries = {}
        with (directory / "external/verdicts.jsonl").open(encoding="utf-8") as verdicts:
            for row in map(json.loads, verdicts):
                uid = row["uid"]
                if uid in entries:
                    raise ValueError(f"duplicate verdict for {uid}")
                entries[uid] = row["verdict"]
    elif source == "claude":
        entries = load_entries(directory / judge_dir, "v*.json")
    else:
        raise ValueError("source must be claude or external")
    if key is not None and entries.keys() != key.keys():
        raise ValueError("missing or unexpected verdicts")
    scores = {}
    for uid, value in entries.items():
        verdict = str(value).strip().upper()
        if verdict not in {"CORRECT", "WRONG"}:
            raise ValueError(f"invalid verdict for {uid}")
        scores[uid] = float(verdict == "CORRECT")
    return scores


def judge(size: int = 150):
    key = read_json(os.path.join(QA, "_key.json"))
    ans = load_entries(Path(QA, "answers"), "a*.json", key)
    items = [{"uid": u, "question": k["question"], "gold": k["gold"], "answer": ans[u]} for u, k in key.items()]
    random.Random(7).shuffle(items)
    os.makedirs(os.path.join(QA, "judge"), exist_ok=True)
    for i in range(0, len(items), size):
        write_json(os.path.join(QA, "judge", f"j{i // size:02d}.json"), items[i:i + size], indent=0)
    print((len(items) + size - 1) // size, "judge batches")


def score():
    key = read_json(os.path.join(QA, "_key.json"))
    v = load_verdicts(QA, key)
    systems = sorted({k["system"] for k in key.values()})
    per_q = defaultdict(dict)
    acc, cat = defaultdict(list), defaultdict(list)
    for u, k in key.items():
        c = v[u]
        acc[(k["bench"], k["system"])].append(c)
        cat[(k["bench"], k["category"], k["system"])].append(c)
        per_q[(k["bench"], k["qid"])][k["system"]] = c
    out = {"systems": systems, "accuracy": {}, "smartware_minus": {}, "by_category": {}}
    for b in ("locomo", "lme"):
        out["accuracy"][b] = {s: {"acc": float(np.mean(acc[(b, s)])), "n": len(acc[(b, s)])} for s in systems}
        qs = [q for (bb, q) in per_q if bb == b]
        for s in systems:
            if s == "smartware":
                continue
            d = np.array([per_q[(b, q)]["smartware"] - per_q[(b, q)][s] for q in qs])
            rng = np.random.default_rng(0)
            bs = [d[rng.integers(0, len(d), len(d))].mean() for _ in range(5000)]
            out["smartware_minus"].setdefault(b, {})[s] = {"diff": float(d.mean()), "ci95": [float(np.percentile(bs, 2.5)),
                                                                                      float(np.percentile(bs, 97.5))]}
    for (b, c, s), xs in cat.items():
        out["by_category"].setdefault(f"{b}:{c}", {})[s] = {"acc": float(np.mean(xs)), "n": len(xs)}
    write_json(os.path.join(ROOT, "results", "qa_blind.json"), out, indent=1)
    for b in ("locomo", "lme"):
        print(b, {s: round(x["acc"] * 100, 1) for s, x in out["accuracy"][b].items()})


if __name__ == "__main__":
    {"batches": batches, "judge": judge, "score": score}[sys.argv[1]]()
