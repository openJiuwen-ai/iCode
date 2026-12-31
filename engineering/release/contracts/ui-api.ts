// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseDescription } from './releases.js'

export const uiApiHostComponentIds = ['client-core', 'client-ui', 'client-installer'] as const
export const uiApiGatewayComponentIds = ['client-web-gateway'] as const
export const uiApiCapabilityComponentIds = [...uiApiHostComponentIds, 'client-cli'] as const
export const uiApiPlatformComponentIds = [...uiApiCapabilityComponentIds, ...uiApiGatewayComponentIds] as const
export const uiApiHostIdsFor = (api: unknown): readonly string[] => Number(api) === 14 ? uiApiPlatformComponentIds : [9, 11, 12, 13].includes(Number(api)) ? uiApiCapabilityComponentIds : [...uiApiHostComponentIds, ...(Number(api) === 10 ? uiApiGatewayComponentIds : [])]
const validApi = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))

export function checkCatalogReleaseUiMetadata(release: { componentId: string; hostApi?: string; uiApi?: unknown; supportedUiApis?: unknown }): void {
  if (release.uiApi !== undefined && (!validApi(release.uiApi) || typeof release.hostApi !== 'string' || !release.hostApi.trim())) {
    throw new Error(`invalid release UI API: ${release.componentId}`)
  }
  if (release.supportedUiApis !== undefined && (typeof release.hostApi !== 'string' || !release.hostApi.trim()
    || !Array.isArray(release.supportedUiApis) || !release.supportedUiApis.length || !release.supportedUiApis.every(validApi)
    || new Set(release.supportedUiApis).size !== release.supportedUiApis.length)) {
    throw new Error(`invalid supported UI APIs: ${release.componentId}`)
  }
}

export function checkReleaseUiMetadata(release: { componentId: string; hostApi?: string; uiApi?: unknown; supportedUiApis?: unknown }): void {
  checkCatalogReleaseUiMetadata(release)
  if (release.uiApi !== undefined && !['2', '3', '4', '5', '6'].includes(release.hostApi ?? '')) throw new Error(`invalid release UI API: ${release.componentId}`)
  if (release.supportedUiApis !== undefined && (release.hostApi !== 'component-v1' || !uiApiPlatformComponentIds.some(id => id === release.componentId)
    || release.componentId === 'client-cli' && (release.supportedUiApis as string[]).some(api => Number(api) < 9))) throw new Error(`invalid supported UI APIs: ${release.componentId}`)
}

export function checkUiHostCompatibility(releases: readonly (Pick<ReleaseDescription, 'componentId' | 'version' | 'uiApi' | 'supportedUiApis'> & { hostApi?: string })[]): void {
  for (const release of releases) checkReleaseUiMetadata(release)
  for (const plugin of releases) {
    if (plugin.uiApi === undefined || Number(plugin.uiApi) < 5) continue
    for (const componentId of uiApiHostIdsFor(plugin.uiApi)) {
      const host = releases.find(release => release.componentId === componentId)
      const required = componentId === 'client-cli' && ['11', '12', '13', '14'].includes(plugin.uiApi) ? '9' : plugin.uiApi
      if (!host?.supportedUiApis?.includes(required)) throw new Error(`${plugin.componentId}@${plugin.version} requires UI API ${plugin.uiApi}; ${componentId}${host ? `@${host.version}` : ''} does not declare support`)
    }
  }
}

export function checkPlatformUiApiMetadata(artifact: { supportedUiApis?: unknown }, release: { componentId: string; supportedUiApis?: unknown }): void {
  checkReleaseUiMetadata({ ...release, hostApi: 'component-v1' })
  checkReleaseUiMetadata({ componentId: release.componentId, hostApi: 'component-v1', supportedUiApis: artifact.supportedUiApis })
  if (JSON.stringify(artifact.supportedUiApis) !== JSON.stringify(release.supportedUiApis)) throw new Error(`release supported UI APIs differ from platform artifact: ${release.componentId}`)
}
