#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

version=${1:?usage: publish-bootstrap.sh VERSION}
node_version=${ICODE_NODE_VERSION:-22.22.3}
release_root=${ICODE_RELEASE_DIR:-.demo-data/releases}
cache=${ICODE_BOOTSTRAP_CACHE:-.demo-data/bootstrap-cache}
case "$version" in *[!0-9A-Za-z.-]*|'') echo 'invalid version' >&2; exit 2;; esac

mkdir -p "$cache" "$release_root/bootstrap"
cache=$(cd "$cache" && pwd -P)
release_root=$(cd "$release_root" && pwd -P)
target="$release_root/bootstrap/$version"
directory="$release_root/bootstrap/.upload-$version-$$"
rm -rf "$directory"
mkdir "$directory"
trap 'rm -rf "$directory"' EXIT INT TERM
rm -rf "$cache/app" "$cache/app.zip"
node --import tsx engineering/release/assemble-bootstrap-cli.ts dist "$cache/app" "$version" "$cache/app.zip" "$cache/app.tar.gz"
curl -fsSL "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" -o "$cache/node-SHASUMS256.txt"

download() {
  url=$1; file=$2; sums=$3
  expected=$(awk -v name="$file" '$2 == name || $2 == "*" name { print $1 }' "$sums")
  if [ -f "$cache/$file" ] && [ "$(shasum -a 256 "$cache/$file" | awk '{print $1}')" = "$expected" ]; then return; fi
  curl -fL --retry 3 -C - "$url/$file" -o "$cache/$file"
}
verify() {
  file=$1; sums=$2
  expected=$(awk -v name="$file" '$2 == name || $2 == "*" name { print $1 }' "$sums")
  actual=$(shasum -a 256 "$cache/$file" | awk '{print $1}')
  [ -n "$expected" ] && [ "$actual" = "$expected" ] || { echo "checksum failed: $file" >&2; exit 1; }
}

node_url="https://nodejs.org/dist/v$node_version"
set -- "node-v$node_version-darwin-arm64.tar.gz" "node-v$node_version-darwin-x64.tar.gz" \
  "node-v$node_version-linux-x64.tar.gz" "node-v$node_version-linux-arm64.tar.gz" "node-v$node_version-win-x64.zip"
for file do download "$node_url" "$file" "$cache/node-SHASUMS256.txt" & done
wait
for file do verify "$file" "$cache/node-SHASUMS256.txt"; done

stage() {
  platform=$1; runtime=$2; runtime_name=$3
  platform_directory="$directory/$platform"
  mkdir -p "$platform_directory"
  cp "$cache/app.zip" "$platform_directory/app.zip"
  cp "$cache/$runtime" "$platform_directory/$runtime_name"
  (cd "$platform_directory" && shasum -a 256 app.zip "$runtime_name" > SHA256SUMS.txt)
}

stage_headless() {
  platform=$1; runtime=$2
  platform_directory="$directory/$platform"
  mkdir -p "$platform_directory"
  cp "$cache/app.tar.gz" "$platform_directory/app.tar.gz"
  cp "$cache/$runtime" "$platform_directory/runtime.tar.gz"
  (cd "$platform_directory" && shasum -a 256 app.tar.gz runtime.tar.gz > SHA256SUMS.txt)
}

stage darwin-arm64 "node-v$node_version-darwin-arm64.tar.gz" runtime.tar.gz
stage darwin-x64 "node-v$node_version-darwin-x64.tar.gz" runtime.tar.gz
stage_headless linux-x64 "node-v$node_version-linux-x64.tar.gz"
stage_headless linux-arm64 "node-v$node_version-linux-arm64.tar.gz"
stage win32-x64 "node-v$node_version-win-x64.zip" runtime.zip
ICODE_NODE_VERSION="$node_version" node --import tsx engineering/release/bootstrap-manifest.ts "$version" "$directory" dist/platform/bom.json
if [ -d "$target" ]; then
  diff -qr "$directory" "$target" >/dev/null || { echo "bootstrap release is immutable: $version" >&2; exit 1; }
else
  mv "$directory" "$target"
fi
printf '{"ok":true,"version":"%s","releaseDir":"%s/bootstrap/%s"}\n' "$version" "$release_root" "$version"
