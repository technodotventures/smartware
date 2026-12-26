"""Benchmark inputs and atomic output snapshots."""
from __future__ import annotations

import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any


def read_json(path: str | Path) -> Any:
    with open(path, encoding="utf-8") as source:
        return json.load(source)


def write_json(path: str | Path, data: Any, **options: Any) -> None:
    """Keep the previous result intact if encoding or writing the next one fails."""
    with NamedTemporaryFile("w", dir=Path(path).parent, encoding="utf-8", delete_on_close=False) as output:
        json.dump(data, output, **options)
        output.close()
        os.replace(output.name, path)
