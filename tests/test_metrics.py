import unittest

from bench.metrics import chars4, pack, score_query
from bench.system import Item
from smartware.text import count_tokens


class ContextBudget(unittest.TestCase):
    def test_partial_first_item_uses_only_rendered_evidence(self):
        long_item = Item(["a", "b"], "unrelated " * 600 + "albatross")
        for counter, skip in ((chars4, True), (count_tokens, False)):
            covered, used, kept = pack([long_item], 50, counter, skip)
            self.assertEqual(covered, {"a"})
            self.assertEqual(counter(kept[0].text), used)
            self.assertLessEqual(used, 50)
            self.assertNotIn("albatross", kept[0].text)
            self.assertEqual(pack([long_item], 0, counter, skip), (set(), 0, []))
        scores = score_query([long_item], {"a"}, {"thread"}, {"a": "thread"}, "albatross")
        self.assertEqual(scores["ans@500"], 0)
        self.assertEqual(scores["s_ans@500"], 0)
