// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'

export type DeploymentEnvironment = 'prod' | 'test'

export function checkedDeploymentEnvironment(value: string): DeploymentEnvironment {
  if (value !== 'prod' && value !== 'test') throw new Error('deployment environment must be prod or test')
  return value
}

export function releaseAllowed(_environment: DeploymentEnvironment, version: string): boolean {
  return isReleaseVersion(version)
}

export type { InstancePurpose } from '../../../../engineering/release/contracts/version-comparison.js'
import type { InstancePurpose } from '../../../../engineering/release/contracts/version-comparison.js'
export interface DeploymentPolicy { purpose: InstancePurpose; candidateFile?: string; productionArchive?: string; mainValidationNodeIds?: string[]; mainSideValidationNodeIds?: string[] }
export function checkedDeploymentPolicy(environment: DeploymentEnvironment, policy?: DeploymentPolicy): DeploymentPolicy {
  const selected: DeploymentPolicy = policy === undefined ? { purpose: environment === 'prod' ? 'prod' : 'dev' } : policy
  if (!selected || Object.keys(selected).some(key => !['purpose', 'candidateFile', 'productionArchive', 'mainValidationNodeIds', 'mainSideValidationNodeIds'].includes(key))
    || !['dev', 'main', 'prod'].includes(selected.purpose)
    || selected.mainValidationNodeIds !== undefined && (selected.purpose !== 'main' || !Array.isArray(selected.mainValidationNodeIds) || !selected.mainValidationNodeIds.length || selected.mainValidationNodeIds.length > 16 || new Set(selected.mainValidationNodeIds).size !== selected.mainValidationNodeIds.length || selected.mainValidationNodeIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)))
    || selected.mainSideValidationNodeIds !== undefined && (selected.purpose !== 'main' || !Array.isArray(selected.mainSideValidationNodeIds) || !selected.mainSideValidationNodeIds.length || selected.mainSideValidationNodeIds.length > 16
      || new Set(selected.mainSideValidationNodeIds).size !== selected.mainSideValidationNodeIds.length
      || selected.mainSideValidationNodeIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || selected.mainValidationNodeIds?.includes(id)))
    || (selected.purpose === 'prod') !== (environment === 'prod')
    || (selected.purpose === 'prod' && !selected.productionArchive || selected.candidateFile !== undefined) && (typeof selected.candidateFile !== 'string' || !selected.candidateFile.startsWith('/') || selected.candidateFile.split('/').includes('..'))
    || selected.productionArchive !== undefined && (selected.purpose !== 'prod' || selected.candidateFile !== undefined || typeof selected.productionArchive !== 'string'
      || !/^https:\/\/[^\s?#@]+\/[a-f0-9]{64}\/confirmation\.json$/.test(selected.productionArchive))
    || selected.purpose === 'dev' && selected.candidateFile !== undefined) throw new Error('invalid instance purpose or candidate policy')
  return selected
}

export type ServerInstallationProfile = 'prod' | 'test' | 'main'
export function serverInstallationProfile(environment: DeploymentEnvironment, purpose?: InstancePurpose): ServerInstallationProfile {
  checkedDeploymentEnvironment(environment)
  const selected = purpose ?? (environment === 'prod' ? 'prod' : 'dev')
  if (!['dev', 'main', 'prod'].includes(selected) || (selected === 'prod') !== (environment === 'prod')) throw new Error('installation purpose conflicts with deployment environment')
  return selected === 'main' ? 'main' : environment
}

export function checkedServerInstallationProfile(value: string): ServerInstallationProfile {
  if (!['prod', 'test', 'main'].includes(value)) throw new Error('server installation profile must be prod, test or main')
  return value as ServerInstallationProfile
}
