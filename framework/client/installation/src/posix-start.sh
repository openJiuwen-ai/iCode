#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

component=${1:?component is required}
root=${ICODE_INSTALL_ROOT:-$HOME/.icode-teams}
if [ ! -f "$root/state/client-management.json" ] && [ -f "$root/installation/owner.json" ]; then
  "$root/runtime/bin/node" "$root/app/dist/deploy/client-update.js" bootstrap "$root"
fi
ICODE_INSTALLER_SHA256=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer --pin)
export ICODE_INSTALLER_SHA256
selected=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer --path deploy/posix-start.sh)
if [ "$0" != "$selected" ]; then exec /bin/sh "$selected" "$@"; fi
while IFS= read -r assignment || [ -n "$assignment" ]; do
  [ -n "$assignment" ] || continue
  name=${assignment%%=*}
  case "$name" in ''|[0-9]*|*[!A-Za-z0-9_]*) echo 'invalid client environment key' >&2; exit 2 ;; esac
  [ "$name" != "$assignment" ] || { echo 'invalid client environment entry' >&2; exit 2; }
  export "$assignment"
done < "$root/state/client.env"

case "$component" in
  client-daemon) entry=daemon/index.js ;;
  client-web-gateway) entry=ui/server.js ;;
  *) echo "unsupported component: $component" >&2; exit 2 ;;
esac

if [ -n "${ICODE_BOOTSTRAP_LOG:-}" ]; then
  mkdir -p "$(dirname "$ICODE_BOOTSTRAP_LOG")"
  if [ -f "$ICODE_BOOTSTRAP_LOG" ] && [ "$(wc -c <"$ICODE_BOOTSTRAP_LOG")" -gt 262144 ]; then mv -f "$ICODE_BOOTSTRAP_LOG" "$ICODE_BOOTSTRAP_LOG.1"; fi
  exec "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/component-runner.js "$component" "$root/app/dist/$entry" >>"$ICODE_BOOTSTRAP_LOG" 2>&1
fi
exec "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/component-runner.js "$component" "$root/app/dist/$entry"
