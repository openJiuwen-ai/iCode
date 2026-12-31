#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu
root=${ICODE_INSTALL_ROOT:-$(cat "$(dirname "$0")/../Resources/install-root")}
export ICODE_INSTALL_ROOT="$root"
ICODE_INSTALLER_SHA256=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer --pin)
export ICODE_INSTALLER_SHA256
selected=$("$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer --path deploy/posix-desktop.sh)
if [ "$0" != "$selected" ]; then exec /bin/sh "$selected" "$@"; fi
mkdir -p "$root/logs/bootstrap"
log="$root/logs/bootstrap/desktop.log"
if [ -f "$log" ] && [ "$(wc -c <"$log")" -gt 262144 ]; then mv -f "$log" "$log.1"; fi
exec "$root/runtime/bin/node" "$root/app/dist/deploy/platform-command.js" "$root" client-installer deploy/client-desktop.js "$root" >>"$log" 2>&1
