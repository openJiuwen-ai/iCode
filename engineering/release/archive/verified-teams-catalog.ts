// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { buildReleaseCatalog } from '../src/release-catalog.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'

async function archiveFingerprint(releaseRoot: string): Promise<string> {
  const entries: string[] = []
  const visit = async (path: string): Promise<void> => {
    let info
    try { info = await lstat(path, { bigint: true }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      entries.push(`${path}:missing`)
      return
    }
    if (info.isSymbolicLink()) throw new Error('publication links are not allowed')
    if (!info.isDirectory() && !info.isFile()) throw new Error('invalid publication entry')
    entries.push(`${path}:${info.dev}:${info.ino}:${info.uid}:${info.gid}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`)
    if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await visit(join(path, name))
  }
  const root = resolve(releaseRoot, '..')
  for (const path of [releaseRoot, join(root, 'batches'), join(root, 'sha256'), join(root, 'client-sha256')]) await visit(path)
  return JSON.stringify(entries)
}

export function createVerifiedTeamsCatalogReader(releaseRoot: string, evidence: { journalDirectory?: string } = {}) {
  let verified: { fingerprint: string; snapshot: ReleaseCatalogSnapshot } | undefined
  let pending: Promise<ReleaseCatalogSnapshot> | undefined
  const read = async (): Promise<ReleaseCatalogSnapshot> => {
    if (!pending) {
      pending = (async () => {
        try {
          const fingerprint = await archiveFingerprint(releaseRoot)
          if (verified?.fingerprint === fingerprint) return verified.snapshot
          verified = undefined
          const snapshot = await buildReleaseCatalog(releaseRoot, evidence)
          if (await archiveFingerprint(releaseRoot) !== fingerprint) throw new Error('publication changed during catalog verification')
          verified = { fingerprint, snapshot }
          return snapshot
        } catch (error) { verified = undefined; throw error }
      })()
    }
    const operation = pending
    try { return structuredClone(await operation) }
    finally { if (pending === operation) pending = undefined }
  }
  return { read }
}
