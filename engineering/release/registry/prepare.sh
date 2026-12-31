#!/usr/bin/env bash
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -euo pipefail
umask 022
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || { echo "Linux x86_64 preparation host required" >&2; exit 1; }
OUT=${1:?output directory required}
mkdir -p "$OUT"
bundle=verdaccio-6.10.3-node-22.23.5-linux-x64.tar.gz
runtime=node-v22.23.5-linux-x64
[[ ! -e "$OUT/build" && ! -e "$OUT/$bundle" && ! -e "$OUT/SHA256SUMS" ]] || { echo "output already contains a bundle or build directory" >&2; exit 1; }
work=$(mktemp -d "$OUT/.prepare.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
curl -fsSLo "$work/$runtime.tar.xz" "https://nodejs.org/dist/v22.23.5/$runtime.tar.xz"
printf "%s  %s\n" "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8" "$work/$runtime.tar.xz" | sha256sum -c -
mkdir "$work/build"
tar -C "$work/build" -xf "$work/$runtime.tar.xz" "$runtime/bin/node" "$runtime/LICENSE"
cp "$(dirname "$0")/package.json" "$(dirname "$0")/package-lock.json" "$work/build/"
cp -R "$(dirname "$0")/htpasswd" "$work/build/htpasswd"
mkdir "$work/build/matcher"
cp "$(dirname "$0")"/matcher/{package.json,index.cjs} "$work/build/matcher/"
(cd "$work/build" && npm ci --ignore-scripts --no-audit --no-fund)
cp -R "$(dirname "$0")/plugins" "$work/build/plugins"
"$work/build/$runtime/bin/node" "$(dirname "$0")/write-notices.mjs" "$work/build" "$work/build/$runtime" 22.23.5
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' -C "$work/build" -cf - LICENSE NOTICE node_modules matcher htpasswd package.json package-lock.json plugins sbom.cdx.json "$runtime" | gzip -n > "$work/$bundle"
(cd "$work" && sha256sum "$bundle" > SHA256SUMS)
ln "$work/$bundle" "$OUT/$bundle"
ln "$work/SHA256SUMS" "$OUT/SHA256SUMS"
