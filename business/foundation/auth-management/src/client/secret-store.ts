// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { sourceKey } from '../contract.js'

export interface StoredCredentials {
  account: string
  password: string
  updatedAt: number
}

interface EncryptedEntry {
  iv: string
  tag: string
  ciphertext: string
  updatedAt: number
}

interface EncryptedStoreFile {
  schemaVersion: 1
  entries: Record<string, EncryptedEntry>
}

const KEY_FILE = 'vault.key'
const DATA_FILE = 'credentials.enc.json'

async function atomicWrite(file: string, content: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

function parseKey(raw: string): Buffer {
  const trimmed = raw.trim()
  if (!/^[a-f0-9]{64}$/i.test(trimmed)) throw new Error('invalid vault key format')
  return Buffer.from(trimmed, 'hex')
}

function sealEntry(key: Buffer, creds: StoredCredentials): EncryptedEntry {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ account: creds.account, password: creds.password }), 'utf8'),
    cipher.final(),
  ])
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    updatedAt: creds.updatedAt,
  }
}

function unsealEntry(key: Buffer, raw: unknown): StoredCredentials {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid encrypted credential entry')
  const entry = raw as Record<string, unknown>
  if (typeof entry.iv !== 'string' || typeof entry.tag !== 'string' || typeof entry.ciphertext !== 'string'
    || typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt)) {
    throw new Error('malformed encrypted credential entry')
  }
  const iv = Buffer.from(entry.iv, 'base64')
  const tag = Buffer.from(entry.tag, 'base64')
  const ciphertext = Buffer.from(entry.ciphertext, 'base64')
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) throw new Error('corrupt encrypted credential entry')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  const parsed = JSON.parse(plaintext) as Record<string, unknown>
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || typeof parsed.account !== 'string' || !parsed.account.trim() || parsed.account.length > 128
    || typeof parsed.password !== 'string' || !parsed.password || parsed.password.length > 256) {
    throw new Error('invalid decrypted credential payload')
  }
  return { account: parsed.account, password: parsed.password, updatedAt: entry.updatedAt }
}

async function readOptionalFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export class LocalSecretStore {
  private constructor(
    private readonly file: string,
    private readonly key: Buffer,
    private entries: Map<string, StoredCredentials>,
    private writes: Promise<void>,
  ) {}

  static async open(dataDir: string): Promise<LocalSecretStore> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const keyFile = join(dataDir, KEY_FILE)
    const dataFile = join(dataDir, DATA_FILE)
    const [rawKey, rawData] = await Promise.all([readOptionalFile(keyFile), readOptionalFile(dataFile)])
    if (rawKey === undefined && rawData === undefined) {
      const key = randomBytes(32)
      const empty: EncryptedStoreFile = { schemaVersion: 1, entries: {} }
      await atomicWrite(keyFile, key.toString('hex'))
      await atomicWrite(dataFile, JSON.stringify(empty))
      return new LocalSecretStore(dataFile, key, new Map(), Promise.resolve())
    }
    if (rawKey === undefined || rawData === undefined) {
      throw pluginStateError('auth secret store is incomplete: vault.key or credentials.enc.json is missing')
    }
    try {
      const key = parseKey(rawKey)
      const parsed = JSON.parse(rawData) as Partial<EncryptedStoreFile>
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
        throw new Error('invalid secret store schema')
      }
      const entries = new Map<string, StoredCredentials>()
      for (const [k, value] of Object.entries(parsed.entries)) {
        entries.set(sourceKey(k), unsealEntry(key, value))
      }
      return new LocalSecretStore(dataFile, key, entries, Promise.resolve())
    } catch (error) {
      throw pluginStateError(`auth secret store is damaged: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  get(key: string): StoredCredentials | undefined {
    const entry = this.entries.get(key)
    return entry ? { ...entry } : undefined
  }

  set(key: string, creds: { account: string; password: string }): Promise<void> {
    const validatedKey = sourceKey(key)
    const nextEntry: StoredCredentials = { account: creds.account, password: creds.password, updatedAt: Date.now() }
    return this.serialize(() => {
      const next = new Map(this.entries)
      next.set(validatedKey, nextEntry)
      return next
    })
  }

  remove(key: string): Promise<void> {
    const validatedKey = sourceKey(key)
    return this.serialize(() => {
      const next = new Map(this.entries)
      next.delete(validatedKey)
      return next
    })
  }

  private serialize(work: () => Map<string, StoredCredentials>): Promise<void> {
    const preceding = this.writes
    let release!: () => void
    this.writes = new Promise<void>(resolve => { release = resolve })
    return preceding.then(async () => {
      const next = work()
      const payload: EncryptedStoreFile = {
        schemaVersion: 1,
        entries: Object.fromEntries([...next.entries()].map(([k, value]) => [k, sealEntry(this.key, value)])),
      }
      await atomicWrite(this.file, JSON.stringify(payload))
      this.entries = next
    }).finally(release)
  }
}
