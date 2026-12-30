// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parseSemverCore, semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

export const verifiedOpenCodeMinVersion = '2.0.9'
export const isVerifiedOpenCodeVersion = (version: string | undefined): boolean => semverAtLeast(version, verifiedOpenCodeMinVersion)
export const isOpenCodeV1Version = (version: string | undefined): boolean => {
  const actual = parseSemverCore(version)
  return Boolean(actual && actual[0] === 1)
}
