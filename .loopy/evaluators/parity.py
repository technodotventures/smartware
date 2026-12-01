#!/usr/bin/env python3
"""Required check: the TypeScript product engine returns exactly what the Python reference
engine returns. The benchmark scores the Python engine; users run the TypeScript one, so a
recall gain only counts if both engines change together.

Builds every LoCoMo dev haystack in the Python engine (tools/parity/dump.py), replays the
same records and questions in the TypeScript engine (tools/parity/compare.mjs), and passes
only if every pack matches item for item and word for word, for both shipped rankers.
Needs `npm run build` and the encoder from .loopy/setup.sh. Run from the repo root.

This file is frozen. Only the approvers in loopy.yml can change it.
"""
import json
import subprocess
import sys
import tempfile

CONFIGS = ["smartware-linear-1", "smartware-rrf-1"]


def main():
    bad = []
    with tempfile.TemporaryDirectory() as tmp:
        for cfg in CONFIGS:
            try:
                subprocess.run([sys.executable, "tools/parity/dump.py", "locomo", "dev", cfg, tmp],
                               check=True, capture_output=True, text=True, timeout=900)
                p = subprocess.run(["node", "tools/parity/compare.mjs", f"{tmp}/locomo_dev_{cfg}.jsonl.gz", cfg],
                                   check=True, capture_output=True, text=True, timeout=900)
                r = json.loads(p.stdout[p.stdout.index("{"):])
            except Exception as e:  # noqa: BLE001
                bad.append(f"{cfg}: {getattr(e, 'stderr', '') or e}"[-1500:])
                continue
            for k in ("ids_exact", "text_exact"):
                if r.get(k) != "100.00%":
                    bad.append(f"{cfg}: {k} {r.get(k)} (first divergence at ranks {r.get('first_divergence_ranks')})")
            print(f"{cfg}: {r.get('questions')} questions, ids {r.get('ids_exact')}, text {r.get('text_exact')}",
                  file=sys.stderr)
    for b in bad:
        print(b, file=sys.stderr)
    print(json.dumps({"metric": "parity_mismatches", "value": len(bad), "pass": not bad}))
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
