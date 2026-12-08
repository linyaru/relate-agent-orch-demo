#!/bin/bash
# Serve the current run on 127.0.0.1:8000. The in-container script watches for code changes.
set -eu
S=$(cd "$(dirname "$0")" && pwd)
RUNS=${TOY_RUNS:?Start with booth/booth.py}
PREFIX=${TOY_PREFIX:?Start with booth/booth.py}
IMG=${TOY_IMAGE:?Start with booth/booth.py}
R=$(cd "$RUNS/current" && pwd -P)
C=$PREFIX-serve
docker run -d --rm --pull never --name "$C" --label "relate.booth.session=$PREFIX" \
  --cpus 1 --memory 512m -p 127.0.0.1:8000:8000 -v "$R/repo":/repo:ro -v "$S/serve_toy_inner.sh":/inner.sh:ro \
  --entrypoint bash "$IMG" /inner.sh >/dev/null
exec docker logs -f "$C"
