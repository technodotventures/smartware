"""A LangGraph ``BaseStore``-compatible store backed by Smartware (adapter level L2).

Mapping:

* a namespace tuple becomes a scope path under ``scope_root`` (``("users", "u1")`` is ``langgraph/users/u1``), so
  a search on a namespace prefix is a recall within that scope, filtered before ranking by the server;
* a key becomes part of a client id, and the value round-trips through ``meta`` unchanged;
* ``put`` is an append or an upsert guarded by ``if_version``; ``delete`` is a forget.

What the LangGraph interface cannot carry, and so comes from constructor config instead: ``as_of`` (or the pinned
time of a run-scoped client), the recall budget, and who may read new items. The principal is never configurable:
it comes from the client's credential.

Install the langgraph extra for the native BaseStore and operation types.
"""
from __future__ import annotations

import asyncio
import datetime as _dt
import urllib.parse
import uuid
from typing import Any
from collections.abc import Iterable, Sequence

from langgraph.store.base import BaseStore, GetOp, Item, ListNamespacesOp, PutOp, SearchItem, SearchOp, get_text_at_path

from .client import SmartwareClient, _UNSET, utc_now
from .errors import NotFoundError, VersionConflictError
from .types import Memory

LEVEL = "L2"
#: what this adapter cannot do through the LangGraph interface, reported by ``capabilities()``
DECLARED_LOSSES = (
    "as_of: per-call time travel has no place in the interface; set as_of in the constructor or use a run client",
    "budget: per-call token budgets have no place in the interface; set budget_tokens in the constructor",
    "ttl: not supported (supports_ttl is False); records can still expire through expires_at set by other writers",
    "get: reads the current record; the HTTP binding has no as_of on get",
)


def _enc(s: str) -> str:
    # percent-encode a namespace label or key so "/" never splits a segment and "~" (reserved by Smartware ids) never
    # appears; quote() leaves "~" alone, so encode it by hand
    return urllib.parse.quote(s, safe="").replace("~", "%7E")


def _ts(s: str | None) -> _dt.datetime:
    if not s:
        return _dt.datetime.now(_dt.UTC)
    d = _dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    return d if d.tzinfo else d.replace(tzinfo=_dt.UTC)


def _text(value: Any, fields: Sequence[str] | None) -> str:
    """The text recall indexes for a value: the named fields, or the whole value, as plain ``key: value`` lines."""
    def flat(v: Any, prefix: str = "") -> list[str]:
        if isinstance(v, dict):
            out: list[str] = []
            for k, x in v.items():
                out += flat(x, f"{prefix}{k}: " if not isinstance(x, (dict, list)) else f"{prefix}{k} ")
            return out
        if isinstance(v, list):
            return [s for x in v for s in flat(x, prefix)]
        return [f"{prefix}{v}"] if v is not None and v != "" else []

    if fields is not None and "$" not in fields:
        return "\n".join(text for field in fields if field for text in get_text_at_path(value, field))
    return "\n".join(flat(value))


_OPS = {"$eq": lambda a, b: a == b, "$ne": lambda a, b: a != b,
        "$gt": lambda a, b: a is not None and a > b, "$gte": lambda a, b: a is not None and a >= b,
        "$lt": lambda a, b: a is not None and a < b, "$lte": lambda a, b: a is not None and a <= b}


def _matches(value: dict[str, Any], flt: dict[str, Any] | None) -> bool:
    for k, want in (flt or {}).items():
        cur: Any = value
        for p in k.split("."):
            cur = cur.get(p) if isinstance(cur, dict) else None
        if isinstance(want, dict) and want and all(o in _OPS for o in want):
            try:
                if not all(_OPS[o](cur, w) for o, w in want.items()):
                    return False
            except TypeError:
                return False
        elif cur != want:
            return False
    return True


def _ns_match(ns: tuple[str, ...], pattern: tuple[str, ...], suffix: bool) -> bool:
    if len(pattern) > len(ns):
        return False
    part = ns[len(ns) - len(pattern):] if suffix else ns[:len(pattern)]
    return all(p == "*" or p == n for p, n in zip(pattern, part))


