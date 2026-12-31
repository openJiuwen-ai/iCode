#!/bin/sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu
: "${GIT_AI_INSTALL_URL:?GIT_AI_INSTALL_URL is required for the internal Git AI installer}"
curl -fsSL "$GIT_AI_INSTALL_URL" | bash
