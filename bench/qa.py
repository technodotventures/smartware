"""Optional LLM-in-the-loop QA evaluation. Each model call uses the configured provider account.

For each system and question, the packed context (same token budget for every
system) is given to one answering model, and a judge model grades the answer
against the gold answer with the LoCoMo/LongMemEval-style yes/no prompt. Both
prompts and models are pinned below and must be reported with any result.

    ANTHROPIC_API_KEY=... python -m bench.qa --bench locomo --systems smartware,mem0,graphiti --budget 1000 --limit 300
"""
from __future__ import annotations

import argparse
import json
import os
import random
import urllib.request

from .data import load_lme, load_locomo
from .encoders import Encoders
from .files import write_json
from .metrics import pack
from .run import make

ANSWER_MODEL = os.environ.get("SMARTWARE_QA_MODEL", "claude-haiku-4-5-20251001")
JUDGE_MODEL = os.environ.get("SMARTWARE_JUDGE_MODEL", "claude-haiku-4-5-20251001")

ANSWER_PROMPT = """You are answering a question about past conversations using only the memory context below.
Each block starts with the date of the conversation. Resolve relative dates against that date.
If the context does not contain the answer, say "I don't know".

<memory>
{context}
</memory>

Question (asked on {qdate}): {question}
Answer in one short sentence."""

JUDGE_PROMPT = """Gold answer: {gold}
Candidate answer: {pred}
Question: {question}
Does the candidate answer contain the information in the gold answer (dates within the same day/month as stated
in gold, paraphrases allowed)? Reply with exactly one word: CORRECT or WRONG."""


def call(model: str, prompt: str) -> str:
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages",
        data=json.dumps({"model": model, "max_tokens": 200,
                         "messages": [{"role": "user", "content": prompt}]}).encode(),
        headers={"anthropic-version": "2023-06-01", "content-type": "application/json"})
    req.add_unredirected_header("x-api-key", os.environ["ANTHROPIC_API_KEY"])
    with urllib.request.urlopen(req, timeout=120) as r:
        payload = json.load(r)
        if payload.get("stop_reason") != "end_turn":
            raise ValueError("incomplete generation")
        text = "".join(part["text"] for part in payload["content"] if part["type"] == "text").strip()
        if not text:
            raise ValueError("reader returned no text")
        return text


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--bench", choices=("locomo", "lme"), default="locomo")
    ap.add_argument("--systems", default="smartware")
    ap.add_argument("--budget", type=int, default=1000)
    ap.add_argument("--limit", type=int, default=300)
    ap.add_argument("--out", default="results/qa.json")
    a = ap.parse_args(argv)
    if a.limit < 1 or a.budget < 1:
        ap.error("--limit and --budget must be positive")
    names = [name.strip() for name in a.systems.split(",")]
    if not all(names) or len(names) != len(set(names)):
        ap.error("provide each system exactly once")
    enc = Encoders.load()
    tasks = load_locomo() if a.bench == "locomo" else load_lme()
    pairs = [(t, q) for t in tasks for q in t.queries if q.split == "test"]
    random.Random(0).shuffle(pairs)
    pairs = pairs[: a.limit]
    res = {}
    for name in names:
        built = {}
        ok = n = 0
        for task, q in pairs:
            s = built.get(task.corpus.id)
            if s is None:
                s = make(name)
                s.build(task.corpus, enc)
                built[task.corpus.id] = s
            _, _, kept = pack(s.retrieve(q, k=50), a.budget)
            ctx = "\n".join(i.text for i in kept)
            pred = call(ANSWER_MODEL, ANSWER_PROMPT.format(context=ctx, question=q.text, qdate=q.time.date()))
            verdict = call(JUDGE_MODEL, JUDGE_PROMPT.format(gold=q.answer, pred=pred, question=q.text))
            if verdict.upper() not in {"CORRECT", "WRONG"}:
                raise ValueError("invalid judge verdict")
            ok += verdict.upper() == "CORRECT"
            n += 1
        res[name] = {"accuracy": ok / max(1, n), "n": n, "budget": a.budget, "answer_model": ANSWER_MODEL,
                     "judge_model": JUDGE_MODEL}
        print(name, res[name], flush=True)
    write_json(a.out, res, indent=1)


if __name__ == "__main__":
    main()
