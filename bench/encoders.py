"""Shared encoders for the benchmark.

BM25: classic Okapi BM25 (k1=1.2, b=0.75) over stemmed, stopword-free terms.
Dense: a fixed general-purpose embedder trained once, offline, on the union of
benchmark text (PPMI co-occurrence -> truncated SVD word vectors -> SIF sentence
embedding with first principal component removed; Arora et al. 2017). Every system uses the same encoder.
"""
from __future__ import annotations

import os

import numpy as np

from smartware.embedders import SIFEmbedder
from smartware.index import BM25

CACHE_DIR = os.path.join(os.path.dirname(__file__), "..", "results", "cache")


class Encoders:
    """Bundle handed to every system."""

    def __init__(self, dense: SIFEmbedder):
        self.dense = dense

    @classmethod
    def load(cls) -> Encoders:
        return cls(SIFEmbedder.load(os.path.join(CACHE_DIR, "sif-ppmi-256.swenc")))

    def bm25(self, docs: list[str], **kw) -> BM25:
        return BM25(docs, precompute=True, **kw)

    def embed(self, text: str) -> np.ndarray:
        return self.dense.embed(text)

    def embed_many(self, texts: list[str]) -> np.ndarray:
        return self.dense.embed_many(texts)
