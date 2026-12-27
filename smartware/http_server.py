"""Smartware HTTP binding (spec §8.2). Standard library only.

    python -m smartware.http_server --port 8787 --keys keys.json [--store smartware.db] [--embedder sif:path.swenc] [--ranker auto]

Create keys with smartware keys add. This reference server accepts unrestricted hashed keys.
Use the gateway for credentials restricted to particular write scopes.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import unicodedata
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, unquote, urlsplit

from . import embedders, rankers
from .api import Service, SmartwareError
from .model import Principal

_LOCK = threading.RLock()


def token_hash(token: str) -> str:
    return "sha256:" + hashlib.sha256(token.encode()).hexdigest()


def _query_params(query: str, method: str, parts: list[str]) -> dict:
    match method, parts:
        case "GET", ["v1", _, "changes"]:
            allowed = ("cursor", "limit")
        case "GET", ["v1", _, "history"]:
            allowed = ("subject", "predicate")
        case "GET", ["v1", _, "memories", _, "neighbours"]:
            allowed = ("before", "after")
        case "DELETE", ["v1", _, "memories", _]:
            allowed = ("mode",)
        case _:
            allowed = ()
    params = {}
    for key, value in parse_qsl(query, keep_blank_values=True, errors="strict"):
        if key not in allowed:
            raise SmartwareError("unsupported_parameter", "unknown query parameter")
        if key in params:
            raise ValueError(f"duplicate query parameter {key}")
        if key in ("before", "after", "cursor", "limit"):
            if not re.fullmatch(r"-?[0-9]+", value) or abs(int(value)) >= 2**53:
                raise ValueError(f"{key} must be an integer")
            value = int(value)
        params[key] = value
    return params


def make_handler(svc: Service, keys_path: str, store: str | None):
    _load_keys(keys_path)  # Validate at startup and read current credentials for every request.

    def persist():
        if store:
            svc.save(store)  # full state: records, idempotency keys, re-ingest blocks, change feeds, audit log

    class H(BaseHTTPRequestHandler):
        server_version = "smartware-reference/0.1"

        def _principal(self) -> Principal:
            auth = self.headers.get("Authorization", "")
            tok = auth[7:] if auth.startswith("Bearer ") else ""
            try:
                p = _load_keys(keys_path).get(token_hash(tok)) if tok else None
            except (OSError, ValueError, TypeError, KeyError):
                p = None
            if p is None:
                raise SmartwareError("unauthorized", "missing or unknown bearer token")
            return p

        def _send(self, code: int, body: dict, etag: str | None = None):
            data = json.dumps(body, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            if etag is not None:
                self.send_header("ETag", f'"{etag}"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _if_match(self):
            values = self.headers.get_all("If-Match", [])
            if not values:
                return None
            match = re.fullmatch(r'"([1-9][0-9]*)"', values[0].strip())
            if len(values) != 1 or not match or int(match[1]) >= 2**53:
                raise ValueError("If-Match must be a single strong version ETag")
            return int(match[1])

        def _route(self, method: str):
            etag = None
            try:
                pr = self._principal()
                u = urlsplit(self.path)
                if re.search(r"%(?![0-9a-fA-F]{2})", u.path):
                    raise ValueError("malformed request path")
                parts = [unquote(p, errors="strict") for p in u.path.split("/") if p]
                q = _query_params(u.query, method, parts)
                conditional = (method == "POST" and len(parts) == 3 and parts[2] == "remember" or
                               method == "DELETE" and len(parts) == 4 and parts[2] == "memories")
                if "If-Match" in self.headers and not conditional:
                    raise SmartwareError("unsupported_parameter", "If-Match is only supported for remember and memory deletion")
                if method == "GET" and parts == ["v1", "whoami"]:
                    return self._send(200, {"id": pr.id, "tenant": pr.tenant, "groups": sorted(pr.groups),
                                            "tokens": sorted(pr.tokens()), "write_scopes": None})
                if len(parts) < 3 or parts[0] != "v1":
                    raise SmartwareError("not_found", u.path)
                if parts[1] != pr.tenant:
                    raise SmartwareError("forbidden", "tenant mismatch")
                verb = parts[2]
                body = {}
                if method == "POST":
                    n = int(self.headers.get("Content-Length", "0") or 0)
                    if n < 0 or n > (64 << 20 if verb == "import" else 1 << 20):
                        return self._send(413, {"error": {"code": "payload_too_large", "message": "invalid body length"}})
                    body = json.loads(self.rfile.read(n) or b"{}")
                    if not isinstance(body, dict):
                        raise ValueError("body must be an object")
                with _LOCK:
                    if method == "GET" and len(parts) == 3 and verb == "capabilities":
                        out = svc.capabilities(pr)
                    elif method == "POST" and len(parts) == 3 and verb in ("recall", "remember", "forget", "feedback", "reflect",
                                                       "profile", "link"):
                        if verb == "remember" and "If-Match" in self.headers:
                            version = self._if_match()
                            if body.get("if_version") is not None and (isinstance(body["if_version"], bool) or body["if_version"] != version):
                                raise ValueError("If-Match disagrees with if_version")
                            body["if_version"] = version
                        out = getattr(svc, verb)(body, pr)
                        if verb in ("remember", "forget", "feedback", "reflect", "link"):
                            persist()
                    elif method == "GET" and verb == "memories" and len(parts) == 4:
                        r = svc.get([parts[3]], pr)
                        if not r["memories"]:
                            raise SmartwareError("not_found", parts[3])
                        out = r["memories"][0]
                        etag = str(out.get("version"))
                    elif method == "GET" and verb == "memories" and len(parts) == 5 and parts[4] == "neighbours":
                        out = svc.neighbours(parts[3], q.get("before", 2), q.get("after", 2), pr)
                    elif method == "GET" and len(parts) == 3 and verb == "history":
                        out = svc.history(q["subject"], q["predicate"], pr)
                    elif method == "GET" and len(parts) == 3 and verb == "changes":
                        out = svc.changes(q.get("cursor", 0), pr, q.get("limit", 500))
                    elif method == "GET" and verb == "jobs" and len(parts) == 4:
                        out = svc.job(parts[3], pr)
                    elif method == "DELETE" and verb == "memories" and len(parts) == 4:
                        out = svc.forget({"ids": [parts[3]], "mode": q.get("mode", "retract")}, pr, if_version=self._if_match())
                        persist()
                    elif method == "POST" and verb == "memories" and len(parts) == 5 and parts[4] == "approve":
                        if body:
                            raise SmartwareError("unsupported_parameter", "approve accepts no fields")
                        out = svc.approve(parts[3], pr)
                        persist()
                    elif method == "GET" and len(parts) == 3 and verb == "export":
                        out = svc.export(pr)
                    elif method == "POST" and len(parts) == 3 and verb == "import":
                        out = svc.import_(body, pr)
                        persist()
                    elif method == "GET" and verb == "memories" and len(parts) == 5 and parts[4] == "history":
                        r = svc.get([parts[3]], pr)  # spec §8.2: the claim chain of this record
                        if not r["memories"] or not r["memories"][0].get("claim"):
                            raise SmartwareError("not_found", parts[3])
                        c = r["memories"][0]["claim"]
                        out = svc.history(c["subject"], c["predicate"], pr)
                    elif method == "GET" and verb == "threads" and len(parts) == 5 and parts[4] == "neighbours":
                        out = svc.thread(parts[3], pr)
                    else:
                        raise SmartwareError("not_found", u.path)
                self._send(200, out, etag)
            except SmartwareError as e:
                code = {"unauthorized": 401, "forbidden": 403, "not_found": 404, "version_conflict": 409,
                        "rate_limited": 429}.get(e.code, 400)
                self._send(code, e.to_json())
            except (KeyError, ValueError, TypeError, AttributeError, json.JSONDecodeError) as e:
                self._send(400, {"error": {"code": "invalid_parameter", "message": str(e), "details": {}}})

        def do_GET(self):
            self._route("GET")

        def do_POST(self):
            self._route("POST")

        def do_DELETE(self):
            self._route("DELETE")

        def log_message(self, *a):
            pass

    return H


def _load_keys(keys_path: str) -> dict[str, Principal]:
    with open(keys_path, encoding="utf8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict) or not isinstance(raw.get("keys"), list):
        raise ValueError("expected a keys array of hashed credentials")
    keys = {}
    for entry in raw["keys"]:
        key = entry["hash"]
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", key) or key in keys:
            raise ValueError("invalid or duplicate key hash")
        if "scopes" in entry or entry.get("readOnly", False) is not False:
            raise ValueError("use the gateway to enforce write scopes")
        name, tenant, groups = entry["id"], entry.get("tenant", "default"), entry.get("groups", [])
        if not isinstance(groups, list) or not all(
            isinstance(v, str) and v.strip() and not any(unicodedata.category(c) == "Cc" for c in v)
            for v in [name, tenant, *groups]
        ):
            raise ValueError("invalid principal, tenant or groups")
        keys[key] = Principal(name, frozenset(groups), tenant=tenant)
    return keys


def build(store: str | None, embedder: str | None, ranker: str | None = "auto") -> Service:
    emb = embedders.load(embedder)
    _, params, notes = rankers.choose(ranker, emb)
    svc = Service(emb, params)
    svc.encoder_name, svc.ranker_notes = getattr(emb, "name", ""), notes
    if store and os.path.exists(store):
        svc.load(store)
    return svc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--keys", required=True)
    ap.add_argument("--store")
    ap.add_argument("--embedder", default="hashing")
    ap.add_argument("--ranker", default="auto", help="auto | smartware-linear-1 | smartware-rrf-1")
    a = ap.parse_args()
    svc = build(a.store, a.embedder, a.ranker)
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(svc, a.keys, a.store))
    print(f"Smartware HTTP listening on http://{a.host}:{a.port}/v1/<tenant>/...", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
