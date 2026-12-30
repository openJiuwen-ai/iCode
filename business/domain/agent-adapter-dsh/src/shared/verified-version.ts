// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedDshMinVersion = '0.2.2'
export const isVerifiedDshVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedDshMinVersion)
