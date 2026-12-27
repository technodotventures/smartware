"""Write a Smartware Bench set in the neutral eval format (smartware-bench-1) that `smartware eval` reads, from the same loaders the
benchmark used, so the TypeScript engine is measured on exactly the published data.

    python3 tools/eval/export_bench.py locomo test out/locomo_test.swbench.jsonl
    python3 tools/eval/export_bench.py lmes test out/lme_s_test.swbench.jsonl      (needs ../data/lme_s)

Format, one haystack per line:
    {"format": "smartware-bench-1", "id": ..., "memories": [{id, content, kind, actor, role, thread, seq, observed_at,
     meta}], "questions": [{id, question, as_of, answer, evidence: [memory ids], evidence_threads?: [threads],
     category}]}
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from bench import data
from bench.files import atomic_output


def export(bench: str, split: str, out: Path) -> dict:
    if bench == "locomo":
        tasks = data.load_locomo()
    else:
        loader = {"lmes": data.load_lme_s, "lmem": data.load_lme_m}[bench]
        tasks = loader(split=split, day=True)
    out.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    nq = nh = 0
    with atomic_output(out) as output:
        for task in tasks:
            qs = [q for q in task.queries if split == "all" or q.split == split]
            if not qs:
                continue
            c = task.corpus
            label = {s: f"S{i + 1}" for i, s in enumerate(c.session_order)}
            mems = [{"id": t.id, "content": t.text, "kind": "event", "actor": t.speaker, "role": t.role,
                     "thread": t.session_id, "seq": t.idx, "observed_at": t.ts.isoformat(),
                     "meta": {"thread_label": label.get(t.session_id, "")}} for t in c.turns]
            rec = {"format": "smartware-bench-1", "id": c.id, "memories": mems,
                   "questions": [{"id": q.qid, "question": q.text, "as_of": q.time.isoformat() if q.time else None,
                                  "answer": q.answer, "evidence": sorted(q.gold_turns),
                                  "evidence_threads": sorted(q.gold_sessions), "category": q.category}
                                 for q in qs]}
            line = json.dumps(rec, sort_keys=True) + "\n"
            digest.update(line.encode())
            output.write(line)
            nq += len(qs)
            nh += 1
        if not nq:
            raise ValueError(f"no {split} questions in {bench}")
    return {"file": str(out), "haystacks": nh, "questions": nq, "sha256": digest.hexdigest()}


def main():
    parser = argparse.ArgumentParser(description="Export a Smartware Bench JSONL dataset for smartware eval.")
    parser.add_argument("bench", choices=("locomo", "lmes", "lmem"))
    parser.add_argument("split", choices=("all", "dev", "test"))
    parser.add_argument("out", type=Path)
    opts = parser.parse_args()
    print(json.dumps(export(opts.bench, opts.split, opts.out)))


if __name__ == "__main__":
    main()
