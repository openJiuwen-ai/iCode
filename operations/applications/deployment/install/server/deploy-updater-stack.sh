#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

target= package= release= expected= dry_run=false detailed=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) target=${2:?}; shift 2 ;;
    --package) package=${2:?}; shift 2 ;;
    --release) release=${2:?}; shift 2 ;;
    --expected-sha256) expected=${2:?}; shift 2 ;;
    --dry-run) dry_run=true; shift ;;
    --detailed) detailed=true; shift ;;
    *) echo 'unknown updater maintenance argument' >&2; exit 2 ;;
  esac
done
echo "$target" | grep -Eq '^[A-Za-z0-9._@-]+$' || exit 2
echo "$release" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+-test\.[0-9]+$' || exit 2
echo "$expected" | grep -Eq '^[a-f0-9]{64}$' || exit 2
test -f "$package" && test -f "$package.manifest.json" || { echo 'downloaded package and companion manifest required' >&2; exit 1; }
manifest_digest=$(node -e 'const fs=require("fs"),m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(m.componentId!=="server-install"||m.version!==process.argv[2]||m.artifact!=="server-install.zip"||!/^[a-f0-9]{64}$/.test(m.sha256))throw Error("invalid release manifest");process.stdout.write(m.sha256)' "$package.manifest.json" "$release")
test "$manifest_digest" = "$expected" || { echo 'release digest differs from pinned publication result' >&2; exit 1; }
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$package" | awk '{print $1}'); else actual=$(shasum -a 256 "$package" | awk '{print $1}'); fi
test "$actual" = "$expected" || { echo 'server installation package digest mismatch' >&2; exit 1; }
remote=$(ssh "$target" "mktemp -d /tmp/icode-updater-release.XXXXXX")
echo "$remote" | grep -Eq '^/tmp/icode-updater-release\.[A-Za-z0-9]+$' || exit 1
cleanup() { ssh "$target" "rm -rf '$remote'" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
scp "$package" "$package.manifest.json" "$target:$remote/" >/dev/null
ssh "$target" sh -s -- "$remote" "$release" "$expected" "$dry_run" "$detailed" <<'REMOTE'
set -eu
directory=$1 release=$2 expected=$3 dry_run=$4 detailed=$5
package=$(find "$directory" -maxdepth 1 -type f ! -name '*.manifest.json' -print)
test -n "$package" && test "$(printf '%s\n' "$package" | wc -l)" -eq 1 || exit 1
actual=$(sha256sum "$package" | awk '{print $1}')
test "$actual" = "$expected" || { echo 'remote package digest mismatch' >&2; exit 1; }
unzip -Z1 "$package" | while IFS= read -r entry; do case "$entry" in /*|../*|*/../*|*/..|*//*) echo 'unsafe server package entry' >&2; exit 1;; esac; done
unzip -q "$package" -d "$directory/payload"
test -f "$directory/payload/install-updater.js" && test -f "$directory/payload/server-updater.js" && test -f "$directory/payload/server-install.json" || exit 1
updater=$(sha256sum "$directory/payload/server-updater.js" | awk '{print $1}')
set -- --environment test --release "$release" --payload "$directory/payload" --updater-sha256 "$updater"
[ "$dry_run" = false ] || set -- "$@" --dry-run
[ "$detailed" = false ] || set -- "$@" --detailed
/usr/bin/node "$directory/payload/install-updater.js" "$@"
REMOTE
