// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AttributionConfig, AttributionMode, AuthorNoteFormat, StorageState } from '../contract.js'
import type { RepositoryIdentity } from '@icode-teams/internal-data-tools/repository-discovery'

export interface StoreLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface StoreOptions {
  dataDir: string
  logger: StoreLogger
}

export interface AdoptionStatsSnapshot {
  candidates: number
  matchedFiles: number
  adoptedLines: number
  unmatchedStagedFiles: number
  deferred: number
  lastMatchAt?: string
}

const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

const CONFIG_FILE = 'state/config.json'
const REPOSITORIES_FILE = 'state/repositories.json'
const REMOTES_FILE = 'state/remotes.json'

function checkedConfig(value: unknown): AttributionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('code-attribution config must be an object')
  const record = value as Record<string, unknown>
  const attributionMode = record.attributionMode === undefined ? 'teams' : record.attributionMode
  if (attributionMode !== 'teams' && attributionMode !== 'git-ai') {
    throw new Error('code-attribution config attributionMode must be teams or git-ai')
  }
  if (record.authorNote !== undefined && record.authorNote !== 'github' && record.authorNote !== 'codehub') {
    throw new Error('code-attribution config authorNote must be github or codehub')
  }
  if (record.sessionsRoot !== undefined && (typeof record.sessionsRoot !== 'string' || !record.sessionsRoot)) {
    throw new Error('code-attribution config sessionsRoot must be a non-empty string')
  }
  if (record.icodeConfigRoot !== undefined && (typeof record.icodeConfigRoot !== 'string' || !record.icodeConfigRoot)) {
    throw new Error('code-attribution config icodeConfigRoot must be a non-empty string')
  }
  return {
    attributionMode: attributionMode as AttributionMode,
    ...(record.authorNote === undefined ? {} : { authorNote: record.authorNote as AuthorNoteFormat }),
    ...(record.sessionsRoot === undefined ? {} : { sessionsRoot: record.sessionsRoot as string }),
    ...(record.icodeConfigRoot === undefined ? {} : { icodeConfigRoot: record.icodeConfigRoot as string }),
  }
}

export class LocalStore {
  readonly dataDir: string
  private readonly logger: StoreLogger
  private currentConfig: AttributionConfig = { attributionMode: 'teams' }
  private storage: StorageState = 'ok'
  private corruption: string | undefined
  private lastError: string | undefined
  private adoptionStats: AdoptionStatsSnapshot = {
    candidates: 0,
    matchedFiles: 0,
    adoptedLines: 0,
    unmatchedStagedFiles: 0,
    deferred: 0,
  }
  private writeTail: Promise<unknown> = Promise.resolve()
  private repositoriesCache: { value: RepositoryIdentity[]; present: boolean; mtimeMs?: number; size?: number } | undefined

  constructor(options: StoreOptions) {
    this.dataDir = options.dataDir
    this.logger = options.logger
  }

  async initialize(): Promise<void> {
    await mkdir(join(this.dataDir, 'state'), { recursive: true })
    const raw = await this.read(CONFIG_FILE)
    if (raw !== undefined) {
      try {
        this.currentConfig = checkedConfig(JSON.parse(raw))
      } catch (error) {
        this.corrupt(CONFIG_FILE, error)
      }
    }
    if (this.corruption) {
      this.logger.error('code-attribution.store.corrupt', { corruption: this.corruption })
    }
  }

  private async read(relative: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.dataDir, relative), 'utf8')
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
  }

  private corrupt(file: string, error: unknown): void {
    this.storage = 'corrupt'
    this.corruption = `${file}: ${error instanceof Error ? error.message : String(error)}`
  }

  private assertWritable(): void {
    if (this.storage === 'corrupt') throw new Error(`local config storage is corrupt: ${this.corruption}`)
  }

  private serializeWrite<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writeTail.then(work, work)
    this.writeTail = result.then(() => undefined, () => undefined)
    return result
  }

  private async atomic(relative: string, contents: string): Promise<void> {
    const file = join(this.dataDir, relative)
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, contents, { mode: 0o600, flush: true })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  config(): AttributionConfig {
    return { ...this.currentConfig }
  }

  async setConfig(next: AttributionConfig): Promise<AttributionConfig> {
    return await this.serializeWrite(async () => {
      this.assertWritable()
      const validated = checkedConfig(next)
      await this.atomic(CONFIG_FILE, JSON.stringify(validated, null, 2))
      this.currentConfig = validated
      return this.config()
    })
  }

  state(): { storage: StorageState; corruption?: string; lastError?: string } {
    return {
      storage: this.storage,
      ...(this.corruption === undefined ? {} : { corruption: this.corruption }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  recordError(message: string): void {
    this.lastError = message
  }

  clearError(): void {
    delete this.lastError
  }

  stats(): AdoptionStatsSnapshot {
    return { ...this.adoptionStats }
  }

  updateStats(update: Partial<AdoptionStatsSnapshot>): void {
    this.adoptionStats = { ...this.adoptionStats, ...update }
  }

  recordDeliveredEvidence(input: { matchedFiles: number; adoptedLines: number; unmatchedStagedFiles: number; deferred: boolean; hasItems: boolean }): void {
    if (input.deferred) this.adoptionStats.deferred += 1
    this.adoptionStats.matchedFiles += input.matchedFiles
    this.adoptionStats.adoptedLines += input.adoptedLines
    this.adoptionStats.unmatchedStagedFiles += input.unmatchedStagedFiles
    if (input.hasItems) this.adoptionStats.lastMatchAt = new Date().toISOString()
  }

  async knownRepositories(): Promise<RepositoryIdentity[]> {
    const file = join(this.dataDir, REPOSITORIES_FILE)
    let info
    try {
      info = await stat(file)
    } catch (error) {
      if (isEnoent(error)) {
        this.repositoriesCache = { value: [], present: false }
        return []
      }
      throw error
    }
    const cached = this.repositoriesCache
    if (cached !== undefined && cached.present && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.value.map(item => ({ ...item }))
    }
    const text = await this.read(REPOSITORIES_FILE)
    if (text === undefined) {
      this.repositoriesCache = { value: [], present: false }
      return []
    }
    try {
      const parsed = JSON.parse(text) as RepositoryIdentity[]
      const value = Array.isArray(parsed)
        ? parsed.filter(item => item && typeof item.identity === 'string' && typeof item.root === 'string' && typeof item.commonDir === 'string')
        : []
      this.repositoriesCache = { value, present: true, mtimeMs: info.mtimeMs, size: info.size }
      return value.map(item => ({ ...item }))
    } catch (error) {
      this.repositoriesCache = undefined
      throw new Error(`仓库索引损坏（${REPOSITORIES_FILE}）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async rememberRepositories(repositories: RepositoryIdentity[], limit = Number.POSITIVE_INFINITY): Promise<{ added: string[]; skipped: string[] }> {
    if (!repositories.length) return { added: [], skipped: [] }
    return await this.serializeWrite(async () => {
      const known = await this.knownRepositories()
      const merged = new Map(known.map(item => [item.root, item]))
      const added: string[] = []
      const skipped: string[] = []
      for (const repository of repositories) {
        if (merged.has(repository.root)) continue
        if (merged.size >= limit) {
          skipped.push(repository.root)
          continue
        }
        merged.set(repository.root, repository)
        added.push(repository.root)
      }
      if (added.length) {
        const list = [...merged.values()]
        await this.atomic(REPOSITORIES_FILE, JSON.stringify(list, null, 2))
        const info = await stat(join(this.dataDir, REPOSITORIES_FILE))
        this.repositoriesCache = { value: list.map(item => ({ ...item })), present: true, mtimeMs: info.mtimeMs, size: info.size }
      }
      return { added, skipped }
    })
  }

  async forgetRepository(root: string): Promise<boolean> {
    return await this.serializeWrite(async () => {
      const known = await this.knownRepositories()
      const remaining = known.filter(item => item.root !== root)
      if (remaining.length === known.length) return false
      await this.atomic(REPOSITORIES_FILE, JSON.stringify(remaining, null, 2))
      const info = await stat(join(this.dataDir, REPOSITORIES_FILE))
      this.repositoriesCache = { value: remaining.map(item => ({ ...item })), present: true, mtimeMs: info.mtimeMs, size: info.size }
      return true
    })
  }

  async knownRemotes(): Promise<Record<string, string>> {
    const text = await this.read(REMOTES_FILE)
    if (text === undefined) return {}
    try {
      const parsed = JSON.parse(text) as Record<string, string>
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      throw new Error(`仓库远端索引损坏（${REMOTES_FILE}）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async writeRemotes(value: Record<string, string>): Promise<void> {
    await this.serializeWrite(async () => {
      await this.atomic(REMOTES_FILE, JSON.stringify(value, null, 2))
    })
  }
}
