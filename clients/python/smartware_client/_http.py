"""HTTP transport: authentication, retries with jittered backoff, and typed errors.

Rules this module keeps:

* The token comes only from a constructor argument, a callable, or an environment variable the caller names. It is
  read when a request is made, sent only in the ``Authorization`` header, and never logged or put in an error.
* Request and response bodies are never logged (they hold memory content). Logs carry the verb, status, attempt
  and the server's request id only.
* A request is retried only when the caller marks it safe to repeat: reads, and writes carrying an idempotency key.
  Retries happen on 429, 502, 503 and 504 responses and on network errors, with full-jitter exponential backoff
  that honours ``Retry-After``.
"""
from __future__ import annotations

import http.client
import ipaddress
import json
import logging
import os
import math
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any
from collections.abc import Callable, Mapping

from . import __version__
from .errors import TransportError, UnauthorizedError, error_from_response

log = logging.getLogger("smartware_client")

RETRY_STATUSES = frozenset({429, 502, 503, 504})
_NETWORK_ERRORS = (OSError, http.client.HTTPException)
USER_AGENT = f"smartware-client-python/{__version__}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A gateway redirect must never forward credentials or change a write into a read."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _is_loopback(host: str) -> bool:
    if host in ("localhost", "localhost.localdomain"):
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


