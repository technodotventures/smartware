"""End-to-end tests of the HTTP and MCP bindings (spec §8)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

from smartware import http_server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class HTTPBinding(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = cls.enterClassContext(tempfile.TemporaryDirectory())
        keys = {"tok_a": {"id": "alice", "groups": ["sales"], "tenant": "acme"},
                "tok_b": {"id": "bob", "groups": ["eng"], "tenant": "acme"},
                "tok_e": {"id": "eve", "groups": [], "tenant": "other"}}
        cls.keys = os.path.join(cls.tmp, "keys.json")
        with open(cls.keys, "w") as f:
            json.dump({"keys": [dict(spec, hash=http_server.token_hash(token)) for token, spec in keys.items()]}, f)
        cls.store = os.path.join(cls.tmp, "store.db")
        svc = http_server.build(cls.store, "hashing")
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), http_server.make_handler(svc, cls.keys, cls.store))
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def call(self, method, path, tok, body=None, headers=None):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                              **(headers or {})})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def test_revocation_and_invalid_reload_apply_to_the_next_request(self):
        with open(self.keys) as f:
            original = f.read()
        try:
            self.assertEqual(self.call("GET", "/v1/whoami", "tok_a")[0], 200)
            for data in ('{"keys": []}', "invalid"):
                with open(self.keys, "w") as f:
                    f.write(data)
                self.assertEqual(self.call("GET", "/v1/whoami", "tok_a")[0], 401)
        finally:
            with open(self.keys, "w") as f:
                f.write(original)
        self.assertEqual(self.call("GET", "/v1/whoami", "tok_a")[0], 200)

    def test_query_validation(self):
        for path, expected in [
            ("whoami?principal=admin", "unsupported_parameter"),
            ("acme/changes?cursor=", "invalid_parameter"),
            ("acme/changes?cursor=0&cursor=1", "invalid_parameter"),
            ("acme/changes?cursor=9007199254740992", "invalid_parameter"),
            ("acme/changes?before=1", "unsupported_parameter"),
            ("acme/memories/%FF", "invalid_parameter"),
        ]:
            with self.subTest(path=path):
                code, result = self.call("GET", "/v1/" + path, "tok_a")
                self.assertEqual((code, result["error"]["code"]), (400, expected))

    def test_conditional_writes_and_exact_approval_path(self):
        base = "/v1/acme/"
        path = base + "memories/guarded"
        write = {"memories": [{"id": "guarded", "content": "draft proposal"}], "mode": "propose"}
        self.assertEqual(self.call("POST", base + "remember", "tok_a", write)[0], 200)
        self.assertEqual(self.call("POST", path + "/approve/extra", "tok_a")[0], 404)
        self.assertEqual(self.call("POST", path + "/approve", "tok_a", {"dry_run": True})[0], 400)
        self.assertEqual(self.call("POST", path + "/approve", "tok_a", {}, {"If-Match": '"7"'})[0], 400)
        self.assertEqual(self.call("POST", path + "/approve", "tok_a")[0], 200)
        self.assertEqual(self.call("DELETE", path + "?dry_run=true", "tok_a")[0], 400)
        self.assertEqual(self.call("DELETE", path + "?mode=retract&mode=purge", "tok_a")[0], 400)
        write.update(mode="upsert", if_version=2)
        for bad in ('W/"2"', '""2""', '2', '"02"', '"1"', '"9007199254740993"', '"2", "3"'):
            header = {"If-Match": bad}
            self.assertEqual(self.call("POST", base + "remember", "tok_a", write, header)[0], 400, bad)
            self.assertEqual(self.call("DELETE", path, "tok_a", headers=header)[0], 409 if bad == '"1"' else 400, bad)
        self.assertEqual(self.call("GET", path, "tok_a")[1]["version"], 2)
        self.assertEqual(self.call("DELETE", path, "tok_a", headers={"If-Match": '"2"'})[0], 200)
        self.assertEqual(self.call("GET", path, "tok_a")[1]["status"], "retracted")
        self.assertEqual(self.call("GET", base + "changes?limit=1", "tok_a")[1]["cursor"], 1)

    def test_flow(self):
        c, r = self.call("POST", "/v1/acme/remember", "tok_a", {"memories": [
            {"kind": "event", "content": "Renewal call with Globex moved to Thursday", "thread": "crm", "seq": 1,
             "readers": ["group:sales"]}]})
        self.assertEqual(c, 200)
        mid = r["ids"][0]
        c, r = self.call("POST", "/v1/acme/recall", "tok_a", {"query": "When is the Globex renewal call?",
                                                              "budget": {"tokens": 300}})
        self.assertEqual(c, 200)
        self.assertIn("Thursday", r["items"][0]["text"])
        c, r = self.call("POST", "/v1/acme/recall", "tok_b", {"query": "Globex renewal", "budget": {"tokens": 300}})
        self.assertEqual(r["items"], [])  # pre-ranking ACL
        c, r = self.call("GET", f"/v1/acme/memories/{mid}", "tok_b")
        self.assertEqual(c, 404)  # forbidden looks like absent
        c, r = self.call("POST", "/v1/other/recall", "tok_a", {"query": "x"})
        self.assertEqual(c, 403)
        c, r = self.call("POST", "/v1/acme/recall", "nope", {"query": "x"})
        self.assertEqual(c, 401)
        c, r = self.call("POST", "/v1/acme/recall", "tok_a", {"query": "x", "rerank": "aggregate"})
        self.assertEqual((c, r["error"]["code"]), (400, "unsupported_parameter"))
        c, r = self.call("POST", "/v1/acme/remember", "tok_a", {"memories": [
            {"id": mid, "kind": "event", "content": "Renewal call with Globex moved to Friday", "thread": "crm"}],
            "mode": "upsert"}, headers={"If-Match": '"7"'})
        self.assertEqual(c, 409)
        c, r = self.call("GET", "/v1/acme/capabilities", "tok_a")
        self.assertEqual(r["spec"], "0.1")
        self.assertTrue(os.path.exists(self.store))


class MCPBinding(unittest.TestCase):
    def test_stdio_requests(self):
        store = os.path.join(self.enterContext(tempfile.TemporaryDirectory()), "s.json")
        env = dict(os.environ, SMARTWARE_PRINCIPAL="stevie", SMARTWARE_TENANT="tv", PYTHONPATH=ROOT)
        p = subprocess.Popen([sys.executable, "-m", "smartware.mcp_server", "--store", store], cwd=ROOT, env=env,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

        meta = {"io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {"elicitation": {"form": {}}}}

        def rpc(i, method, params=None):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": {"_meta": meta, **(params or {})}}) + "\n")
            p.stdin.flush()
            return json.loads(p.stdout.readline())

        try:
            discovery = rpc(1, "server/discover")["result"]
            self.assertIn("instructions", discovery)
            self.assertEqual(discovery["supportedVersions"], ["2026-07-28"])
            tools = rpc(2, "tools/list")["result"]["tools"]
            names = {t["name"] for t in tools}
            self.assertTrue({"smartware_recall", "smartware_remember", "smartware_forget"} <= names)
            forget = [t for t in tools if t["name"] == "smartware_forget"][0]
            self.assertTrue(forget["annotations"]["destructiveHint"])
            r = rpc(3, "tools/call", {"name": "smartware_remember", "arguments": {"memories": [
                {"kind": "fact", "content": "Stevie prefers British spelling",
                 "claim": {"subject": "Stevie", "predicate": "spelling", "object": "British"}, "load": "always"}]}})
            mid = r["result"]["structuredContent"]["ids"][0]
            r = rpc(4, "tools/call", {"name": "smartware_recall", "arguments": {"query": "What spelling does Stevie prefer?"}})
            self.assertIn("British", r["result"]["content"][0]["text"])
            r = rpc(5, "resources/read", {"uri": f"smartware://tv/mem/{mid}"})
            self.assertIn("British", r["result"]["contents"][0]["text"])
            sub = rpc(7, "subscriptions/listen", {"notifications": {"resourceSubscriptions": ["smartware://tv/thread/prefs"]}})
            self.assertEqual(sub["method"], "notifications/subscriptions/acknowledged")
            self.assertEqual(sub["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"], 7)
            first = rpc(8, "tools/call", {"name": "smartware_remember", "arguments": {"memories": [
                {"content": "Stevie likes flat whites", "thread": "prefs"}]}})
            second = json.loads(p.stdout.readline())
            note = first if first.get("method") else second
            self.assertEqual(note["method"], "notifications/resources/updated")
            self.assertEqual(note["params"]["uri"], "smartware://tv/thread/prefs")
            r = rpc(6, "tools/call", {"name": "smartware_recall", "arguments": {"query": "x", "who_am_i": "admin"}})
            self.assertTrue(r["result"]["isError"])
            args = {"name": "smartware_forget", "arguments": {"ids": [mid]}}
            ask = rpc(9, "tools/call", args)["result"]
            self.assertEqual(ask["resultType"], "input_required")
            args.update(requestState=ask["requestState"], inputResponses={"confirm": {"action": "accept", "content": {"confirm": True}}})
            self.assertEqual(rpc(10, "tools/call", args)["result"]["structuredContent"]["affected"], [mid])
            self.assertTrue(rpc(11, "tools/call", args)["result"]["isError"])
            self.assertTrue(os.path.exists(store))
        finally:
            p.kill()
            p.wait()
            p.stdin.close()
            p.stdout.close()


if __name__ == "__main__":
    unittest.main()
