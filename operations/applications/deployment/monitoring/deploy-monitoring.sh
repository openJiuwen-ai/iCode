#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node --import tsx "$root/src/deploy.ts" "$@"
