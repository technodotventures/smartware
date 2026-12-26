#!/usr/bin/env bash
# Prepare a checkout for the Loopy evaluators. Run from the repo root.
#   bash .loopy/setup.sh [--encoder-from <other checkout>]
# 1. Benchmark data, pinned by commit and sha256, into vendor/ inside the repo (gitignored). bench/data.py
#    looks there first; the agent's sandbox can only see the workspace, not ../vendor.
# 2. The TypeScript engine (Bun install and build), for the parity check and the repo tests.
# 3. The shared encoder: rebuilt from bench/train_encoder.py (deterministic since the SVD
#    start vector was seeded), or copied from another checkout so base and candidate share it.
# Expects Python 3.12+ with requirements-dev.txt installed, and Bun 1.5+.
# This file is frozen. Only the approvers in loopy.yml can change it.
set -euo pipefail

VENDOR="$(pwd)/vendor"
fetch() {  # repo commit path sha256
  local dst="$VENDOR/${1/\//_}/$3"
  if [ -f "$dst" ] && echo "$4  $dst" | shasum -a 256 -c --status; then return; fi
  mkdir -p "$(dirname "$dst")"
  curl -fsSL "https://raw.githubusercontent.com/$1/$2/$3" -o "$dst"
  echo "$4  $dst" | shasum -a 256 -c --status || { echo "checksum mismatch: $dst" >&2; exit 1; }
}
fetch snap-research/locomo cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc data/locomo10.json \
  79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4
fetch getzep/graphiti 5dce26722ed5f8c22ff49f1802928b8b10ac9a64 tests/evals/data/longmemeval_data/longmemeval_oracle.json \
  821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c

bun install --frozen-lockfile --ignore-scripts >/dev/null
bun run build >/dev/null

mkdir -p results/cache
if [ "${1:-}" = "--encoder-from" ]; then
  cp "$2/results/cache/dense.pkl" "$2/results/cache/sif-ppmi-256.swenc" results/cache/
elif [ ! -f results/cache/dense.pkl ]; then
  python3 -m bench.train_encoder results/cache/dense_rebuilt.pkl >/dev/null
  mv results/cache/dense_rebuilt.pkl results/cache/dense.pkl
  PYTHONPATH=. python3 tools/export_encoder.py results/cache/dense.pkl results/cache/sif-ppmi-256.swenc >/dev/null
fi
echo "setup done"
