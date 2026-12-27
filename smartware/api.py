"""Smartware service layer: the verbs of spec §4 with request validation, principal binding,
concurrency control, governance (§6) and lifecycle (§7) on top of the recall engine.

Transports (smartware/http_server.py, smartware/mcp_server.py) call Service methods with a principal
resolved from credentials, never from request bodies. Every response carries `request_id`
and `degraded` (spec §4).

Identifiers: engine-assigned ids (`mem_<hex>`) are globally unique. Client-supplied ids are
unique per tenant (M02): they are stored internally as `<id>~<tenant>` and every response
shows the client's own id, so one tenant's ids never collide with, or reveal, another's.
"""
from __future__ import annotations

import functools
import hashlib
import hmac
import json
import math
import re
import sys
import uuid
from collections import Counter, defaultdict
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from urllib.parse import quote

from . import __version__
from .text import STOPWORDS, count_tokens, sentences, stem, terms, words
from .engine import Engine, Params, aliases_of
from .model import KINDS, ORIGINS, STATUSES, SYSTEM, Claim, Memory, Principal, RecallRequest, Source
from . import clock as _clock

SPEC_VERSION = "0.1"
ROLES = ("user", "assistant", "system", "tool", "human", "connector")
LOADS = ("always", "on_scope", "on_query")
WAITS = ("accepted", "stored", "indexed")
DEFAULT_RECALL_BUDGET = 2000
MAX_ITEMS, MAX_BUDGET = 200, 32000
_ENGINE_ID = re.compile(r"^mem_[0-9a-f]{24}$")


def _thread_order(memory: Memory) -> tuple[int, datetime]:
    return memory.seq, memory.observed_at or datetime.min


def _resource_uri(tenant: str, kind: str, value: str) -> str:
    safe = "!'()*"
    return f"smartware://{quote(tenant, safe=safe)}/{kind}/{quote(value, safe=safe)}"


class SmartwareError(Exception):
    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details

    def to_json(self):
        return {"error": {"code": self.code, "message": self.message, "details": self.details}}


_INVALID_STRING = re.compile(r"[\x00\ud800-\udfff]")


def _has_invalid_value(v, depth=0) -> bool:
    if isinstance(v, str):
        return _INVALID_STRING.search(v) is not None
    if isinstance(v, float):
        return not math.isfinite(v)
    if depth > 64:
        return False
    if isinstance(v, dict):
        return any(_has_invalid_value(k, depth + 1) or _has_invalid_value(x, depth + 1) for k, x in v.items())
    if isinstance(v, (list, tuple)):
        return any(_has_invalid_value(x, depth + 1) for x in v)
    return False


_NESTED = {"memory", "claim", "source"}


def _remap_id(tenant: str, old: str) -> str:
    """The id an imported engine id takes when it collides with another tenant's: derived from the tenant and the
    old id, so importing the same bundle twice maps it the same way (and de-duplicates instead of copying)."""
    return "mem_" + hashlib.sha256(f"{tenant}\x00{old}".encode()).hexdigest()[:24]


def _check_keys(body: dict, allowed: set[str], where: str):
    if not isinstance(body, dict):
        raise SmartwareError("invalid_parameter", f"{where}: expected an object")
    if where not in _NESTED and _has_invalid_value(body):
        raise SmartwareError("invalid_parameter", f"{where}: expected finite numbers and valid Unicode without NUL")
    extra = set(body) - allowed
    if extra:
        raise SmartwareError("unsupported_parameter", f"{where}: unsupported parameter(s) {sorted(extra)}",
                       parameters=sorted(extra))


def _enum(v, allowed, name):
    if not isinstance(v, str):
        raise SmartwareError("invalid_parameter", f"{name} must be a string")
    if v not in allowed:
        raise SmartwareError("unsupported_parameter", f"{name} {v!r} not in {list(allowed)}")
    return v


def _ts(v):
    """ISO 8601 / RFC 3339 timestamps only (YYYY-MM-DD[THH[:MM[:SS[.f]]]][Z|±HH[:MM]]); numbers are rejected rather
    than guessed at (M18)."""
    if v is None or isinstance(v, datetime):
        return v
    try:
        return _clock.parse(v)  # offsets are converted to UTC, never just dropped
    except ValueError:
        raise SmartwareError("invalid_parameter", f"bad timestamp {v!r}")


def _strs(v, name, nullable=False):
    if v is None and nullable:
        return None
    if not isinstance(v, (list, tuple)) or not all(isinstance(x, str) for x in v):
        raise SmartwareError("invalid_parameter", f"{name} must be a list of strings")
    return list(v)


def _check_options(body, flags=(), texts=()):
    for name in flags:
        if name in body and not isinstance(body[name], bool):
            raise SmartwareError("invalid_parameter", f"{name} must be a boolean")
    for name in texts:
        if name in body and not isinstance(body[name], str):
            raise SmartwareError("invalid_parameter", f"{name} must be a string")


