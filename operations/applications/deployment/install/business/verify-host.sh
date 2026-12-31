#!/bin/sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

for tool in node docker nginx openssl unzip systemctl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "business host prerequisite missing: $tool" >&2; exit 1; }
done
node -e 'if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch) || Number(process.versions.node.split(".")[0]) < 22) throw new Error("business deployment requires Linux x64/arm64 and Node >=22")'
docker info >/dev/null
docker compose version >/dev/null
nginx -t
openssl version >/dev/null
unzip -v >/dev/null
systemctl show-environment >/dev/null
