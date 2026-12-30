// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedReleaseTools } from './contracts/plugin-release-validation.js'
import { compareReleaseVersions } from './contracts/release-versions.js'
import type { ReleaseDescription, ReleaseManifest } from './contracts/releases.js'
import { checkedClientInstallPolicy } from './contracts/client-install.js'
import { WINDOWS_ENV_HELPER_BUNDLE_MARKER, WINDOWS_ENV_HELPER_PROTOCOL, checkReleaseClientHostContracts, derivePluginHostContracts } from './contracts/client-host-contracts.js'
import { checkedDependencyDeclarations, checkedStartupPolicy } from '../../framework/shared/plugin-validation/declarations.js'
import { checkPluginReleaseMetadata } from './contracts/plugin-release-validation.js'
import { sha256 } from './src/releases.js'
import { checkReleaseUiMetadata } from './contracts/ui-api.js'

export function describePlugin(bytes: Buffer, publication: Pick<ReleaseManifest, 'artifact' | 'publisher'> & Partial<Pick<ReleaseManifest, 'source' | 'builtAt' | 'maturity'>>): ReleaseManifest {
  const packed = JSON.parse(bytes.toString('utf8'))
  const plugin = packed.manifest ?? packed
  const componentId = packed.manifest ? plugin.id : plugin.componentId
  if (typeof componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId) || typeof plugin.version !== 'string' || !(packed.manifest ? ['2', '3', '4', '5', '6'] : ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5']).includes(plugin.hostApi)) throw new Error('invalid built plugin identity')
  compareReleaseVersions(plugin.version, plugin.version)
  const hostContracts = packed.manifest ? derivePluginHostContracts(plugin) : undefined
  const businessBundle = packed.manifest && packed.files && typeof plugin.business === 'string'
    ? packed.files[plugin.business]
    : undefined
  const requiresWindowsEnvHelperProtocol = typeof businessBundle === 'string' && businessBundle.includes(WINDOWS_ENV_HELPER_BUNDLE_MARKER)
    ? WINDOWS_ENV_HELPER_PROTOCOL
    : undefined
  const description = {
    componentId, version: plugin.version, hostApi: plugin.hostApi, type: 'feature',
    uiApi: plugin.uiApi, supportedUiApis: undefined, clientUpdateProtocol: undefined,
    clientHostContractVersion: undefined,
    windowsEnvHelperProtocol: undefined,
    requiresWindowsEnvHelperProtocol,
    hostContracts,
    serverInstallation: undefined, serverRuntime: undefined,
    dependencies: checkedDependencyDeclarations(plugin.dependencies, componentId),
    tools: checkedReleaseTools(plugin.tools),
    sourceKind: plugin.sourceKind, runtimePlatform: plugin.runtimePlatform, businessScope: plugin.businessScope,
    startup: checkedStartupPolicy(plugin.startup),
  } satisfies ReleaseDescription & Record<keyof ReleaseDescription, unknown>
  checkReleaseUiMetadata(description)
  checkReleaseClientHostContracts(description)
  const release: ReleaseManifest = {
    ...publication, ...description,
    ...(description.tools.length ? { tools: description.tools } : {}),
    ...(plugin.clientInstall === undefined ? {} : { clientInstall: checkedClientInstallPolicy(plugin.clientInstall) }),
    size: bytes.length, sha256: sha256(bytes),
  }
  checkPluginReleaseMetadata(plugin, release)
  return release
}
