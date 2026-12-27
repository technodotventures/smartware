"""Generic blind QA round (same blinding, briefs and statistics as bench/qa3.py), for dev rounds and confirmations.

  python -m bench.qa_round ROUND export NAME     # NAME from VARIANTS (or any registry name, or "oracle")
  python -m bench.qa_round ROUND batches | judge | score [claude|external] | external_inputs
ROUND is a folder under results/ holding questions.json (list of qids) and meta.json ({"split": "dev"|"test"}).
"""
from __future__ import annotations

import glob
import os
import random
import sys
from collections import defaultdict

import numpy as np

from .files import read_json, write_json
from .qa_blind import load_entries, load_verdicts, validate_items, write_batches

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUDGET, BATCH, SEED = 1000, 15, 3
CLEAN = {"render": "clean"}
VARIANTS = {  # name -> (registry system, kwargs, chronological display)
    "smartware": ("smartware", {"render": "v012"}, False),  # v0.1.2 rendering (the engine default became "clean" in v0.1.3)
    "smartware-clean": ("smartware", CLEAN, False),
    "smartware-clean-chrono": ("smartware", CLEAN, True),
    "smartware-clean-nodates": ("smartware", {**CLEAN, "resolve_dates": False}, True),
    "smartware-clean-full": ("smartware", {**CLEAN, "long_unit_tokens": 10 ** 6}, True),
}


def _dir(r):
    return os.path.join(ROOT, "results", r)


def _tasks(r):
    from .data import load_lme_s
    split = "test" if r == "qa3" else read_json(os.path.join(_dir(r), "meta.json"))["split"]
    return {t.queries[0].qid: t for t in load_lme_s(split=split, day=True)}


def export(r, name):
    from .encoders import Encoders
    from .metrics import chars4, pack
    from .run import make
    from .system import Item
    qids = set(read_json(os.path.join(_dir(r), "questions.json")))
    system, kw, chrono = VARIANTS.get(name, (name, {}, False))
    enc = Encoders.load()
    out = {}
    for qid, t in _tasks(r).items():
        if qid not in qids:
            continue
        q = t.queries[0]
        ts = {x.id: x.ts for x in t.corpus.turns}
        if system == "oracle":
            by = {x.id: x for x in t.corpus.turns}
            items, seen = [], set()
            for g in sorted(q.gold_turns, key=lambda g: (by[g].ts, g)):
                x = by[g]
                head = "" if x.session_id in seen else \
                    f"## {t.corpus.session_ts[x.session_id].strftime('%Y-%m-%d (%a)')}\n"
                seen.add(x.session_id)
                items.append(Item([g], f"{head}{x.speaker}: {x.text}", 1.0))
        else:
            s = make(system, **kw)
            s.build(t.corpus, enc)
            items = s.retrieve(q, k=50)
        _, used, kept = pack(items, BUDGET, chars4, True)
        if chrono:
            kept = sorted(kept, key=lambda i: min((ts[x] for x in i.turn_ids if x in ts), default=q.time))
        out[qid] = {"context": "\n".join(i.text for i in kept), "tokens": used}
        enc.dense._cache.clear()
    if not qids or qids != out.keys():
        raise ValueError("questions must belong to the requested split")
    os.makedirs(os.path.join(_dir(r), "ctx"), exist_ok=True)
    write_json(os.path.join(_dir(r), "ctx", f"{name}.json"), out)
    print("exported", name, len(out))


def batches(r):
    d = _dir(r)
    tasks = _tasks(r)
    qids = read_json(os.path.join(d, "questions.json"))
    if not qids or len(set(qids)) != len(qids):
        raise ValueError("expected unique question IDs")
    items, key = [], {}
    for f in sorted(glob.glob(os.path.join(d, "ctx", "*.json"))):
        name = os.path.basename(f)[:-5]
        ctx = read_json(f)
        if ctx.keys() != set(qids):
            raise ValueError(f"context IDs differ from questions for {name}")
        items += [(name, qid, ctx[qid]) for qid in qids]
    random.Random(SEED).shuffle(items)
    out = []
    prefix = "v" if r == "qa3" else r[:2]
    for i, (name, qid, c) in enumerate(items):
        q = tasks[qid].queries[0]
        uid = f"{prefix}{i:05d}"
        key[uid] = {"system": name, "qid": qid, "category": q.category, "question": q.text, "gold": q.answer,
                    "tokens": c["tokens"]}
        out.append({"uid": uid, "question": q.text, "asked_on": q.time.strftime("%Y-%m-%d (%a)"), "context": c["context"]})
    write_batches(d, out, key, BATCH)
    write_json(os.path.join(d, "_key.json"), key, indent=0)
    os.makedirs(os.path.join(d, "answers"), exist_ok=True)


