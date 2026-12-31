// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { packageObjectKey } from '@icode-teams/internal-agent-domain/agent-resources'
import type { resourcePublicationStore } from './store.js'

type Store = ReturnType<typeof resourcePublicationStore>
const markerPath = (dataDir: string) => join(dataDir, 'migrations', 'legacy-object-key.done')
const exists = async (path: string): Promise<boolean> => {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function migratePackageFile(dataDir: string, store: Store, resource: { id: string; versions: Array<{ version: string; sha256: string; bytes: number; objectKey?: string }> }, version: { version: string; sha256: string; bytes: number }, signal?: AbortSignal): Promise<{ objectKey: string; cleanupFailures: string[] }> {
  signal?.throwIfAborted()
  const packageFile = join(dataDir, 'packages', resource.id, `${version.version}.json`)
  const bytes = await readFile(packageFile, { signal })
  const sha = createHash('sha256').update(bytes).digest('hex')
  if (sha !== version.sha256) throw new Error(`存量制品摘要不符：${resource.id}/${version.version}`)
  if (bytes.length !== version.bytes) throw new Error(`存量制品尺寸不符：${resource.id}/${version.version}`)
  const objectKey = packageObjectKey(sha)
  const prior = await store.statObject(objectKey)
  signal?.throwIfAborted()
  if (!prior.found) {
    const access = await store.issueUploadAccess(objectKey, bytes.length)
    signal?.throwIfAborted()
    let body: BodyInit
    if (access.body.kind === 'raw') body = new Uint8Array(bytes)
    else {
      const form = new FormData()
      for (const [name, value] of Object.entries(access.body.fields)) form.set(name, value)
      form.set(access.body.fileField, new Blob([new Uint8Array(bytes)], { type: 'application/json' }), 'package')
      body = form
    }
    const response = await fetch(access.url, { method: access.method, headers: access.headers, body, redirect: 'error', signal })
    await response.body?.cancel()
    signal?.throwIfAborted()
    if (!access.successStatuses.includes(response.status)) {
      const recheck = await store.statObject(objectKey)
      signal?.throwIfAborted()
      if (!recheck.found || recheck.sizeBytes !== bytes.length) throw new Error(`存量制品上传失败：${resource.id}/${version.version}（HTTP ${response.status}）`)
    }
  } else if (prior.sizeBytes !== bytes.length) {
    throw Object.assign(new Error(`存量制品对象尺寸不符（可能已被污染）：${resource.id}/${version.version}`), { status: 409 })
  }
  const confirmed = await store.statObject(objectKey)
  if (!confirmed.found || confirmed.sizeBytes !== bytes.length) throw new Error(`存量制品上传复核失败：${resource.id}/${version.version}`)
  const verified = confirmed.changeTag === version.sha256
  if (!verified && /^[0-9a-f]{64}$/.test(confirmed.changeTag ?? '')) throw Object.assign(new Error(`存量制品对象内容不符（等长污染）：${resource.id}/${version.version}`), { status: 409 })
  signal?.throwIfAborted()
  await store.update(data => { const target = data.resources.find(item => item.id === resource.id)?.versions.find(item => item.version === version.version); if (target && !target.objectKey) target.objectKey = objectKey })
  const cleanupFailures: string[] = []
  if (verified) try { await rm(packageFile, { force: true }) } catch (error) { cleanupFailures.push(`${resource.id}/${version.version}: ${String(error)}`) }
  return { objectKey, cleanupFailures }
}

export async function migrateObjectKeyOnDemand(dataDir: string, store: Store, resource: { id: string; versions: Array<{ version: string; sha256: string; bytes: number; objectKey?: string }> }, version: { version: string; sha256: string; bytes: number }): Promise<{ objectKey: string; cleanupFailures: string[] }> {
  return migratePackageFile(dataDir, store, resource, version)
}

export async function migrateLegacyObjectKeys(dataDir: string, store: Store, signal?: AbortSignal): Promise<{ migrated: number; skipped: number; cleanupFailures: string[] }> {
  signal?.throwIfAborted()
  if (await exists(markerPath(dataDir))) return { migrated: 0, skipped: 0, cleanupFailures: [] }
  const catalog = await store.read()
  let migrated = 0, skipped = 0
  const cleanupFailures: string[] = []
  for (const resource of catalog.resources) {
    for (const version of resource.versions) {
      signal?.throwIfAborted()
      if (version.objectKey) { skipped += 1; continue }
      const result = await migratePackageFile(dataDir, store, resource, version, signal)
      cleanupFailures.push(...result.cleanupFailures)
      migrated += 1
    }
  }
  signal?.throwIfAborted()
  await mkdir(join(dataDir, 'migrations'), { recursive: true, mode: 0o700 })
  await writeFile(markerPath(dataDir), new Date().toISOString(), { flag: 'wx', mode: 0o600, signal })
  return { migrated, skipped, cleanupFailures }
}
