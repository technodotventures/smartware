#!/usr/bin/env python3
"""Blind QA v3, external (non-Claude) reader and judge, run on your own machine.

Run python3 tools/qa3_external.py results/<round>/external after bench.qa_round external_inputs.
Set OPENROUTER_API_KEY or use --provider deepseek with DEEPSEEK_API_KEY.
Results stay in the round directory. An existing run may resume with the same provider and model.
"""
import argparse
import json
import os
import sys
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BRIEFS = Path(__file__).resolve().parents[1] / "bench/qa_briefs"
PROVIDERS = {"openrouter": ("https://openrouter.ai/api/v1/chat/completions", "OPENROUTER_API_KEY", "deepseek/deepseek-v4.1-flash"),
             "deepseek": ("https://api.deepseek.com/chat/completions", "DEEPSEEK_API_KEY", "deepseek-flash")}
READER = (BRIEFS / "READER_V3.md").read_text()
JUDGE = (BRIEFS / "JUDGE_V3.md").read_text()
lock = threading.Lock()


def call(provider, model, system, user, key, max_tokens):
    options = ({"max_tokens": max_tokens, "reasoning_effort": "none"} if provider == "deepseek" else
               {"max_completion_tokens": max_tokens, "reasoning": {"enabled": False}})
    body = json.dumps({"model": model, **options, "messages": [
        {"role": "system", "content": system}, {"role": "user", "content": user}]}).encode()
    req = urllib.request.Request(PROVIDERS[provider][0], body, {"Content-Type": "application/json"})
    req.add_unredirected_header("Authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=120) as response:
        text = json.load(response)["choices"][0]["message"]["content"].strip()
        if not text:
            raise ValueError("reader returned no text")
        return text


def done(path):
    out = {}
    if path.exists():
        with path.open() as f:
            for line in f:
                row = json.loads(line)
                out[row["uid"]] = row
    return out


def run(stage, items, path, fn, workers):
    have = done(path)
    todo = [it for it in items if it["uid"] not in have]
    print(f"{stage}: {len(have)} done, {len(todo)} to go", flush=True)
    n = 0
    stopped = threading.Event()
    with open(path, "a") as f:
        def work(it):
            nonlocal n
            if stopped.is_set():
                return
            try:
                res = fn(it)
            except Exception:
                stopped.set()
                raise
            with lock:
                f.write(json.dumps({"uid": it["uid"], stage: res}) + "\n")
                f.flush()
                n += 1
                if n % 100 == 0:
                    print(f"  {stage} {n}/{len(todo)}", flush=True)
        with ThreadPoolExecutor(workers) as ex:
            list(ex.map(work, todo))
    return done(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("directory", type=Path)
    ap.add_argument("--provider", default="openrouter", choices=sorted(PROVIDERS))
    ap.add_argument("--model", default=None)
    ap.add_argument("--workers", type=int, default=8)
    a = ap.parse_args()
    _, env, default_model = PROVIDERS[a.provider]
    a.model = a.model or default_model
    key = os.environ.get(env)
    if not key:
        sys.exit(f"Set {env} first (read -s {env} && export {env}).")
    directory = a.directory
    items = json.loads((directory / "items.json").read_text())
    meta = json.loads((directory / "judge_meta.json").read_text())
    run_info = directory / "run_info.json"
    config = {"provider": a.provider, "model": a.model}
    if run_info.exists():
        if json.loads(run_info.read_text()) != config:
            sys.exit("Existing run used a different provider or model. Choose a separate round directory.")
    elif (directory / "answers.jsonl").exists() or (directory / "verdicts.jsonl").exists():
        sys.exit("Existing results have no run metadata. Choose a separate round directory.")
    else:
        run_info.write_text(json.dumps(config))

    def read(it):
        u = (f"Answer this one item. Reply with the answer only, no JSON, no explanation.\n\n"
             f"Question: {it['question']}\nAsked on: {it['asked_on']}\n\nMEMORY CONTEXT:\n{it['context'] or '(empty)'}")
        return call(a.provider, a.model, READER, u, key, 200)

    ans = run("answer", items, directory / "answers.jsonl", read, a.workers)

    def judge(it):
        m = meta[it["uid"]]
        u = (f"Grade this one item. Reply with exactly one word: CORRECT or WRONG.\n\nQuestion: {m['question']}\n"
             f"Question type: {m['question_type']}\nGold answer: {m['gold']}\nCandidate answer: {ans[it['uid']]['answer']}")
        r = call(a.provider, a.model, JUDGE, u, key, 5)
        return "CORRECT" if r.upper().startswith("CORRECT") else "WRONG"

    run("verdict", [it for it in items if it["uid"] in ans], directory / "verdicts.jsonl", judge, a.workers)
    print(f"Results written to {directory}")


if __name__ == "__main__":
    main()
