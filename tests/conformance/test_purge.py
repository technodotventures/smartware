"""A purge leaves a marker so that a late retry or sync cannot bring the text back, while the owner still can.
tools/bridge/run_suite.py runs these against the product engine too."""
import unittest

from smartware import rankers
from smartware.api import Service, SmartwareError
from smartware.embedders import HashingEmbedder
from smartware.model import Principal

OWNER = Principal("owner", frozenset({"home"}), tenant="t")
MATE = Principal("mate", frozenset({"home"}), tenant="t")
OUTSIDER = Principal("outsider", frozenset({"other"}), tenant="t")
TEXT = "The old gate code is 4417"


class PurgeMarker(unittest.TestCase):
    def setUp(self):
        self.svc = Service(HashingEmbedder(), rankers.params("smartware-rrf-1"))
        self.save(id="m1")

    def save(self, who=OWNER, body=None, **memory):
        record = {"kind": "fact", "content": TEXT, "readers": ["group:home"], **memory}
        return self.svc.remember({"memories": [record], **(body or {})}, who)["ids"][0]

    def purge(self, *ids, **body):
        self.svc.forget({"ids": list(ids or ["m1"]), "mode": "purge", **body}, OWNER)

    def refused(self, *args, **kw):
        with self.assertRaises(SmartwareError) as caught:
            self.save(*args, **kw)
        self.assertEqual(caught.exception.code, "forbidden")

    def test_a_late_copy_is_refused_under_any_id(self):
        self.purge()
        self.refused()
        self.refused(id="m2")
        self.refused(id="m1")
        self.refused(id="m2", body={"mode": "upsert"})
        self.refused(MATE, actor="owner")  # someone else's sync of the same record
        self.save(MATE)  # but a teammate saying it is their own statement, as it is after a retract

    def test_a_late_older_version_under_the_same_id_is_refused(self):
        self.save(content="The new gate code is 9001", body={"mode": "upsert", "if_version": 1}, id="m1")
        self.purge()
        self.refused(id="m1")

    def test_a_late_update_is_a_version_conflict(self):
        self.purge()
        with self.assertRaises(SmartwareError) as caught:
            self.save(id="m1", body={"mode": "upsert", "if_version": 1})
        self.assertEqual(caught.exception.code, "version_conflict")

    def test_an_idempotent_replay_does_not_store_it_again(self):
        retry = {"idempotency_key": "k1"}
        made = self.save(content="Keyed note", body=retry)
        self.purge(made)
        self.assertEqual(self.save(content="Keyed note", body=retry), made)
        self.assertEqual(self.svc.get([made], OWNER)["memories"], [])

    def test_the_owner_can_restore_it_by_id_and_go_on_editing_it(self):
        for _ in range(2):  # archive and restore, twice
            self.purge()
            self.save(id="m1", body={"mode": "upsert"})
            self.save(id="m1", load="always", body={"mode": "upsert", "if_version": 1})
            self.assertEqual(self.svc.get(["m1"], OWNER)["memories"][0]["load"], "always")

    def test_the_owner_can_restore_it_under_a_new_id_with_allow_reingest(self):
        self.purge()
        made = self.save(body={"allow_reingest": True})
        self.save(id=made, load="always", body={"mode": "upsert", "if_version": 1})

    def test_restoring_other_text_keeps_the_marker_for_the_old_text(self):
        self.purge()
        self.save(id="m1", content="The gate is painted blue", body={"mode": "upsert"})
        self.refused(id="m2")
        self.purge()
        self.refused(id="m2")
        self.refused(id="m2", content="The gate is painted blue")

    def test_a_retracted_record_restored_on_purpose_can_be_edited(self):
        self.svc.forget({"ids": ["m1"]}, OWNER)
        self.save(id="m1", body={"mode": "upsert", "if_version": 2, "allow_reingest": True})
        self.save(id="m1", load="always", body={"mode": "upsert", "if_version": 3})

    def test_it_never_tells_anyone_who_could_not_read_the_record(self):
        self.purge()
        self.save(OUTSIDER, readers=["group:other"])
        self.save(OUTSIDER, id="m1", content="Something else", readers=["group:other"])

    def test_a_purge_can_leave_no_marker(self):
        self.purge(allow_reingest=True)
        self.save()

    def test_the_marker_is_not_visible_outside_the_engine(self):
        self.purge()
        manifest = self.svc.export(Principal("root", frozenset({"*"}), tenant="t"))["manifest"]
        self.assertEqual([sorted(x) for x in manifest["tombstones"]], [["at", "id", "tenant"]])


if __name__ == "__main__":
    unittest.main()