class Transport:
    def __init__(self, url: str, *, token: str | None = None, token_env: str | None = None,
                 get_token: Callable[[], str] | None = None, timeout: float = 30, retries: int = 3,
                 allow_insecure_http: bool = False, backoff_base: float = 0.2, backoff_cap: float = 5.0,
                 sleep: Callable[[float], None] = time.sleep, rng: Callable[[], float] = random.random) -> None:
        sources = [x for x in (token, token_env, get_token) if x is not None]
        if len(sources) > 1:
            raise ValueError("pass at most one of token, token_env and get_token")
        if token is not None and not isinstance(token, str):
            raise TypeError("token must be a string")
        if token_env is not None and (not isinstance(token_env, str) or not token_env):
            raise TypeError("token_env is the NAME of an environment variable")
        if get_token is not None and not callable(get_token):
            raise TypeError("get_token must be callable")
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("url must be an http(s) URL such as https://memory.example.com")
        if parsed.username is not None or "?" in url or "#" in url:
            raise ValueError("url must not carry credentials, a query or a fragment")
        if parsed.scheme == "http" and sources and not _is_loopback(parsed.hostname) and not allow_insecure_http:
            raise ValueError("refusing to send a bearer token over plain http to a non-loopback host; "
                             "use https, or pass allow_insecure_http=True if you really mean it")
        if not isinstance(retries, int) or retries < 0:
            raise ValueError("retries must be >= 0")
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be finite and positive")
        self.base = url.rstrip("/")
        self._token = token
        self._token_env = token_env
        self._get_token = get_token
        self.timeout = timeout
        self.retries = retries
        self.allow_insecure_http = allow_insecure_http
        self.backoff_base = backoff_base
        self.backoff_cap = backoff_cap
        self._sleep = sleep
        self._rng = rng
        self._opener = urllib.request.build_opener(_NoRedirect())  # honours the usual proxy environment variables

    # ------------------------------------------------------------------ credentials
    def clone_with_token(self, token: str) -> Transport:
        return Transport(self.base, token=token, timeout=self.timeout, retries=self.retries,
                      allow_insecure_http=self.allow_insecure_http, backoff_base=self.backoff_base,
                      backoff_cap=self.backoff_cap, sleep=self._sleep, rng=self._rng)

    def _bearer(self) -> str | None:
        if self._token is not None:
            tok = self._token
        elif self._token_env is not None:
            tok = os.environ.get(self._token_env)
            if not tok:
                raise UnauthorizedError("unauthorized", f"environment variable {self._token_env} is not set")
        elif self._get_token is not None:
            try:
                tok = self._get_token()
            except Exception:
                raise UnauthorizedError("unauthorized", "could not obtain a bearer token") from None
            if not isinstance(tok, str) or not tok:
                raise UnauthorizedError("unauthorized", "get_token() returned no token")
        else:
            return None
        if not tok or not tok.isascii() or not tok.isprintable() or " " in tok:
            raise ValueError("token must be nonempty printable ASCII without whitespace")
        return tok

    def __repr__(self) -> str:  # never shows the token
        src = "token" if self._token is not None else f"env:{self._token_env}" if self._token_env else \
            "callable" if self._get_token else "none"
        return f"Transport({self.base!r}, credentials={src})"

    # ------------------------------------------------------------------ requests
    def url(self, path: str, query: Mapping[str, Any] | None = None) -> str:
        u = self.base + path
        if query:
            q = {k: v for k, v in query.items() if v is not None}
            if q:
                u += "?" + urllib.parse.urlencode(q)
        return u

    def _delay(self, attempt: int) -> float:
        return self._rng() * min(self.backoff_cap, self.backoff_base * (2 ** attempt))

    def request(self, method: str, path: str, *, verb: str, body: Any = None, query: Mapping[str, Any] | None = None,
                retry: bool = False) -> dict[str, Any]:
        """Return a JSON object or raise a typed SmartwareError."""
        data = None if body is None else json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        url = self.url(path, query)
        attempt = 0
        while True:
            hdrs = {"accept": "application/json", "user-agent": USER_AGENT}
            if data is not None:
                hdrs["content-type"] = "application/json"
            tok = self._bearer()  # re-read every attempt: rotated tokens take effect at once
            if tok is not None:
                hdrs["authorization"] = "Bearer " + tok
            req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
            status: int | None = None
            resp_headers: dict[str, str] = {}
            payload = b""
            failure: BaseException | None = None
            try:
                with self._opener.open(req, timeout=self.timeout) as r:
                    status = r.status
                    resp_headers = {k.lower(): v for k, v in r.headers.items()}
                    payload = r.read()
            except urllib.error.HTTPError as e:
                status = e.code
                resp_headers = {k.lower(): v for k, v in (e.headers or {}).items()}
                try:
                    payload = e.read()
                except Exception:  # noqa: BLE001 - a broken error body is still an error response
                    payload = b""
                finally:
                    e.close()
            except _NETWORK_ERRORS as e:
                failure = e
            rid = resp_headers.get("x-request-id")
            if failure is not None:
                if retry and attempt < self.retries:
                    d = self._delay(attempt)
                    log.info("smartware %s: network error (%s), retry %d in %.2fs", verb, type(failure).__name__,
                             attempt + 1, d)
                    self._sleep(d)
                    attempt += 1
                    continue
                note = "" if retry else " (not retried: this request is not marked safe to repeat)"
                raise TransportError("transport", f"{verb}: {type(failure).__name__}{note}") from None
            assert status is not None
            if status in RETRY_STATUSES and retry and attempt < self.retries:
                retry_after = resp_headers.get("retry-after", "")
                minimum = float(retry_after) if retry_after.isascii() and retry_after.isdigit() else 0.0
                if minimum <= 30:
                    d = max(minimum, self._delay(attempt))
                    log.info("smartware %s: HTTP %d, retry %d in %.2fs (request %s)", verb, status, attempt + 1, d, rid)
                    self._sleep(d)
                    attempt += 1
                    continue
            try:
                parsed = json.loads(payload.decode("utf-8"))
            except (ValueError, RecursionError):
                parsed = None
            if 200 <= status < 300:
                if not isinstance(parsed, dict):
                    raise TransportError("transport", f"{verb}: expected a JSON object", status, {}, rid)
                log.debug("smartware %s: HTTP %d (request %s)", verb, status, rid)
                return parsed
            err = error_from_response(status, parsed, rid)
            log.debug("smartware %s: HTTP %d %s (request %s)", verb, status, err.code, rid)
            raise err


__all__ = ["Transport", "RETRY_STATUSES"]
