"""One clock for the engine: naive datetimes in UTC.

Smartware stores naive timestamps. They are UTC by convention, so a server's local timezone never shifts validity,
as_of or retention. Inputs with an offset are converted to UTC before the offset is dropped.
"""
from __future__ import annotations

import re
from datetime import UTC, datetime


def now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


# Validate the clock fields before fromisoformat can normalize 24:00 or offset minutes.
_ISO = re.compile(
    r"(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3])(?::[0-5]\d(?::[0-5]\d(?:[.,]\d{1,9})?)?)?))?"
    r"\s*(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?", re.ASCII,
)


def parse(v: str) -> datetime:
    match = _ISO.fullmatch(v.strip()) if isinstance(v, str) else None
    if not match:
        raise ValueError(f"bad timestamp {v!r}")
    date, time, offset = match.groups()
    d = datetime.fromisoformat(f"{date}T{time or '00:00'}{offset or ''}")
    try:
        return d.astimezone(UTC).replace(tzinfo=None) if d.tzinfo else d
    except OverflowError as exc:
        raise ValueError(f"bad timestamp {v!r}") from exc


_EPOCH = datetime(1970, 1, 1)


def epoch(d: datetime) -> float:
    """Seconds since 1970-01-01 for a naive UTC datetime (datetime.timestamp() would assume local time)."""
    return (d - _EPOCH).total_seconds()
