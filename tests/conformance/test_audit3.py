"""Regression tests for the third audit (results/AUDIT3.md), oracle side. The product engine has the same cases in
packages/server/test/audit3.test.js, and tools/fuzz/diff_fuzz.py checks the two engines answer alike."""
from __future__ import annotations

import json
import unittest

from smartware import rankers
from smartware.api import SmartwareError, Service
from smartware.embedders import HashingEmbedder
from smartware.model import Principal

A = Principal("alice", frozenset(), tenant="t1")
ROOT = Principal("root", frozenset({"*"}), tenant="t1")


def svc():
    return Service(HashingEmbedder(), rankers.params("smartware-rrf-1"))


def err(fn, *a):
    try:
        fn(*a)
    except SmartwareError as e:
        return e.code
    return "ok"


class Audit3(unittest.TestCase):
    def test_keyed_equal_content_round_trips_without_losing_edges(self):
        source = svc()
        def write(key):
            return source.remember({"idempotency_key": key, "memories": [{"content": "Confirmed"}]}, A)["ids"][0]

        first, second = write("step-1"), write("step-2")
        self.assertNotEqual(first, second)
        self.assertEqual(write("step-1"), first)
        source.link({"from": first, "to": second, "type": "follows"}, A)
        bundle = source.export(ROOT)
        target = svc()
        self.assertEqual(target.import_(bundle, ROOT)["imported"], 2)
        self.assertEqual(target.import_(bundle, ROOT)["imported"], 0)
        restored = target.export(ROOT)
        for name in ("memories.jsonl", "edges.jsonl"):
            self.assertEqual(restored[name], bundle[name])

    def test_batch_is_all_or_nothing(self):
        s = svc()
        s.remember({"memories": [{"id": "dup", "content": "exists already"}]}, A)
        self.assertEqual(err(s.remember, {"memories": [{"id": "new1", "content": "first"}, {"id": "dup", "content": "x"}]}, A),
                         "version_conflict")
        self.assertEqual(s.get(["new1"], A)["memories"], [])
        self.assertEqual(err(s.remember, {"memories": [{"id": "z", "content": "a"}, {"id": "z", "content": "b"}]}, A),
                         "invalid_parameter")

    def test_forget_stays_in_its_tenant(self):
        s = svc()
        alice, bob = Principal("alice", tenant="A"), Principal("bob", tenant="B")
        s.remember({"memories": [{"id": "src", "content": "Alice moved to Paris"}]}, alice)
        s.remember({"memories": [{"id": "sum", "kind": "summary", "content": "Alice lives in Paris", "origin": "extracted",
                                  "derived_from": ["src"]}]}, alice)
        s.forget({"ids": ["src"], "mode": "retract"}, alice)
        s.remember({"memories": [{"id": "x", "content": "unrelated"}]}, bob)
        self.assertEqual(s.forget({"ids": ["x"], "mode": "purge"}, bob)["affected"], ["x"])
        g = s.get(["sum"], Principal("root", frozenset({"*"}), tenant="A"))["memories"]
        self.assertEqual(g[0]["status"], "retracted")

    def test_history_after_claim_moves(self):
        s = svc()
        s.remember({"memories": [{"id": "g", "kind": "fact", "content": "Bob works at Acme", "valid_from": "2024-01-01",
                                  "claim": {"subject": "bob", "predicate": "job", "object": "acme"}}]}, A)
        s.remember({"memories": [{"id": "g", "kind": "fact", "content": "Bob lives in Rome", "valid_from": "2024-01-01",
                                  "claim": {"subject": "bob", "predicate": "city", "object": "rome"}}],
                    "mode": "upsert", "if_version": 1}, A)
        self.assertEqual(s.history("bob", "job", A)["versions"], [])
        s.remember({"memories": [{"id": "h", "kind": "fact", "content": "Bob works at Globex", "valid_from": "2025-01-01",
                                  "claim": {"subject": "bob", "predicate": "job", "object": "globex"}}]}, A)
        g = s.get(["g"], A)["memories"][0]
        self.assertEqual((g["status"], g["superseded_by"]), ("active", None))

    def test_purge_restores_superseded(self):
        for mode in ("retract", "purge"):
            s = svc()
            for i, (city, vf) in enumerate((("paris", "2024-01-01"), ("rome", "2025-01-01"))):
                s.remember({"memories": [{"id": ["old", "new"][i], "kind": "fact", "content": f"Alice lives in {city}",
                                          "valid_from": vf, "claim": {"subject": "alice", "predicate": "city", "object": city}}]}, A)
            s.forget({"ids": ["new"], "mode": mode}, A)
            old = s.get(["old"], ROOT)["memories"][0]
            self.assertEqual((old["status"], old["superseded_by"]), ("active", None), mode)

    def test_reserved_meta(self):
        s = svc()
        s.remember({"memories": [{"id": "other", "content": "first", "meta": {"idempotency_key": "K"}}]}, A)
        s.remember({"memories": [{"id": "doc", "content": "v1"}]}, A)
        r = s.remember({"memories": [{"id": "doc", "content": "v2", "meta": {"idempotency_key": "K"}}],
                        "mode": "upsert", "if_version": 1}, A)
        self.assertEqual(r["ids"], ["doc"])
        self.assertEqual([m["id"] for m in s.get(["doc", "other"], A)["memories"]], ["doc", "other"])
        for meta in ({"_idempotency_key": "K"}, {"entities": ["Forged"]}, {"time_refs": []}):
            self.assertEqual(err(s.remember, {"memories": [{"content": "x", "meta": meta}]}, A), "invalid_parameter")

    def test_replay_before_validation(self):
        s = svc()
        s.remember({"memories": [{"id": "src", "content": "meeting notes"}]}, A)
        body = {"memories": [{"kind": "summary", "content": "summary", "origin": "extracted", "derived_from": ["src"]}],
                "idempotency_key": "req-42"}
        first = s.remember(body, A)
        s.forget({"ids": ["src"], "mode": "purge", "cascade": False}, A)
        again = s.remember(body, A)
        self.assertEqual((again["ids"], again["replayed"]), (first["ids"], True))

    def test_timestamps(self):
        s = svc()
        for v in (5, True, "20240101", "2024-01-01T10:00:00+05:30:15", "2024-W01-1", "2024-001",
                  "2024-01-01T24:00:00", "2024-01-01T24Z", "2024-01-01T20:00+10:60", "2024-01-01T00:00-24",
                  "0001-01-01T00:00+01", "9999-12-31T23:59-01"):
            self.assertEqual(err(s.remember, {"memories": [{"content": "p", "event_time": v}]}, A), "invalid_parameter", v)
        for v in ("2024-01-01T10", "2024-01-01T10:00:00.1234567", "2024-01-01 10:00Z"):
            self.assertEqual(err(s.remember, {"memories": [{"content": "p " + v, "event_time": v}]}, A), "ok", v)

    def test_invalid_nested_values_are_not_coerced(self):
        s = svc()
        for fields in ({"kind": ["x-test"]}, {"origin": None}, {"seq": None}, {"labels": None},
                       {"supersedes": "old"}, {"event_time": {"end": "never"}},
                       {"event_time": {"granularity": {}}}, {"event_time": {"end": 3}}):
            body = {"memories": [{"content": "valid"}, {"content": "bad", **fields}]}
            self.assertEqual(err(s.remember, body, A), "invalid_parameter", fields)
        self.assertEqual(s.export(ROOT)["manifest"]["count"], 0)
        for fields in ({"include": {"history": "false"}}, {"include": {"drafts": 1}},
                       {"include": {"explain": []}}, {"include": {"neighbours": False}},
                       {"scope": {"within": None}}, {"budget": {"tokens": None}}, {"mode": None}):
            self.assertEqual(err(s.recall, {"query": "test", **fields}, A), "invalid_parameter", fields)
        self.assertEqual(err(s.feedback, {"target": "test", "signal": "used", "note": []}, A), "invalid_parameter")
        self.assertEqual(err(s.reflect, {"threads": False}, A), "invalid_parameter")

    def test_nested_metadata_is_detached_from_the_caller(self):
        s = svc()
        meta = {"aliases": ["initial"]}
        ids = s.remember({"memories": [{"kind": "entity", "content": "Our office", "meta": meta}]}, A)["ids"]
        meta["aliases"].append("mutated")
        self.assertEqual(s.get(ids, A)["memories"][0]["meta"]["aliases"], ["initial"])

    def test_import_checks_before_writing(self):
        s = svc()
        b = Principal("root", frozenset({"*"}), tenant="B")
        s.remember({"memories": [{"id": "p", "content": "beta"}, {"id": "q", "content": "gamma"}]}, b)
        bundle = {"memories.jsonl": json.dumps({"id": "n1", "content": "new", "kind": "event", "tenant": "B"}),
                  "edges.jsonl": "\n".join(json.dumps(e) for e in (
                      {"id": "edge_ok", "type": "relates", "from": "p", "to": "q"},
                      {"id": "edge_bad", "type": "relates", "from": "p", "to": "nope"})),
                  "manifest": {"tenant": "B", "tombstones": []}}
        self.assertEqual(err(s.import_, bundle, b), "invalid_parameter")
        self.assertEqual(s.edges("p", b), [])
        self.assertEqual(s.get(["n1"], b)["memories"], [])
        self.assertEqual(err(s.import_, {"memories.jsonl": "", "edges.jsonl": "{bad"}, b), "invalid_parameter")
        self.assertEqual(err(s.import_, {"memories.jsonl": "[1]"}, b), "invalid_parameter")

    def test_import_checks_declared_record_count_and_digest_before_mutation(self):
        source = svc()
        source.remember({"memories": [{"id": "entry", "content": "original"}]}, A)
        bundle = source.export(ROOT)
        target = svc()
        for field, value in (("count", 2), ("count", True), ("sha256", "stale")):
            modified = {**bundle, "manifest": {**bundle["manifest"], field: value}}
            self.assertEqual(err(target.import_, modified, ROOT), "invalid_parameter")
        changed = {**bundle, "memories.jsonl": bundle["memories.jsonl"].replace("original", "edited")}
        self.assertEqual(err(target.import_, changed, ROOT), "invalid_parameter")
        self.assertEqual(target.get(["entry"], ROOT)["memories"], [])
        self.assertEqual(target.import_(bundle, ROOT)["imported"], 1)

    def test_import_invalid_records_are_rejected_before_mutation(self):
        s = svc()
        valid = {"id": "first", "content": "first", "tenant": ROOT.tenant}
        for row in [None, valid, dict(valid, id=""), dict(valid, id="b", readers="all"),
                    dict(valid, id="b", claim={}), dict(valid, id="b", version=0), dict(valid, id="b", sources={}),
                    dict(valid, id="b", confidence="1"), dict(valid, id="b", scope=[]),
                    dict(valid, id="b", meta={"entities": [42]}), dict(valid, id="b", meta={"time_refs": ["bad"]}),
                    dict(valid, id="b", kind="entity", meta={"aliases": [""]}), dict(valid, id="\ud800"),
                    dict(valid, id="b", derived_from=[3]), dict(valid, id="b", meta={"_supersedable_by": 1})]:
            data = json.dumps(valid) + "\n" + json.dumps(row)
            self.assertEqual(err(s.import_, {"memories.jsonl": data}, ROOT), "invalid_parameter")
            self.assertFalse(s.get(["first"], ROOT)["memories"])
        overflow = '{"id":"number","content":"bad","meta":{"value":1e999}}'
        self.assertEqual(err(s.import_, {"memories.jsonl": overflow}, ROOT), "invalid_parameter")
        for field in ("origin", "kind", "load", "status"):
            data = json.dumps({**valid, field: "not-supported"})
            self.assertEqual(err(s.import_, {"memories.jsonl": data}, ROOT), "unsupported_parameter")
        self.assertEqual(s.export(ROOT)["manifest"]["count"], 0)
        self.assertEqual(err(s.import_, {"memories.jsonl": "", "manifest": None}, ROOT), "invalid_parameter")

        for edges in (None, 0, []):
            self.assertEqual(err(s.import_, {"memories.jsonl": "", "edges.jsonl": edges}, ROOT), "invalid_parameter")
        for sources in (None, 0, {}, [{"uri": "file:test", "span": []}]):
            self.assertEqual(err(s.remember, {"memories": [dict(content="test", sources=sources)]}, ROOT), "invalid_parameter")

    def test_edges_and_tombstones_are_validated_before_writing(self):
        s = svc()
        rows = "\n".join(json.dumps({"id": i, "content": i}) for i in ("one", "two"))
        edge = {"from": "one", "to": "two", "id": "edge", "type": "relates"}
        for bad in (dict(edge, type=None), dict(edge, valid_to="invalid"), dict(edge, sources=[{}])):
            self.assertEqual(err(s.import_, {"memories.jsonl": rows, "edges.jsonl": json.dumps(bad)}, ROOT), "invalid_parameter")
            self.assertEqual(err(s.link, {k: v for k, v in bad.items() if k != "id"}, ROOT), "invalid_parameter")
        repeated = "\n".join([json.dumps(edge)] * 2)
        self.assertEqual(err(s.import_, {"memories.jsonl": rows, "edges.jsonl": repeated}, ROOT), "invalid_parameter")
        for tomb, code in (({"id": "gone", "tenant": "other"}, "forbidden"), ({"id": "a~b"}, "invalid_parameter")):
            self.assertEqual(err(s.import_, {"memories.jsonl": rows, "manifest": {"tombstones": [tomb]}}, ROOT), code)
        self.assertEqual(s.export(ROOT)["memories.jsonl"], "")

    def test_export_sorted(self):
        s = svc()
        s.remember({"memories": [{"id": c, "content": w} for c, w in zip("abcd", ("alpha", "beta", "gamma", "delta"))]}, ROOT)
        s.link({"type": "relates", "from": "b", "to": "d"}, ROOT)
        s.link({"type": "relates", "from": "a", "to": "b"}, ROOT)
        s.forget({"ids": ["d"], "mode": "purge", "cascade": False}, ROOT)
        s.forget({"ids": ["c"], "mode": "purge"}, ROOT)
        ex = s.export(ROOT)
        ids = [json.loads(l)["id"] for l in ex["edges.jsonl"].split("\n") if l]
        self.assertEqual(ids, sorted(ids))
        self.assertEqual([x["id"] for x in ex["manifest"]["tombstones"]], ["c", "d"])

    def test_reflect_scope_and_kinds(self):
        s = svc()
        s.remember({"memories": [{"content": "standup notes", "scope": "team/a", "thread": "t-a"},
                                 {"content": "planning notes", "scope": "team/b", "thread": "t-b"}]}, A)
        self.assertEqual(err(s.reflect, {"kinds": ["procedure"]}, A), "unsupported_parameter")
        r = s.reflect({"scope": "team/a/"}, A)
        self.assertEqual(len(r["created"]), 1)
        self.assertEqual(s.get(r["created"], A)["memories"][0]["thread"], "t-a")

    def test_reflect_preserves_scopes_retention_and_human_summaries(self):
        s = svc()
        s.remember({"memories": [
            {"id": "a", "content": "original", "scope": "team/a", "thread": "sync", "expires_at": "2099-04-01"},
            {"id": "b", "content": "other project", "scope": "team/b", "thread": "sync"},
            {"id": "old", "content": "expired", "scope": "team/a", "thread": "sync", "expires_at": "2000-01-01"},
            {"id": "manual", "kind": "summary", "content": "human note", "scope": "team/a", "thread": "sync"},
        ]}, A)
        self.assertEqual(s.reflect({"threads": []}, A)["created"], [])
        created = s.reflect({"scope": "team"}, A)["created"]
        records = s.get(created, A)["memories"]
        self.assertEqual([(r["scope"], r["derived_from"]) for r in records], [("team/a", ["a"]), ("team/b", ["b"])])
        self.assertEqual(records[0]["expires_at"], "2099-04-01T00:00:00")
        self.assertEqual(s.reflect({"scope": "team/a"}, A)["created"], [])
        s.remember({"mode": "upsert", "if_version": 1, "memories": [
            {"id": "a", "content": "updated", "scope": "team/a", "thread": "sync"}]}, A)
        revised = s.reflect({"scope": "team/a"}, A)["created"]
        self.assertEqual(s.get(revised, A)["memories"][0]["supersedes"], [created[0]])
        self.assertEqual([r["status"] for r in s.get([*created, "manual"], A)["memories"]],
                         ["superseded", "active", "active"])

    def test_reflect_follows_all_evidence_after_a_scope_move(self):
        for restricted_first in (False, True):
            with self.subTest(restricted_first=restricted_first):
                s = svc()
                document = {"id": "e", "thread": "demo", "kind": "document"}
                s.remember({"memories": [dict(document, scope="old", content="obsolete text")]}, A)
                old, = s.reflect({}, A)["created"]
                s.remember({"mode": "upsert", "if_version": 1, "memories": [
                    dict(document, scope="new", content="corrected text")]}, A)
                new, = s.reflect({"scope": "new"} if restricted_first else {}, A)["created"]
                if restricted_first:
                    self.assertEqual(s.get([old], A)["memories"][0]["status"], "active")
                    self.assertEqual(s.reflect({}, A)["created"], [])
                before = s.get([old, new], A)["memories"]
                previous, current = before
                self.assertEqual((previous["status"], previous["superseded_by"]), ("superseded", new))
                self.assertEqual((current["scope"], current["supersedes"]), ("new", [old]))
                result = s.recall({"query": "obsolete corrected text", "kinds": ["summary"]}, A)
                self.assertEqual([item["memory_ids"] for item in result["items"]], [[new]])
                self.assertEqual(s.reflect({}, A)["created"], [])
                self.assertEqual(s.get([old, new], A)["memories"], before)

    def test_reflect_only_replaces_unscoped_outputs_with_complete_matching_lineage(self):
        s = svc()
        prior = {"kind": "summary", "origin": "extracted", "thread": "demo", "meta": {"_creator": "system"}}
        rows = [
            {"id": "a", "content": "one", "thread": "demo", "scope": "team/a"},
            {"id": "b", "content": "two", "thread": "demo", "scope": "team/b"},
            dict(prior, id="old", content="earlier version", derived_from=["a"]),
            dict(prior, id="both", content="cross-project", derived_from=["a", "b"]),
            dict(prior, id="other", content="other author", derived_from=["a"], meta={"_creator": "alice"}),
            dict(prior, id="private", content="restricted", derived_from=["a"], readers=["principal:alice"]),
        ]
        s.import_({"memories.jsonl": "\n".join(map(json.dumps, rows))}, ROOT)
        created = s.reflect({}, A)["created"]
        self.assertEqual([x["supersedes"] for x in s.get(created, A)["memories"]], [["old"], []])
        others = s.get(["both", "other", "private"], A)["memories"]
        self.assertEqual([x["status"] for x in others], ["active"] * 3)
        self.assertEqual(s.reflect({}, A)["created"], [])

    def test_meta_depth_limited(self):
        s = svc()
        deep = {}
        cur = deep
        for _ in range(100):
            cur["a"] = {}
            cur = cur["a"]
        self.assertEqual(err(s.remember, {"memories": [{"content": "x", "meta": {"d": deep}}]}, A), "invalid_parameter")
        self.assertEqual(err(s.remember, {"memories": [{"content": "x", "meta": {"d": {"e": [1, {"f": 2}]}}}]}, A), "ok")

    # ------------------------------------------------------------ fourth audit (results/AUDIT4.md)
    def test_nul_refused(self):
        s = svc()
        for body in ({"memories": [{"id": "a\x00b", "content": "x"}]}, {"memories": [{"content": "x\x00y"}]},
                     {"memories": [{"content": "x"}], "idempotency_key": "k\x00"}):
            self.assertEqual(err(s.remember, body, A), "invalid_parameter")
        self.assertEqual(err(s.recall, {"query": "a\x00"}, A), "invalid_parameter")

    def test_purge_takes_edges(self):
        s = svc()
        s.remember({"memories": [{"id": "ann", "content": "Ann"}, {"id": "bob", "content": "Bob"}]}, ROOT)
        s.link({"type": "relates", "from": "ann", "to": "bob"}, ROOT)
        s.forget({"ids": ["bob"], "mode": "purge"}, ROOT)
        s.remember({"memories": [{"id": "bob", "content": "a different Bob"}], "allow_reingest": True}, ROOT)
        self.assertEqual(s.edges("ann", ROOT), [])

    def test_redacted_entities_round_trip(self):
        s = svc()
        s.remember({"memories": [{"id": "c1", "kind": "fact", "content": "Alice lives in Paris",
                                  "claim": {"subject": "alice", "predicate": "city", "object": "paris"}}]}, A)
        s.forget({"ids": ["c1"], "mode": "redact"}, A)
        self.assertEqual(s.engine.mem["c1~t1"].meta.get("entities"), [])

    def test_remap_is_deterministic(self):
        from smartware.api import _remap_id
        self.assertEqual(_remap_id("t", "mem_" + "a" * 24), _remap_id("t", "mem_" + "a" * 24))
        self.assertNotEqual(_remap_id("t", "mem_" + "a" * 24), _remap_id("u", "mem_" + "a" * 24))
        self.assertRegex(_remap_id("t", "x"), r"^mem_[0-9a-f]{24}$")


if __name__ == "__main__":
    unittest.main()
