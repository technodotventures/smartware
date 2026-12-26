"""Train the shared dense encoder used by every system (PPMI-SVD word vectors + SIF).

Unsupervised and label-free, trained once on the union of benchmark text (all splits, including question strings),
i.e. transductive like fitting IDF on a corpus. No answers or evidence labels are used.

    python -m bench.train_encoder [out.swenc]

If a reference encoder is cached, compare pairwise word similarities without overwriting it.
"""
import hashlib
import os
import sys
from collections import Counter
from pathlib import Path

import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import svds

from smartware import encfile
from smartware.embedders import SIFEmbedder
from smartware.text import words
from .data import all_texts
from .encoders import CACHE_DIR


def train(texts: list[str], dim: int = 256, window: int = 5, min_count: int = 3) -> SIFEmbedder:
    toks = [words(t) for t in texts]
    cnt = Counter(w for ts in toks for w in ts)
    vocab = {w: i for i, (w, c) in enumerate(cnt.most_common()) if c >= min_count}
    V = len(vocab)
    rows, cols, vals = [], [], []
    for ts in toks:
        ids = [vocab.get(w, -1) for w in ts]
        for i, wi in enumerate(ids):
            if wi < 0:
                continue
            for d in range(1, window + 1):
                if i + d >= len(ids):
                    break
                wj = ids[i + d]
                if wj < 0:
                    continue
                wt = 1.0 / d
                rows += [wi, wj]
                cols += [wj, wi]
                vals += [wt, wt]
    C = sp.coo_matrix((np.array(vals, np.float32), (rows, cols)), shape=(V, V)).tocsr()
    C.sum_duplicates()
    total = C.sum()
    rs = np.asarray(C.sum(axis=1)).ravel()
    cs = np.asarray(C.sum(axis=0)).ravel() ** 0.75
    cs = cs / cs.sum()
    C = C.tocoo()
    pmi = np.log((C.data / total) / ((rs[C.row] / total) * cs[C.col]) + 1e-12)
    keep = pmi > 0
    P = sp.csr_matrix((pmi[keep].astype(np.float32), (C.row[keep], C.col[keep])), shape=(V, V))
    U, S, _ = svds(P, k=dim, rng=0)
    W = U * np.sqrt(S)
    W /= np.linalg.norm(W, axis=1, keepdims=True) + 1e-9
    freq = np.array([cnt[w] for w in vocab], dtype=np.float64)
    pw = (freq / freq.sum()).astype(np.float32)
    enc = SIFEmbedder(vocab, W.astype(np.float32), pw, np.zeros(dim, np.float32))
    # common component removal (SIF)
    sample = texts[:: max(1, len(texts) // 20000)]
    M = np.stack([enc.raw_vector(t) for t in sample])
    M = M[np.linalg.norm(M, axis=1) > 0]
    _, _, vt = np.linalg.svd(M, full_matrices=False)
    enc.pc = vt[0].astype(np.float32)
    return enc


def main():
    os.makedirs(CACHE_DIR, exist_ok=True)
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(CACHE_DIR, "rebuilt.swenc")
    cached = os.path.join(CACHE_DIR, "sif-ppmi-256.swenc")
    if os.path.abspath(out) == os.path.abspath(cached):
        sys.exit("refusing to overwrite the cached encoder")
    enc = train(all_texts(), dim=256)
    encfile.write(out, enc.vocab, enc.vecs, enc.pw, enc.pc, enc.a, name=f"sif-ppmi-{enc.dim}")
    print(out, hashlib.sha256(Path(out).read_bytes()).hexdigest())
    if os.path.exists(cached):
        ref = SIFEmbedder.load(cached)
        inv = {i: w for w, i in ref.vocab.items()}
        words = [inv[i] for i in np.argsort(-ref.pw)[:2000]]
        A = np.stack([ref.vecs[ref.vocab[w]] for w in words if w in enc.vocab])
        B = np.stack([enc.vecs[enc.vocab[w]] for w in words if w in enc.vocab])
        iu = np.triu_indices(len(A), 1)
        r = np.corrcoef((A @ A.T)[iu], (B @ B.T)[iu])[0, 1]
        print(f"word-similarity agreement with the cached encoder: r = {r:.4f} over {len(A)} words")


if __name__ == "__main__":
    main()
