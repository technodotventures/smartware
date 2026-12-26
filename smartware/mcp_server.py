"""Smartware MCP binding (spec §8.1): a stdio MCP server, standard library only.

    python -m smartware.mcp_server --store ~/.smartware/store.json [--embedder sif:path]

Principal binding: for a local stdio server the principal is the OS-level user
configuring it (env SMARTWARE_PRINCIPAL / SMARTWARE_GROUPS / SMARTWARE_TENANT). Tool arguments can
never assert identity or groups. Remote multi-tenant deployments should use the
HTTP binding (or MCP Streamable HTTP + OAuth) so the principal comes from auth.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import secrets
import time
from pathlib import Path
from urllib.parse import quote, unquote
import os
import sys

from . import __version__, embedders, rankers
from .api import SmartwareError, Service
from .model import Principal

SPEC = json.loads((Path(__file__).resolve().parents[1] / "schema/mcp-tools.json").read_text(encoding="utf8"))
TOOLS = [{k: v for k, v in tool.items() if k != "set"} for tool in SPEC["tools"] if "full" in tool["set"]]
SERVER_INFO = {"io.modelcontextprotocol/serverInfo": {"name": "smartware-reference", "version": __version__}}
SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId"
CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities"


def validate(value, schema, path):
    types = schema.get("type")
    allowed = types if isinstance(types, list) else [types]
    kinds = {str: "string", bool: "boolean", list: "array", dict: "object", int: "integer", float: "number",
             type(None): "null"}
    if kinds.get(type(value)) not in allowed and not (type(value) is int and "number" in allowed):
        raise SmartwareError("invalid_parameter", f"invalid type for {path}")
    if "enum" in schema and value not in schema["enum"]:
        raise SmartwareError("invalid_parameter", f"invalid value for {path}")
    if isinstance(value, dict):
        props = schema["properties"]
        extra = set(value) - set(props)
        missing = set(schema.get("required", [])) - set(value)
        if extra or missing:
            raise SmartwareError("unsupported_parameter" if extra else "invalid_parameter",
                                 f"{path}: unexpected {sorted(extra)} missing {sorted(missing)}")
        for key, item in value.items():
            validate(item, props[key], f"{path}.{key}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            validate(item, schema["items"], f"{path}[{i}]")
    elif ("minimum" in schema and value < schema["minimum"]) or ("maximum" in schema and value > schema["maximum"]):
        raise SmartwareError("invalid_parameter", f"{path} outside allowed range")


def response(mid, result, meta=None):
    return {"jsonrpc": "2.0", "id": mid, "result": {"resultType": "complete", **result, "_meta": SERVER_INFO | (meta or {})}}


class Server:
    def __init__(self, svc: Service, principal: Principal, store: str | None):
        self.svc, self.pr, self.store = svc, principal, store
        self.subscriptions: dict[int | str, dict[str, bytes]] = {}
        self.approvals: dict[str, tuple[float, bytes]] = {}

    def send(self, msg: dict):
        print(json.dumps(msg, default=str), flush=True)

    def snapshot(self, uri):
        return hashlib.sha256(json.dumps(self.read(uri)).encode()).digest()

    def notify_changes(self):
        for mid, seen in self.subscriptions.items():
            for uri, previous in seen.items():
                try:
                    value = self.snapshot(uri)
                except SmartwareError as e:
                    if e.code != "not_found":
                        raise
                    value = b""
                if value != previous:
                    seen[uri] = value
                    self.send({"jsonrpc": "2.0", "method": "notifications/resources/updated",
                               "params": {"_meta": {SUBSCRIPTION: mid}, "uri": uri}})

    def persist(self):
        if not self.store:
            return
        os.makedirs(os.path.dirname(os.path.abspath(self.store)), exist_ok=True)
        self.svc.save(self.store)  # full state, every tenant

    # ------------------------------------------------------------ dispatch
    def handle(self, msg: dict) -> dict | None:
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}
        mid, method, params = msg.get("id"), msg["method"], msg.get("params")
        if "id" not in msg:
            if method == "notifications/cancelled" and isinstance(params, dict) and type(params.get("requestId")) in (str, int):
                self.subscriptions.pop(params["requestId"], None)
            return None
        if type(mid) not in (str, int):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request ID"}}
        try:
            if not isinstance(params, dict) or not isinstance(params.get("_meta"), dict):
                raise ValueError("Missing request metadata")
            version = params["_meta"].get("io.modelcontextprotocol/protocolVersion")
            if not isinstance(version, str) or not isinstance(params["_meta"].get(CLIENT_CAPS), dict):
                raise ValueError("Missing request metadata")
            if version != SPEC["protocol"]:
                return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32022, "message": "Unsupported protocol version",
                        "data": {"requested": version, "supported": [SPEC["protocol"]]}}}
            if method == "server/discover":
                res = {"supportedVersions": [version], "capabilities": {"tools": {}, "resources": {"subscribe": True}},
                       "instructions": SPEC["instructions"]}
            elif method == "subscriptions/listen":
                if not isinstance(params.get("notifications"), dict):
                    raise ValueError("Expected a subscription filter")
                uris = params["notifications"].get("resourceSubscriptions", [])
                if not isinstance(uris, list) or len(uris) > 64 or not all(isinstance(uri, str) for uri in uris):
                    raise ValueError("Expected up to 64 resource URIs")
                self.subscriptions[mid] = {uri: self.snapshot(uri) for uri in uris}
                return {"jsonrpc": "2.0", "method": "notifications/subscriptions/acknowledged", "params": {
                    "_meta": {SUBSCRIPTION: mid}, "notifications": {"resourceSubscriptions": list(self.subscriptions[mid])}}}
            elif method == "tools/list":
                res = {"tools": TOOLS}
            elif method == "tools/call":
                if not isinstance(params.get("name"), str) or not isinstance(params.get("arguments", {}), dict):
                    raise ValueError("Expected a tool name and arguments object")
                res = self.call(params["name"], params.get("arguments", {}), params)
            elif method == "resources/templates/list":
                res = {"resourceTemplates": [
                    {"uriTemplate": "smartware://{tenant}/mem/{id}", "name": "memory", "mimeType": "application/json"},
                    {"uriTemplate": "smartware://{tenant}/thread/{thread}", "name": "thread", "mimeType": "text/markdown"}]}
            elif method == "resources/list":
                res = {"resources": [{"uri": f"smartware://{quote(self.pr.tenant, safe='')}/capabilities", "name": "capabilities",
                                      "mimeType": "application/json"}]}
            elif method == "resources/read":
                res = self.read(params["uri"])
            else:
                return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"unknown method {method}"}}
        except SmartwareError as e:
            if method == "tools/call":
                return response(mid, {"content": [{"type": "text", "text": e.message}], "isError": True,
                                      "structuredContent": e.to_json()})
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": e.message,
                                                         "data": e.to_json()["error"]}}
        except (KeyError, TypeError, ValueError) as e:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": str(e)}}
        if method in ("server/discover", "tools/list", "resources/list", "resources/templates/list", "resources/read"):
            res.update(ttlMs=0, cacheScope="private")
        return response(mid, res)

    def read(self, uri: str) -> dict:
        if not isinstance(uri, str) or not uri.startswith("smartware://"):
            raise ValueError("invalid resource URI")
        parts = [unquote(p, errors="strict") for p in uri.removeprefix("smartware://").split("/", 2)]
        if len(parts) < 2:
            raise ValueError("missing resource type")
        if parts[0] != self.pr.tenant:
            raise SmartwareError("forbidden", "tenant mismatch")
        if len(parts) == 2 and parts[1] == "capabilities":
            body = self.svc.capabilities(self.pr)
            return {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(body)}]}
        if len(parts) == 3 and parts[1] == "mem" and parts[2]:
            r = self.svc.get([parts[2]], self.pr)
            if not r["memories"]:
                raise SmartwareError("not_found", uri)
            return {"contents": [{"uri": uri, "mimeType": "application/json",
                                  "text": json.dumps(r["memories"][0], default=str)}]}
        if len(parts) == 3 and parts[1] == "thread":
            ms = self.svc.thread(parts[2], self.pr)["memories"]
            txt = "\n".join(f"{m['actor']}: {m['content']}" for m in ms)
            return {"contents": [{"uri": uri, "mimeType": "text/markdown", "text": txt}]}
        raise SmartwareError("not_found", uri)

    def call(self, name: str, a: dict, params: dict) -> dict:
        s, pr = self.svc, self.pr
        tool = next((t for t in TOOLS if t["name"] == name), None)
        if tool is None:
            raise SmartwareError("not_found", f"tool {name}")
        validate(a, tool["inputSchema"], name)
        elicitation = params["_meta"][CLIENT_CAPS].get("elicitation")
        ask = name == "smartware_forget" and not a.get("dry_run") and isinstance(elicitation, dict) and isinstance(elicitation.get("form"), dict)
        retry = "requestState" in params or "inputResponses" in params
        if retry and not ask:
            raise SmartwareError("invalid_parameter", "unexpected confirmation")
        if name == "smartware_recall":
            body = {"query": a["query"], "budget": {"tokens": int(a.get("budget_tokens", 1500))},
                    "include": {"history": bool(a.get("include_history", False))}}
            for k in ("as_of", "kinds", "min_coverage"):
                if k in a:
                    body[k] = a[k]
            out = s.recall(body, pr)
            # ids go in the text too: not every client shows the model structuredContent
            text = "\n\n".join(f"{i['text']} [id: {', '.join(i['memory_ids'])}]" for i in out["items"]) \
                or "(no relevant memory)"
            if out["items"] and out.get("uncovered"):
                text += f"\n\n(nothing recalled mentions: {', '.join(out['uncovered'])})"
            content = [{"type": "text", "text": text, "annotations": {"audience": ["assistant"]}}]
            return {"content": content, "structuredContent": out, "isError": False}
        if name == "smartware_remember":
            out = s.remember(a, pr)
        elif name == "smartware_forget":
            if ask:
                affected = s.forget(dict(a, dry_run=True), pr)["affected"]
                key = hashlib.sha256(json.dumps([a, affected], sort_keys=True).encode()).digest()
                now = time.monotonic()
                if not retry:
                    while self.approvals:
                        token = next(iter(self.approvals))
                        if len(self.approvals) < 1024 and self.approvals[token][0] > now:
                            break
                        del self.approvals[token]
                    token = secrets.token_urlsafe()
                    self.approvals[token] = (now + 300, key)
                    form = {"mode": "form", "message": f"Forget {len(affected)} memories (including derived ones)?",
                            "requestedSchema": {"type": "object", "properties": {"confirm": {"type": "boolean"}},
                                                "required": ["confirm"]}}
                    return {"resultType": "input_required", "requestState": token,
                            "inputRequests": {"confirm": {"method": "elicitation/create", "params": form}}}
                token = params.get("requestState")
                pending = self.approvals.get(token)
                if not pending or pending[0] <= now or pending[1] != key:
                    raise SmartwareError("invalid_parameter", "invalid or expired confirmation")
                del self.approvals[token]
                answers = params.get("inputResponses")
                ans = answers.get("confirm") if isinstance(answers, dict) else None
                if not (isinstance(ans, dict) and ans.get("action") == "accept" and isinstance(ans.get("content"), dict)
                        and ans["content"].get("confirm") is True):
                    return {"content": [{"type": "text", "text": "Cancelled by user."}],
                            "structuredContent": {"cancelled": True}, "isError": False}
            out = s.forget(a, pr)
        elif name == "smartware_profile":
            out = s.profile({"subject": a.get("subject"), "budget": {"tokens": int(a["budget_tokens"])}}
                            if a.get("subject") else {"budget": {"tokens": int(a["budget_tokens"])}}, pr)
        elif name == "smartware_history":
            out = s.history(a["subject"], a["predicate"], pr)
        elif name == "smartware_get":
            out = s.get(a["ids"], pr)
        elif name == "smartware_neighbours":
            out = s.neighbours(a["id"], int(a.get("before", 2)), int(a.get("after", 2)), pr)
        elif name == "smartware_feedback":
            out = s.feedback(a, pr)
        elif name == "smartware_reflect":
            out = s.reflect(a, pr)
        else:
            raise SmartwareError("not_found", f"tool {name}")
        if name in ("smartware_remember", "smartware_forget", "smartware_feedback", "smartware_reflect"):
            self.persist()
            self.notify_changes()
        return {"content": [{"type": "text", "text": json.dumps(out, default=str)}], "structuredContent": out,
                "isError": False}

    def serve(self):
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                msg = json.loads(line)
            except (ValueError, RecursionError):
                self.send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
                continue
            out = self.handle(msg)
            if out is not None:
                self.send(out)
        for mid in self.subscriptions:
            self.send(response(mid, {}, {SUBSCRIPTION: mid}))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", default=os.environ.get("SMARTWARE_STORE"))
    ap.add_argument("--embedder", default=os.environ.get("SMARTWARE_EMBEDDER", "hashing"))
    ap.add_argument("--ranker", default=os.environ.get("SMARTWARE_RANKER", "auto"))
    a = ap.parse_args()
    pr = Principal(os.environ.get("SMARTWARE_PRINCIPAL", "local-user"),
                   frozenset(g for g in os.environ.get("SMARTWARE_GROUPS", "").split(",") if g),
                   tenant=os.environ.get("SMARTWARE_TENANT", "default"))
    emb = embedders.load(a.embedder)
    _, params, notes = rankers.choose(a.ranker, emb)
    svc = Service(emb, params)
    svc.encoder_name, svc.ranker_notes = getattr(emb, "name", ""), notes
    if a.store and os.path.exists(a.store):
        svc.load(a.store)
    Server(svc, pr, a.store).serve()


if __name__ == "__main__":
    main()
