"""A purged id can be used again by someone else. Nothing kept about the old record may then be judged by, or shown to,
the new owner. tools/bridge/run_suite.py runs these against the product engine too."""
import unittest

from smartware import rankers
from smartware.api import Service, SmartwareError
from smartware.embedders import HashingEmbedder
from smartware.model import Principal

ALICE = Principal("alice", frozenset(), tenant="t")
BOB = Principal("bob", frozenset(), tenant="t")
SECRET = "Alice's gate code is 4417"


class IdReuse(unittest.TestCase):
    def setUp(self):
        self.svc = Service(HashingEmbedder(), rankers.params("smartware-rrf-1"))

    def save(self, who, content, body=None, **memory):
        mine = [f"principal:{who.id}"]
        # both name the same actor, as two people using one app do
        record = {"kind": "fact", "actor": "app", "content": content, "readers": mine, "writers": mine, **memory}
        return self.svc.remember({"memories": [record], **(body or {})}, who)["ids"][0]

    def forget(self, who, mode="purge", id="x", **body):
        return self.svc.forget({"ids": [id], "mode": mode, **body}, who)

    def refused(self, *args, **kw):
        with self.assertRaises(SmartwareError) as caught:
            self.save(*args, **kw)
        self.assertEqual(caught.exception.code, "forbidden")

    def reuse(self, *modes, first="purge"):
        """Alice's private record is purged, and Bob takes its id for something else."""
        self.save(ALICE, SECRET, id="x")
        self.forget(ALICE, first)
        if first != "purge":
            self.forget(ALICE)
        self.save(BOB, "Bob's own note", id="x")
        for mode in modes:
            self.forget(BOB, mode)

    def test_a_second_purge_keeps_the_first_owners_block(self):
        self.reuse("purge")
        self.refused(ALICE, SECRET)
        self.refused(ALICE, SECRET, id="x")
        self.refused(ALICE, "An older version of Alice's note", id="x")

    def test_a_second_purge_tells_the_new_owner_nothing(self):
        self.reuse("purge")
        self.save(BOB, SECRET)
        self.refused(BOB, "Bob's own note")
        self.save(ALICE, "Bob's own note")

    def test_a_retract_or_redact_tells_the_new_owner_nothing(self):
        for mode in ("retract", "redact"):
            with self.subTest(mode):
                self.setUp()
                self.reuse(mode)
                self.save(BOB, SECRET)
                self.refused(BOB, "Bob's own note")
                self.refused(ALICE, SECRET)

    def test_the_same_text_from_both_keeps_both_blocks(self):
        self.save(ALICE, SECRET, id="x")
        self.forget(ALICE)
        self.save(BOB, SECRET, id="x")
        self.forget(BOB)
        self.refused(ALICE, SECRET)
        self.refused(BOB, SECRET)
        self.save(BOB, SECRET, body={"allow_reingest": True})  # lifts Bob's block only
        self.refused(ALICE, SECRET)

    def test_a_purge_without_a_block_leaves_the_other_owners_block(self):
        self.save(ALICE, SECRET, id="x")
        self.forget(ALICE)
        self.save(BOB, SECRET, id="x")
        self.forget(BOB, allow_reingest=True)
        self.save(BOB, SECRET)
        self.refused(ALICE, SECRET)

    def test_a_shared_version_does_not_open_an_earlier_private_one(self):
        for mode in ("retract", "redact"):
            with self.subTest(mode):
                self.setUp()
                self.save(ALICE, SECRET, id="x")
                self.forget(ALICE, mode)
                self.save(ALICE, "The gate is blue", id="x", readers=["public"],
                          body={"mode": "upsert", "if_version": 2, "allow_reingest": True})
                self.forget(ALICE, mode)
                self.save(BOB, SECRET)
                self.refused(BOB, "The gate is blue")

    def test_redacting_before_a_purge_keeps_the_block(self):
        for first in ("retract", "redact"):
            with self.subTest(first):
                self.setUp()
                self.save(ALICE, SECRET, id="x")
                self.forget(ALICE, first)
                self.refused(ALICE, SECRET)
                self.forget(ALICE)
                self.refused(ALICE, SECRET)

    def test_the_change_feed_starts_again(self):
        self.save(ALICE, SECRET, id="x")
        self.forget(ALICE, reason="Alice's reason")
        self.save(BOB, "Bob's own note", id="x")
        self.assertEqual([(c["op"], c["by"]) for c in self.svc.changes(0, BOB)["changes"]], [("remember", "bob")])
        auditor = Principal("auditor", frozenset({"auditor"}), tenant="t")
        self.assertEqual(len(self.svc.changes(0, auditor)["changes"]), 3)

    def test_a_purge_of_the_new_record_leaves_what_was_derived_from_the_old_one(self):
        for i in ("x", "y"):
            self.save(ALICE, f"Source {i}", id=i)
        self.save(ALICE, "Alice's summary", id="s", kind="summary", derived_from=["x", "y"])
        self.forget(ALICE, cascade=False)
        self.save(BOB, "Bob's own note", id="x")
        self.assertEqual(self.forget(BOB)["affected"], ["x"])
        self.assertEqual(len(self.svc.get(["s"], ALICE)["memories"]), 1)

    def test_the_kept_details_never_leave_the_engine(self):
        self.reuse("redact", first="redact")
        root = Principal("root", frozenset({"*"}), tenant="t")
        bundle = self.svc.export(root)
        self.assertEqual([sorted(x) for x in bundle["manifest"]["tombstones"]], [["at", "id", "tenant"]])
        self.assertNotIn("_block", bundle["memories.jsonl"])


if __name__ == "__main__":
    unittest.main()
