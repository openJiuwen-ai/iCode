// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureBundleManifest, RemoteDelegationChannel } from '../../../framework/shared/plugin-contracts/declarations.js'

export const clientHostContractComponentIds = ['client-core', 'client-web-gateway'] as const
export type ClientHostContractComponentId = (typeof clientHostContractComponentIds)[number]

export const CLIENT_HOST_CONTRACT_VERSION = 1 as const
export type ClientHostContractVersion = typeof CLIENT_HOST_CONTRACT_VERSION

export const WINDOWS_ENV_HELPER_PROTOCOL = 1 as const
export type WindowsEnvHelperProtocol = typeof WINDOWS_ENV_HELPER_PROTOCOL
export const windowsEnvHelperConsumerPlatformIds = ['client-core', 'client-daemon'] as const
export const WINDOWS_ENV_HELPER_BUNDLE_MARKER = 'Cannot read Windows persisted environment via native helper'

export const PLUGIN_HOST_CONTRACT_VALUES = [
  'host-identity',
  'remote-delegation:account',
  'remote-delegation:auth',
] as const
export type PluginHostContract = (typeof PLUGIN_HOST_CONTRACT_VALUES)[number]

const ALLOWED_PLUGIN_HOST_CONTRACTS = new Set<string>(PLUGIN_HOST_CONTRACT_VALUES)
const REQUIRED_CAPABILITY_CONTRACTS: ReadonlyArray<{
  capability: string
  contracts: readonly PluginHostContract[]
}> = [
  { capability: 'account', contracts: ['host-identity', 'remote-delegation:account'] },
  { capability: 'auth', contracts: ['remote-delegation:auth'] },
]

export function derivePluginHostContracts(
  manifest: Pick<FeatureBundleManifest, 'hostIdentity' | 'remoteDelegation'> | undefined,
): PluginHostContract[] | undefined {
  if (!manifest) return undefined
  const contracts: PluginHostContract[] = []
  if (manifest.hostIdentity !== undefined) contracts.push('host-identity')
  const channel = manifest.remoteDelegation?.channel as RemoteDelegationChannel | undefined
  if (channel === 'account') contracts.push('remote-delegation:account')
  else if (channel === 'auth') contracts.push('remote-delegation:auth')
  if (!contracts.length) return undefined
  return contracts.sort()
}

export function checkedPluginHostContracts(value: unknown, componentId: string): PluginHostContract[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > PLUGIN_HOST_CONTRACT_VALUES.length) {
    throw new Error(`invalid plugin host contracts: ${componentId}`)
  }
  const seen = new Set<string>()
  const normalized: PluginHostContract[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !ALLOWED_PLUGIN_HOST_CONTRACTS.has(item) || seen.has(item)) {
      throw new Error(`invalid plugin host contracts: ${componentId}`)
    }
    seen.add(item)
    normalized.push(item as PluginHostContract)
  }
  return normalized.sort()
}

export function checkCatalogReleaseClientHostContracts(release: {
  componentId: string
  hostApi?: string
  clientHostContractVersion?: unknown
  windowsEnvHelperProtocol?: unknown
  requiresWindowsEnvHelperProtocol?: unknown
  hostContracts?: unknown
}): void {
  if (release.clientHostContractVersion !== undefined) {
    if (typeof release.hostApi !== 'string' || !release.hostApi.trim() || release.clientHostContractVersion !== CLIENT_HOST_CONTRACT_VERSION) {
      throw new Error(`invalid client host contract version: ${release.componentId}`)
    }
  }
  if (release.windowsEnvHelperProtocol !== undefined) {
    if (typeof release.hostApi !== 'string' || !release.hostApi.trim() || release.windowsEnvHelperProtocol !== WINDOWS_ENV_HELPER_PROTOCOL) {
      throw new Error(`invalid Windows environment helper protocol: ${release.componentId}`)
    }
  }
  if (release.requiresWindowsEnvHelperProtocol !== undefined) {
    if (typeof release.hostApi !== 'string' || !release.hostApi.trim() || release.requiresWindowsEnvHelperProtocol !== WINDOWS_ENV_HELPER_PROTOCOL) {
      throw new Error(`invalid required Windows environment helper protocol: ${release.componentId}`)
    }
  }
  if (release.hostContracts !== undefined) {
    if (typeof release.hostApi !== 'string' || !release.hostApi.trim()) {
      throw new Error(`invalid plugin host contracts: ${release.componentId}`)
    }
    checkedPluginHostContracts(release.hostContracts, release.componentId)
  }
}

export function checkReleaseClientHostContracts(release: {
  componentId: string
  hostApi?: string
  clientHostContractVersion?: unknown
  windowsEnvHelperProtocol?: unknown
  requiresWindowsEnvHelperProtocol?: unknown
  hostContracts?: unknown
}): void {
  checkCatalogReleaseClientHostContracts(release)
  if (release.clientHostContractVersion !== undefined) {
    if (release.hostApi !== 'component-v1' || !clientHostContractComponentIds.some(id => id === release.componentId)) {
      throw new Error(`invalid client host contract version: ${release.componentId}`)
    }
  }
  if (release.windowsEnvHelperProtocol !== undefined) {
    if (release.hostApi !== 'component-v1' || release.componentId !== 'client-installer') {
      throw new Error(`invalid Windows environment helper protocol: ${release.componentId}`)
    }
  }
  if (release.requiresWindowsEnvHelperProtocol !== undefined) {
    const validPlatform = release.hostApi === 'component-v1' && windowsEnvHelperConsumerPlatformIds.some(id => id === release.componentId)
    const validPlugin = ['2', '3', '4', '5', '6'].includes(release.hostApi ?? '')
    if (!validPlatform && !validPlugin) {
      throw new Error(`invalid required Windows environment helper protocol: ${release.componentId}`)
    }
  }
  if (release.hostContracts !== undefined && !['2', '3', '4', '5', '6'].includes(release.hostApi ?? '')) {
    throw new Error(`invalid plugin host contracts: ${release.componentId}`)
  }
}

