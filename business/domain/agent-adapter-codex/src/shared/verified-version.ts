// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedCodexMinVersion = '0.155.1'
export const isVerifiedCodexVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedCodexMinVersion)
