// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../contracts/releases.js'
export { assembleServerRuntimeArchive, unpackServerRuntime, readServerRuntime, runtimeFileSha256 } from './server-runtime-archive.js'
export type { ServerRuntime } from './server-runtime-archive.js'

export function assertServerRuntimeRelease(release: ReleaseManifest): void {
  if (!release || release.componentId !== 'server-runtime' || release.type !== 'infrastructure' || release.hostApi !== 'server-runtime-v1'
    || release.artifact !== 'server-runtime.zip' || !/^[a-f0-9]{40}$/.test(release.source?.commit ?? '')
    || !/^[a-f0-9]{64}$/.test(release.sha256) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(release.version)) throw new Error('unsupported infrastructure runtime release')
}

export function assertServerRuntimeSet(releases: ReleaseManifest[]): void {
  const runtime = releases.find(item => item.componentId === 'server-runtime')
  if (!runtime) throw new Error('complete catalog requires an independent server runtime')
  assertServerRuntimeRelease(runtime)
  for (const id of ['control-host', 'business-host']) {
    const host = releases.find(item => item.componentId === id)
    if (!host || host.hostApi !== 'server-host-v1' || host.serverRuntime !== 'server-runtime-v1') throw new Error(`incompatible server runtime requirement: ${id}`)
  }
}

export function assertServerInstallationSet(releases: ReleaseManifest[]): void {
  const install = releases.find(item => item.componentId === 'server-install')
  const runtime = releases.find(item => item.componentId === 'server-runtime')
  if (!install?.serverInstallation || !runtime) throw new Error('release action required: publish a v2 server installation and independent runtime')
  assertServerRuntimeRelease(runtime)
  const contract = install.serverInstallation
  if (!contract.runtime || !contract.components || typeof contract.components !== 'object' || Array.isArray(contract.components)
    || !['control-host', 'business-host'].every(id => Object.hasOwn(contract.components, id))
    || install.hostApi !== 'server-install-v1' || install.artifact !== 'server-install.zip' || install.type !== 'infrastructure' || contract.runtime.version !== runtime.version || contract.runtime.sha256 !== runtime.sha256
    || !/^[a-f0-9]{64}$/.test(contract.materialsSha256)) throw new Error('server installation/runtime identity mismatch')
  for (const host of releases.filter(item => ['control-host', 'business-host'].includes(item.componentId))) {
    if (host.serverRuntime !== 'server-runtime-v1') throw new Error(`incompatible server runtime requirement: ${host.componentId}`)
  }
  const selected = releases.filter(item => ['control-host', 'business-host'].includes(item.componentId) || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(item.hostApi))
  if (Object.keys(contract.components).length !== selected.length || selected.some(item => contract.components[item.componentId] !== item.version)) throw new Error('offline initialization differs from selected server components')
}
