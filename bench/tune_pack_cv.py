"""Choose packing parameters with held-out (cross-validated) ranker models, on dev only.
Packing does not change ranking, but evaluating it with a ranker fitted on the same queries would
overstate ranking quality and understate the value of safety nets like dialogue expansion."""
from __future__ import annotations

import json
import os
from dataclasses import replace

from .encoders import Encoders
from .files import read_json, write_json
from .ltr import collect, corpus_folds, eval_runs, fit_gbdt
from .tune import objective

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VARIANTS = [{}, {"expand_next": False}, {"expand_prev_q": False}, {"expand_next": False, "expand_prev_q": False},
            {"long_unit_tokens": 150}, {"snippet_sentences": 3}, {"long_unit_tokens": 150, "snippet_sentences": 3},
            {"headers": False}, {"resolve_dates": False}]


def main():
    base = read_json(os.path.join(ROOT, "results", "tuned_params.json"))["params"]
    cfg = read_json(os.path.join(ROOT, "results", "ltr_params_v1.json"))["C"]
    runs = collect(base, Encoders.load())
    folds = corpus_folds(runs)
    p0 = replace(runs[0][2].eng.p)
    models = []
    for f in folds:
        tr = [r for r in runs if r[1] not in f]
        models.append((f, fit_gbdt(tr, cfg)))
    print("fitted fold models", flush=True)
    res = []
    for v in VARIANTS:
        variants = [(f, replace(p0, ranker="gbdt", gbdt=model, w_sub=0.0, w_qexp=0.0, **v)) for f, model in models]
        pooled = eval_runs(runs, variants)
        j = objective(pooled)
        res.append((j, v))
        print(json.dumps(v), round(j, 4), "locomo R@1000", round(pooled["locomo"]["recall@1000"], 3),
              "ans@1000", round(pooled["locomo"]["ans@1000"], 3), "| lme R@1000", round(pooled["lme"]["recall@1000"], 3),
              "ans@1000", round(pooled["lme"]["ans@1000"], 3), flush=True)
    write_json(os.path.join(ROOT, "results", "pack_cv.json"), [{"J": j, "variant": v} for j, v in res], indent=1)


if __name__ == "__main__":
    main()
