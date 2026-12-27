"""Benchmark corpora.

LoCoMo-10 (snap-research/locomo): 10 long conversations, 1,986 QA with evidence turn ids.
LME-R ("LongMemEval oracle, recombined"): LongMemEval questions (oracle file vendored
in getzep/graphiti) with a reconstructed haystack: each question's evidence sessions
plus distractor sessions drawn (seeded) from evidence sessions of OTHER questions in the
SAME split, dated before the question where possible, 40 sessions per question. Dev and
test haystacks are therefore disjoint apart from the few evidence sessions the dataset
itself shares between questions. The official LongMemEval_S haystack is on Hugging
Face, which this sandbox cannot reach; this reconstruction follows the same
recipe (evidence sessions hidden among unrelated user-assistant sessions).
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from functools import cache

from .files import read_json

# Vendored data lives next to the repo (../vendor) on a dev machine. A checkout may instead keep
# it inside the repo (vendor/, gitignored), for sandboxes that can only see the workspace.
_IN_REPO = os.path.join(os.path.dirname(__file__), "..", "vendor")
VENDOR = _IN_REPO if os.path.isdir(_IN_REPO) else os.path.join(os.path.dirname(__file__), "..", "..", "vendor")
LOCOMO = os.path.join(VENDOR, "snap-research_locomo", "data", "locomo10.json")
LME_ORACLE = os.path.join(VENDOR, "getzep_graphiti", "tests", "evals", "data", "longmemeval_data", "longmemeval_oracle.json")


def as_utc(stamp: datetime) -> datetime:
    """Benchmark dates without an offset use UTC regardless of the machine's local time zone."""
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


@dataclass
class Turn:
    id: str
    session_id: str
    idx: int  # position in session
    speaker: str  # display name ("Caroline", "user", "assistant")
    role: str  # "user" | "assistant" | speaker name
    text: str
    ts: datetime


@dataclass
class Corpus:
    id: str
    turns: list[Turn]
    session_order: list[str]
    session_ts: dict[str, datetime]
    speakers: list[str] = field(default_factory=list)

    def by_id(self) -> dict[str, Turn]:
        return {t.id: t for t in self.turns}


@dataclass
class Query:
    qid: str
    text: str
    time: datetime
    gold_turns: set[str]
    gold_sessions: set[str]
    category: str
    answer: str = ""
    split: str = "test"


@dataclass
class Task:
    corpus: Corpus
    queries: list[Query]


