# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

$ErrorActionPreference = 'Stop'
if (-not $env:GIT_AI_INSTALL_URL) { throw 'GIT_AI_INSTALL_URL is required for the internal Git AI installer' }
Invoke-RestMethod -UseBasicParsing -Uri $env:GIT_AI_INSTALL_URL | Invoke-Expression
