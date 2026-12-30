// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../contracts/releases.js'
import { assertServerRuntimeSet } from './server-runtime.js'
export { assembleServerDeploymentArchive, readServerDeployment, unpackServerDeployment } from './server-deployment-archive.js'
export type { ServerDeployment } from './server-deployment-archive.js'

export function assertServerDeploymentRelease(release: ReleaseManifest): void {
  if (!release || release.componentId !== 'server-deployment' || release.type !== 'infrastructure'
    || release.hostApi !== 'server-deployment-v1' || release.serverRuntime !== 'server-runtime-v1'
    || release.artifact !== 'server-deployment.zip' || !/^[a-f0-9]{40}$/.test(release.source?.commit ?? '')
    || !/^[a-f0-9]{64}$/.test(release.sha256) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(release.version)) throw new Error('unsupported server deployment release')
}

export function assertServerDeploymentSet(releases: ReleaseManifest[]): void {
  assertServerRuntimeSet(releases)
  const materials = releases.find(item => item.componentId === 'server-deployment')
  if (!materials) throw new Error('complete catalog requires independent server deployment materials')
  assertServerDeploymentRelease(materials)
}
