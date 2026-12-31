// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startCore } from '../../../../../framework/client/core/src/runtime.js'
import { startDaemon, type DaemonRuntime } from '../../../../../framework/client/daemon/src/runtime.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../../../framework/client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

export async function installedManagedCore(releaseDir: string, options: Parameters<typeof startCore>[0] & { dataDir: string }) {
  const references = []
  for (const componentId of clientPlatformIds) {
    const version = '1.0.0'
    const bytes = Buffer.from(JSON.stringify({ componentId, version, dependencies: [], files: Object.fromEntries(clientPlatformFiles[componentId].map(name => [name, Buffer.from(`${componentId}@${version}`).toString('base64')])) }))
    const release: ReleaseManifest = { componentId, version, type: 'platform', hostApi: 'component-v1', publisher: 'fixture', sha256: sha256(bytes), size: bytes.length, artifact: 'artifact.json', dependencies: [] }
    const directory = join(releaseDir, componentId, version)
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes); await writeFile(join(directory, 'manifest.json'), JSON.stringify(release))
    const reference = { componentId, version, sha256: release.sha256 }
    await stagePlatformComponent(options.dataDir, reference, bytes); references.push(reference)
  }
  await writePlatformInventory(options.dataDir, references)
  const keys = ['ICODE_INSTALL_ROOT', 'ICODE_DATA_DIR', 'ICODE_COMPONENT_VERSION'] as const
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  Object.assign(process.env, { ICODE_INSTALL_ROOT: options.dataDir, ICODE_DATA_DIR: options.dataDir, ICODE_COMPONENT_VERSION: '1.0.0' })
  try {
    const managed = Boolean(options.controlUrl && options.nodeId && options.nodeCredential)
    const core = await startCore({ ...options, ...(managed ? { supervised: true } : {}) })
    let daemon: DaemonRuntime | undefined
    if (managed) {
      try {
        daemon = await startDaemon({
          port: 0,
          corePort: core.port,
          credential: options.credential,
          dataDir: options.dataDir,
          serverUrl: options.controlUrl,
          nodeId: options.nodeId,
          nodeCredential: options.nodeCredential,
          heartbeatMs: options.heartbeatMs,
        })
      } catch (error) {
        await core.close()
        throw error
      }
    }
    return {
      ...core,
      async close() {
        try { await daemon?.close({ preserveCore: true }) } finally { await core.close() }
      },
    }
  }
  finally { for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] }
}
