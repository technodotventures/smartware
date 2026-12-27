"""Check the benchmark harness offline, without a vendor corpus or paid reader."""
import asyncio
import hashlib
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bench import facts_dev, qa, qa_blind, qa_round, run, tune_baselines
from bench.data import Corpus, Query, Task, Turn, lme_m_questions
from bench.encoders import Encoders
from bench.facts import FactStore
from bench.files import read_json, write_json
from bench.ltr import eval_runs
from smartware.embedders import HashingEmbedder
from tools import qa3_external
from tools.compact_lme_m import compact, questions
from tools.eval.export_bench import export


class BenchmarkTests(unittest.TestCase):
    def test_baseline_dates_are_utc_even_for_offset_timestamps(self):
        stamp = datetime.fromisoformat("2024-03-10T01:30:00-08:00")
        turn = Turn("t", "s", 0, "user", "user", "Coffee", stamp)
        query = Query("q", "Coffee", stamp, set(), set(), "drink")
        encoder = Encoders(HashingEmbedder())
        for name in ("letta", "langmem", "memos", "onyx"):
            with self.subTest(system=name):
                system = run.make(name)
                system.build(Corpus("c", [turn], ["s"], {"s": stamp}), encoder)
                self.assertIn("2024-03-10T09:30:00+00:00", system.retrieve(query)[0].text)

    def test_duplicate_and_invalid_cli_jobs_stop_before_execution(self):
        for command, args in ((run.main, ["--bench", "lme,lme"]), (run.main, ["--systems", "bm25,bm25"]),
                              (qa.main, ["--limit", "-1"]), (qa.main, ["--bench", "typo"])):
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit) as exc:
                command(args)
            self.assertEqual(exc.exception.code, 2)

    def test_blind_scores_require_valid_unique_pairs(self):
        key = {"u1": {"qid": "q1", "system": "a", "category": "x"},
               "u2": {"qid": "q1", "system": "b", "category": "x"}}
        with tempfile.TemporaryDirectory() as directory:
            judge = Path(directory, "judge")
            judge.mkdir()
            write_json(judge / "v1.json", {"u1": "CORRECT", "u2": "WRONG"})
            scores = qa_blind.load_verdicts(directory, key)
            report = qa_round.paired_scores(key, scores, "a")
            self.assertEqual(report["ref_minus"]["b"]["diff"], 1)
            write_json(judge / "v2.json", {"u2": "CORRECT"})
            with self.assertRaisesRegex(ValueError, "duplicate"):
                qa_blind.load_verdicts(directory, key)
            write_json(judge / "v1.json", {"u1": "CORRECT but unsure"})
            with self.assertRaisesRegex(ValueError, "invalid verdict"):
                qa_blind.load_verdicts(directory, key)

    def test_external_round_rejects_changed_inputs_before_paid_work(self):
        with (tempfile.TemporaryDirectory() as directory, redirect_stdout(StringIO()),
              patch.dict(os.environ, {"OPENROUTER_API_KEY": "synthetic"}),
              patch.object(qa3_external, "call", side_effect=["answer", "CORRECT"]) as call):
            item = {"uid": "id", "question": "Who?", "asked_on": "2025-01-01", "context": "Alice"}
            inputs = Path(directory, "items.json")
            write_json(inputs, [item, item])
            write_json(Path(directory, "judge_meta.json"),
                       {"id": {"question": "Who?", "question_type": "single-hop", "gold": "Alice"}})
            with self.assertRaisesRegex(SystemExit, "one-to-one"):
                qa3_external.main([directory])
            call.assert_not_called()
            write_json(inputs, [item])
            qa3_external.main([directory])
            qa3_external.main([directory])
            write_json(inputs, [{**item, "context": "Bob"}])
            with self.assertRaisesRegex(SystemExit, "inputs differ"):
                qa3_external.main([directory])
            self.assertEqual(call.call_count, 2)

    def test_export_streams_whole_rows_and_hashes_written_bytes(self):
        query = Query("q", "Who?", datetime(2024, 1, 1), set(), set(), "who")
        task = Task(Corpus("c", [], [], {}), [query])
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory, "data.jsonl")
            with patch("bench.data.load_lme_m", return_value=iter([task])):
                result = export("lmem", "test", target)
            self.assertEqual(result["sha256"], hashlib.sha256(target.read_bytes()).hexdigest())
            self.assertEqual(read_json(target)["questions"][0]["id"], "q")
            with patch("bench.data.load_locomo", return_value=[task]), self.assertRaisesRegex(ValueError, "no dev"):
                export("locomo", "dev", target)
            self.assertEqual(result["sha256"], hashlib.sha256(target.read_bytes()).hexdigest())

    def test_dolphin_budget_stops_tool_loops_extraction_and_resume(self):
        with patch.dict(sys.modules, {"harness.adapter": SimpleNamespace(InteractionRecord=Mock())}):
            from tools.dolphinbench.smartware_harness import SmartwareHarness
        options = {"agent_model": "fake", "budget_usd": 1}
        request = SimpleNamespace(phase="ingestion", persona="fake", narrative_time="2024-01-01",
                                  interaction_id="1", message="Hello", dated_message="Hello")
        for calls in ([], [{"function": {"name": "memory_recall"}}]):
            with self.subTest(calls=calls), tempfile.TemporaryDirectory() as directory:
                harness = SmartwareHarness(options, directory)
                harness._sw = Mock()
                harness._sw.return_value.call.return_value = {"ids": ["m1"], "items": []}
                harness._extract = Mock()
                harness.agent.complete = Mock(return_value={"choices": [{"message": {"tool_calls": calls}}],
                                                            "usage": {"cost": 1.0}})
                with self.assertRaisesRegex(RuntimeError, "budget_usd"):
                    asyncio.run(harness.run_agent(request, [], None))
                harness.agent.complete.assert_called_once()
                harness._extract.assert_not_called()
                self.assertEqual(harness.total_cost_usd("ingestion"), 1.0)
                with self.assertRaisesRegex(RuntimeError, "budget_usd"):
                    SmartwareHarness(options, directory)._check_budget()
        with tempfile.TemporaryDirectory() as directory:
            harness = SmartwareHarness({**options, "prices": {"fake": [1, 2]}}, directory)
            harness._check_budget()
            self.assertIsNone(harness._cost("fake", {}))
            harness._ledger({"phase": "tests", "cost_usd": None})
            with self.assertRaisesRegex(RuntimeError, "unpriced"):
                harness._check_budget()

    def test_workers_receive_dataset_and_fact_mode_explicitly(self):
        metrics = {f"{metric}@{k}": 1.0 for k in (500, 1000, 2000) for metric in ("recall", "ans")}
        with patch.object(facts_dev, "evaluate", return_value={"lme": metrics}) as evaluate:
            self.assertEqual(facts_dev.job(("lme", "bm25")), ("lme", "bm25", 1, metrics))
            self.assertEqual(evaluate.call_args.kwargs["benches"], ("lme",))
        with (patch.object(tune_baselines, "worker_encoder"),
              patch.object(tune_baselines, "evaluate", return_value={"lme": metrics}) as evaluate):
            for mode in (True, False):
                result = tune_baselines.job(("bm25", {}, None, mode))
                self.assertEqual(result[2], 1)
                self.assertEqual(isinstance(evaluate.call_args.args[0](), FactStore), mode)

    def test_failed_encoding_leaves_previous_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            dest = Path(directory, "scores.json")
            write_json(dest, {"last": 1})
            with self.assertRaises(TypeError):
                write_json(dest, {"failed": object()})
            self.assertEqual(read_json(dest), {"last": 1})
            self.assertEqual(list(dest.parent.iterdir()), [dest])

    def test_streaming_input_rejects_truncation_and_misaligned_sessions(self):
        question = {"haystack_session_ids": ["s"], "haystack_sessions": [[{"content": "é"}]]}
        data = json.dumps([question], ensure_ascii=False)
        self.assertEqual(list(questions(StringIO(data), 1)), [question])
        for malformed in (data[:-1], data + "[]", "[{},]", "["):
            with self.assertRaises(ValueError):
                list(questions(StringIO(malformed), 2))
        with tempfile.TemporaryDirectory() as directory:
            src = Path(directory, "in.json")
            out = Path(directory, "out")
            src.write_text(data, encoding="utf-8")
            compact(src, out)
            snapshot = lme_m_questions(str(out))
            write_json(src, [{**question, "haystack_sessions": []}])
            with self.assertRaises(ValueError):
                compact(src, out)
            self.assertEqual(lme_m_questions(str(out)), snapshot)

    def test_failed_retrieval_restores_original_ranker(self):
        engine = SimpleNamespace(p="original")
        system = SimpleNamespace(eng=engine, retrieve=Mock(side_effect=RuntimeError("interrupted")))
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            eval_runs([("lme", "c1", system, None, None, None, None)], [({"c1"}, "trial")])
        self.assertEqual(engine.p, "original")

    def test_resume_keeps_complete_rows_without_rewriting_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "locomo")
            path.mkdir()
            row = {"qid": "q", "category": "test", "split": "dev", "recall@500": 1, "sess_all@5": 1}
            (path / "bm25.dev.partial").write_text(json.dumps(row) + '\n{"truncated"', encoding="utf-8")
            opts = {"_raw": directory, "_resume": True}
            with patch.object(run.Encoders, "load"), patch.object(run, "get_tasks", return_value=[]):
                _, _, scores = run.run_one(("bm25", "locomo", "dev", opts))
            self.assertEqual(opts, {"_raw": directory, "_resume": True})
            self.assertEqual(scores["recall@500"], 1)
            self.assertEqual(read_json(path / "bm25.dev.jsonl"), row)
            self.assertFalse((path / "bm25.dev.partial").exists())
