// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'

export type ProjectRecordKind =
  | 'assignment'
  | 'fork'
  | 'fork-completion'
  | 'fork-failure'
  | 'lineage'
  | 'personal-directory'
  | 'personal-fork'
  | 'personal-fork-completion'
  | 'personal-fork-failure'
  | 'stream'

export interface ProjectSessionContinuedFrom {
  sessionId?: string
  snapshotId: string
  streamId: string
  sourceRevision: number
  originAuthorId?: string
  originTitle?: string
  origin?: 'import' | 'stream-register'
  recordedAt?: string
}

export const projectRecordHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export class ProjectSessionRecords {
  private readonly root: string

  constructor(dataDir: string, identity: ClientRequestIdentity) {
    this.root = join(dataDir, 'project-sessions', projectRecordHash([identity.subject, identity.serviceBindingId]))
  }

  private path(kind: ProjectRecordKind, key: string) {
    return join(this.root, `${kind}-${projectRecordHash(key)}.json`)
  }

  async get<T>(kind: ProjectRecordKind, key: string): Promise<T | undefined> {
    let file
    try {
      file = await open(this.path(kind, key), constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > 65536 || process.getuid && info.uid !== process.getuid()) {
        throw new Error('Unsafe project session record')
      }
      return JSON.parse(await file.readFile('utf8')) as T
    } finally {
      await file.close()
    }
  }

  async reserve<T>(kind: ProjectRecordKind, key: string, value: T): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = this.path(kind, key)
    const release = await acquireProcessLock(`${path}.lock`)
    try {
      const prior = await this.get<T>(kind, key)
      if (prior !== undefined) {
        if (projectRecordHash(prior) !== projectRecordHash(value)) {
          throw new Error('project-session-operation-conflict: project or fixed request cannot change')
        }
        return prior
      }
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(JSON.stringify(value))
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
      return value
    } finally {
      release()
    }
  }

  async getOrCreate<T>(kind: ProjectRecordKind, key: string, create: () => T): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = this.path(kind, key)
    const release = await acquireProcessLock(`${path}.lock`)
    try {
      const prior = await this.get<T>(kind, key)
      if (prior !== undefined) return prior
      const value = create()
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(JSON.stringify(value))
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
      return value
    } finally {
      release()
    }
  }

  async put<T>(kind: ProjectRecordKind, key: string, value: T): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = this.path(kind, key)
    const release = await acquireProcessLock(`${path}.lock`)
    try {
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(JSON.stringify(value))
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
      return value
    } finally {
      release()
    }
  }

  async remove(kind: ProjectRecordKind, key: string): Promise<void> {
    const path = this.path(kind, key)
    const release = await acquireProcessLock(`${path}.lock`)
    try {
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    } finally {
      release()
    }
  }
}
