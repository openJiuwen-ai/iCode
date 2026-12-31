// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const MINIMUM_WORK_ICODE_VERSION = '0.29.2'
export const MINIMUM_BUILTIN_PROFILE_SOURCE_ICODE_VERSION = '0.31.0'
export const MINIMUM_WORKDIR_SETTINGS_ICODE_VERSION = '0.37.0'
export const MINIMUM_TWO_LEVEL_SKILL_ICODE_VERSION = '0.38.0'

const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseStrictSemver(version: string | undefined): { core: [number, number, number]; prerelease?: string } | undefined {
  if (typeof version !== 'string') return undefined
  const match = STRICT_SEMVER.exec(version)
  if (!match) return undefined
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] }
}

function icodeVersionAtLeast(version: string | undefined, minimum: [number, number, number]): version is string {
  const parsed = parseStrictSemver(version)
  if (!parsed) return false
  for (let i = 0; i < 3; i++) {
    if (parsed.core[i]! !== minimum[i]!) return parsed.core[i]! > minimum[i]!
  }
  return parsed.prerelease === undefined
}

export function supportsVerifiedWorkVersion(version: string | undefined): version is string {
  return icodeVersionAtLeast(version, [0, 29, 2])
}

export function supportsBuiltinProfileSource(version: string | undefined): version is string {
  return icodeVersionAtLeast(version, [0, 31, 0])
}

export function usesWorkdirSettingsApi(version: string | undefined): boolean {
  const parsed = parseStrictSemver(version)
  if (!parsed) return false
  if (parsed.core[0] !== 0) return parsed.core[0] > 0
  return parsed.core[1] >= 37
}

export function usesProtectedBuiltinPrompts(version: string | undefined): boolean {
  return usesWorkdirSettingsApi(version)
}

export function supportsNativeConfigurationParser(version: string | undefined): boolean {
  return usesWorkdirSettingsApi(version)
}

export function supportsTwoLevelSkillDiscovery(version: string | undefined): boolean {
  const parsed = parseStrictSemver(version)
  if (!parsed) return false
  if (parsed.core[0] !== 0) return parsed.core[0] > 0
  return parsed.core[1] >= 38
}

export function isLegacyPreProjectTrustSwitchVersion(version: string | undefined): boolean {
  const parsed = parseStrictSemver(version)
  if (!parsed) return false
  if (parsed.core[0] !== 0) return false
  return parsed.core[1] < 29
}
