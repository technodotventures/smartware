"""Synthetic BEAM rows and fake transports. Never invoke a model or an agent."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bench import beam_pair as pair


def probe():
    return next(pair.cases({
        "conversation_id": "8",
        "title": "Trip planning", "user_info": "Test user",
        "chat": [[{"id": 0, "role": "user", "content": "before", "time_anchor": "May-01-2024"},
                  {"id": 1, "role": "assistant", "content": "budget £99"},
                  {"id": 2, "role": "user", "content": "future secret"}]],
        "probing_questions": str({"knowledge_update": [
            {"question": "Budget?", "source_chat_ids": {"updated_info": [1]},
             "rubric": ["reference secret", "second criterion"]}]}),
    }))


def past_result(case):
    return {"questionId": case.qid, "conversationId": "8", "category": case.category,
            "question": case.question, "asOf": case.as_of.isoformat(),
            "recall": {"asOf": case.as_of.isoformat(), "results": [
                {"rank": 1, "sources": [{"sourceId": "8_s000_t0001", "occurredAt": case.as_of.isoformat()}]}]},
            "answer": "vendor answer", "score": 1.0, "judge": "vendor judge"}


def options(path):
    return SimpleNamespace(questions=1, max_completions=4, reader="one-reader", judge="one-judge",
                           letta_model="retriever", evidence_bytes=8000, output=path)


class BeamPairTests(unittest.TestCase):
    def test_small_pilot_has_balanced_repeatable_prefixes(self):
        case = probe()
        probes = [replace(case, qid=str(i), category=str(i % 3)) for i in range(12)]
        pilot = pair.balanced_sample(probes, 3)
        self.assertEqual({c.category for c in pilot}, {"0", "1", "2"})
        self.assertEqual(pair.balanced_sample(probes, 6)[:3], pilot)

    def test_cutoff_and_evidence_provenance(self):
        case = probe()
        self.assertEqual(case.as_of.isoformat(), "2024-05-01T12:00:00.000001+00:00")
        raw = past_result(case)
        ids = pair.past_ids(case, raw)
        self.assertEqual(ids, ["8_s000_t0001"])
        self.assertEqual(pair.past_ids(case, None), [])
        used, text = pair.pack(case, ids + ids, 8000)
        self.assertEqual(used, ids)
        self.assertIn("£99", text)
        self.assertNotIn("vendor", text)
        # Cut between the two bytes of the pound sign.
        limit = len(text.split("£")[0].encode()) + 1
        bounded = pair.pack(case, ids, limit)[1]
        self.assertLessEqual(len(bounded.encode()), limit)
        self.assertNotIn("�", bounded)
        with self.assertRaisesRegex(ValueError, "future"):
            pair.pack(case, ["8_s000_t0002"], 8000)
        with self.assertRaisesRegex(ValueError, "mismatched"):
            pair.past_ids(case, dict(raw, question="different"))
        raw["recall"]["results"][0]["sources"][0]["sourceId"] = "8_s000_t0002"
        with self.assertRaisesRegex(ValueError, "invalid source"):
            pair.past_ids(case, raw)

    def test_letta_transcript_contains_no_future_turn_or_reference(self):
        case = probe()

        def agent(cmd, **opts):
            self.assertEqual(cmd[0], "letta")
            self.assertIn("--ephemeral", cmd)
            self.assertIn("Read,Grep,Glob", cmd)
            self.assertNotIn("OPENROUTER_API_KEY", opts["env"])
            transcript = (opts["cwd"] / "8_s000.txt").read_text()
            self.assertEqual((opts["cwd"] / "profile.txt").read_text(), "Trip planning\nTest user")
            self.assertIn("budget £99", transcript)
            self.assertNotIn("future secret", transcript)
            self.assertNotIn("reference secret", " ".join(cmd) + transcript)
            return SimpleNamespace(returncode=0, stdout='{"type":"result","result":"[\\"8_s000_t0001\\"]"}')

        with patch.object(pair.subprocess, "run", side_effect=agent):
            self.assertEqual(pair.letta_ids(case, "retriever"), ["8_s000_t0001"])

    def test_offline_by_default_even_with_credentials(self):
        case = probe()
        with (patch.object(pair, "load_cases", return_value=[case]),
              patch.object(pair, "load_past", return_value={case.qid: []}),
              patch.object(pair, "run_live") as run,
              patch.dict(pair.os.environ, {"OPENROUTER_API_KEY": "synthetic"}),
              redirect_stdout(io.StringIO()) as output):
            pair.main(["--dataset", "a", "--past", "b", "--questions", "1"])
        run.assert_not_called()
        report = json.loads(output.getvalue())
        self.assertEqual(report["empty_past"], 1)
        self.assertEqual(report["model_calls"], 0)
        self.assertNotIn("score", report)

    def test_same_reader_and_blind_judge_no_vendor_scores(self):
        case = probe()
        ids = pair.past_ids(case, past_result(case))
        calls = []

        def completion(model, task, data):
            calls.append((model, task, data))
            self.assertNotIn("vendor", str(data))
            if model == "one-reader":
                self.assertNotIn("reference secret", str(data))
                self.assertNotIn("future secret", str(data))
                return "under £100"
            self.assertEqual(set(data), {"question", "answer", "rubric"})
            return "[0.5, 0]"

        with (tempfile.TemporaryDirectory() as tmp, patch.object(pair.shutil, "which", return_value="letta"),
              patch.dict(pair.os.environ, {"OPENROUTER_API_KEY": "synthetic"}),
              patch.object(pair, "letta_ids", return_value=ids),
              patch.object(pair, "complete", side_effect=completion)):
            opts = options(Path(tmp) / "result.jsonl")
            opts.max_completions = 3
            with self.assertRaisesRegex(ValueError, "budget"):
                pair.run_live([case], {case.qid: ids}, opts)
            self.assertFalse(calls)
            opts.max_completions = 4
            report = pair.run_live([case], {case.qid: ids}, opts)
            self.assertEqual(report["past_cached"]["mean"], .25)
            self.assertEqual(report["ties"], 1)
            self.assertEqual(calls[:2], calls[2:])
            self.assertEqual([c[0] for c in calls], ["one-reader", "one-judge"] * 2)
            with self.assertRaises(FileExistsError):
                pair.run_live([case], {case.qid: ids}, opts)
            self.assertEqual(len(calls), 4)

    def test_failures_stay_in_denominator_and_refusals_stop(self):
        case, opts = probe(), options(None)
        ids = ["8_s000_t0000"]
        with patch.object(pair, "complete", side_effect=["answer", "[1, 1]", "answer", "[2, 2]"]):
            good = pair.evaluate(case, ids, opts)
            invalid = pair.evaluate(case, ids, opts)
            missing = pair.evaluate(case, [], opts)
        self.assertEqual(invalid["miss"], "judge:ValueError")
        self.assertEqual(missing["miss"], "empty_retrieval")
        result = pair.summarize([{"past_cached": good, "letta_files": missing},
                                 {"past_cached": invalid, "letta_files": good}])
        self.assertEqual(result["pairs"], 2)
        self.assertEqual(result["past_cached"]["mean"], .5)
        self.assertEqual(result["letta_minus_past"], 0)
        with (patch.object(pair.http.client, "HTTPSConnection") as connection,
              patch.dict(pair.os.environ, {"OPENROUTER_API_KEY": "placeholder"})):
            connection.return_value.getresponse.return_value = Mock(status=402, read=lambda: b"refused")
            with self.assertRaises(pair.StopRun):
                pair.evaluate(case, ids, opts)
            connection.return_value.request.assert_called_once()
            connection.return_value.close.assert_called_once()

    def test_ordering_including_ties_and_unknowns(self):
        self.assertEqual(pair.ordering_score(3, [1, 2, 3]), 1)
        self.assertEqual(pair.ordering_score(3, [3, 2, 1]), 0)
        self.assertEqual(pair.ordering_score(3, []), 0)
        self.assertAlmostEqual(pair.ordering_score(3, [2]), .5)
        self.assertLess(pair.ordering_score(3, [1, 0, 2, 3]), 1)
        with self.assertRaisesRegex(ValueError, "repeated"):
            pair.ordering_score(3, [1, 1, 3])
