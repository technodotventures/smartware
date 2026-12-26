#!/usr/bin/env python3
"""Evidence recall of the Smartware reference engine, for the Loopy loop.

Runs Smartware Bench (bench/run.py) on the DEV split of LoCoMo and LME for the shipped
system ("smartware": the learned ranker) and prints one JSON line. Recall is deterministic;
only the latency figures vary between runs. Run from the repo root after .loopy/setup.sh.

  python3 .loopy/evaluators/recall.py                       # primary: mean R@1000 over both benches, x100
  python3 .loopy/evaluators/recall.py --metric lme:recall@500    # one number, x100 (guards)
  python3 .loopy/evaluators/recall.py --metric locomo:latency_p50_ms

Results are cached per engine version (a hash of smartware/, bench/ and the fitted params), so the guards
reuse one benchmark run instead of each running their own.

The test split is never touched here. It is the loop's sealed set: only
.loopy/evaluators/sealed.py reads it, once a cycle, at report time.
This file is frozen. Only the approvers in loopy.yml can change it.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile

BENCHES = ["locomo", "lme"]
SYSTEM = "smartware"
HASHED = ["smartware", "bench", "packages/core/rankers"]
PARAMS = ["results/smartware_params.json", "results/tuned_params.json", "results/cache/sif-ppmi-256.swenc"]


def engine_hash():
    h = hashlib.sha256()
    for p in PARAMS:
        with open(p, "rb") as fh:
            h.update(fh.read())
    for top in HASHED:
        for d, dirs, files in sorted(os.walk(top)):
            dirs[:] = sorted(x for x in dirs if x != "__pycache__")
            for f in sorted(files):
                if f.endswith((".py", ".json")):
                    p = os.path.join(d, f)
                    h.update(p.encode())
                    with open(p, "rb") as fh:
                        h.update(fh.read())
    return h.hexdigest()[:16]


def run(split):
    cache = os.path.join("results", "cache", "loopy", f"{split}-{engine_hash()}.json")
    if os.path.exists(cache):
        with open(cache) as f:
            return json.load(f)
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "summary.json")
        p = subprocess.run([sys.executable, "-m", "bench.run", "--bench", ",".join(BENCHES), "--systems", SYSTEM,
                            "--split", split, "--out", out, "--raw", os.path.join(tmp, "raw")],
                           capture_output=True, text=True, timeout=1800)
        if p.returncode != 0 or not os.path.exists(out):
            raise RuntimeError(f"bench.run failed: {p.stderr[-2000:]}")
        with open(out) as f:
            summary = json.load(f)
    res = {b: summary[b][split][SYSTEM] for b in BENCHES}
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    with open(cache, "w") as f:
        json.dump(res, f)
    return res


def pick(res, metric):
    bench, key = metric.split(":", 1)
    v = res[bench][key]
    return round(v if key.startswith("latency") else 100 * v, 3)


def main(argv=None, split="dev"):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--metric", help="bench:key, e.g. lme:recall@500 or locomo:latency_p50_ms")
    a = ap.parse_args(argv)
    try:
        res = run(split)
    except Exception as e:  # noqa: BLE001
        print(str(e), file=sys.stderr)
        print(json.dumps({"metric": a.metric or f"{split}_recall@1000", "pass": False}))
        return 1
    if a.metric:
        print(json.dumps({"metric": f"{split}:{a.metric}", "value": pick(res, a.metric), "pass": True}))
        return 0
    for b in BENCHES:
        print(f"{b}: " + "  ".join(f"{k}={pick(res, b + ':' + k)}" for k in
                                   ("recall@500", "recall@1000", "recall@2000", "mrr", "latency_p50_ms")), file=sys.stderr)
    value = round(sum(pick(res, f"{b}:recall@1000") for b in BENCHES) / len(BENCHES), 3)
    print(json.dumps({"metric": f"{split}_recall@1000", "value": value, "pass": True}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
