#!/usr/bin/env bash
# Build web/fastsim.wasm from web/wasm/fastsim.c: clang's wasm32 target and
# wasm-ld, freestanding (no libc, no allocator). The .wasm is committed, so
# the site and its Pages build need no compiler; tests/wasmsim.test.mjs
# checks the committed binary is what this script makes of the source.
#
#   bash tools/build_wasm.sh [OUT]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/web/fastsim.wasm}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
clang --target=wasm32 -O3 -nostdlib -ffreestanding -fno-builtin-memcpy -Wall -Werror \
  -mbulk-memory -mnontrapping-fptoint \
  -c "$ROOT/web/wasm/fastsim.c" -o "$TMP/fastsim.o"
wasm-ld --no-entry --import-memory --initial-memory=131072 -z stack-size=16384 \
  --export=init --export=step --export=run --export=wheel_clear --export=__heap_base \
  --strip-all -o "$OUT" "$TMP/fastsim.o"
