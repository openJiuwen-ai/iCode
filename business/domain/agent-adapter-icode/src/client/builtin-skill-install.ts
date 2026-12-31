// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { archiveSupersededSkills as archiveSupersededSkillsCore, inspectBuiltinSkill, installBuiltinSkill as installBuiltinSkillCore, retireLegacyChrysBuiltinSkills as retireLegacyChrysBuiltinSkillsCore, userSharedAgentsRoot, verifyBuiltinSkillPin, type BuiltinSkillMarker, type InstallBuiltinSkillOptions, type LegacyBuiltinRetirementResult } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export {
  inspectBuiltinSkill,
  userSharedAgentsRoot,
  verifyBuiltinSkillPin,
  type BuiltinSkillMarker,
  type InstallBuiltinSkillOptions,
  type LegacyBuiltinRetirementResult,
}

export function installBuiltinSkill(
  resourceDataDir: string,
  targetAgentsRoot: string,
  source: PreparedBuiltinSkill,
  options?: InstallBuiltinSkillOptions,
) {
  return installBuiltinSkillCore(resourceDataDir, targetAgentsRoot, source, {
    ...options,
    acquireLock: options?.acquireLock ?? acquireFileLock,
  })
}

export function archiveSupersededSkills(
  resourceDataDir: string,
  targetAgentsRoot: string,
  sources: PreparedBuiltinSkill[],
  options?: Pick<InstallBuiltinSkillOptions, 'acquireLock' | 'expectedRoot'>,
) {
  return archiveSupersededSkillsCore(resourceDataDir, targetAgentsRoot, sources, {
    ...options,
    acquireLock: options?.acquireLock ?? acquireFileLock,
  })
}

export function retireLegacyChrysBuiltinSkills(
  chrysConfigRoot: string,
  candidateNames?: readonly string[],
  options?: { acquireLock?: InstallBuiltinSkillOptions['acquireLock']; sharedAgentsRoot?: string },
) {
  return retireLegacyChrysBuiltinSkillsCore(chrysConfigRoot, candidateNames, {
    ...options,
    acquireLock: options?.acquireLock ?? acquireFileLock,
  })
}
