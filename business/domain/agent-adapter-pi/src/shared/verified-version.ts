// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedPiMinVersion = '0.85.1'
export const isVerifiedPiVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedPiMinVersion)
