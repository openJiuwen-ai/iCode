# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

$ErrorActionPreference = 'Stop'
Invoke-RestMethod -UseBasicParsing -Uri 'https://usegitai.com/install.ps1' | Invoke-Expression
