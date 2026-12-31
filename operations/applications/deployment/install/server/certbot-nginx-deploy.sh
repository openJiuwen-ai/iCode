#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

nginx -t
systemctl reload nginx