export function checkPlatformClientHostContractMetadata(
  artifact: { clientHostContractVersion?: unknown; windowsEnvHelperProtocol?: unknown; requiresWindowsEnvHelperProtocol?: unknown },
  release: { componentId: string; clientHostContractVersion?: unknown; windowsEnvHelperProtocol?: unknown; requiresWindowsEnvHelperProtocol?: unknown },
): void {
  checkReleaseClientHostContracts({
    componentId: release.componentId,
    hostApi: 'component-v1',
    clientHostContractVersion: release.clientHostContractVersion,
    windowsEnvHelperProtocol: release.windowsEnvHelperProtocol,
    requiresWindowsEnvHelperProtocol: release.requiresWindowsEnvHelperProtocol,
  })
  checkReleaseClientHostContracts({
    componentId: release.componentId,
    hostApi: 'component-v1',
    clientHostContractVersion: artifact.clientHostContractVersion,
    windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol,
    requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol,
  })
  if (artifact.clientHostContractVersion !== release.clientHostContractVersion) {
    throw new Error(`release client host contract version differs from platform artifact: ${release.componentId}`)
  }
  if (artifact.windowsEnvHelperProtocol !== release.windowsEnvHelperProtocol) {
    throw new Error(`release Windows environment helper protocol differs from platform artifact: ${release.componentId}`)
  }
  if (artifact.requiresWindowsEnvHelperProtocol !== release.requiresWindowsEnvHelperProtocol) {
    throw new Error(`release required Windows environment helper protocol differs from platform artifact: ${release.componentId}`)
  }
}

export interface ClientHostContractCompatibilityEntry {
  componentId: string
  version: string
  hostApi?: string
  sourceKind?: 'teams' | 'third-party'
  clientHostContractVersion?: ClientHostContractVersion
  windowsEnvHelperProtocol?: WindowsEnvHelperProtocol
  requiresWindowsEnvHelperProtocol?: WindowsEnvHelperProtocol
  hostContracts?: PluginHostContract[]
  clientInstall?: { capabilities?: readonly string[] }
}

export function checkClientHostContractCompatibility(releases: readonly ClientHostContractCompatibilityEntry[]): void {
  const claimedContracts = new Map<PluginHostContract, string>()
  for (const release of releases) {
    checkReleaseClientHostContracts(release)
    const contracts = checkedPluginHostContracts(release.hostContracts, release.componentId)
    if (!contracts) continue
    for (const contract of contracts) {
      const owner = claimedContracts.get(contract)
      if (owner && owner !== release.componentId) {
        throw new Error(`duplicate plugin host contract ${contract}: ${owner} and ${release.componentId}`)
      }
      claimedContracts.set(contract, release.componentId)
    }
  }

  const installer = releases.find(release => release.componentId === 'client-installer')
  if (installer && installer.windowsEnvHelperProtocol !== WINDOWS_ENV_HELPER_PROTOCOL) {
    const consumer = releases.find(release => release.requiresWindowsEnvHelperProtocol === WINDOWS_ENV_HELPER_PROTOCOL)
    if (consumer) {
      throw new Error(
        `${consumer.componentId}@${consumer.version} requires client-installer with windowsEnvHelperProtocol ${WINDOWS_ENV_HELPER_PROTOCOL}; client-installer@${installer.version} does not declare support`,
      )
    }
  }

  const core = releases.find(release => release.componentId === 'client-core')
  const gateway = releases.find(release => release.componentId === 'client-web-gateway')
  const coreVersion = core?.clientHostContractVersion
  const gatewayVersion = gateway?.clientHostContractVersion

  if (gatewayVersion === CLIENT_HOST_CONTRACT_VERSION && core && coreVersion !== CLIENT_HOST_CONTRACT_VERSION) {
    throw new Error(`client-web-gateway@${gateway!.version} requires client-core with clientHostContractVersion ${CLIENT_HOST_CONTRACT_VERSION}; client-core@${core.version} does not declare support`)
  }
  if (coreVersion === CLIENT_HOST_CONTRACT_VERSION && gateway && gatewayVersion !== CLIENT_HOST_CONTRACT_VERSION) {
    throw new Error(`client-core@${core!.version} requires client-web-gateway with clientHostContractVersion ${CLIENT_HOST_CONTRACT_VERSION}; client-web-gateway@${gateway.version} does not declare support`)
  }
  if (coreVersion !== CLIENT_HOST_CONTRACT_VERSION) {
    if (core) {
      for (const release of releases) {
        if (release.hostContracts?.includes('host-identity')) {
          throw new Error(`${release.componentId}@${release.version} requires client-core with clientHostContractVersion ${CLIENT_HOST_CONTRACT_VERSION}; client-core@${core.version} does not declare support`)
        }
      }
    }
    return
  }

  for (const release of releases) {
    const capabilities = release.clientInstall?.capabilities
    if (!capabilities?.length) continue
    const contracts = new Set(checkedPluginHostContracts(release.hostContracts, release.componentId) ?? [])
    for (const requirement of REQUIRED_CAPABILITY_CONTRACTS) {
      if (!capabilities.includes(requirement.capability)) continue
      const missing = requirement.contracts.filter(contract => !contracts.has(contract))
      if (missing.length > 0) {
        throw new Error(
          `client-core@${core!.version} requires ${release.componentId}@${release.version} (capability '${requirement.capability}') to declare host contracts [${missing.join(', ')}]; upgrade or keep platform components and plugins aligned`,
        )
      }
    }
  }
}
