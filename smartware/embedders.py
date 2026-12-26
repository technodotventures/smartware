"""Embedders for the reference servers.

Smartware does not standardise embeddings (they are engine internals, spec §3.1). The
reference engine accepts anything with embed()/embed_many(). Two built-ins:

- HashingEmbedder: feature-hashed words and word bigrams. No weights, no network,
  deterministic. Lexical-ish; good for tests and air-gapped installs.
- SIFEmbedder: loads PPMI-SVD word vectors (the benchmark's encoder) from an .swenc file
  (smartware/encfile.py, data only) and builds SIF sentence embeddings.
"""
from __future__ import annotations

import hashlib

import numpy as np

from . import encfile
from .text import words


class HashingEmbedder:
    def __init__(self, dim: int = 512):
        self.dim = dim
        self.name = f"hashing-{dim}"

    def embed(self, text: str) -> np.ndarray:
        ws = words(text)
        v = np.zeros(self.dim, np.float32)
        for tok in ws + [a + "_" + b for a, b in zip(ws, ws[1:])]:
            h = int(hashlib.blake2b(tok.encode(), digest_size=8).hexdigest(), 16)
            v[h % self.dim] += 1.0 if (h >> 63) & 1 else -1.0
        n = float(np.linalg.norm(v))
        return v / n if n else v

    def embed_many(self, texts):
        return np.stack([self.embed(t) for t in texts]) if texts else np.zeros((0, self.dim), np.float32)


class SIFEmbedder:
    def __init__(self, vocab: dict[str, int], vecs: np.ndarray, pw: np.ndarray, pc: np.ndarray,
                 a: float = 1e-3, *, name: str = "sif", exact: bool = False):
        self.vocab, self.vecs, self.pw, self.pc, self.a = vocab, vecs, pw, pc, a
        self.name, self.exact = name, exact
        self.dim = vecs.shape[1]
        self._cache: dict[str, np.ndarray] = {}

    @classmethod
    def load(cls, path: str, *, exact: bool = False) -> "SIFEmbedder":
        head, vocab, vecs, pw, pc = encfile.read(path)
        return cls(vocab, vecs, pw, pc, head["a"], name=f"{head['name']}@{head['sha256'][:12]}", exact=exact)

    def raw_vector(self, text: str) -> np.ndarray:
        ids = [self.vocab[w] for w in words(text) if w in self.vocab]
        if not ids:
            return np.zeros(self.dim, np.float32)
        ids = np.array(ids)
        wts = self.a / (self.a + self.pw[ids])
        return (self.vecs[ids] * wts[:, None]).sum(0) / len(ids)

    def embed(self, text: str) -> np.ndarray:
        v = self._cache.get(text)
        if v is not None:
            return v
        r = self.raw_vector(text)
        # Round each dot product once for bit-identical parity across BLAS implementations.
        if self.exact:
            r = r - self.pc * float(np.float32(r.astype(np.float64) @ self.pc.astype(np.float64)))
            n = float(np.sqrt(np.float32(r.astype(np.float64) @ r.astype(np.float64))))
        else:
            r = r - self.pc * float(r @ self.pc)
            n = float(np.linalg.norm(r))
        r = r / n if n else r
        if len(self._cache) < 500_000:
            self._cache[text] = r
        return r

    def embed_many(self, texts):
        return np.stack([self.embed(t) for t in texts]) if texts else np.zeros((0, self.dim), np.float32)


def load(spec: str | None):
    if not spec or spec == "hashing":
        return HashingEmbedder()
    if spec.startswith("sif:"):
        return SIFEmbedder.load(spec[4:])
    raise ValueError(f"unknown embedder {spec!r}")
