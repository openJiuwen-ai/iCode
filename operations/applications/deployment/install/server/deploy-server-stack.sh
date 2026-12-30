#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

target=
ssh_config=
package=
retained_materials=
runtime=
retained_runtime=
environment=
release=
config=
control_host=
business_host=
dry_run=false
skip_pull=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) target=${2:?}; shift 2 ;;
    --ssh-config) ssh_config=${2:?}; shift 2 ;;
    --package) package=${2:?}; shift 2 ;;
    --retain-materials) retained_materials=${2:?}; shift 2 ;;
    --runtime) runtime=${2:?}; shift 2 ;;
    --retain-runtime) retained_runtime=${2:?}; shift 2 ;;
    --environment) environment=${2:?}; shift 2 ;;
    --release) release=${2:?}; shift 2 ;;
    --config) config=${2:?}; shift 2 ;;
    --control-host) control_host=${2:?}; shift 2 ;;
    --business-host) business_host=${2:?}; shift 2 ;;
    --dry-run) dry_run=true; shift ;;
    --skip-pull) skip_pull=true; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
test -n "$target" && { [ -n "$package" ] || [ -n "$retained_materials" ]; } && { [ "$environment" = prod ] || [ "$environment" = test ] || [ "$environment" = main ]; } && echo "$release" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$' || {
  echo 'usage: deploy-server-stack.sh --target SSH_TARGET [--ssh-config FILE] (--package FILE | --retain-materials MANIFEST) --environment prod|test|main --release VERSION [--runtime ARCHIVE | --retain-runtime MANIFEST] [--config FILE] [--dry-run] [--skip-pull]' >&2
  exit 2
}
echo "$target" | grep -Eq '^[A-Za-z0-9._@-]+$' || { echo 'invalid SSH target' >&2; exit 2; }
if [ -n "$ssh_config" ]; then
  test -f "$ssh_config" || { echo "missing ssh config: $ssh_config" >&2; exit 1; }
fi
run_ssh() {
  if [ -n "$ssh_config" ]; then
    ssh -F "$ssh_config" "$@"
  else
    ssh "$@"
  fi
}
run_scp() {
  if [ -n "$ssh_config" ]; then
    scp -F "$ssh_config" "$@"
  else
    scp "$@"
  fi
}

root="/opt/icode-teams/$environment"
remote_config="$root/stack.env"
uploaded=
local_release=$(mktemp -d "/tmp/icode-server-release.$release.XXXXXX")
remote_release=
cleanup() {
  rm -rf "$local_release"
  [ -z "$remote_release" ] || run_ssh "$target" "rm -rf '$remote_release'" >/dev/null 2>&1 || true
  [ -z "$uploaded" ] || run_ssh "$target" "rm -f '$uploaded'" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

manifest="$local_release/manifest.json"
[ -z "$package" ] || [ -z "$retained_materials" ] || { echo 'materials replacement and retention are mutually exclusive' >&2; exit 2; }
if [ -n "$retained_materials" ]; then
  cp "$retained_materials" "$manifest"
else
  test -f "$package" && test -f "$package.manifest.json" || { echo "downloaded package and companion manifest required" >&2; exit 1; }
  cp "$package.manifest.json" "$manifest"
fi
package_mode=installation
[ -z "$runtime" ] || [ -z "$retained_runtime" ] || { echo "runtime replacement and retention are mutually exclusive" >&2; exit 2; }
if [ -n "$runtime" ] || [ -n "$retained_runtime" ]; then package_mode=materials; fi
[ -z "$retained_materials" ] || package_mode=retained-materials
runtime_mode=archive
[ -z "$retained_runtime" ] || runtime_mode=retain
metadata=$(node -e '
const fs=require("fs"); const [file,version,mode]=process.argv.slice(1); const x=JSON.parse(fs.readFileSync(file,"utf8"));
if(x.componentId!==(mode!=="installation"?"server-deployment":"server-install")||mode==="installation"&&x.version!==version||x.hostApi!==(mode!=="installation"?"server-deployment-v1":"server-install-v1")||x.artifact!==(mode!=="installation"?"server-deployment.zip":"server-install.zip")||!/^[a-f0-9]{64}$/.test(x.sha256)) throw new Error("invalid server release manifest");
process.stdout.write(x.sha256+"\n")' "$manifest" "$release" "$package_mode")
digest=$(printf '%s\n' "$metadata" | sed -n '1p')
blob="$local_release/package.zip"
if [ -z "$retained_materials" ]; then
cp "$package" "$blob"
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$blob" | awk '{print $1}'); else actual=$(shasum -a 256 "$blob" | awk '{print $1}'); fi
[ "$actual" = "$digest" ] || { echo 'server release artifact sha256 mismatch' >&2; exit 1; }
fi

if [ -n "$config" ]; then
  test -f "$config" || { echo "missing config: $config" >&2; exit 1; }
  uploaded="/tmp/icode-teams-$environment-stack-$$.env"
  run_scp "$config" "$target:$uploaded" >/dev/null
  run_ssh "$target" "chmod 600 '$uploaded'"
  remote_config=$uploaded
fi
remote_release=$(run_ssh "$target" "mktemp -d '/tmp/icode-server-release.$release.XXXXXX'")
echo "$remote_release" | grep -Eq "^/tmp/icode-server-release\.$release\.[A-Za-z0-9]+$" || { echo 'invalid remote staging directory' >&2; exit 1; }
run_scp "$manifest" "$target:$remote_release/" >/dev/null
[ -n "$retained_materials" ] || run_scp "$blob" "$target:$remote_release/" >/dev/null
if [ -n "$runtime" ]; then
  test -f "$runtime" && test -f "$runtime.manifest.json" || { echo 'runtime archive and manifest required' >&2; exit 1; }
  run_scp "$runtime" "$target:$remote_release/runtime.zip" >/dev/null
  run_scp "$runtime.manifest.json" "$target:$remote_release/runtime.manifest.json" >/dev/null
elif [ -n "$retained_runtime" ]; then
  test -f "$retained_runtime" || { echo "retained runtime manifest required" >&2; exit 1; }
  run_scp "$retained_runtime" "$target:$remote_release/runtime.manifest.json" >/dev/null
fi
for role in control business; do
  case "$role" in control) host_file=$control_host ;; business) host_file=$business_host ;; esac
  [ -n "$host_file" ] || continue
  [ "$package_mode" != installation ] || { echo 'Host staging requires a catalog deployment' >&2; exit 2; }
  test -f "$host_file" && test -f "$host_file.manifest.json" || { echo 'Host artifact and manifest required' >&2; exit 1; }
  run_scp "$host_file" "$target:$remote_release/$role-host.json" >/dev/null
  run_scp "$host_file.manifest.json" "$target:$remote_release/$role-host.manifest.json" >/dev/null
