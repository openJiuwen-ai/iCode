// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedIcodeMinVersion = '0.29.2'
export const isVerifiedIcodeVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedIcodeMinVersion)
