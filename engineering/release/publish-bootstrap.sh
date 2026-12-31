#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

version=${1:?usage: publish-bootstrap.sh VERSION}
node_version=${ICODE_NODE_VERSION:-22.22.3}
release_root=${ICODE_RELEASE_DIR:-.demo-data/releases}
cache=${ICODE_BOOTSTRAP_CACHE:-.demo-data/bootstrap-cache}
case "$version" in *[!0-9A-Za-z.-]*|''|.|..) echo 'invalid version' >&2; exit 2;; esac
[ "$node_version" = 22.22.3 ] || { echo 'unverified bootstrap Node version' >&2; exit 2; }

mkdir -p "$cache" "$release_root/bootstrap"
cache=$(cd "$cache" && pwd -P)
release_root=$(cd "$release_root" && pwd -P)
target="$release_root/bootstrap/$version"
directory=$(mktemp -d "$release_root/bootstrap/.upload-$version.XXXXXXXX")
work=$(mktemp -d "$cache/.assemble.XXXXXXXX")
trap 'rm -rf "$directory" "$work"' EXIT
trap 'exit 1' INT TERM
node --import tsx engineering/release/assemble-bootstrap-cli.ts dist "$work/app" "$version" "$work/app.zip" "$work/app.tar.gz"
node_url="https://nodejs.org/dist/v$node_version"
sums="$work/SHASUMS256.txt"
curl -fsSL "$node_url/SHASUMS256.txt" -o "$sums"
[ "$(shasum -a 256 "$sums" | awk '{print $1}')" = b99296390cb403042da79c14d81e681076a9ac03af062d13f840dadc4ec751b3 ] || { echo 'unexpected Node checksum manifest' >&2; exit 1; }

download() {
  file=$1
  expected=$(awk -v name="$file" '$2 == name || $2 == "*" name { print $1 }' "$sums")
  if [ -f "$cache/$file" ]; then
    cp "$cache/$file" "$work/$file"
  else
    curl -fL --retry 3 "$node_url/$file" -o "$work/$file"
  fi
  actual=$(shasum -a 256 "$work/$file" | awk '{print $1}')
  [ -n "$expected" ] && [ "$actual" = "$expected" ] || { echo "checksum failed: $file" >&2; exit 1; }
  if [ ! -f "$cache/$file" ]; then ln "$work/$file" "$cache/$file"; fi
}

set -- "node-v$node_version-darwin-arm64.tar.gz" "node-v$node_version-darwin-x64.tar.gz" \
  "node-v$node_version-linux-x64.tar.gz" "node-v$node_version-linux-arm64.tar.gz" "node-v$node_version-win-x64.zip"
pids=
for file do download "$file" & pids="$pids $!"; done
failed=0
for pid in $pids; do wait "$pid" || failed=1; done
[ "$failed" = 0 ] || exit 1

for platform in darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64; do
  dest="$directory/$platform"
  mkdir "$dest"
  case "$platform" in linux-*) app=app.tar.gz;; *) app=app.zip;; esac
  cp "$work/$app" "$dest/$app"
  if [ "$platform" = win32-x64 ]; then
    root="node-v$node_version-win-x64"
    unzip -q "$work/$root.zip" "$root/node.exe" "$root/LICENSE" -d "$dest"
  else
    root="node-v$node_version-$platform"
    tar -xzf "$work/$root.tar.gz" -C "$dest" "$root/bin/node" "$root/LICENSE"
  fi
done
ICODE_NODE_VERSION="$node_version" node --import tsx engineering/release/bootstrap-manifest.ts "$version" "$directory" dist/platform/bom.json
node --import tsx engineering/release/build/check-runtime.ts "$directory"/*/runtime.*
if [ -d "$target" ]; then
  diff -qr "$directory" "$target" >/dev/null || { echo "bootstrap release is immutable: $version" >&2; exit 1; }
else
  chmod 755 "$directory"
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$directory" "$target"
fi
printf '{"ok":true,"version":"%s","releaseDir":"%s/bootstrap/%s"}\n' "$version" "$release_root" "$version"
