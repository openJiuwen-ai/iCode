// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import { readPlatformInventory } from '../../installation/src/platform-component-store.js'

export async function readStoppedComponents(state: string): Promise<ComponentState[]> {
  const platforms: ComponentState[] = (await readPlatformInventory(state)).components.map(reference => ({
    id: reference.componentId, type: 'platform', version: reference.version, health: 'offline',
    installation: { version: reference.version, digest: reference.sha256, artifactSha256: reference.sha256, enabled: true },
  }))
  const native = JSON.parse(await readFile(join(state, 'native-inventory.json'), 'utf8')) as Array<{
    current?: {
      manifest: { id: string; version: string; hostApi?: string; uiApi?: string; dependencies?: ComponentState['dependencies'] }
      digest: string
      sourceSha256?: string
    }
    enabled: boolean
    local?: { path: string }
    market?: { name: string; registry: string }
  }>
  if (!Array.isArray(native)) throw new Error('native installation observation is invalid')
  return [...platforms, ...native.filter(row => row.current).map(row => ({ id: row.current!.manifest.id, type: 'feature' as const,
    version: row.current!.manifest.version, health: 'offline' as const,
    ...(row.current!.manifest.hostApi !== undefined ? { hostApi: row.current!.manifest.hostApi } : {}),
    ...(row.current!.manifest.uiApi !== undefined ? { uiApi: row.current!.manifest.uiApi } : {}),
    dependencies: row.current!.manifest.dependencies ?? [],
    ...(row.local ? { source: `local:${row.local.path}` } : row.market ? { source: `npm:${row.market.registry}${row.market.name}` } : {}),
    installation: { version: row.current!.manifest.version, digest: row.current!.digest, ...(row.current!.sourceSha256 ? { artifactSha256: row.current!.sourceSha256 } : {}), enabled: row.enabled } }))]
}
