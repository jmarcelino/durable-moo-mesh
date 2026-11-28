#!/bin/sh
set -eu

root_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root_dir/nuts-wasm"

if command -v emcc >/dev/null 2>&1; then
  EM_CACHE="${EM_CACHE:-/private/tmp/emcache}" make wasm
else
  image="emscripten/emsdk:4.0.15"
  docker run --rm \
    --platform linux/amd64 \
    --volume "$root_dir:/workspace" \
    --workdir /workspace/nuts-wasm \
    "$image" \
    make wasm
fi

ls -lh "$root_dir/nuts-wasm/dist/nuts.wasm"