def external_inputs(r):
    d = _dir(r)
    items = []
    for f in sorted(glob.glob(os.path.join(d, "batches", "b[0-9][0-9][0-9].json"))):
        items += read_json(f)
    key = read_json(os.path.join(d, "_key.json"))
    validate_items(items, key)
    os.makedirs(os.path.join(d, "external"), exist_ok=True)
    write_json(os.path.join(d, "external", "items.json"), items)
    write_json(os.path.join(d, "external", "judge_meta.json"), {u: {"question": k["question"], "question_type": k["category"], "gold": k["gold"]} for u, k in key.items()})
    print(len(items), "external items")


def judge(r, size: int = 150):
    size = int(size)
    if size < 1:
        raise ValueError("batch size must be positive")
    d = _dir(r)
    key = read_json(os.path.join(d, "_key.json"))
    ans = load_entries(os.path.join(d, "answers"), "a*.json", key)
    items = [{"uid": u, "question": k["question"], "question_type": k["category"], "gold": k["gold"], "answer": ans[u]}
             for u, k in key.items()]
    random.Random(7).shuffle(items)
    passes = {"judge": items}
    if r == "qa3":
        passes["judge2"] = random.Random(8).sample(items, len(items) // 5)
    for folder, batch in passes.items():
        os.makedirs(os.path.join(d, folder), exist_ok=True)
        for i in range(0, len(batch), size):
            write_json(os.path.join(d, folder, f"j{i // size:02d}.json"), batch[i:i + size], indent=0)
        print(folder, (len(batch) + size - 1) // size, "batches")


def paired_scores(key, v, ref):
    """Compute paired bootstrap intervals and Holm-adjusted p-values on complete rounds."""
    per_q, cat = defaultdict(dict), defaultdict(list)
    for u, k in key.items():
        if k["system"] in per_q[k["qid"]]:
            raise ValueError("duplicate system and question pair")
        per_q[k["qid"]][k["system"]] = v[u]
        cat[(k["category"], k["system"])].append(v[u])
    qs = sorted(per_q)
    systems = sorted({k["system"] for k in key.values()})
    if ref not in systems or len(key) != len(qs) * len(systems):
        raise ValueError("expected every system and the reference for every question")
    acc = {s: float(np.mean([per_q[q][s] for q in qs])) for s in systems}
    idx = np.random.default_rng(0).integers(0, len(qs), (10000, len(qs)))
    comp = {}
    for s in systems:
        if s in (ref, "oracle"):
            continue
        dd = np.array([per_q[q][ref] - per_q[q][s] for q in qs])
        bs = dd[idx].mean(1)
        comp[s] = {"diff": float(dd.mean()), "ci95": [float(np.percentile(bs, 2.5)), float(np.percentile(bs, 97.5))],
                   "p": float(min(1.0, 2 * min((bs <= 0).mean(), (bs >= 0).mean())))}
    run = 0.0
    for i, s in enumerate(sorted(comp, key=lambda s: comp[s]["p"])):
        run = max(run, min(1.0, (len(comp) - i) * comp[s]["p"]))
        comp[s]["p_holm"] = run
    cats = sorted({c for c, _ in cat})
    return {"n_questions": len(qs), "accuracy": acc, "ref_minus": comp,
            "by_category": {c: {s: float(np.mean(cat[(c, s)])) for s in systems} for c in cats},
            "n_by_category": {c: len(cat[(c, systems[0])]) for c in cats}}


def score(r, source="claude", ref="smartware"):
    d = _dir(r)
    key = read_json(os.path.join(d, "_key.json"))
    v = load_verdicts(d, key, source)
    out = {"source": source, "ref": ref, **paired_scores(key, v, ref)}
    if source == "external" and os.path.exists(os.path.join(d, "external", "run_info.json")):
        out["run"] = read_json(os.path.join(d, "external", "run_info.json"))
    write_json(os.path.join(d, f"score_{source}_{ref}.json"), out, indent=1)
    print_scores(out["accuracy"], out["ref_minus"], ref)
    return out


def print_scores(acc, comp, ref):
    for s in sorted(acc, key=lambda s: -acc[s]):
        c = comp.get(s)
        print(f"{s:34s} {acc[s] * 100:5.1f}" + (f"  {ref}-minus {c['diff'] * 100:+.1f} [{c['ci95'][0] * 100:+.1f}, "
                                                 f"{c['ci95'][1] * 100:+.1f}] p_holm={c['p_holm']:.3f}" if c else ""))


if __name__ == "__main__":
    r, cmd, *rest = sys.argv[1:]
    {"export": export, "batches": batches, "judge": judge, "score": score, "external_inputs": external_inputs}[cmd](r, *rest)
