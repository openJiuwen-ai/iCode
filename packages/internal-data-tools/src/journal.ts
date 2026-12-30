// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface InboxCounts {
  inbox: number
  claimed: number
  failed: number
  overflow: number
  unsupportedKinds: number
}

export interface InboxOptions {
  root: string
  maxRecordBytes?: number
  maxEntries?: number
  maxFailed?: number
}

const MAX_RECORD_BYTES = 4 * 1024
const MAX_ENTRIES = 5_000
const MAX_FAILED = 1_000

export const RECORD_EXCEEDS_BYTE_BUDGET = 'record exceeds byte budget'

const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class InboxWriter {
  private readonly inboxDir: string
  private readonly overflowFile: string
  private readonly failedDir: string
  private readonly maxRecordBytes: number
  private readonly maxEntries: number
  private readonly maxFailed: number

  constructor(options: InboxOptions) {
    this.inboxDir = join(options.root, 'inbox')
    this.failedDir = join(options.root, 'failed')
    this.overflowFile = join(options.root, 'overflow.json')
    this.maxRecordBytes = options.maxRecordBytes ?? MAX_RECORD_BYTES
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES
    this.maxFailed = options.maxFailed ?? MAX_FAILED
  }

  async write(record: Record<string, unknown>, duplicateKey?: string): Promise<{ written: boolean; reason?: string }> {
    try {
      await mkdir(this.inboxDir, { recursive: true })
      const name = duplicateKey ? `${safeName(duplicateKey)}.json` : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.json`
      const target = join(this.inboxDir, name)
      if (duplicateKey) {
        try {
          await readFile(target, 'utf8')
          return { written: false, reason: 'duplicate' }
        } catch (error) { if (!isEnoent(error)) throw error }
      }
      const body = JSON.stringify(record)
      if (Buffer.byteLength(body) > this.maxRecordBytes) return this.reject(RECORD_EXCEEDS_BYTE_BUDGET)
      const entries = await readdir(this.inboxDir)
      if (entries.length >= this.maxEntries) return this.reject('inbox entry budget reached')
      const temporary = `${target}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
      await writeFile(temporary, body, { mode: 0o600, flag: 'w', flush: true })
      await rename(temporary, target)
      return { written: true }
    } catch (error) {
      return { written: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private async reject(reason: string): Promise<{ written: boolean; reason: string }> {
    let evidenceFailure: string | undefined
    try {
      await mkdir(this.failedDir, { recursive: true })
      const failures = await readdir(this.failedDir)
      if (failures.length < this.maxFailed) {
        await writeFile(join(this.failedDir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`), JSON.stringify({ at: new Date().toISOString(), reason }), { mode: 0o600, flush: true })
      }
      const previous = await readOverflowCounter(this.overflowFile)
      await writeOverflowCounter(this.overflowFile, { count: previous + 1, at: new Date().toISOString(), reason })
    } catch (error) {
      evidenceFailure = error instanceof Error ? error.message : String(error)
    }
    return { written: false, reason: evidenceFailure ? `${reason}（overflow evidence failed: ${evidenceFailure}）` : reason }
  }
}

async function readOverflowCounter(file: string): Promise<number> {
  let text: string
  try { text = await readFile(file, 'utf8') }
  catch (error) { if (isEnoent(error)) return 0; throw error }
  try { return Number((JSON.parse(text) as { count?: number }).count ?? 0) }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    await quarantineOverflowCounter(file)
    return 0
  }
}

async function writeOverflowCounter(file: string, value: { count: number; at: string; reason: string }): Promise<void> {
  const temporary = `${file}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'w', flush: true })
  await rename(temporary, file)
}

async function quarantineOverflowCounter(file: string): Promise<void> {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 6)}`
  try { await rename(file, `${file}.corrupt-${stamp}`) }
  catch (error) { if (!isEnoent(error)) throw error }
}

export class InboxReader {
  private readonly root: string
  protected readonly inboxDir: string
  protected readonly claimedDir: string
  protected readonly failedDir: string
  private readonly overflowFile: string
  protected unsupportedKinds = 0

  constructor(options: InboxOptions) {
    this.root = options.root
    this.inboxDir = join(options.root, 'inbox')
    this.claimedDir = join(options.root, 'claimed')
    this.failedDir = join(options.root, 'failed')
    this.overflowFile = join(options.root, 'overflow.json')
  }

  async initialize(): Promise<void> {
    await mkdir(this.inboxDir, { recursive: true })
    await mkdir(this.claimedDir, { recursive: true })
    await mkdir(this.failedDir, { recursive: true })
  }

  counts(): Promise<InboxCounts> {
    return this.countsWith(this.unsupportedKinds)
  }

  private async countsWith(unsupported: number): Promise<InboxCounts> {
    const size = async (dir: string) => { try { return (await readdir(dir)).length } catch (error) { if (isEnoent(error)) return 0; throw error } }
    const overflow = await readOverflowCounter(this.overflowFile)
    return { inbox: await size(this.inboxDir), claimed: await size(this.claimedDir), failed: await size(this.failedDir), overflow, unsupportedKinds: unsupported }
  }

  async deliver(
    limit: number,
    supported: (value: Record<string, unknown>) => boolean,
    consume: (value: Record<string, unknown>) => Promise<boolean>,
    select: (name: string) => boolean = () => true,
  ): Promise<void> {
    await this.initialize()
    for (const dir of [this.claimedDir, this.inboxDir]) {
      const names = (await readdir(dir)).filter(name => name.endsWith('.json') && select(name)).sort().slice(0, limit)
      for (const name of names) {
        const file = join(dir, name)
        const contents = await readFile(file, 'utf8')
        let value: Record<string, unknown>
        try {
          value = JSON.parse(contents)
          if (!value || typeof value !== 'object' || !supported(value)) {
            this.unsupportedKinds++
            await rename(file, join(this.failedDir, name))
            continue
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          await rename(file, join(this.failedDir, name))
          continue
        }
        if (!await consume(value)) return
        await rm(file)
      }
      limit -= names.length
      if (!limit) return
    }
  }

  async pruneHistory(ttlMs: number, include: (name: string) => boolean = () => true): Promise<number> {
    let removed = 0
    const cutoff = Date.now() - ttlMs
    for (const dir of [this.inboxDir, this.claimedDir]) {
      const history = (await readdir(dir)).filter(name => name.endsWith('.json') && include(name)).sort()
      let excess = Math.max(0, history.length - Math.floor(MAX_ENTRIES / 2))
      for (const name of history) {
        const file = join(dir, name)
        if (excess <= 0 && (await stat(file)).mtimeMs >= cutoff) continue
        excess--
        await rm(file)
        removed++
      }
    }
    return removed
  }

  async pruneFailed(max = MAX_FAILED): Promise<number> {
    const names = await readdir(this.failedDir)
    const overflow = names.length - max
    if (overflow <= 0) return 0
    for (const name of names.sort().slice(0, overflow)) await rm(join(this.failedDir, name), { force: true })
    return overflow
  }

  get rootPath(): string {
    return this.root
  }
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96)
}
