#!/usr/bin/env bash
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -euo pipefail
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || { echo "Linux x86_64 preparation host required" >&2; exit 1; }
OUT=${1:?output directory required}
mkdir -p "$OUT"
[[ ! -e "$OUT/build" && ! -e "$OUT/verdaccio-6.10.3-node-22.23.5-linux-x64.tar.gz" ]] || { echo "output already contains a bundle or build directory" >&2; exit 1; }
mkdir "$OUT/build"
cp "$(dirname "$0")/package.json" "$(dirname "$0")/package-lock.json" "$OUT/build/"
(cd "$OUT/build" && npm ci --ignore-scripts --no-audit --no-fund)
cp -R "$(dirname "$0")/plugins" "$OUT/build/plugins"
curl -fsSLo "$OUT/build/node-v22.23.5-linux-x64.tar.xz" https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz
printf "%s  %s\n" "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8" "$OUT/build/node-v22.23.5-linux-x64.tar.xz" | sha256sum -c -
tar -C "$OUT/build" -xf "$OUT/build/node-v22.23.5-linux-x64.tar.xz"
"$OUT/build/node-v22.23.5-linux-x64/bin/node" "$(dirname "$0")/write-notices.mjs" "$OUT/build" "$OUT/build/node-v22.23.5-linux-x64"
tar -C "$OUT/build" -czf "$OUT/verdaccio-6.10.3-node-22.23.5-linux-x64.tar.gz" LICENSE NOTICE node_modules package.json package-lock.json plugins node-v22.23.5-linux-x64
(cd "$OUT" && sha256sum verdaccio-6.10.3-node-22.23.5-linux-x64.tar.gz > SHA256SUMS)