# ---------------------------------------------------------------- LoCoMo
_LOCOMO_CAT = {1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial"}


def _parse_locomo_dt(s: str) -> datetime:
    s = s.strip()
    for fmt in ("%I:%M %p on %d %B, %Y", "%I:%M %p on %d %b, %Y", "%I:%M %p on %B %d, %Y"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            pass
    raise ValueError(s)


def load_locomo(include_adversarial: bool = False, dev_convs: int = 3) -> list[Task]:
    data = read_json(LOCOMO)
    tasks = []
    for ci, c in enumerate(data):
        conv = c["conversation"]
        cid = c["sample_id"]
        turns, order, sts = [], [], {}
        n = 1
        while f"session_{n}" in conv:
            sid = f"{cid}:S{n}"
            ts0 = _parse_locomo_dt(conv[f"session_{n}_date_time"])
            sts[sid] = ts0
            order.append(sid)
            for i, t in enumerate(conv[f"session_{n}"]):
                text = t["text"]
                if t.get("blip_caption"):
                    text = f"{text} [shares a photo: {t['blip_caption']}]"
                turns.append(Turn(id=f"{cid}:{t['dia_id']}", session_id=sid, idx=i, speaker=t["speaker"],
                                  role=t["speaker"], text=text, ts=ts0 + timedelta(seconds=30 * i)))
            n += 1
        corpus = Corpus(id=cid, turns=turns, session_order=order, session_ts=sts,
                        speakers=[conv["speaker_a"], conv["speaker_b"]])
        valid = {t.id for t in turns}
        qtime = max(sts.values()) + timedelta(days=1)
        qs = []
        for qi, q in enumerate(c["qa"]):
            cat = _LOCOMO_CAT[q["category"]]
            if cat == "adversarial" and not include_adversarial:
                continue
            ev = set()
            for e in q.get("evidence", []):
                for part in re.split(r"[;,\s]+", str(e)):
                    part = part.strip()
                    if re.fullmatch(r"D\d+:\d+", part) and f"{cid}:{part}" in valid:
                        ev.add(f"{cid}:{part}")
            if not ev:
                continue
            gs = {f"{cid}:S{p.split(':')[1][1:]}" for p in ev}
            ans = q.get("answer", q.get("adversarial_answer", ""))
            qs.append(Query(qid=f"{cid}#{qi}", text=q["question"], time=qtime, gold_turns=ev, gold_sessions=gs,
                            category=cat, answer=str(ans), split="dev" if ci < dev_convs else "test"))
        tasks.append(Task(corpus, qs))
    return tasks


# ---------------------------------------------------------------- LongMemEval
def _parse_lme_dt(s: str) -> datetime:
    return datetime.strptime(s.split(" (")[0] + " " + s.split(") ")[1], "%Y/%m/%d %H:%M")


def _is_dev(qid: str) -> bool:
    return int(hashlib.md5(qid.encode()).hexdigest(), 16) % 5 == 0  # 20% dev


def load_lme(n_sessions: int = 40, seed: int = 7, limit: int | None = None) -> list[Task]:
    data = read_json(LME_ORACLE)
    pool: dict[str, tuple[datetime, list[dict]]] = {}
    split_of_session: dict[str, set[str]] = {}
    for q in data:
        sp = "dev" if _is_dev(q["question_id"]) else "test"
        for sid, dt, sess in zip(q["haystack_session_ids"], q["haystack_dates"], q["haystack_sessions"], strict=True):
            pool.setdefault(sid, (_parse_lme_dt(dt), sess))
            split_of_session.setdefault(sid, set()).add(sp)
    # distractors come only from sessions owned exclusively by the question's own split, so dev haystacks never
    # contain test questions' evidence sessions (and vice versa)
    pools = {sp: sorted(sid for sid, sps in split_of_session.items() if sps == {sp}) for sp in ("dev", "test")}
    tasks = []
    for q in data:
        if q["question_id"].endswith("_abs"):
            continue
        if limit is not None and len(tasks) >= limit:
            break
        rng = random.Random(f"{seed}:{q['question_id']}")
        qtime = _parse_lme_dt(q["question_date"])
        own = list(q["haystack_session_ids"])
        pool_ids = pools["dev" if _is_dev(q["question_id"]) else "test"]
        cand = [s for s in pool_ids if s not in own and pool[s][0] <= qtime]
        if len(cand) < n_sessions - len(own):
            cand = [s for s in pool_ids if s not in own]
        distract = rng.sample(cand, max(0, n_sessions - len(own)))
        sids = own + distract
        sids.sort(key=lambda s: (pool[s][0], s))
        turns, sts = [], {}
        gold_turns = set()
        for sid in sids:
            ts0, sess = pool[sid]
            usid = f"{q['question_id']}:{sid}"
            sts[usid] = ts0
            for i, t in enumerate(sess):
                tid = f"{usid}:{i}"
                turns.append(Turn(id=tid, session_id=usid, idx=i, speaker=t["role"], role=t["role"],
                                  text=t["content"], ts=ts0 + timedelta(seconds=60 * i)))
                if sid in q["answer_session_ids"] and t.get("has_answer"):
                    gold_turns.add(tid)
        corpus = Corpus(id=q["question_id"], turns=turns, session_order=[f"{q['question_id']}:{s}" for s in sids],
                        session_ts=sts, speakers=["user", "assistant"])
        gs = {f"{q['question_id']}:{s}" for s in q["answer_session_ids"]}
        tasks.append(Task(corpus, [Query(qid=q["question_id"], text=q["question"], time=qtime, gold_turns=gold_turns,
                                         gold_sessions=gs, category=q["question_type"], answer=str(q["answer"]),
                                         split="dev" if _is_dev(q["question_id"]) else "test")]))
    return tasks


LME_M = os.path.join(os.path.dirname(__file__), "..", "..", "data", "lme_m")
LME_S = os.path.join(os.path.dirname(__file__), "..", "..", "data", "lme_s")


@cache
def _lme_m_sessions(d: str = LME_M) -> dict:
    import gzip
    out = {}
    for fn in sorted(os.listdir(d)):
        if fn.startswith("sessions_"):
            with gzip.open(os.path.join(d, fn), "rt", encoding="utf-8") as source:
                for line in source:
                    s = json.loads(line)
                    out[s["sid"]] = [(t["role"], t["content"], bool(t.get("has_answer"))) for t in s["turns"]]
    return out


def lme_m_questions(d: str = LME_M) -> list[dict]:
    import gzip
    with gzip.open(os.path.join(d, "questions.jsonl.gz"), "rt", encoding="utf-8") as source:
        return list(map(json.loads, source))


def _day_end(t: datetime) -> datetime:
    return t.replace(hour=23, minute=59, second=59, microsecond=0)


def load_lme_s(limit: int | None = None, split: str | None = None, day: bool = False):
    """Official LongMemEval-S (`longmemeval_s_cleaned.json`): the same 500 questions, each with its own official
    haystack of 38-62 sessions (about 115k tokens). Compacted with tools/compact_lme_m.py; loaded like LongMemEval-M."""
    return load_lme_m(limit, split, d=LME_S, day=day)


def load_lme_m(limit: int | None = None, split: str | None = None, d: str = LME_M, day: bool = False):
    """Official LongMemEval-M (xiaowu0162/longmemeval, `longmemeval_m_cleaned.json`): the same 500 questions as
    LongMemEval-S and the oracle file, each with its own official haystack of about 475 sessions (about 4,900 turns,
    1.2M tokens). Compacted on the user's machine by deduplicating sessions shared between questions (no session id
    had two different contents). Same question ids as LME-R, so the same hash-based dev/test split. Abstention
    questions are excluded, as for LME-R. Turn timestamps follow LME-R: the session date plus 60 s per turn.

    Yields tasks lazily (each haystack is large): call again for a fresh pass. `day=True` sets every question time to
    the end of its calendar day: in the official data every gold session dated after its question falls on the same
    day (0.6-19 hours later), so question times are only day-precise. Applied to every system alike."""
    sess = _lme_m_sessions(d)
    n = 0
    for q in lme_m_questions(d):
        if q["question_id"].endswith("_abs"):
            continue
        sp = "dev" if _is_dev(q["question_id"]) else "test"
        if split and split != "all" and sp != split:
            continue
        if limit is not None and n >= limit:
            return
        n += 1
        qid = q["question_id"]
        qtime = _parse_lme_dt(q["question_date"])
        if day:  # day-precision question times: every session dated on the question's day counts as before it
            qtime = _day_end(qtime)
        order = sorted(zip(q["haystack_session_ids"], q["haystack_dates"], strict=True),
                       key=lambda x: (_parse_lme_dt(x[1]), x[0]))
        turns, sts, gold = [], {}, set()
        ans = set(q["answer_session_ids"])
        for sid, dt in order:
            ts0 = _parse_lme_dt(dt)
            usid = f"{qid}:{sid}"
            sts[usid] = ts0
            for i, (role, content, has) in enumerate(sess[sid]):
                tid = f"{usid}:{i}"
                turns.append(Turn(id=tid, session_id=usid, idx=i, speaker=role, role=role, text=content,
                                  ts=ts0 + timedelta(seconds=60 * i)))
                if has and sid in ans:
                    gold.add(tid)
        corpus = Corpus(id=qid, turns=turns, session_order=[f"{qid}:{s}" for s, _ in order], session_ts=sts,
                        speakers=["user", "assistant"])
        yield Task(corpus, [Query(qid=qid, text=q["question"], time=qtime, gold_turns=gold,
                                  gold_sessions={f"{qid}:{s}" for s in ans}, category=q["question_type"],
                                  answer=str(q["answer"]), split=sp)])


def all_texts() -> list[str]:
    """Union of benchmark text used to train the shared dense encoder."""
    out = []
    for t in load_locomo(include_adversarial=True):
        out += [x.text for x in t.corpus.turns]
        out += [q.text for q in t.queries]
    data = read_json(LME_ORACLE)
    seen = set()
    for q in data:
        out.append(q["question"])
        for sid, sess in zip(q["haystack_session_ids"], q["haystack_sessions"], strict=True):
            if sid in seen:
                continue
            seen.add(sid)
            out += [t["content"] for t in sess]
    return out


# ---------------------------------------------------------------- HotpotQA-50 (out-of-domain, never used in tuning)
HOTPOT = os.path.join(VENDOR, "topoteretes_cognee", "evals", "old")


def load_hotpot() -> list[Task]:
    """Cognee's HotpotQA-50 evaluation set (vendored): 500 Wikipedia paragraphs shared by 50 multi-hop questions.
    Each paragraph is its own one-unit document thread. There are no evidence labels, only answers, so only Ans@B is
    scored. Added after the v0.1.1 freeze as a held-out, out-of-domain check: no system was tuned on it."""
    corpus = read_json(os.path.join(HOTPOT, "hotpot_50_corpus.json"))
    qa = read_json(os.path.join(HOTPOT, "hotpot_50_qa_pairs.json"))
    t0 = datetime(2024, 1, 1)
    turns, order, sts = [], [], {}
    for i, para in enumerate(corpus):
        sid = f"hotpot:d{i}"
        order.append(sid)
        sts[sid] = t0 + timedelta(minutes=i)
        turns.append(Turn(id=f"{sid}:0", session_id=sid, idx=0, speaker="source", role="document", text=para,
                          ts=sts[sid]))
    c = Corpus(id="hotpot50", turns=turns, session_order=order, session_ts=sts, speakers=["source"])
    qs = [Query(qid=f"hotpot:{j}", text=x["question"], time=t0 + timedelta(days=30), gold_turns=set(),
                gold_sessions=set(), category=x.get("level", "na"), answer=str(x["answer"]), split="test")
          for j, x in enumerate(qa)]
    return [Task(c, qs)]