done

run_ssh "$target" sh -s -- "$environment" "$release" "$remote_config" "$remote_release" "$dry_run" "$skip_pull" "$package_mode" "$runtime_mode" <<'REMOTE'
set -eu
[ "$#" -eq 8 ] || { echo 'server deployment requires eight remote arguments' >&2; exit 2; }
environment=$1
release=$2
config=$3
release_source=$4
dry_run=$5
skip_pull=$6
package_mode=$7
runtime_mode=$8
case "$runtime_mode" in archive|retain) ;; *) echo "invalid runtime mode" >&2; exit 2;; esac
case "$package_mode" in
  installation|materials|retained-materials) ;;
  *) echo 'invalid server deployment package mode' >&2; exit 2 ;;
esac
manifest="$release_source/manifest.json"
test -r "$manifest" || { echo "server release manifest not found: $release" >&2; exit 1; }
metadata=$(node -e '
const fs=require("fs"); const [file,version,mode]=process.argv.slice(1); const x=JSON.parse(fs.readFileSync(file,"utf8"));
if(x.componentId!==(mode!=="installation"?"server-deployment":"server-install")||mode==="installation"&&x.version!==version||x.hostApi!==(mode!=="installation"?"server-deployment-v1":"server-install-v1")||x.artifact!==(mode!=="installation"?"server-deployment.zip":"server-install.zip")||!/^[a-f0-9]{64}$/.test(x.sha256)) throw new Error("invalid server release manifest");
process.stdout.write(x.sha256+"\n"+x.artifact+"\n")' "$manifest" "$release" "$package_mode")
digest=$(printf '%s\n' "$metadata" | sed -n '1p')
blob="$release_source/package.zip"
if [ "$package_mode" = retained-materials ]; then
  cp "/opt/icode-teams/$environment/materials/$digest.zip" "$blob"
fi
test -f "$blob" || { echo "server release artifact not found: $digest" >&2; exit 1; }
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$blob" | awk '{print $1}'); else actual=$(shasum -a 256 "$blob" | awk '{print $1}'); fi
[ "$actual" = "$digest" ] || { echo 'server release artifact sha256 mismatch' >&2; exit 1; }
command -v docker >/dev/null && docker compose version >/dev/null && command -v unzip >/dev/null && command -v node >/dev/null || { echo 'docker compose, unzip and node are required' >&2; exit 1; }
tmp=$(mktemp -d "/tmp/icode-server-install.$release.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM
unzip -Z1 "$blob" | while IFS= read -r entry; do case "$entry" in /*|../*|*/../*|*/..) echo "unsafe server release entry: $entry" >&2; exit 1;; esac; done
unzip -q "$blob" -d "$tmp"
set -- --environment "$environment" --release "$release" --payload "$tmp" --config "$config" --archive "$blob"
[ "$dry_run" = false ] || set -- "$@" --dry-run
[ "$skip_pull" = false ] || set -- "$@" --skip-pull
if [ "$package_mode" != installation ]; then
  set -- "$@" --materials-manifest "$manifest" --runtime-manifest "$release_source/runtime.manifest.json"
  if [ "$runtime_mode" = retain ]; then set -- "$@" --retain-runtime; else set -- "$@" --runtime-archive "$release_source/runtime.zip"; fi
fi
if [ -f "$release_source/control-host.json" ] || [ -f "$release_source/business-host.json" ]; then
  capabilities=$(node "$tmp/install-server.js" --capabilities) || { echo 'Selected server-deployment must support server Host installation; select updated deployment materials' >&2; exit 1; }
  node -e 'if(JSON.parse(process.argv[1]).serverHostInstallation!==1)throw Error("selected installer cannot install server Hosts")' "$capabilities"
  for role in control business; do
    if [ -f "$release_source/$role-host.json" ]; then set -- "$@" "--$role-host-artifact" "$release_source/$role-host.json" "--$role-host-manifest" "$release_source/$role-host.manifest.json"; fi
  done
fi
node --use-openssl-ca "$tmp/install-server.js" "$@"
REMOTE

if [ "$dry_run" = true ]; then
  echo "iCode Teams $environment server release $release validated for $target"
else
  echo "iCode Teams $environment server release $release installed on $target"
fi
