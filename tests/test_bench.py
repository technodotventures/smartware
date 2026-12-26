"""Check the benchmark harness offline, without a vendor corpus or paid reader."""
import json
import tempfile
import unittest
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bench import facts_dev, run, tune_baselines
from bench.data import lme_m_questions
from bench.facts import FactStore
from bench.files import read_json, write_json
from bench.ltr import eval_runs
from tools.compact_lme_m import compact, questions


class BenchmarkTests(unittest.TestCase):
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
