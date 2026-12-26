"""The .swenc encoder file: a data-only format for word-vector encoders (no pickle, nothing executable).

Layout (all little-endian):
    8 bytes   magic  b"SWENC01\\n"
    4 bytes   uint32 header length H
    H bytes   UTF-8 JSON header: {"type": "sif", "dim": D, "vocab_size": V, "a": float, "name": str,
                                  "vocab": [V words, index order], "sha256": hex of the payload below}
    V*D*4     float32 word vectors, row-major
    V*4       float32 word probabilities p(w)
    D*4       float32 common component (SIF first principal component)

The Python oracle and the TypeScript engine read the same file, so both see bit-identical vectors.
"""
from __future__ import annotations

import hashlib
import json
import math
import struct

import numpy as np

MAGIC = b"SWENC01\n"


def _validate(head: dict) -> None:
    if not isinstance(head, dict) or head.get("type") != "sif":
        raise ValueError("expected a SIF encoder")
    v, d, a, words = (head.get(k) for k in ("vocab_size", "dim", "a", "vocab"))
    if (type(v) is not int or v <= 0 or type(d) is not int or d <= 0
            or not isinstance(words, list) or len(words) != v or any(not isinstance(w, str) for w in words)
            or len(set(words)) != v or not isinstance(head.get("name"), str)
            or type(a) not in (float, int) or not math.isfinite(a) or a <= 0):
        raise ValueError("invalid SIF header")


def write(path: str, vocab: dict[str, int], vecs: np.ndarray, pw: np.ndarray, pc: np.ndarray, a: float,
          name: str = "sif") -> str:
    words = [None] * len(vocab)
    for w, i in vocab.items():
        if type(i) is not int or not 0 <= i < len(words):
            raise ValueError("invalid vocabulary index")
        words[i] = w
    if any(w is None for w in words):
        raise ValueError("vocab indices must be 0..V-1 without gaps")
    V, D = vecs.shape
    if pw.shape != (V,) or pc.shape != (D,):
        raise ValueError("inconsistent SIF dimensions")
    header = {"type": "sif", "dim": D, "vocab_size": V, "a": float(a), "name": name, "vocab": words}
    _validate(header)
    payload = (np.ascontiguousarray(vecs, dtype="<f4").tobytes() + np.ascontiguousarray(pw, dtype="<f4").tobytes()
               + np.ascontiguousarray(pc, dtype="<f4").tobytes())
    sha = hashlib.sha256(payload).hexdigest()
    head = json.dumps({**header, "sha256": sha}, ensure_ascii=False).encode()
    with open(path, "wb") as f:
        f.write(MAGIC + struct.pack("<I", len(head)) + head + payload)
    return sha


def read(path: str) -> tuple[dict, dict[str, int], np.ndarray, np.ndarray, np.ndarray]:
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 12 or data[:8] != MAGIC:
        raise ValueError(f"{path}: not an .swenc file")
    (h,) = struct.unpack("<I", data[8:12])
    head = json.loads(data[12:12 + h].decode())
    _validate(head)
    V, D = head["vocab_size"], head["dim"]
    body = data[12 + h:]
    if len(body) != (V * D + V + D) * 4:
        raise ValueError(f"{path}: payload size mismatch")
    if hashlib.sha256(body).hexdigest() != head.get("sha256"):
        raise ValueError(f"{path}: checksum mismatch")
    arr = np.frombuffer(body, dtype="<f4")
    vecs = arr[: V * D].reshape(V, D)
    pw = arr[V * D: V * D + V]
    pc = arr[V * D + V:]
    vocab = {w: i for i, w in enumerate(head["vocab"])}
    return head, vocab, vecs, pw, pc
