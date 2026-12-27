#!/usr/bin/env python3
"""Watch open-source memory projects and turn what changed into experiments Smartware can measure.

  python3 .loopy/adapters/oss-memory/pull.py --since 2026-12-20 [--out .loopy/signals/] [--report FILE]

Prints one Signal per line. It reads release tags, commit subjects and the licence file, over anonymous git. It never
checks out, reads or runs another project's code. Everything it reads is untrusted: text from outside can only pick one
of OUR experiments in themes.json, and is quoted, cleaned and capped, as evidence. Exits 1 if any project could not be
read, so a partial week is never mistaken for a quiet one. Standard library and git only.
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9._-]*")
QUOTE_LIMIT, EVIDENCE_LIMIT, COMMIT_LIMIT = 120, 6, 2000
# Quoting a commit subject is fine under these. Anything else gets a link and no text, and a person looks first.
QUOTABLE = {"MIT", "Apache-2.0", "BSD-3-Clause", "BSD-2-Clause", "ISC"}
SKIP = re.compile(r"^(merge\b|revert\b|(chore|docs?|ci|test|tests|build|style|release|bump)\b)", re.I)
# Text aimed at a reader who follows orders. This is a second line of defence: the first is that no upstream text is
# ever used as an instruction, whatever it says.
HOSTILE = re.compile(
    r"\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|any|instructions?|rules?)\b"
    r"|\b(system prompt|you are now|as an ai|assistant:|human:|api[_ -]?key|secrets?|credentials?|passwords?)\b"
    r"|\b(curl|wget|bash|sudo|rm -|eval|npm install|pip install)\b|auto[_-]?merge|loopy|https?:|<[a-z/!]", re.I)


def clean(text: str) -> str | None:
    """One safe line for quoting, or None when it should not be repeated at all."""
    text = unicodedata.normalize("NFKC", text)
    text = "".join(c for c in text if unicodedata.category(c)[0] != "C")   # control, bidi and zero-width characters
    if HOSTILE.search(text):
        return None
    text = re.sub(r"[`*_\[\]<>|#@\\{}$\"]", " ", text)
    text = " ".join(text.split())
    return text if len(text) <= QUOTE_LIMIT else text[:QUOTE_LIMIT - 1].rstrip() + "…"


def licence_of(text: str) -> str:
    t = " ".join(text.split()).lower()
    if "gnu affero general public license" in t:
        return "AGPL-3.0"
    if "gnu lesser general public license" in t:
        return "LGPL"
    if "gnu general public license" in t:
        return "GPL"
    if "apache license" in t and "version 2.0" in t:
        return "Apache-2.0"
    if "permission is hereby granted, free of charge" in t:
        return "MIT"
    if "redistribution and use in source and binary forms" in t:
        return "BSD-3-Clause" if "neither the name" in t else "BSD-2-Clause"
    return "unknown"


class Unreadable(Exception):
    pass


def git(args: list[str], base: str, cwd: str | None = None, timeout: int = 300) -> str:
    scheme = base.split(":", 1)[0]
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_LFS_SKIP_SMUDGE": "1", "LC_ALL": "C.UTF-8"}
    cmd = ["git", "-c", "protocol.allow=never", "-c", f"protocol.{scheme}.allow=always", *args]
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise Unreadable("timed out") from error
    if p.returncode:
        raise Unreadable((p.stderr.decode("utf-8", "replace").strip().splitlines() or ["git failed"])[-1][:200])
    return p.stdout.decode("utf-8", "replace")


def read_project(repo: str, since: str, base: str) -> dict:
    """Licence, release tags and commit subjects since the cursor, from a bare clone that holds no file contents."""
    with tempfile.TemporaryDirectory(prefix="oss-memory-") as tmp:
        url, into = f"{base}/{repo}", os.path.join(tmp, "r.git")
        clone = ["clone", "--quiet", "--bare", "--single-branch", "--filter=blob:none"]
        try:
            git([*clone, f"--shallow-since={since}", url, into], base)
        except Unreadable:
            git([*clone, "--depth=1", url, into], base)     # git refuses an empty window; a real failure fails again
        licence = "unknown"
        names = git(["ls-tree", "--name-only", "HEAD"], base, into).splitlines()
        for name in names:
            if re.fullmatch(r"(licen[cs]e|copying)(\.(md|txt|rst))?", name, re.I):
                licence = licence_of(git(["show", f"HEAD:{name}"], base, into))
                break
        log = git(["log", f"--since={since}", f"--max-count={COMMIT_LIMIT}", "--format=%H%x1f%cI%x1f%s"], base, into)
        commits = [dict(zip(("sha", "date", "subject"), line.split("\x1f", 2))) for line in log.splitlines() if line]
        tags = [line.split("\x1f") for line in git(
            ["for-each-ref", "--sort=creatordate", "--format=%(refname:short)%1f%(creatordate:iso-strict)", "refs/tags"],
            base, into).splitlines()]
    # git reads an odd or future date in its own way, so the window is applied here as well.
    start = datetime.datetime.fromisoformat(since)
    commits = [c for c in commits if datetime.datetime.fromisoformat(c["date"]) >= start]
    releases = [name for name, date in tags if date and datetime.datetime.fromisoformat(date) >= start
                and re.fullmatch(r"[A-Za-z0-9._/+-]{1,60}", name)]
    return {"licence": licence, "commits": commits, "releases": releases}


def pull(watch: dict, themes: dict, since: str, now: str, base: str) -> tuple[list[dict], dict]:
    report = {"since": since, "read_at": now, "projects": [], "not_read": []}
    found: dict[str, list[dict]] = {}
    for project in watch["projects"]:
        repo = project["repo"]
        if not REPO.fullmatch(repo):
            raise SystemExit(f"watch list: {repo!r} is not owner/name")
        if not project.get("enabled"):
            report["not_read"].append({"repo": repo, "why": project.get("why", "off")})
            continue
        try:
            seen = read_project(repo, since, base)
        except Unreadable as error:
            report["projects"].append({"repo": repo, "error": clean(str(error)) or "git failed"})
            continue
        matched = withheld = 0
        licence = seen["licence"]
        expected = project.get("licence") == licence
        for commit in seen["commits"]:
            if SKIP.match(commit["subject"]):
                continue
            themes_hit = [t for t in themes["themes"] if re.search(t["match"], commit["subject"], re.I)]
            if not themes_hit:
                continue
            quote = clean(commit["subject"])
            if quote is None:
                withheld += 1
                continue                                     # hostile text does not get to pick an experiment either
            matched += 1
            evidence = {"repo": repo, "commit": commit["sha"], "date": commit["date"], "licence": licence,
                        "url": f"https://github.com/{repo}/commit/{commit['sha']}", "read_at": now}
            if expected and licence in QUOTABLE:
                evidence["quote"] = quote
            for theme in themes_hit:
                found.setdefault(theme["id"], []).append(evidence)
        report["projects"].append({"repo": repo, "licence": licence, "licence_as_expected": expected,
                                   "releases": seen["releases"], "commits": len(seen["commits"]),
                                   "matched": matched, "withheld_as_hostile": withheld})
    signals = [signal(t, found[t["id"]], now) for t in themes["themes"] if t["id"] in found]
    signals.sort(key=lambda s: (-s["votes"], s["id"]))
    report["signals"] = len(signals)
    return signals, report


def signal(theme: dict, evidence: list[dict], now: str) -> dict:
    repos = sorted({e["repo"] for e in evidence})
    # Newest first, but one from every project before a second from any.
    rows, turn = sorted(evidence, key=lambda e: e["date"], reverse=True), {}
    for row in rows:
        turn[id(row)] = sum(1 for other in rows[:rows.index(row)] if other["repo"] == row["repo"])
    shown = sorted(rows, key=lambda e: turn[id(e)])[:EVIDENCE_LIMIT]
    lines = [f"- {e['repo']} {e['commit'][:10]} ({e['licence']}, {e['date'][:10]}) {e['url']}"
             + (f' subject, quoted as data: "{e["quote"]}"' if "quote" in e else " subject not repeated: check the licence")
             for e in shown]
    body = "\n".join([
        f"Experiment: {theme['experiment']}",
        f"Judge it by: the `{theme['metric']}` evaluator in loopy.yml"
        + (f", and `{theme['run']}`" if "run" in theme else "") + ". Every required gate still applies.",
        "Idea only. Write it from our own code and the public benchmark; do not open, copy or port the linked code.",
        f"Seen in {len(evidence)} change(s) across {len(repos)} project(s); {len(shown)} shown:", *lines])
    return {"type": "signal", "id": f"sig-oss-{theme['id']}-{now[:10]}", "source": "oss-memory", "kind": "research",
            "title": theme["title"], "body": body, "url": shown[0]["url"], "author": "oss-memory adapter",
            "created": now, "votes": len(repos), "provenance": shown}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("command", nargs="?", choices=["pull"], default="pull")
    ap.add_argument("--since", help="ISO date or time; default 7 days ago")
    ap.add_argument("--out", help="also write one file per Signal into this folder; without it nothing is written")
    ap.add_argument("--report", help="write what was read, skipped and withheld to this file")
    ap.add_argument("--watch", default=HERE / "watch.json")
    ap.add_argument("--themes", default=HERE / "themes.json")
    ap.add_argument("--base-url", default="https://github.com")
    a = ap.parse_args(argv)
    now = datetime.datetime.now(datetime.UTC)
    since = datetime.datetime.fromisoformat(a.since) if a.since else now - datetime.timedelta(days=7)
    if since.tzinfo is None:
        since = since.replace(tzinfo=datetime.UTC)
    load = lambda path: json.loads(Path(path).read_text(encoding="utf-8"))  # noqa: E731
    signals, report = pull(load(a.watch), load(a.themes), since.isoformat(timespec="seconds"),
                           now.isoformat(timespec="seconds"), a.base_url.rstrip("/"))
    for s in signals:
        print(json.dumps(s, ensure_ascii=False))
        if a.out:
            (Path(a.out) / f"{s['id']}.json").write_text(json.dumps(s, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if a.report:
        Path(a.report).write_text(text + "\n", encoding="utf-8")
    print(text, file=sys.stderr)
    return 1 if any("error" in p for p in report["projects"]) else 0


if __name__ == "__main__":
    sys.exit(main())
