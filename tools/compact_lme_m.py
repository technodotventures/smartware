"""Compact the official longmemeval_m_cleaned.json (2.7 GB) into deduplicated files bench/data.py:load_lme_m reads.

    python3 tools/compact_lme_m.py longmemeval_m_cleaned.json ../data/lme_m

Streams the top-level array (works in 3 GB of RAM). Writes questions.jsonl.gz (every field except the sessions, plus
each session's content hash) and sessions_NN.jsonl.gz (one record per unique session id). Reports any session id that
appears with two different contents (there are none in the cleaned file).
"""
import gzip
import hashlib
import json
import sys
from collections.abc import Iterator
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TextIO


def questions(source: TextIO, chunk_size: int = 16 << 20) -> Iterator[dict]:
    """Decode one object at a time and reject truncated arrays."""
    decoder = json.JSONDecoder()
    buf = ""
    pos = 0

    def next_char() -> str:
        nonlocal buf, pos
        while True:
            while pos < len(buf) and buf[pos] in " \n\r\t":
                pos += 1
            if pos < len(buf):
                return buf[pos]
            buf, pos = source.read(chunk_size), 0
            if not buf:
                return ""

    if next_char() != "[":
        raise ValueError("expected a JSON array")
    pos += 1
    if next_char() != "]":
        while True:
            if next_char() != "{":
                raise ValueError("expected a question object")
            while True:
                try:
                    item, pos = decoder.raw_decode(buf, pos)
                    break
                except json.JSONDecodeError:
                    chunk = source.read(chunk_size)
                    if not chunk:
                        raise
                    buf, pos = buf[pos:] + chunk, 0
            yield item
            separator = next_char()
            if separator == "]":
                break
            if separator != ",":
                raise ValueError("unterminated array or missing comma")
            pos += 1
    pos += 1
    if next_char():
        raise ValueError("unexpected data after array")


def compact(src: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    seen = {}
    part = written = conflicts = nq = refs = 0
    with TemporaryDirectory(dir=out) as tmp:
        target = Path(tmp)
        with (src.open(encoding="utf-8") as source,
              gzip.open(target / "questions.jsonl.gz", "wt", encoding="utf-8", compresslevel=6) as output,
              ExitStack() as session_files):
            for obj in questions(source):
                ids = obj["haystack_session_ids"]
                for sid, turns in zip(ids, obj.pop("haystack_sessions"), strict=True):
                    refs += 1
                    digest = hashlib.sha1(json.dumps(turns, sort_keys=True).encode()).hexdigest()
                    if sid in seen:
                        conflicts += seen[sid] != digest
                        continue
                    seen[sid] = digest
                    if not part or written >= 900 << 20:
                        session_files.close()
                        sessions = session_files.enter_context(
                            gzip.open(target / f"sessions_{part:02d}.jsonl.gz", "wt", encoding="utf-8"))
                        part, written = part + 1, 0
                    line = json.dumps({"sid": sid, "h": digest, "turns": turns}) + "\n"
                    sessions.write(line)
                    written += len(line)
                obj["haystack_hashes"] = [seen[sid] for sid in ids]
                output.write(json.dumps(obj) + "\n")
                nq += 1
        if conflicts:
            raise ValueError(f"{conflicts} session id conflicts")
        stale = set(out.glob("sessions_[0-9]*.jsonl.gz"))
        for path in target.iterdir():
            destination = out / path.name
            stale.discard(destination)
            path.replace(destination)
        for path in stale:
            path.unlink()
    print("questions", nq, "unique sessions", len(seen), "session references", refs)


if __name__ == "__main__":
    compact(Path(sys.argv[1]), Path(sys.argv[2]))
