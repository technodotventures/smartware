"""Coverage (spec 5.7) has to tell a real answer from the least bad match, or min_coverage cannot work."""
import unittest

from smartware import rankers
from smartware.api import Service
from smartware.embedders import HashingEmbedder
from smartware.model import Principal

ME = Principal("me", frozenset({"g"}), tenant="t")
OTHER = Principal("other", frozenset({"h"}), tenant="t")


class Coverage(unittest.TestCase):
    def setUp(self):
        self.svc = Service(HashingEmbedder(), rankers.params("smartware-rrf-1"))
        self.save("The boiler was serviced by Okafor Heating on Tuesday")
        for i in range(30):
            self.save(f"Weekly shop number {i}: bread, milk and apples")

    def save(self, text, who=ME, reader="group:g"):
        self.svc.remember({"memories": [{"kind": "fact", "content": text, "readers": [reader]}], "wait": "indexed"}, who)

    def coverage(self, query, **over):
        return self.svc.recall({"query": query, **over}, ME)

    def test_an_answer_scores_above_an_unrelated_question(self):
        self.assertGreater(self.coverage("who serviced the boiler")["coverage"], 0.8)
        self.assertLess(self.coverage("which violin concerto did the orchestra play")["coverage"], 0.2)

    def test_a_threshold_empties_only_the_unrelated_question(self):
        self.assertTrue(self.coverage("who serviced the boiler", min_coverage=0.3)["items"])
        self.assertFalse(self.coverage("which violin concerto did the orchestra play", min_coverage=0.3)["items"])

    def test_a_common_word_is_weaker_evidence_than_a_rare_one(self):
        self.assertLess(self.coverage("milk concerto")["coverage"], self.coverage("boiler concerto")["coverage"])

    def test_records_the_asker_cannot_see_do_not_move_it(self):
        questions = ("who serviced the boiler", "which violin concerto did the orchestra play", "milk concerto")
        before = [self.coverage(q)["coverage"] for q in questions]
        for i in range(20):
            self.save(f"The orchestra played violin concerto {i} by the boiler", OTHER, "group:h")
        self.assertEqual([self.coverage(q)["coverage"] for q in questions], before)


if __name__ == "__main__":
    unittest.main()
