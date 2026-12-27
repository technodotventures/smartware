"""Benchmark inputs and atomic output snapshots."""
from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any, TextIO


def read_json(path: str | Path) -> Any:
    with open(path, encoding="utf-8") as source:
        return json.load(source)


@contextmanager
def atomic_output(path: str | Path) -> Iterator[TextIO]:
    """Keep the previous result intact if encoding or writing the next one fails."""
    with NamedTemporaryFile("w", dir=Path(path).parent, encoding="utf-8", newline="\n", delete_on_close=False) as output:
        yield output
        output.close()
        os.replace(output.name, path)


def write_json(path: str | Path, data: Any, **options: Any) -> None:
    with atomic_output(path) as output:
        json.dump(data, output, **options)