class SmartwareStore(BaseStore):
    """LangGraph store on Smartware.

    ``client``: a ``SmartwareClient`` (a run client pins ``as_of`` for searches). ``scope_root``: the scope every
    namespace sits under. ``budget_tokens`` and ``as_of``: recall settings the interface has no place for.
    ``readers`` / ``audience``: who can read new items (default: only you). ``kind``: the record kind items are
    stored as. ``index_fields``: value fields to index for search (default: the whole value). ``per_principal_keys``:
    give each principal its own key space (default ``True``; client ids are unique per tenant, so without it two
    users writing the same namespace and key would collide).
    """

    supports_ttl = False
    level = LEVEL

    def __init__(self, client: SmartwareClient, *, scope_root: str = "langgraph", budget_tokens: int = 2000,
                 as_of: str | None = None, recall_mode: str | None = None, readers: Any = _UNSET,
                 audience: str | None = None, kind: str = "document", index_fields: Sequence[str] | None = None,
                 per_principal_keys: bool = True, delete_mode: str = "retract") -> None:
        if not isinstance(client, SmartwareClient):
            raise TypeError("client must be a SmartwareClient")
        if not scope_root.strip("/") or "~" in scope_root:
            raise ValueError("scope_root must be a non-empty path without '~'")
        self.client = client
        self.scope_root = scope_root.strip("/")
        self.budget_tokens = budget_tokens
        self.as_of = as_of
        self.recall_mode = recall_mode
        # A one-shot iterable must supply the same permissions on every put and conflict retry.
        self._readers = tuple(readers) if isinstance(readers, Iterable) and not isinstance(readers, str) else readers
        self._audience = audience
        self.kind = kind
        self.index_fields = list(index_fields) if index_fields is not None else None
        self.per_principal_keys = per_principal_keys
        self.delete_mode = delete_mode

    # ------------------------------------------------------------------ declared level
    def capabilities(self) -> dict[str, Any]:
        return {"adapter": "langgraph", "level": LEVEL, "losses": list(DECLARED_LOSSES)}

    # ------------------------------------------------------------------ mapping
    def _scope(self, namespace: Sequence[str]) -> str:
        return "/".join([self.scope_root] + [_enc(s) for s in namespace])

    def _id(self, namespace: tuple[str, ...], key: str) -> str:
        base = f"{self._scope(namespace)}#{_enc(key)}"
        return f"lg:{_enc(self.client.principal)}:{base}" if self.per_principal_keys else f"lg:{base}"

    @staticmethod
    def _check_ns(namespace: Any, allow_empty: bool = False) -> tuple[str, ...]:
        if isinstance(namespace, str) or not isinstance(namespace, (tuple, list)):
            raise TypeError("namespace is a tuple of strings")
        ns = tuple(namespace)
        if not ns and not allow_empty:
            raise ValueError("namespace cannot be empty")
        if not all(isinstance(s, str) and s for s in ns):
            raise ValueError("namespace labels are non-empty strings")
        return ns

    def _item(self, m: Memory, score: float | None = None, search: bool = False) -> Item | None:
        lg = m.meta.get("lg")
        if not isinstance(lg, dict) or m.status != "active":
            return None
        ns = lg.get("namespace")
        if (not isinstance(ns, list) or not ns or any(not isinstance(x, str) or not x for x in ns)
                or not isinstance(lg.get("key"), str) or not isinstance(lg.get("value"), dict)
                or m.scope != self._scope(ns)):
            return None
        created = _ts(m.observed_at)
        updated = _ts(lg.get("updated_at")) if lg.get("updated_at") else created
        ns, key, value = tuple(ns), lg["key"], lg["value"]
        if search:
            return SearchItem(namespace=ns, key=key, value=value, created_at=created, updated_at=updated, score=score)
        return Item(value=value, key=key, namespace=ns, created_at=created, updated_at=updated)

    # ------------------------------------------------------------------ operations
    def _get(self, op: GetOp) -> Item | None:
        ns = self._check_ns(op.namespace)
        try:
            m = self.client.advanced.get(self._id(ns, op.key))
        except NotFoundError:
            return None
        it = self._item(m)
        return it if it is not None and it.namespace == ns and it.key == op.key else None

    def _put(self, op: PutOp) -> None:
        ns = self._check_ns(op.namespace)
        if not isinstance(op.key, str) or not op.key:
            raise ValueError("key is a non-empty string")
        if op.ttl is not None:
            raise NotImplementedError("SmartwareStore does not support ttl (supports_ttl is False)")
        mid = self._id(ns, op.key)
        if op.value is None:  # delete
            try:
                self.client.forget(mid, mode=self.delete_mode, allow_reingest=True, reason="langgraph delete")
            except NotFoundError:
                pass
            return
        if not isinstance(op.value, dict):
            raise TypeError("value must be a dict")
        index = op.index
        fields = list(index) if isinstance(index, (list, tuple)) else self.index_fields
        text = _text(op.value, fields) if index is not False else ""
        mem: dict[str, Any] = {
            "id": mid, "kind": self.kind, "content": text.strip() or op.key, "scope": self._scope(ns),
            # one thread per item: Smartware de-duplicates identical content per thread, and two items may hold the same value
            "thread": mid,
            "meta": {"lg": {"namespace": list(ns), "key": op.key, "value": op.value, "indexed": index is not False,
                            "updated_at": utc_now()}},
        }
        kw: dict[str, Any] = {}
        if self._readers is not _UNSET:
            kw["readers"] = self._readers
        if self._audience is not None:
            kw["audience"] = self._audience
        for attempt in range(3):
            try:
                cur = self.client.advanced.get(mid)
            except NotFoundError:
                cur = None
            try:
                key = f"lg:{uuid.uuid4().hex}"  # one logical write: transport retries are safe
                if cur is None:
                    self.client.remember(mem, idempotency_key=key, **kw)
                else:
                    m2, kw2 = dict(mem), dict(kw)
                    if not kw:  # no store-wide audience configured: an update keeps the item's readers
                        if cur.readers is None:
                            kw2["audience"] = "tenant"
                        else:
                            m2["readers"] = list(cur.readers)
                    self.client.remember(m2, mode="upsert", if_version=cur.version, idempotency_key=key,
                                         allow_reingest=cur.status == "retracted", **kw2)
                return
            except VersionConflictError:
                if attempt == 2:
                    raise

    def _search(self, op: SearchOp) -> list[SearchItem]:
        ns = self._check_ns(op.namespace_prefix, allow_empty=True)
        scope = self._scope(ns)
        limit, offset = op.limit, op.offset
        if limit < 0 or offset < 0:
            raise ValueError("limit and offset must be nonnegative")
        if not limit:
            return []
        flt = op.filter or None
        out: list[SearchItem] = []
        if op.query and op.query.strip():
            want = 200 if flt else min(200, max(1, offset + limit))
            pack = self.client.recall(op.query, scope=scope, kinds=[self.kind], budget_tokens=self.budget_tokens,
                                      budget_items=want, granularity="unit", as_of=self.as_of, mode=self.recall_mode)
            if flt:
                self.client._degraded("langgraph.search", ["langgraph:filter_applied_after_recall"])
            seen = set()
            for ci in pack.items:
                if ci.id in seen:
                    continue
                seen.add(ci.id)
                try:
                    m = self.client.advanced.get(ci.id)
                except NotFoundError:
                    continue
                it = self._item(m, ci.score, search=True)
                if it is None or not (m.meta.get("lg") or {}).get("indexed", True) or not _matches(it.value, flt):
                    continue
                out.append(it)  # type: ignore[arg-type]
            return out[offset:offset + limit]
        for m in self.client.advanced.iter_list(scope=scope, kinds=[self.kind]):
            it = self._item(m, None, search=True)
            if it is None or not _matches(it.value, flt):
                continue
            out.append(it)  # type: ignore[arg-type]
            if len(out) >= offset + limit:
                break
        return out[offset:offset + limit]

    def _list_namespaces(self, op: ListNamespacesOp) -> list[tuple[str, ...]]:
        if op.limit < 0 or op.offset < 0 or (op.max_depth is not None and op.max_depth < 1):
            raise ValueError("invalid namespace pagination")
        if not op.limit:
            return []
        found = set()
        for m in self.client.advanced.iter_list(scope=self.scope_root, kinds=[self.kind]):
            item = self._item(m)
            if item is not None:
                found.add(item.namespace)
        res = []
        for ns in found:
            ok = True
            for c in op.match_conditions or ():
                if not _ns_match(ns, tuple(c.path), c.match_type == "suffix"):
                    ok = False
                    break
            if ok:
                res.append(ns[:op.max_depth] if op.max_depth is not None else ns)
        res = sorted(set(res))
        return res[op.offset:op.offset + op.limit]

    def batch(self, ops: Iterable[Any]) -> list[Any]:
        out: list[Any] = []
        for op in ops:
            if isinstance(op, ListNamespacesOp):
                out.append(self._list_namespaces(op))
            elif isinstance(op, SearchOp):
                out.append(self._search(op))
            elif isinstance(op, PutOp):
                out.append(self._put(op))
            elif isinstance(op, GetOp):
                out.append(self._get(op))
            else:
                raise TypeError(f"unknown store operation {type(op).__name__}")
        return out

    async def abatch(self, ops: Iterable[Any]) -> list[Any]:
        return await asyncio.to_thread(self.batch, list(ops))


__all__ = ["SmartwareStore", "LEVEL"]
