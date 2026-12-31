// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedClaudeCodeMinVersion = '1.0.0'
export const isVerifiedClaudeCodeVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedClaudeCodeMinVersion)
