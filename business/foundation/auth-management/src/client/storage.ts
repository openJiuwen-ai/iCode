// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { checkedSession, type StoredAuthSession } from '../contract.js'

const checkedSessions = (value: unknown): StoredAuthSession[] => {
  if (!Array.isArray(value)) throw new Error('invalid auth session store')
  const sessions = value.map(checkedSession)
  if (new Set(sessions.map(session => session.sourceKey)).size !== sessions.length) throw new Error('invalid auth session store')
  return sessions
}

export class SessionStore {
  private constructor(private readonly file: string, private current: StoredAuthSession[], private writes: Promise<void>) {}

  static async open(dataDir: string): Promise<SessionStore> {
    const created = (await mkdir(dataDir, { recursive: true, mode: 0o700 })) !== undefined
    const file = join(dataDir, 'sessions.json')
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!created) throw pluginStateError('auth sessions.json is missing from initialized storage')
      await writeFile(file, '[]', { mode: 0o600, flag: 'wx' })
      return new SessionStore(file, [], Promise.resolve())
    }
    let current: StoredAuthSession[]
    try {
      current = checkedSessions(JSON.parse(raw))
    } catch (error) {
      throw pluginStateError(`auth sessions.json is damaged: ${error instanceof Error ? error.message : String(error)}`)
    }
    return new SessionStore(file, current, Promise.resolve())
  }

  get(sourceKey: string) { return this.current.find(session => session.sourceKey === sourceKey) }
  upsert(session: StoredAuthSession): Promise<void> {
    return this.serialize(() => [...this.current.filter(item => item.sourceKey !== session.sourceKey), session])
  }
  remove(sourceKey: string): Promise<void> {
    return this.serialize(() => this.current.filter(item => item.sourceKey !== sourceKey))
  }

  private serialize(work: () => StoredAuthSession[]): Promise<void> {
    const preceding = this.writes
    let release!: () => void
    this.writes = new Promise<void>(resolve => { release = resolve })
    return preceding.then(async () => {
      const next = work()
      await writeFile(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 })
      await rename(`${this.file}.tmp`, this.file)
      this.current = next
    }).finally(release)
  }
}
