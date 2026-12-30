// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedAgyMinVersion = '1.5.16'
export const isVerifiedAgyVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedAgyMinVersion)