def _int(v, name, lo=None, hi=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not abs(v) < 2**53 or int(v) != v:
        raise SmartwareError("invalid_parameter", f"{name} must be an integer")
    v = int(v)
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise SmartwareError("invalid_parameter", f"{name} must be within [{lo}, {hi}]")
    return v


def _num(v, name, lo=None, hi=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not abs(v) <= sys.float_info.max:
        raise SmartwareError("invalid_parameter", f"{name} must be a number")
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise SmartwareError("invalid_parameter", f"{name} must be within [{lo}, {hi}]")
    return float(v)


def _claim_and_sources(raw: dict) -> tuple[Claim | None, list[Source]]:
    claim = None
    if raw.get("claim") is not None:
        c = raw["claim"]
        _check_keys(c, {"subject", "predicate", "object", "cardinality"}, "claim")
        if not all(isinstance(c.get(k), str) and c.get(k) for k in ("subject", "predicate", "object")):
            raise SmartwareError("invalid_parameter", "claim needs string subject, predicate and object")
        _enum(c.get("cardinality", "one"), ("one", "many"), "claim.cardinality")
        claim = Claim(**c)
    return claim, _sources(raw)


def _sources(raw: dict) -> list[Source]:
    if not isinstance(raw.get("sources", []), list):
        raise SmartwareError("invalid_parameter", "sources must be a list")
    sources = []
    for s in raw.get("sources", []):
        _check_keys(s, {"uri", "span", "hash", "observed_at"}, "source")
        if "uri" not in s or not all(isinstance(v, str) for v in s.values()):
            raise SmartwareError("invalid_parameter", "source needs a uri and string fields")
        sources.append(Source(**s))
    return sources


def _validate_edge(edge: dict) -> None:
    if not isinstance(edge.get("type"), str):
        raise SmartwareError("invalid_parameter", "edges need a string type")
    if not edge["type"].startswith("x-"):
        _enum(edge["type"], ("about", "mentions", "part_of", "follows", "causes", "supports", "contradicts",
                            "supersedes", "derived_from", "relates"), "type")
    _ts(edge.get("valid_from"))
    _ts(edge.get("valid_to"))
    _sources(edge)


def _enveloped(fn):
    @functools.wraps(fn)
    def wrap(self, *a, **kw):
        out = fn(self, *a, **kw)
        if isinstance(out, dict):
            out.setdefault("degraded", [])
            out["request_id"] = "req_" + uuid.uuid4().hex[:16]
        return out
    return wrap


_REMEMBER_KEYS = {"memories", "mode", "idempotency_key", "if_version", "wait", "allow_reingest"}
_MEM_KEYS = {"id", "kind", "content", "claim", "scope", "readers", "writers", "actor", "role", "origin", "thread", "seq",
             "event_time", "valid_from", "valid_to", "expires_at", "sources", "derived_from", "labels", "load",
             "confidence", "support", "meta", "supersedes"}
_RECALL_KEYS = {"query", "queries", "as_of", "known_at", "scope", "kinds", "budget", "granularity", "include", "time",
                "mode", "min_coverage", "cursor"}
_FORGET_KEYS = {"ids", "mode", "cascade", "dry_run", "reason", "allow_reingest"}


_DERIVED_META = {"entities", "time_refs"}  # computed by the engine from content; never taken from a client
META_MAX_DEPTH = 32  # client meta may nest this deep (it is stored, exported and serialised recursively)
MAX_ALIASES = 32


def _phrase_in(name: str, text: str) -> bool:
    """Whether every word of `name` appears, in order and adjacent, among the words of `text`."""
    n, w = words(name), words(text)
    return bool(n) and any(w[i:i + len(n)] == n for i in range(len(w) - len(n) + 1))


def uncovered_words(query: str, texts: list[str], named: list[list[str]]) -> list[str]:
    """Content words of the query that no returned item contains (§5.7), in query order. A word that names an
    entity (§3.4) counts as covered when an item contains every word of any name that entity is known by."""
    have = {x for t in texts for x in terms(t)}

    def covered_name(n: str) -> bool:
        ts = terms(n)
        return bool(ts) and all(x in have for x in ts)

    resolved = {w for names in named if any(covered_name(n) for n in names) for n in names for w in words(n)}
    out, seen = [], set()
    for w in words(query):
        if w in STOPWORDS:
            continue
        st = stem(w)
        if st in seen:
            continue
        seen.add(st)
        if st not in have and w not in resolved:
            out.append(w)
    return out


def _check_aliases(a) -> None:
    """An entity's meta.aliases (spec §3.4): a list of up to 32 non-empty strings of at most 200 characters."""
    if not isinstance(a, list) or len(a) > MAX_ALIASES or \
            not all(isinstance(x, str) and x.strip() and len(x) <= 200 for x in a):
        raise SmartwareError("invalid_parameter", f"meta.aliases on an entity is a list of up to {MAX_ALIASES} "
                             "non-empty strings of at most 200 characters")


def _json_depth(v, d):
    """Depth of a JSON value, stopping as soon as it passes the limit (so a hostile value costs little)."""
    if d > META_MAX_DEPTH or not isinstance(v, (dict, list)):
        return d
    m = d + 1
    for x in (v.values() if isinstance(v, dict) else v):
        m = max(m, _json_depth(x, d + 1))
        if m > META_MAX_DEPTH:
            break
    return m


def is_admin(pr: Principal) -> bool:
    return "*" in pr.groups or "admin" in pr.groups


class Service:
    def __init__(self, embedder, params: Params | None = None, tokenizer: str = "smartware-approx-1"):
        self.engine = Engine(embedder, params)
        self.tokenizer = tokenizer
        self.encoder_name = getattr(embedder, "name", "")
        self.ranker_notes: list[str] = []
        self._keys: dict[tuple, list[str]] = {}
        self._alias_gate: dict[str, tuple[str, bool]] = {}  # per tenant: does any entity have aliases (by mutation)
        self._jobs: dict[str, dict] = {}
        self._feedback: list[dict] = []
        self._edges: dict[str, dict] = {}
        self._tombstones: dict[str, dict] = {}
        self._blocked: dict[tuple[str, str], list[str]] = defaultdict(list)
        self._changes: dict[str, list[dict]] = defaultdict(list)

    # ------------------------------------------------------------ ids
    def _in(self, tenant: str, cid) -> str:
        if not isinstance(cid, str):
            raise SmartwareError("invalid_parameter", "ids are strings")
        q = f"{cid}~{tenant}"
        return q if q in self.engine.mem else cid

    @staticmethod
    def _out(tenant: str, iid):
        if isinstance(iid, str) and iid.endswith("~" + tenant):
            return iid[: -len(tenant) - 1]
        return iid

    def _outl(self, tenant, ids):
        return [self._out(tenant, i) for i in ids]

    def _readable_id(self, i, pr: Principal) -> bool:
        m = self.engine.mem.get(i)
        return m is not None and self._can_read(m, pr)

    # ------------------------------------------------------------ helpers
    def _log(self, op, mem_id, principal, **kw):
        m = self.engine.mem.get(mem_id)
        tenant = principal.tenant if m is None else m.tenant
        feed = self._changes[tenant]
        feed.append({"cursor": len(feed) + 1, "at": _clock.now().isoformat(), "op": op,
                     "id": self._out(tenant, mem_id), "_iid": mem_id, "tenant": tenant, "by": principal.id,
                     "version": m.version if m else None, "status": m.status if m else None, **kw})

    def _can_read(self, m: Memory, pr: Principal, labels: tuple = ()) -> bool:
        return self.engine.readable(m, pr, labels)

    def _can_write(self, m: Memory, pr: Principal) -> bool:
        return self.engine.can_write(m, pr)

    def _view(self, pr: Principal, as_of=None, labels: tuple = ()) -> list[str]:
        """Ids admissible for `pr` under the same rules as recall (§5.1, §5.2)."""
        req = RecallRequest(query="", principal=pr, tenant=pr.tenant, as_of=as_of or _clock.now(),
                            filters={"labels": labels})
        return self.engine.admissible(req)

    def _record(self, m: Memory, pr: Principal, internal: bool = False) -> dict:
        """Wire form of a record, with client-facing ids. Links to records the caller cannot read are dropped."""
        t = m.tenant
        d = m.to_json()
        d["id"] = self._out(t, m.id)
        keep = (lambda i: True) if internal else (lambda i: self._readable_id(i, pr))
        d["supersedes"] = [self._out(t, i) for i in m.supersedes if keep(i)]
        d["superseded_by"] = self._out(t, m.superseded_by) if m.superseded_by and keep(m.superseded_by) else None
        d["derived_from"] = [self._out(t, i) for i in m.derived_from if internal or keep(i)]
        if internal:
            meta = dict(d["meta"])
            meta.pop("_review", None)  # local undo state must stay out of all portable exports
            meta.pop("_block", None)  # so must the key of redacted content
            if "_supersedable_by" in meta:
                meta["_supersedable_by"] = [self._out(t, i) for i in meta["_supersedable_by"]]
            d["meta"] = meta
        else:
            d["written_by"] = m.meta.get("_creator")
            d["meta"] = {k: v for k, v in d["meta"].items() if not k.startswith("_")}
        return d

    # ------------------------------------------------------------ capabilities
    @_enveloped
    def capabilities(self, principal: Principal = SYSTEM) -> dict:
        p = self.engine.p
        learned = p.ranker in ("linear", "gbdt")
        inactive = set(p.drop_features) | {"rr_qexp"} | ({"rr_sub"} if p.w_sub <= 0 else set())
        return {
            "spec": SPEC_VERSION, "engine": f"smartware-reference/{__version__}",
            "conformance": {"claimed": ["L1", "L2", "L3", "L4"], "suite": "tests/conformance (see spec/MUSTS.md)"},
            "kinds": list(KINDS), "origins": list(ORIGINS), "roles": list(ROLES),
            "tokens": ["principal:<id>", "public", "group:<g>", "channel:<c>", "role:<r>", "label:<l>", "team:<t>",
                       "org:<o>"],
            "channels": ["lexical:bm25(k1=1.2,b=0.75, admissible-set statistics)",
                         "lexical:window(unit+admissible neighbours)", "lexical:segment-maxpool", "dense:unit",
                         "dense:window", "dense:segment-maxpool", "thread(admissible units)", "entity", "temporal",
                         "prf:rm3"],
            "fusion": f"weighted-rrf(k={p.rrf_k})",
            "encoder": self.encoder_name, "notes": list(self.ranker_notes),
            "ranker": {"name": f"smartware-{p.ranker}-1",
                       "features": [x for x in Engine.FEATURES if x not in inactive] if learned else
                       ["coverage", "actor", "role", "order", "current", "prefer"],
                       "post_ranker_multipliers": ["prefer"] + ([] if learned else ["order"]),
                       "fitted_on": "public dev splits (LoCoMo-10 conv 0-2; LME-R dev split)"},
            "score_scale": "probability-like 0..1 from the learned ranker" if learned else
            "fused RRF normalised to top=1, times feature multipliers",
            "coverage_method": "top item's ranker probability" if learned else "rarity-weighted share of the question's words in one record, or its cosine",
            "recall_parameters": sorted(_RECALL_KEYS - {"queries", "cursor", "time"}),
            "rejected_parameters": ["queries", "cursor", "time"],
            "granularity": ["unit", "span", "thread", "auto"], "tokenizer": self.tokenizer,
            "granularity_auto": "units; a short reply carries the prompt it answers"
            + ("; questions carry their reply" if p.expand_next else ""),
            "kinds_quota": "a map restricts recall to the listed kinds and caps each; a list only restricts",
            "modes": {"fast": "no pseudo-relevance feedback, rrf ranker", "balanced": "full pipeline",
                      "deep": "same as balanced in this engine (no model-based reranking)"},
            "dedup": {"idempotency_key": "per (tenant, writer, key), unbounded window",
                      "content": "per (tenant, writer, readers, labels, thread, actor, content, seq when set), unbounded window"},
            "defaults": {"budget.tokens": DEFAULT_RECALL_BUDGET, "budget.items": 50,
                         "budget.standing": "budget.tokens // 4"},
            "reflect": {"kinds": ["summary"]},
            "standing_context": "load: on_scope memories, admissible-first, ranked against the query, packed first "
                                "within budget.standing (§5.12)",
            "limits": {"max_items": MAX_ITEMS, "max_budget_tokens": MAX_BUDGET},
        }

    # ------------------------------------------------------------ remember
    @staticmethod
    def _parse_time(raw, m_kw):
        et = raw.get("event_time")
        if isinstance(et, dict):
            _check_keys(et, {"start", "end", "granularity"}, "event_time")
            _ts(et.get("end"))
            if et.get("granularity") is not None and not isinstance(et["granularity"], str):
                raise SmartwareError("invalid_parameter", "event_time.granularity must be a string")
            m_kw["event_time"] = _ts(et.get("start"))
            m_kw["meta"]["event_end"] = et.get("end")
            m_kw["meta"]["event_granularity"] = et.get("granularity")
        else:
            m_kw["event_time"] = _ts(et)

    def _build_memory(self, raw: dict, principal: Principal, mode: str) -> Memory:
        _check_keys(raw, _MEM_KEYS, "memory")
        t = principal.tenant
        if not isinstance(raw.get("content"), str) or not raw["content"]:
            raise SmartwareError("invalid_parameter", "content must be a non-empty string")
        kind = raw.get("kind", "event")
        _check_options(raw, texts=("kind", "scope", "thread", "actor"))
        if kind not in KINDS and not kind.startswith("x-"):
            raise SmartwareError("unsupported_parameter", f"kind {kind!r}")
        origin = _enum(raw.get("origin", "observed" if kind in ("event", "document") else "human"), ORIGINS,
                       "origin")
        if raw.get("role") is not None:
            _enum(raw["role"], ROLES, "role")
        load = _enum(raw.get("load", "on_query"), LOADS, "load")
        if "supersedes" in raw:
            _strs(raw["supersedes"], "supersedes")
        if "meta" in raw and not isinstance(raw["meta"], dict):
            raise SmartwareError("invalid_parameter", "meta must be an object")
        if "meta" in raw and _json_depth(raw["meta"], 0) > META_MAX_DEPTH:
            raise SmartwareError("invalid_parameter", f"meta nests deeper than {META_MAX_DEPTH} levels")
        if any(str(k).startswith("_") or k in _DERIVED_META for k in raw.get("meta", {})):
            raise SmartwareError("invalid_parameter", "meta keys starting with '_', and the engine-derived keys "
                           f"{sorted(_DERIVED_META)}, are reserved for the engine")
        if kind == "entity" and "aliases" in raw.get("meta", {}):
            _check_aliases(raw["meta"]["aliases"])
        readers = _strs(raw.get("readers"), "readers", nullable=True)
        writers = _strs(raw.get("writers"), "writers", nullable=True)
        labels = _strs(raw.get("labels", []), "labels")
        derived = [self._in(t, s) for s in _strs(raw.get("derived_from", []), "derived_from")]
        if origin in ("extracted", "inferred") and not derived:
            raise SmartwareError("invalid_parameter", "extracted/inferred memories require derived_from")
        for s in derived:
            src = self.engine.mem.get(s)
            if src is None or not self._can_read(src, principal, ("secret",)):
                raise SmartwareError("forbidden", f"cannot derive from {self._out(t, s)}")
        claim, sources = _claim_and_sources(raw)
        m_kw = {"meta": deepcopy(raw.get("meta", {}))}
        self._parse_time(raw, m_kw)
        if origin != "observed" and not sources:
            sources = [Source(uri=_resource_uri(t, "mem", self._out(t, s))) for s in derived] or \
                      [Source(uri=_resource_uri(t, "principal", principal.id))]
        m = Memory(
            content=raw["content"], kind=kind, tenant=t, scope=raw.get("scope", ""),
            readers=frozenset(readers) if readers is not None else None,
            writers=frozenset(writers) if writers is not None else None,
            actor=raw.get("actor", principal.id), role=raw.get("role") or "", origin=origin,
            thread=raw.get("thread", ""), seq=_int(raw.get("seq", 0), "seq"), observed_at=_clock.now(),
            event_time=m_kw["event_time"], valid_from=_ts(raw.get("valid_from")),
            valid_to=_ts(raw.get("valid_to")), expires_at=_ts(raw.get("expires_at")),
            claim=claim, sources=sources, derived_from=derived, labels=labels, load=load,
            confidence=_num(raw.get("confidence", 1.0), "confidence", 0, 1),
            support=_int(raw.get("support", 1), "support", 0), meta=m_kw["meta"],
        )
        if raw.get("id") is not None:
            cid = raw["id"]
            if not isinstance(cid, str) or not cid or "~" in cid:
                raise SmartwareError("invalid_parameter", "client ids are non-empty strings without '~'")
            if _ENGINE_ID.match(cid):  # an engine id may only name an existing record of this tenant (upsert)
                ex = self.engine.mem.get(cid)
                if ex is None or ex.tenant != t:
                    raise SmartwareError("invalid_parameter", "ids of the form mem_<24 hex> are engine-assigned")
                m.id = cid
            else:
                m.id = f"{cid}~{t}"
        m.meta["_creator"] = principal.id
        if m.actor != principal.id:
            m.meta["_actor_asserted"] = True  # `actor` is client-asserted; `written_by` is authenticated
        if mode == "propose":
            m.status = "draft"
        return m

    @_enveloped
    def remember(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, _REMEMBER_KEYS, "remember")
        _check_options(body, ("allow_reingest",), ("idempotency_key",))
        if body.get("if_version") is not None:
            _int(body["if_version"], "if_version", 1)
        mode = _enum(body.get("mode", "append"), ("append", "upsert", "supersede", "propose"), "mode")
        _enum(body.get("wait", "indexed"), WAITS, "wait")
        if not isinstance(body.get("memories"), list):
            raise SmartwareError("invalid_parameter", "memories must be a list")
        t = principal.tenant
        key = body.get("idempotency_key")
        kk = (t, principal.id, key)
        if key is not None and kk in self._keys:
            return {"ids": self._outl(t, self._keys[kk]), "replayed": True, "stage": "indexed"}
        raws = body["memories"]
        mems = [self._build_memory(raw, principal, mode) for raw in raws]  # validate all first
        # every check runs before any change, so a batch is all-or-nothing
        seen = set()
        for m in mems:
            if m.id in seen:
                raise SmartwareError("invalid_parameter", f"{self._out(t, m.id)} appears twice in one batch")
            seen.add(m.id)
        olds = []
        replacements = set()
        for raw, m in zip(raws, mems, strict=True):
            if not body.get("allow_reingest"):
                # blocked only if the writer could read the retracted record: never reveals others' content
                block = self._block_key(m)
                for bid in self._blocked.get(block, []):
                    bm = self.engine.mem.get(bid)
                    if bm is not None and self._retracted_with(bm, block) and bm.thread == m.thread and bm.actor == m.actor and (
                            self._can_read(bm, principal, ("secret",)) or
                            bm.meta.get("_creator") == principal.id):
                        raise SmartwareError("forbidden", "content was retracted; re-ingest blocked")
                # A purge leaves a marker, so a late retry or sync cannot bring the text back. An upsert under the
                # purged record's own id is how a host restores it on purpose, and stays allowed.
                own = mode == "upsert"
                if (not own and m.id not in self.engine.mem
                        and any(self._may_know(x, principal) for x in self._marks(self._tombstones.get(m.id)))) or any(
                            not (own and x["_iid"] == m.id) for x in self._purge_markers(m, principal)):
                    raise SmartwareError("forbidden",
                                         "content was purged; re-ingest blocked (set allow_reingest to restore it)")
            existing = self.engine.mem.get(m.id)
            if existing is None and body.get("if_version") is not None:
                raise SmartwareError("version_conflict", "record does not exist", current=0)
            if existing is not None:
                if mode != "upsert":
                    raise SmartwareError("version_conflict", f"{self._out(t, m.id)} exists; use mode=upsert with if_version")
                if not self._can_write(existing, principal):
                    raise SmartwareError("forbidden", f"no write access to {self._out(t, m.id)}")
                if body.get("if_version") is None:
                    raise SmartwareError("invalid_parameter", "upsert of an existing record requires if_version")
                if existing.status == "retracted" and not body.get("allow_reingest"):
                    raise SmartwareError("forbidden", "record was retracted; upsert would restore it (set allow_reingest)")
                if body["if_version"] != existing.version:
                    raise SmartwareError("version_conflict", "version mismatch", current=existing.version)
            sup = []
            if mode in ("supersede", "propose") and (mode == "supersede" or raw.get("supersedes")):
                # a proposal may name what it would replace; nothing changes until it is approved (§4.1)
                if m.kind in ("event", "document"):
                    raise SmartwareError("invalid_parameter", "evidence (event/document) is never superseded")
                for old in dict.fromkeys(_strs(raw.get("supersedes", []), "supersedes")):
                    oi = self._in(t, old)
                    om = self.engine.mem.get(oi)
                    if om is None or not self._can_read(om, principal, ("secret",)) or \
                            not self._can_write(om, principal):
                        raise SmartwareError("forbidden", f"cannot supersede {old}")
                    if om.kind in ("event", "document"):
                        raise SmartwareError("invalid_parameter", "evidence (event/document) is never superseded")
                    if mode == "supersede" and oi in replacements:
                        raise SmartwareError("invalid_parameter", "multiple replacements for one record")
                    replacements.add(oi)
                    sup.append(oi)
            olds.append((existing, sup))
        out = []
        for raw, (existing, sup), m in zip(raws, olds, mems, strict=True):
            stale = []
            if existing is not None:
                m.version = existing.version + 1
                m.observed_at = existing.observed_at
                m.meta["_creator"] = existing.meta.get("_creator", principal.id)
                for k in ("_supersedable_by", "_wseq"):
                    if k in existing.meta:
                        m.meta[k] = existing.meta[k]
                for hk in [hk for hk, v in self.engine._hash.items() if v == m.id]:
                    del self.engine._hash[hk]
                stale = self.engine.unchain({m.id})  # the new version may state another claim, or none
                del self.engine.mem[m.id]
                self.engine.order.remove(m.id)
                self.engine.tcount[existing.tenant] -= 1
            else:
                self._detach(m.id, principal)
            if mode == "propose":
                m.supersedes = sup
            # Resolve content replays before touching either side of a replacement.
            replace = mode == "supersede" and bool(sup)
            ids = self.engine.remember(m, principal, chain_only=replace,
                                       dedup_content=raw.get("id") is None and key is None)
            if replace and ids == [m.id]:
                self._apply_replacements(m, sup, principal)
            if ids != [m.id] and existing is not None:
                raise RuntimeError("upsert must store the record under its own id")
            if existing is not None:
                for k in stale:
                    self.engine.resolve_chain(k)
                self.engine.reclose(t, [m.id])
            out += ids
            self._lift_markers(m, principal)
            self._log("remember", ids[0], principal)
        if key is not None:
            self._keys[kk] = out
        return {"ids": self._outl(t, out), "replayed": False, "stage": "indexed"}

    # ------------------------------------------------------------ recall
    @_enveloped
    def recall(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, _RECALL_KEYS, "recall")
        if not isinstance(body.get("query"), str) or not body["query"].strip():
            raise SmartwareError("invalid_parameter", "query must be a non-empty string (an empty query never means 'everything')")
        rejected = [k for k in ("queries", "cursor", "time") if k in body]
        if rejected:  # honoured-or-rejected (P5)
            raise SmartwareError("unsupported_parameter", f"not supported by this engine: {rejected}", parameters=rejected)
        budget = body.get("budget", {"tokens": DEFAULT_RECALL_BUDGET})
        _check_keys(budget, {"tokens", "items", "standing"}, "budget")
        inc = body.get("include", {})
        _check_keys(inc, {"history", "drafts", "neighbours", "explain", "labels"}, "include")
        _check_options(inc, ("history", "drafts", "explain"))
        scope = body.get("scope", {})
        if isinstance(scope, str):
            scope = {"within": scope}
        _check_keys(scope, {"within", "prefer"}, "scope")
        if not isinstance(scope.get("within", ""), str):
            raise SmartwareError("invalid_parameter", "scope.within must be a string")
        prefer = _strs(scope.get("prefer", []), "scope.prefer")
        mode = _enum(body.get("mode", "balanced"), ("fast", "balanced", "deep"), "mode")
        gran = _enum(body.get("granularity", "auto"), ("unit", "span", "thread", "auto"), "granularity")
        kinds, quotas = body.get("kinds"), {}
        if isinstance(kinds, dict):
            quotas = {k: _int(v, f"kinds.{k}", 0) for k, v in kinds.items()}
            kinds = tuple(kinds)
        elif kinds is not None:
            kinds = tuple(_strs(kinds, "kinds"))
        for k in kinds or ():
            if k not in KINDS and not str(k).startswith("x-"):
                raise SmartwareError("unsupported_parameter", f"kind {k!r}")
        tokens = _int(budget.get("tokens", DEFAULT_RECALL_BUDGET), "budget.tokens", hi=MAX_BUDGET)
        if tokens < 50:
            raise SmartwareError("budget_too_small", "budget.tokens must be >= 50")
        items_max = _int(budget.get("items", 50), "budget.items", 1, MAX_ITEMS)
        standing = _int(budget.get("standing", tokens // 4), "budget.standing", 0, tokens)
        nbh = inc.get("neighbours", 0)
        if nbh not in (None, "auto"):
            nbh = _int(nbh, "include.neighbours", 0, 10)
        min_cov = body.get("min_coverage")
        if min_cov is not None:
            min_cov = _num(min_cov, "min_coverage", 0, 1)
        labels = tuple(_strs(inc.get("labels", []), "include.labels"))
        filters = {"labels": labels, "drafts": bool(inc.get("drafts")), "granularity": gran,
                   "neighbours": nbh if isinstance(nbh, int) else 0, "quotas": quotas, "prefer": prefer}
        req = RecallRequest(query=body["query"], principal=principal, tenant=principal.tenant,
                            as_of=_ts(body.get("as_of")) or _clock.now(), known_at=_ts(body.get("known_at")),
                            scope=scope.get("within", ""), kinds=kinds, budget_tokens=tokens,
                            max_items=items_max, include_history=bool(inc.get("history")), filters=filters)
        p = self.engine.p
        t = principal.tenant
        items, used, standing_ids = [], 0, set()

        def emit(pack, is_standing: bool):
            nonlocal used
            view_sup = dict(self.engine._view_sup)  # the claim view of the recall that produced this pack
            for it in pack.items:
                if used + it.tokens > tokens or len(items) >= items_max:
                    continue
                used += it.tokens
                if is_standing:
                    standing_ids.update(it.memory_ids)
                m0 = self.engine.mem.get(it.memory_ids[0])
                sup = []
                for i in it.memory_ids:
                    mi = self.engine.mem.get(i)
                    nxt = view_sup.get(i) if mi is not None and self.engine.in_chain(mi) else (mi.superseded_by if mi
                                                                                              else None)
                    if nxt and self._readable_id(nxt, principal):
                        sup.append(self._out(t, nxt))
                items.append({
                    "ref": _resource_uri(t, "mem", self._out(t, it.memory_ids[0])),
                    "memory_ids": self._outl(t, it.memory_ids),
                    "kind": m0.kind if m0 else "event", "scope": m0.scope if m0 else "", "text": it.text,
                    "tokens": it.tokens, "score": it.score, "why": it.why if inc.get("explain", True) else {},
                    "validity": it.valid, "citations": [self._out(t, c) for c in it.citations], "superseded": sup,
                    **({"standing": True} if is_standing else {}),
                })

        # entities the query names by one of their names (§3.4): search for every name they are known by
        named = self._named_entities(req, principal)
        extra = list(dict.fromkeys(x for ns in named for x in ns if not _phrase_in(x, req.query)))
        if extra:
            req = replace(req, query=f"{req.query} {' '.join(extra)}")
        if mode == "fast":  # declared: no second pass, no learned ranker
            self.engine.p = replace(p, w_prf=0.0, ranker="rrf")
        try:
            # standing context first (§5.12): admissible load: on_scope memories, ranked against the query, in their
            # own share of the budget, whether or not the query names them
            if standing > 0:
                emit(self.engine.recall(replace(req, budget_tokens=standing, filters={
                    **filters, "load": ("on_scope",), "granularity": "unit"})), True)
            pack = self.engine.recall(replace(req, budget_tokens=max(1, tokens - used),
                                              filters={**filters, "standing_ids": standing_ids}))
            emit(pack, False)
        finally:
            self.engine.p = p
        cov = pack.coverage
        abstain = min_cov is not None and cov < min_cov
        if abstain:
            items, used = [], 0
        degraded = [n.split(":", 1)[1] for n in pack.notes if n.startswith("degraded:")]
        uncovered = uncovered_words(body["query"], [i["text"] for i in items], named)
        return {"items": items, "tokens": used, "budget": {"tokens": tokens}, "coverage": cov, "uncovered": uncovered,
                "abstain_hint": abstain,
                "snapshot": pack.snapshot, "degraded": degraded,
                "notes": [n for n in pack.notes if not n.startswith("degraded:")], "tokenizer": self.tokenizer}

    def _named_entities(self, req: RecallRequest, principal: Principal) -> list[list[str]]:
        """Admissible entity records (§3.4) that the query names by their name or an alias, as lists of every name
        each one is known by. Found with the request's own admissibility (access, as_of, known_at, scope), so a name
        the asker cannot read never changes their recall."""
        e, t = self.engine, principal.tenant
        key = f"{e.tmut[t]}|{e.tcount[t]}"
        has = self._alias_gate.get(t)
        if has is None or has[0] != key:
            has = (key, any(m.tenant == t and aliases_of(m) for m in e.mem.values()))
            self._alias_gate[t] = has
        if not has[1]:
            return []
        sub = e.recall(replace(req, kinds=("entity",), budget_tokens=2000, max_items=20,
                               filters={**req.filters, "granularity": "unit", "neighbours": 0, "quotas": {}}))
        out = []
        for it in sub.items:
            m = e.mem.get(it.memory_ids[0])
            if m is None or m.kind != "entity":
                continue
            names = [x for x in [m.content.strip()] + [a.strip() for a in aliases_of(m)] if x]
            if any(_phrase_in(x, req.query) for x in names):
                out.append(list(dict.fromkeys(names)))
            if len(out) >= 8:
                break
        return out

    # ------------------------------------------------------------ profile (load: always)
    @_enveloped
    def profile(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, {"subject", "budget", "as_of"}, "profile")
        b = body.get("budget")
        if not isinstance(b, dict) or not b.get("tokens"):
            raise SmartwareError("invalid_parameter", "profile requires budget.tokens (no unbounded ambient context)")
        _check_keys(b, {"tokens"}, "budget")
        tokens = _int(b["tokens"], "budget.tokens", 1, MAX_BUDGET)
        as_of = _ts(body.get("as_of")) or _clock.now()
        subj = body.get("subject")
        if subj is not None and not isinstance(subj, str):
            raise SmartwareError("invalid_parameter", "subject must be a string")
        view = self._view(principal, as_of)  # same admissibility as recall: ACL, labels, validity, expiry, claims
        prio = {"procedure": 0, "preference": 1, "profile": 2, "fact": 3}
        cands = [self.engine.mem[i] for i in view if self.engine.mem[i].load == "always"]
        cands = [m for m in cands if not (subj and m.claim and m.claim.subject.lower() != subj.lower()
                                          and m.actor != subj)]
        cands.sort(key=lambda m: (prio.get(m.kind, 9), -_clock.epoch(m.valid_from or m.observed_at)))
        lines, used = [], 0
        for m in cands:
            n = count_tokens(m.content) + 2
            if used + n > tokens:
                continue
            used += n
            lines.append({"id": self._out(m.tenant, m.id), "kind": m.kind, "text": m.content})
        return {"items": lines, "tokens": used, "budget": {"tokens": tokens}}

    # ------------------------------------------------------------ get / neighbours / history
    @_enveloped
    def get(self, ids: list[str], principal: Principal, labels: tuple = ()) -> dict:
        """Records by id. Secret-labelled records need include.labels=['secret'] and label:secret, as in recall."""
        out, missing = [], []
        for cid in _strs(ids, "ids"):
            m = self.engine.mem.get(self._in(principal.tenant, cid))
            if m is None or not self._can_read(m, principal, tuple(labels)):  # forbidden and absent look the same
                missing.append(cid)
                continue
            out.append(self._record(m, principal))
        return {"memories": out, "not_found": missing}

    @_enveloped
    def neighbours(self, mem_id: str, before: int, after: int, principal: Principal) -> dict:
        before, after = _int(before, "before", 0, 50), _int(after, "after", 0, 50)
        iid = self._in(principal.tenant, mem_id)
        view = self._view(principal)
        m = self.engine.mem.get(iid)
        if m is None or iid not in view:
            raise SmartwareError("not_found", mem_id)
        if not m.thread:
            same = [m]  # an unthreaded memory has no neighbours
        else:
            same = sorted((self.engine.mem[i] for i in view if self.engine.mem[i].thread == m.thread
                           and self.engine.mem[i].tenant == m.tenant),
                          key=_thread_order)
        idx = [x.id for x in same].index(iid)
        sel = same[max(0, idx - before): idx + after + 1]
        return {"memories": [{"id": self._out(x.tenant, x.id), "actor": x.actor, "content": x.content, "seq": x.seq}
                             for x in sel]}

    @_enveloped
    def thread(self, thread: str, principal: Principal) -> dict:
        """Admissible units of one thread in order (spec §8.2 /threads/{thread}/neighbours)."""
        if not isinstance(thread, str) or not thread:
            raise SmartwareError("invalid_parameter", "thread is a non-empty string")
        view = self._view(principal)
        ms = sorted((self.engine.mem[i] for i in view if self.engine.mem[i].thread == thread),
                    key=_thread_order)
        return {"memories": [{"id": self._out(x.tenant, x.id), "actor": x.actor, "content": x.content, "seq": x.seq}
                             for x in ms]}

    @_enveloped
    def history(self, subject: str, predicate: str, principal: Principal) -> dict:
        if not isinstance(subject, str) or not isinstance(predicate, str):
            raise SmartwareError("invalid_parameter", "subject and predicate are strings")
        chain = [m for m in self.engine.history(subject, predicate, principal.tenant) if self._can_read(m, principal)]
        t = principal.tenant
        return {"versions": [{"id": self._out(t, m.id), "object": m.claim.object, "status": m.status,
                              "version": m.version,
                              "valid_from": m.valid_from.isoformat() if m.valid_from else None,
                              "valid_to": m.valid_to.isoformat() if m.valid_to else None,
                              "superseded_by": self._out(t, m.superseded_by)
                              if m.superseded_by and self._readable_id(m.superseded_by, principal) else None}
                             for m in chain]}

    # ------------------------------------------------------------ link
    @_enveloped
    def link(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, {"type", "from", "to", "valid_from", "valid_to", "sources"}, "link")
        _validate_edge(body)
        e = dict(body)
        for end in ("from", "to"):
            iid = self._in(principal.tenant, body.get(end))
            m = self.engine.mem.get(iid)
            if m is None or not self._can_read(m, principal):
                raise SmartwareError("not_found", str(body.get(end)))
            e[end] = iid
        eid = "edge_" + uuid.uuid4().hex[:16]
        self._edges[eid] = dict(e, id=eid, tenant=principal.tenant)
        return {"id": eid}

    def _edge_visible(self, e: dict, principal: Principal, labels: tuple = ()) -> bool:
        a, b = self.engine.mem.get(e["from"]), self.engine.mem.get(e["to"])
        if "_review" in e:
            now = _clock.now()
            if (not a or not b or e["_review"] != [a.version, b.version] or a.scope != b.scope or
                    any(m.status != "active" or not self.engine.valid_at(m, now)
                        or (m.expires_at is not None and m.expires_at <= now) for m in (a, b))):
                return False
        return bool(e.get("tenant") == principal.tenant and a and b and self._can_read(a, principal, labels)
                    and self._can_read(b, principal, labels))

    def edges(self, mem_id: str, principal: Principal) -> list[dict]:
        iid = self._in(principal.tenant, mem_id)
        t = principal.tenant
        # ordered by (from, to, type), not insertion order: an import inserts in its own order
        out = [dict({k: v for k, v in e.items() if not k.startswith("_")},
                    **{"from": self._out(t, e["from"]), "to": self._out(t, e["to"])})
               for e in self._edges.values() if iid in (e["from"], e["to"]) and self._edge_visible(e, principal)]
        return sorted(out, key=lambda e: (str(e["from"]), str(e["to"]), str(e["type"])))

    # ------------------------------------------------------------ forget
    def _keyed(self, content_hash: str) -> str:
        """A content hash under this store's own secret. Whoever only sees the hash cannot test a guess against it;
        whoever holds the whole store file can, because the secret is in it."""
        return "k:" + hmac.new(self.engine._secret, f"blocked|{content_hash}".encode(), hashlib.sha256).hexdigest()[:32]

    def _block_key(self, m: Memory) -> tuple[str, str]:
        return m.tenant, self._keyed(m.content_hash())

    def _purge_mark(self, m: Memory) -> str:
        """The same, over a form no other thread, actor and content can share."""
        return self._keyed(json.dumps([m.tenant, m.thread, m.actor, m.content]))

    def _block_of(self, m: Memory) -> list[str]:
        """Key and mark of a record's content. A redacted record no longer has its content, so it keeps them."""
        return m.meta.get("_block") or [self._block_key(m)[1], self._purge_mark(m)]

    @staticmethod
    def _marks(tombstone: dict | None) -> list[dict]:
        """What a tombstone blocks. An id can be used again by someone else, so each mark says who may know about it.
        Older stores kept one set of access details for all marks of an id."""
        x = tombstone or {}
        return [y if isinstance(y, dict) else {"mark": y, "creator": x.get("_creator"), "readers": x.get("_readers"),
                                               "labels": x.get("_labels", [])} for y in x.get("_marks", [])]

    def _may_know(self, mark: dict, principal: Principal) -> bool:
        """It wrote the record or could have read it."""
        readers = mark["readers"]
        return mark["creator"] == principal.id or self._can_read(
            Memory(content="", tenant=principal.tenant, labels=list(mark["labels"]),
                   readers=None if readers is None else frozenset(readers)), principal, ("secret",))

    def _purge_markers(self, m: Memory, principal: Principal) -> list[dict]:
        """Tombstones that block this content and that this caller may know about."""
        mark = self._purge_mark(m)
        found = (self._tombstones.get(i) for i in self._blocked.get(self._block_key(m), []))
        return [x for x in found if any(y["mark"] == mark and self._may_know(y, principal) for y in self._marks(x))]

    def _retracted_with(self, m: Memory, key: tuple[str, str]) -> bool:
        """Whether a retracted record was retracted with this content, and not an earlier one that had the same id.
        Older stores did not keep the key of a redacted record."""
        return m.status == "retracted" and ((m.tenant, self._block_of(m)[0]) == key or
                                            (m.content == "[redacted]" and "_block" not in m.meta))

    def _detach(self, mem_id: str, principal: Principal) -> None:
        """Someone else's record is about to take a purged id, so what was derived from the old record must not follow
        the new one."""
        if self._tombstones.get(mem_id, {}).get("_creator") in (None, principal.id):
            return
        for m in self.engine.mem.values():
            if m.tenant == principal.tenant and mem_id in m.derived_from:
                m.derived_from = [x for x in m.derived_from if x != mem_id]

    def _lift_markers(self, m: Memory, principal: Principal) -> None:
        """The owner put purged content back on purpose, so it is no longer unwanted."""
        mark = self._purge_mark(m)
        for x in self._purge_markers(m, principal):
            marks = [y for y in self._marks(x) if y["mark"] != mark or not self._may_know(y, principal)]
            self._tombstones[x["_iid"]] = {**x, "_marks": marks}
            if not any(y["mark"] == mark for y in marks):
                self._unblock(self._block_key(m), x["_iid"])

    def _unblock(self, key: tuple[str, str], mem_id: str) -> None:
        rest = [i for i in self._blocked.get(key, []) if i != mem_id]
        if rest:
            self._blocked[key] = rest
        else:
            self._blocked.pop(key, None)

    @_enveloped
    def forget(self, body: dict, principal: Principal, *, if_version: int | None = None) -> dict:
        _check_keys(body, _FORGET_KEYS, "forget")
        _check_options(body, ("cascade", "dry_run", "allow_reingest"), ("reason",))
        mode = _enum(body.get("mode", "retract"), ("retract", "redact", "purge"), "mode")
        cascade = body.get("cascade", True)
        t = principal.tenant
        ids = []
        for cid in _strs(body.get("ids"), "ids"):
            i = self._in(t, cid)
            m = self.engine.mem.get(i)
            # The creator may remove a secret still covered by its source ACL and write permission.
            if m is None or not (self._can_read(m, principal, ("secret",)) or
                                 (m.meta.get("_creator") == principal.id and self.engine.matches_readers(m, principal))):
                raise SmartwareError("not_found", cid)
            if not self._can_write(m, principal):
                raise SmartwareError("forbidden", f"no write access to {cid}")
            if if_version is not None and m.version != if_version:
                raise SmartwareError("version_conflict", "version mismatch", current=m.version)
            ids.append(i)
        affected = self.engine.cascade_set(ids, cascade)
        # the caller sees only what it may read; cascaded records it cannot read are still forgotten (M28)
        visible = sorted(self._out(t, i) for i in affected if self._readable_id(i, principal))
        if body.get("dry_run"):
            return {"dry_run": True, "affected": visible}
        if not body.get("allow_reingest"):
            for i in affected:
                m = self.engine.mem.get(i)
                if m is not None:
                    ids_blocked = self._blocked[t, self._block_of(m)[0]]
                    if i not in ids_blocked:
                        ids_blocked.append(i)
        markers = {}
        for i in affected if mode != "retract" else ():
            m = self.engine.mem.get(i)
            if m is None:
                continue
            key, mark = self._block_of(m)
            if mode == "redact":
                if not body.get("allow_reingest"):
                    m.meta["_block"] = [key, mark]  # the content goes, and a later purge needs these
                continue
            # Who may be told about it, but nothing of what it said.
            own = {"mark": mark, "creator": m.meta.get("_creator"), "readers": None if m.readers is None else sorted(m.readers),
                   "labels": [x for x in m.labels if x == "secret"]}
            marks = [x for x in self._marks(self._tombstones.get(i)) if x != own and not (
                body.get("allow_reingest") and x["mark"] == mark and self._may_know(x, principal))]
            if not body.get("allow_reingest"):
                marks.append(own)
            elif not any(x["mark"] == mark for x in marks):
                self._unblock((t, key), i)
            markers[i] = {"_creator": own["creator"], "_marks": marks}
        self.engine.apply_forget(affected, mode, principal, body.get("reason", ""))
        if mode != "retract":
            self._feedback = [f for f in self._feedback if f.get("target") not in affected]
        for i in affected:
            self._log(f"forget:{mode}", i, principal, reason=str(body.get("reason", "")))
            if mode == "purge":
                self._tombstones[i] = {"id": self._out(t, i), "_iid": i, "tenant": t, "at": _clock.now().isoformat(),
                                       **markers.get(i, {}), "_until": len(self._changes[t])}
        if mode == "purge":  # a purged record takes its edges with it (a re-used id must not inherit them)
            gone = set(affected)
            for eid in [k for k, e in self._edges.items() if e.get("from") in gone or e.get("to") in gone]:
                del self._edges[eid]
        return {"dry_run": False, "affected": visible}

    # ------------------------------------------------------------ feedback / approval
    @_enveloped
    def feedback(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, {"target", "signal", "draft", "final", "note"}, "feedback")
        _check_options(body, texts=("draft", "final", "note"))
        _enum(body.get("signal"), ("used", "helpful", "wrong", "outdated", "draft_final"), "signal")
        t = principal.tenant
        m = self.engine.mem.get(self._in(t, body.get("target")))
        if m is None or not self._can_read(m, principal):
            raise SmartwareError("not_found", str(body.get("target")))
        self._feedback.append(dict(body, target=m.id, actor=principal.id, at=_clock.now().isoformat()))
        out = {"recorded": True}
        if body["signal"] == "draft_final" and body.get("draft") and body.get("final"):
            rule = _rule_from_diff(body["draft"], body["final"])
            if rule:
                r = self.remember({"memories": [{"kind": "procedure", "content": rule, "origin": "inferred",
                                                 "derived_from": [self._out(t, m.id)], "load": "on_scope",
                                                 "scope": m.scope}],
                                   "mode": "propose"}, principal)
                out["rule_candidate"] = r["ids"][0]
        return out

    def _apply_replacements(self, m: Memory, targets: list[str], principal: Principal) -> None:
        m.supersedes = targets
        for oid in targets:
            old = self.engine.mem[oid]
            old.status, old.superseded_by = "superseded", m.id
            old.valid_to = m.valid_from or m.event_time or _clock.now()
            old.meta["_explicit_superseded"] = True
            old.version += 1
            self._log("supersede", oid, principal)
        if m.claim is not None and m.kind not in ("event", "document"):
            self.engine._supersede(m, principal)

    @_enveloped
    def approve(self, mem_id: str, principal: Principal) -> dict:
        iid = self._in(principal.tenant, mem_id)
        m = self.engine.mem.get(iid)
        if m is None or m.status != "draft" or not self._can_read(m, principal, ("secret",)):
            raise SmartwareError("not_found", mem_id)
        if not (self._can_write(m, principal) or "approver" in principal.groups):
            raise SmartwareError("forbidden", "approval requires write access or the approver role")
        m.status = "active"
        m.version += 1
        current = []
        for oid in m.supersedes:
            old = self.engine.mem.get(oid)
            if (old and old.status == "active" and self._can_read(old, principal, ("secret",))
                    and (self._can_write(old, principal) or "approver" in principal.groups)):
                current.append(oid)
        self._apply_replacements(m, current, principal)
        self.engine.touch(m.tenant)
        self._log("approve", iid, principal)
        return {"id": mem_id, "status": "active", "version": m.version}

    # ------------------------------------------------------------ reflect (deterministic consolidation)
    @_enveloped
    def reflect(self, body: dict, principal: Principal) -> dict:
        _check_keys(body, {"scope", "threads", "kinds", "ids"}, "reflect")
        kinds = _strs(body.get("kinds", ["summary"]), "kinds")
        if set(kinds) != {"summary"}:  # no Model port in the reference engine: extraction kinds are rejected (P5)
            raise SmartwareError("unsupported_parameter", "this engine's reflect produces summaries only", parameters=["kinds"])
        if "ids" in body:
            raise SmartwareError("invalid_parameter", "ids selects the messages to extract from (extraction kinds only)")
        sc = body.get("scope", "")
        if not isinstance(sc, str):
            raise SmartwareError("invalid_parameter", "scope must be a string")
        sc = sc.rstrip("/")
        job = "job_" + uuid.uuid4().hex[:12]
        made = []
        threads, summaries = defaultdict(list), defaultdict(list)
        now = _clock.now()
        want = set(_strs(body["threads"], "threads")) if "threads" in body else None
        for m in self.engine.mem.values():
            if want is not None and m.thread not in want:
                continue
            if sc and not (m.scope == sc or m.scope.startswith(sc + "/")):
                continue
            if (m.status != "active" or not self._can_read(m, principal) or not self.engine.valid_at(m, now)
                    or (m.expires_at and m.expires_at <= now)):
                continue
            if m.kind in ("event", "document"):
                threads[m.scope, m.thread].append(m)
            elif m.kind == "summary" and m.origin == "extracted" and m.meta.get("_creator") == "system" and m.derived_from:
                # An earlier summary may have been created before the source changed scopes.
                source = self.engine.mem.get(m.derived_from[0])
                if source is not None and source.tenant == principal.tenant:
                    summaries[source.scope, source.thread].append(m)
        sysp = Principal("system", frozenset({"*"}), tenant=principal.tenant)
        for (scope, th), ms in sorted(threads.items()):
            ms.sort(key=_thread_order)
            cursor = json.dumps([scope, th, [(m.id, m.version, m.observed_at.isoformat()) for m in ms]])
            key = "reflect:" + hashlib.sha1(cursor.encode()).hexdigest()[:16]
            replay = self._keys.get((principal.tenant, "system", key))
            acl = None
            for m in ms:
                if m.readers is not None:
                    acl = set(m.readers) if acl is None else acl & set(m.readers)
            readers = None if acl is None else frozenset(acl)
            # a new summary replaces only summaries with exactly its audience (never one the asker cannot read)
            evidence = {m.id for m in ms}
            previous = [x for x in summaries[scope, th] if x.readers == readers and evidence.issuperset(x.derived_from)]
            if replay:
                # A narrower pass may have created the replacement without permission to retire its predecessor.
                current = next((x for x in previous if x.id == replay[0] and x.scope == scope and x.thread == th), None)
                moved = [x.id for x in previous if x.scope != scope or x.thread != th]
                if current and moved:
                    links = current.supersedes
                    self._apply_replacements(current, moved, sysp)
                    current.supersedes = list(dict.fromkeys(links + moved))
                    current.version += 1
                    self.engine.touch(principal.tenant)
                    self._log("remember", current.id, sysp)
                continue
            prev = [x.id for x in previous]
            expires = min((d for m in ms for d in (m.expires_at, m.valid_to) if d), default=None)
            r = self.remember({"memories": [{"kind": "summary", "content": _extractive_summary(ms),
                                             "origin": "extracted", "derived_from": [m.id for m in ms], "thread": th,
                                             "supersedes": prev, "scope": scope,
                                             "expires_at": expires.isoformat() if expires else None,
                                             "sources": [{"uri": _resource_uri(principal.tenant, "thread", th)}],
                                             "event_time": (ms[-1].event_time or ms[-1].observed_at).isoformat()}],
                               "mode": "supersede" if prev else "append", "idempotency_key": key}, sysp)
            made.extend(i for i in r["ids"] if self._readable_id(i, principal))
        self._jobs[job] = {"status": "completed", "created": list(made), "tenant": principal.tenant, "owner": principal.id}
        return {"job": job, "status": "completed", "created": made}

    @_enveloped
    def job(self, job_id: str, principal: Principal) -> dict:
        j = self._jobs.get(job_id)
        if j is None or j["tenant"] != principal.tenant or j.get("owner") != principal.id:
            raise SmartwareError("not_found", str(job_id))
        result = dict(j)
        del result["owner"]
        for key in ("created", "replaced", "proposed"):
            if key in result:
                result[key] = [i for i in result[key] if self._readable_id(self._in(principal.tenant, i), principal)]
        return result

    # ------------------------------------------------------------ changes / audit
    @_enveloped
    def changes(self, cursor: int, principal: Principal, limit: int = 500) -> dict:
        cursor, limit = _int(cursor, "cursor", 0), _int(limit, "limit", 1, 100_000)
        feed = self._changes.get(principal.tenant, [])
        out = []
        auditor = "auditor" in principal.groups
        for c in feed[cursor: cursor + limit]:
            m = self.engine.mem.get(c["_iid"])
            if not auditor and (m is None or not self._can_read(m, principal) or self._before_purge(c)):
                continue
            out.append({k: v for k, v in c.items() if not k.startswith("_")})
        return {"changes": out, "cursor": min(len(feed), cursor + limit)}  # per-tenant cursor

    def _before_purge(self, change: dict) -> bool:
        """The change belongs to a purged record, even if its id is in use again. Older stores did not record where
        the purge was."""
        until = self._tombstones.get(change["_iid"], {}).get("_until")
        return change["op"] == "forget:purge" if until is None else change["cursor"] <= until

    @_enveloped
    def audit_log(self, principal: Principal) -> dict:
        if "auditor" not in principal.groups:
            raise SmartwareError("forbidden", "audit requires the auditor role")
        t = principal.tenant
        ids = {i for i, m in self.engine.mem.items() if m.tenant == t} | \
              {x["_iid"] for x in self._tombstones.values() if x["tenant"] == t}
        return {"entries": [dict(a, id=self._out(t, a["id"])) for a in self.engine.audit if a["id"] in ids]}

    # ------------------------------------------------------------ export / import (§8.3)
    @_enveloped
    def export(self, principal: Principal) -> dict:
        t = principal.tenant
        # secret-labelled records are exported only to principals holding label:secret (or admins)
        # Preserve the ranking tie-break order when importing this bundle.
        internal = is_admin(principal)
        mems = (self.engine.mem[i] for i in self.engine.order)
        lines = [json.dumps(self._record(m, principal, internal=internal), sort_keys=True, default=str)
                 for m in mems if m.tenant == t and self._can_read(m, principal, ("secret",))]
        edges = [json.dumps({k: v for k, v in dict(e, **{"from": self._out(t, e["from"]), "to": self._out(t, e["to"])}).items()
                             if not k.startswith("_")}, sort_keys=True)
                 for e in sorted(self._edges.values(), key=lambda e: e["id"]) if self._edge_visible(e, principal, ("secret",))]
        manifest = {"spec": SPEC_VERSION, "tenant": t, "count": len(lines),
                    "sha256": hashlib.sha256("\n".join(lines).encode()).hexdigest(),
                    "tombstones": [{k: x[k] for k in sorted(x) if not k.startswith("_")}
                                   for x in sorted(self._tombstones.values(), key=lambda x: x["id"]) if internal and x["tenant"] == t]}
        return {"manifest": manifest, "memories.jsonl": "\n".join(lines), "edges.jsonl": "\n".join(edges)}

    @_enveloped
    def import_(self, bundle: dict, principal: Principal) -> dict:
        """Lossless import (M62). Restricted to tenant administrators, because it carries engine-set fields such as
        observed_at. Every record and edge must belong to the importing tenant; closure, labels, de-duplication and
        claim chains are re-applied; ids that collide with another tenant's engine ids are remapped (id_map)."""
        if not is_admin(principal):
            raise SmartwareError("forbidden", "import requires the tenant admin role")
        t = principal.tenant
        if not isinstance(bundle, dict) or not isinstance(bundle.get("memories.jsonl"), str):
            raise SmartwareError("invalid_parameter", "bundle needs memories.jsonl")
        edges = bundle.get("edges.jsonl", "")
        if not isinstance(edges, str):
            raise SmartwareError("invalid_parameter", "edges.jsonl must be a string")
        man = bundle.get("manifest", {})
        if not isinstance(man, dict):
            raise SmartwareError("invalid_parameter", "manifest must be an object")
        if man.get("tenant", t) != t:
            raise SmartwareError("forbidden", "bundle tenant mismatch")
        try:
            rows = [json.loads(l) for l in bundle["memories.jsonl"].split("\n") if l.strip()]
            edge_rows = [json.loads(l) for l in edges.split("\n") if l.strip()]
        except ValueError as e:
            raise SmartwareError("invalid_parameter", f"bad bundle line: {e}")
        if "count" in man and (type(man["count"]) is not int or man["count"] != len(rows)):
            raise SmartwareError("invalid_parameter", "bundle count mismatch")
        if "sha256" in man and man["sha256"] != hashlib.sha256(bundle["memories.jsonl"].encode()).hexdigest():
            raise SmartwareError("invalid_parameter", "bundle hash mismatch")
        ids = set()
        for d in rows:
            if (not isinstance(d, dict) or not isinstance(d.get("id"), str) or not d["id"] or "~" in d["id"]
                    or d["id"] in ids or _has_invalid_value(d) or not isinstance(d.get("content"), str)
                    or not isinstance(d.get("meta", {}), dict)
                    or (d.get("superseded_by") is not None and not isinstance(d["superseded_by"], str))):
                raise SmartwareError("invalid_parameter", "invalid or duplicate memories.jsonl record")
            ids.add(d["id"])
            if _json_depth(d.get("meta"), 0) > META_MAX_DEPTH:
                raise SmartwareError("invalid_parameter", "meta too deep")
            _claim_and_sources(d)
            _check_options(d, texts=("kind", "scope", "thread", "actor", "role"))
            if "kind" in d and not d["kind"].startswith("x-"):
                _enum(d["kind"], KINDS, "kind")
            for key, values in (("origin", ORIGINS), ("load", LOADS), ("status", STATUSES)):
                if key in d:
                    _enum(d[key], values, key)
            for key in ("observed_at", "event_time", "valid_from", "valid_to", "expires_at"):
                _ts(d.get(key))
            meta = d.get("meta", {})
            _check_options(meta, ("_explicit_superseded",), ("_creator", "_idempotency_key"))
            if d.get("kind") == "entity" and "aliases" in meta:
                _check_aliases(meta["aliases"])
            if "entities" in meta:
                _strs(meta["entities"], "meta.entities")
            if "time_refs" in meta:
                refs = meta["time_refs"]
                if not isinstance(refs, list) or not all(isinstance(pair, list) and len(pair) == 2 and
                                                         all(isinstance(x, str) for x in pair) for pair in refs):
                    raise SmartwareError("invalid_parameter", "meta.time_refs must be a list of string pairs")
            _ts(meta.get("_valid_to"))
            if "version" in d:
                _int(d["version"], "version", 1)
            if "seq" in d:
                _int(d["seq"], "seq")
            if "support" in d:
                _int(d["support"], "support", 0)
            if "confidence" in d:
                _num(d["confidence"], "confidence", 0, 1)
            for key in ("supersedes", "derived_from", "labels", "readers", "writers"):
                if key in d:
                    _strs(d[key], key, nullable=key in ("readers", "writers"))
            if "_supersedable_by" in meta:
                _strs(meta["_supersedable_by"], "_supersedable_by")
            if "_wseq" in meta:
                _int(meta["_wseq"], "_wseq", 0, 2**53 - 2)
        ids.clear()
        for edge in edge_rows:
            if (not isinstance(edge, dict) or _has_invalid_value(edge)
                    or not all(isinstance(edge.get(k), str) and edge[k] for k in ("from", "to"))
                    or ("id" in edge and (not isinstance(edge["id"], str) or not edge["id"] or edge["id"] in ids))):
                raise SmartwareError("invalid_parameter", "invalid or duplicate edge")
            _validate_edge(edge)
            if "id" in edge:
                ids.add(edge["id"])
        tomb_rows = man.get("tombstones", [])
        if not isinstance(tomb_rows, list):
            raise SmartwareError("invalid_parameter", "manifest.tombstones is a list of objects with a string id")
        ids.clear()
        for tomb in tomb_rows:
            if (not isinstance(tomb, dict) or not isinstance(tomb.get("id"), str) or not tomb["id"]
                    or "~" in tomb["id"] or tomb["id"] in ids or _has_invalid_value(tomb)):
                raise SmartwareError("invalid_parameter", "invalid or duplicate tombstone")
            if tomb.get("tenant", t) != t:
                raise SmartwareError("forbidden", "tombstone tenant mismatch")
            ids.add(tomb["id"])
        id_map: dict[str, str] = {}

        def conv(x):
            if x in id_map:
                return id_map[x]
            if _ENGINE_ID.match(x):
                o = self.engine.mem.get(x)
                return x if o is None or o.tenant == t else id_map.setdefault(x, _remap_id(t, x))
            return f"{x}~{t}"
        for d in rows:
            if d.get("tenant", t) != t:
                raise SmartwareError("forbidden", "bundle tenant mismatch")
        for e in edge_rows:
            if e.get("tenant", t) != t:
                raise SmartwareError("forbidden", "edge tenant mismatch")
        n, keys = 0, set()
        built = []
        for d in rows:
            d = dict(d)
            d.pop("written_by", None)
            d["tenant"] = t
            d["id"] = conv(d["id"])
            d["supersedes"] = [conv(x) for x in d.get("supersedes", [])]
            d["superseded_by"] = conv(d["superseded_by"]) if d.get("superseded_by") else None
            d["derived_from"] = [conv(x) for x in d.get("derived_from", [])]
            meta = dict(d.get("meta", {}))
            meta.pop("_review", None)
            meta.pop("_block", None)
            if "_supersedable_by" in meta:
                meta["_supersedable_by"] = [conv(x) for x in meta["_supersedable_by"]]
            d["meta"] = meta
            try:
                built.append(Memory.from_json(d))
            except (TypeError, ValueError, KeyError) as e:
                raise SmartwareError("invalid_parameter", f"bad record: {e}")
        # check edges before changing anything: each endpoint is in the bundle or already in this tenant
        incoming = {m.id for m in built}
        for m in built:
            if m.tenant != t:
                raise SmartwareError("forbidden", "bundle tenant mismatch")
        for e in edge_rows:
            for end in (conv(e["from"]), conv(e["to"])):
                o = self.engine.mem.get(end)
                if end not in incoming and not (o and o.tenant == t):
                    raise SmartwareError("invalid_parameter", "edge endpoints must exist in this tenant")
        for m in built:
            if m.id in self.engine.mem:
                continue
            self.engine._wseq = max(self.engine._wseq, m.meta.get("_wseq", 0))
            got = self.engine.remember(m, Principal(m.meta.get("_creator", "system"), tenant=t),
                                       chain_only=True, dedup_content=False)
            if got and got[0] == m.id:
                n += 1
                if m.claim is not None:
                    keys.add((t, m.claim.key()))
        self.engine.reclose(t, [m.id for m in built])
        for k in keys:
            self.engine.resolve_chain(k)
        for e in edge_rows:
            e = dict(e)
            e.pop("_review", None)
            e["from"], e["to"] = conv(e["from"]), conv(e["to"])
            a, b = self.engine.mem.get(e["from"]), self.engine.mem.get(e["to"])
            if not (a and b and a.tenant == t and b.tenant == t):
                raise SmartwareError("invalid_parameter", "edge endpoints must exist in this tenant")
            eid = e.get("id") or "edge_" + uuid.uuid4().hex[:16]
            if eid in self._edges and self._edges[eid].get("tenant") != t:
                eid = "edge_" + uuid.uuid4().hex[:16]
            self._edges[eid] = dict(e, id=eid, tenant=t)
        for x in tomb_rows:
            iid = conv(x["id"])
            if iid in self._tombstones and self._tombstones[iid].get("tenant") != t:
                iid = id_map.setdefault(x["id"], _remap_id(t, x["id"]))
            self._tombstones[iid] = {**self._tombstones.get(iid, {}), **{k: v for k, v in x.items() if not k.startswith("_")},
                                     "_iid": iid, "tenant": t}  # keeps our own markers
        self.engine.touch(t)
        return {"imported": n, "id_map": {k: self._out(t, v) for k, v in id_map.items()}}

    # ------------------------------------------------------------ persistence (reference servers)
    def save(self, path: str):
        """Full server state (records, idempotency keys, re-ingest blocks, change feeds, audit log) in a SQLite file
        (smartware/store.py, schema smartware-store-1), written in one transaction."""
        from . import store
        store.save(self, path)

    def load(self, path: str):
        from . import store
        if not store.is_sqlite(path):
            raise ValueError(f"{path} is not a Smartware SQLite store")
        store.load(self, path)


# ---------------------------------------------------------------- deterministic helpers
def _extractive_summary(ms: list[Memory], k: int = 5) -> str:
    sents = []
    for m in ms:
        for s in sentences(m.content):
            if len(s.split()) >= 5:
                sents.append((m.seq, f"{m.actor}: {s}" if m.actor else s))
    if not sents:
        return " ".join(m.content for m in ms)[:400]
    df = Counter(t for _, s in sents for t in set(terms(s)))
    cent = Counter()
    for _, s in sents:
        cent.update(terms(s))
    scored = []
    for i, (seq, s) in enumerate(sents):
        ts = set(terms(s))
        scored.append((sum(cent[t] / (1 + df[t]) for t in ts) / (1 + len(ts) ** 0.5), i))
    keep = sorted(i for _, i in sorted(scored, reverse=True)[:k])
    return " ".join(sents[i][1] for i in keep)


def _rule_from_diff(draft: str, final: str) -> str | None:
    d, f = set(re.findall(r"\w+", draft.lower())), set(re.findall(r"\w+", final.lower()))
    removed, added = sorted(d - f)[:8], sorted(f - d)[:8]
    if not removed and not added:
        return None
    parts = []
    if removed:
        parts.append("avoid: " + ", ".join(removed))
    if added:
        parts.append("prefer: " + ", ".join(added))
    ratio = len(final) / max(1, len(draft))
    if ratio < 0.8:
        parts.append(f"keep it about {int(ratio * 100)}% of the draft length")
    return "When drafting similar content, " + "; ".join(parts) + "."
