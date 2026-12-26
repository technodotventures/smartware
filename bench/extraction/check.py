"""Validate session coverage from cited turns and reject broken or out-of-batch citations."""
import json
import sys
from pathlib import Path


def check(source: Path, output: Path) -> None:
    sessions = json.loads(source.read_text(encoding="utf-8"))
    owners = {turn["id"]: session["session"] for session in sessions for turn in session["turns"]}
    missing = {s["session"] for s in sessions}
    with output.open(encoding="utf-8") as rows:
        for i, line in enumerate(rows, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            turns = row.get("turn_ids") if isinstance(row, dict) else None
            if not isinstance(turns, list) or not turns or any(not isinstance(t, str) or t not in owners for t in turns):
                raise ValueError(f"line {i} needs valid turn citations")
            if not isinstance(row.get("text"), str) or not row["text"].strip():
                raise ValueError(f"line {i} needs fact text")
            # The benchmark resolves evidence by turn ID. A single fact can cover multiple sessions.
            missing.difference_update(owners[t] for t in turns)
    if missing:
        raise ValueError(f"{len(missing)} uncited sessions")


def main() -> None:
    root = Path(__file__).resolve().parents[2] / "results" / "extraction"
    pattern = sys.argv[1] if len(sys.argv) > 1 else "*"
    inputs = sorted((root / "in").glob(f"{pattern}.json"))
    if not inputs:
        raise SystemExit("No extraction batches matched")
    failed = 0
    for path in inputs:
        try:
            check(path, root / "out" / f"{path.stem}.jsonl")
        except (OSError, ValueError, KeyError, TypeError) as exc:
            print(f"{path.name}: {exc}", file=sys.stderr)
            failed += 1
    if failed:
        raise SystemExit(f"{failed} failed extraction batches")
    print(f"Validated {len(inputs)} extraction batches")


if __name__ == "__main__":
    main()
