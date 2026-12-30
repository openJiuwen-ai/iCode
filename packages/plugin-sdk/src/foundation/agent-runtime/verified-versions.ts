// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const unverifiedVersionReadOnlyReason = '版本未验证'

export const parseSemverCore = (version: string | undefined): [number, number, number] | undefined => {
  if (!version) return undefined
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export const semverAtLeast = (version: string | undefined, minimum: string): boolean => {
  const actual = parseSemverCore(version)
  const target = parseSemverCore(minimum)
  if (!actual || !target) return false
  for (let i = 0; i < 3; i++) {
    if (actual[i]! !== target[i]!) return actual[i]! > target[i]!
  }
  return true
}
