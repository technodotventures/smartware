"""Start and stop a real Smartware server (``smartware serve --http 0 --memory``) for one test class."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]  # .../smartware
SMARTWARE_BIN = ROOT / "packages" / "server" / "bin" / "smartware.js"
BUN = shutil.which("bun") or "bun"


class SmartwareServer:
    """A server subprocess with its own keys file. ``tokens[name]`` holds each principal's token."""

    def __init__(self, directory: str, principals: dict[str, dict], extra_args: list[str]) -> None:
        self.keys = os.path.join(directory, "keys.json")
        self.tokens: dict[str, str] = {}
        for name, spec in principals.items():
            cmd = [BUN, str(SMARTWARE_BIN), "keys", "add", "--keys", self.keys, "--id", spec.get("id", name),
                   "--tenant", spec.get("tenant", "acme"), "--label", name]
            if spec.get("groups"):
                cmd += ["--groups", ",".join(spec["groups"])]
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=True)
            self.tokens[name] = r.stdout.strip().splitlines()[-1].strip()
        args = [BUN, str(SMARTWARE_BIN), "serve", "--http", "0", "--memory", "--keys", self.keys, "--log-level", "info"]
        self.proc = subprocess.Popen(args + extra_args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                     text=True)
        self.url: str | None = None
        ready = threading.Event()
        self.log_lines: list[str] = []

        def drain() -> None:  # keep reading so the pipe never fills
            assert self.proc.stderr is not None
            for line in self.proc.stderr:
                self.log_lines.append(line)
                if self.url is None and '"smartware http ready"' in line:
                    try:
                        self.url = json.loads(line)["url"]
                    except (ValueError, KeyError):
                        pass
                    ready.set()
            ready.set()

        self.reader = threading.Thread(target=drain, daemon=True)
        self.reader.start()
        if not ready.wait(30) or self.url is None:
            self.stop()
            raise RuntimeError("smartware server did not start:\n" + "".join(self.log_lines[-20:]))

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        self.reader.join()
        if self.proc.stderr is not None:
            self.proc.stderr.close()


DEFAULT_PRINCIPALS = {
    "alice": {"tenant": "acme", "groups": ["sales"]},
    "bob": {"tenant": "acme", "groups": ["sales"]},
    "carol": {"tenant": "globex"},
    "admin": {"tenant": "acme", "groups": ["admin"]},
}


class ServerTestCase(unittest.TestCase):
    """Each test class owns a gateway and a temporary directory for its credentials."""

    principals: dict[str, dict] = DEFAULT_PRINCIPALS
    server_args: list[str] = []
    server: SmartwareServer

    @classmethod
    def setUpClass(cls) -> None:
        directory = cls.enterClassContext(tempfile.TemporaryDirectory(prefix="smartware-pytest-"))
        cls.server = SmartwareServer(directory, cls.principals, cls.server_args)
        cls.addClassCleanup(cls.server.stop)

    @classmethod
    def client(cls, name: str, **kw):
        from smartware_client import SmartwareClient
        return SmartwareClient(cls.server.url, token=cls.server.tokens[name], **kw)
