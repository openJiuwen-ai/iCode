// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir } from 'node:fs/promises'
import { clientPlatformFiles, clientPlatformIds } from '../release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../framework/client/installation/src/platform-component-store.js'
import { sha256 } from '../release/src/releases.js'
import { uiApiPlatformComponentIds } from '../release/contracts/ui-api.js'
import { CLIENT_HOST_CONTRACT_VERSION, WINDOWS_ENV_HELPER_PROTOCOL, clientHostContractComponentIds, windowsEnvHelperConsumerPlatformIds } from '../release/contracts/client-host-contracts.js'
import { SUPPORTED_UI_API_VERSIONS, UI_BUNDLE_UPLOAD_API_VERSION, UI_DISCOVERY_API_VERSION, UI_PATH_PICKER_API_VERSION } from '../../framework/client/ui/src/contracts/ui.js'

export const currentClientPlatformApis = Object.fromEntries(uiApiPlatformComponentIds.map(id =>
  [id, id === 'client-cli' ? [UI_DISCOVERY_API_VERSION] : id === 'client-web-gateway' ? [UI_BUNDLE_UPLOAD_API_VERSION, UI_PATH_PICKER_API_VERSION] : [...SUPPORTED_UI_API_VERSIONS]]))

export async function installClientPlatformFixture(dataDir: string, overrides: Record<string, string> = {}, supportedUiApis?: Partial<Record<typeof uiApiPlatformComponentIds[number], string[]>>) {
  const ownedFiles: readonly string[] = Object.values(clientPlatformFiles).flat()
  for (const file of Object.keys(overrides)) if (!ownedFiles.includes(file)) throw new Error(`Unknown fixture file: ${file}`)
  await mkdir(dataDir, { recursive: true })
  const references = []
  for (const componentId of clientPlatformIds) {
    const files = Object.fromEntries(clientPlatformFiles[componentId].map(file =>
      [file, Buffer.from(overrides[file] ?? 'export {};').toString('base64')]))
    const apis = supportedUiApis?.[componentId as typeof uiApiPlatformComponentIds[number]]
    const clientHostContractVersion = clientHostContractComponentIds.some(id => id === componentId) ? CLIENT_HOST_CONTRACT_VERSION : undefined
    const windowsEnvHelperProtocol = componentId === 'client-installer' ? WINDOWS_ENV_HELPER_PROTOCOL : undefined
    const requiresWindowsEnvHelperProtocol = windowsEnvHelperConsumerPlatformIds.some(id => id === componentId) ? WINDOWS_ENV_HELPER_PROTOCOL : undefined
    const bytes = Buffer.from(JSON.stringify({
      componentId,
      version: '2.0.0',
      files,
      ...(apis === undefined ? {} : { supportedUiApis: apis }),
      ...(clientHostContractVersion === undefined ? {} : { clientHostContractVersion }),
      ...(windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol }),
      ...(requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol }),
    }))
    const reference = { componentId, version: '2.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(dataDir, reference, bytes)
    references.push(reference)
  }
  await writePlatformInventory(dataDir, references)
}
