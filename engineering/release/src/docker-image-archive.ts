// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { stat } from 'node:fs/promises'
import { visitTar } from '../../../framework/shared/archive/tar-reader.js'
import { createHash } from 'node:crypto'

export const serverImagePlatform = 'linux-x64' as const
export const serverInstallationPlatform = 'linux-multiarch' as const
export type ServerImagePlatform = 'linux-x64' | 'linux-arm64'

export function serverImagePlatformForArchitecture(architecture: string): ServerImagePlatform {
  if (architecture === 'x64') return 'linux-x64'
  if (architecture === 'arm64') return 'linux-arm64'
  throw new Error(`unsupported server architecture: ${architecture}`)
}

type DockerSaveManifest = Array<{ Config?: unknown }>

async function metadataEntry(archive: string, wanted: string): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let found = false
  await visitTar(archive, { label: 'Docker image', maxEntries: 100_000, maxExtractedBytes: 64 * 1024 ** 3, maxDecodedBytes: 65 * 1024 ** 3 }, entry => {
    if (entry.directory || entry.path !== wanted) return
    if (entry.size > 1024 * 1024) throw new Error('Docker image archive metadata is too large')
    found = true
    return chunk => { chunks.push(chunk) }
  })
  return found ? Buffer.concat(chunks) : undefined
}

export async function checkedDockerImageArchivePlatform(archive: string, expected?: ServerImagePlatform): Promise<ServerImagePlatform> {
  if (!(await stat(archive)).isFile()) throw new Error('Docker image archive must be a regular file')
  const manifest = JSON.parse((await metadataEntry(archive, 'manifest.json'))?.toString('utf8') ?? 'null') as DockerSaveManifest | null
  if (!Array.isArray(manifest) || manifest.length !== 1 || typeof manifest[0]?.Config !== 'string') throw new Error('invalid Docker image archive manifest')
  const path = manifest[0].Config
  if (!/^(?:[a-f0-9]{64}\.json|blobs\/sha256\/[a-f0-9]{64})$/.test(path)) throw new Error('invalid Docker image archive config path')
  const bytes = await metadataEntry(archive, path)
  if (!bytes) throw new Error('Docker image archive config is missing')
  if (path.startsWith('blobs/sha256/') && createHash('sha256').update(bytes).digest('hex') !== path.slice('blobs/sha256/'.length)) throw new Error('Docker image archive config digest mismatch')
  const config = JSON.parse(bytes.toString('utf8')) as { os?: unknown; architecture?: unknown } | null
  if (config?.os !== 'linux' || !['amd64', 'arm64'].includes(String(config.architecture))) throw new Error(`unsupported server image archive platform: ${String(config?.os)}/${String(config?.architecture)}`)
  const platform = config.architecture === 'amd64' ? 'linux-x64' : 'linux-arm64'
  if (expected !== undefined && platform !== expected) throw new Error(`server image archive platform mismatch: expected ${expected}, received ${platform}`)
  return platform
}
