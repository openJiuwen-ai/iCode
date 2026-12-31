// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isValidRemoteEndpointId,
  type RemoteEndpointColor,
  type RemoteEndpointConfig,
  type RemoteEndpointInput,
  type RemoteEndpointKind,
  type RemoteSshAuthMode,
  type RemoteSshConfig,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'

const STORE_FILENAME = 'remote-endpoints.json'
const STORE_VERSION = 1

const VALID_KINDS = new Set<RemoteEndpointKind>(['container', 'linux-host'])
const VALID_COLORS = new Set<RemoteEndpointColor>(['slate', 'indigo', 'teal', 'amber', 'rose', 'emerald'])
const VALID_AUTH_MODES = new Set<RemoteSshAuthMode>(['key', 'password'])

export class RemoteEndpointStoreError extends Error {
  readonly code: string
  constructor(message: string, code = 'REMOTE_ENDPOINT_STORE_ERROR', cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'RemoteEndpointStoreError'
    this.code = code
  }
}

export interface RemoteEndpointStoreDocument {
  version: 1
  endpoints: RemoteEndpointConfig[]
  lastKnownInstanceIds: Record<string, string>
}

export interface RemoteEndpointRebuildCheck {
  rebuilt: boolean
  previousInstanceId?: string
}

export interface RemoteEndpointStore {
  readonly filePath: string
  load(): Promise<RemoteEndpointStoreDocument>
  list(): Promise<RemoteEndpointConfig[]>
  get(endpointId: string): Promise<RemoteEndpointConfig | undefined>
  upsert(input: RemoteEndpointInput): Promise<RemoteEndpointConfig>
  remove(endpointId: string): Promise<boolean>
  getLastKnownInstanceId(endpointId: string): Promise<string | undefined>
  setLastKnownInstanceId(endpointId: string, instanceId: string): Promise<void>
  detectRebuilt(endpointId: string, currentInstanceId: string): Promise<RemoteEndpointRebuildCheck>
}

async function retryWindowsTransient<T>(work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 1_000
  for (;;) {
    try {
      return await work()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= deadline) {
        throw error
      }
      await delay(50)
    }
  }
}

async function atomicWriteJsonFile(filePath: string, payload: RemoteEndpointStoreDocument): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  const serialized = `${JSON.stringify(payload, null, 2)}\n`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(serialized, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await retryWindowsTransient(() => rename(tempPath, filePath))
  } catch (error) {
    try {
      await unlink(tempPath)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `failed to persist ${filePath} and clean up temp file`)
      }
    }
    throw error
  }
}

function validateSshConfig(value: unknown, context: string): RemoteSshConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RemoteEndpointStoreError(`${context}: ssh config must be an object`, 'INVALID_ENDPOINT_CONFIG')
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.host !== 'string' || !raw.host.trim()) {
    throw new RemoteEndpointStoreError(`${context}: ssh.host must be a non-empty string`, 'INVALID_ENDPOINT_CONFIG')
  }
  const ssh: RemoteSshConfig = { host: raw.host.trim() }
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isSafeInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      throw new RemoteEndpointStoreError(`${context}: ssh.port must be an integer between 1 and 65535`, 'INVALID_ENDPOINT_CONFIG')
    }
    ssh.port = raw.port
  }
  for (const field of ['user', 'identityFile', 'proxyJump', 'sshConfigHost'] as const) {
    if (raw[field] !== undefined) {
      if (typeof raw[field] !== 'string') {
        throw new RemoteEndpointStoreError(`${context}: ssh.${field} must be a string`, 'INVALID_ENDPOINT_CONFIG')
      }
      const trimmed = raw[field].trim()
      if (trimmed) ssh[field] = trimmed
    }
  }
  if (raw.authMode !== undefined) {
    if (typeof raw.authMode !== 'string' || !VALID_AUTH_MODES.has(raw.authMode as RemoteSshAuthMode)) {
      throw new RemoteEndpointStoreError(`${context}: ssh.authMode must be 'key' or 'password'`, 'INVALID_ENDPOINT_CONFIG')
    }
    ssh.authMode = raw.authMode as RemoteSshAuthMode
  }
  return ssh
}

function validateEndpointConfig(value: unknown, index: number): RemoteEndpointConfig {
  const context = `endpoints[${index}]`
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RemoteEndpointStoreError(`${context} must be an object`, 'CORRUPTED_STORE')
  }
  const raw = value as Record<string, unknown>
  if (!isValidRemoteEndpointId(raw.id)) {
    throw new RemoteEndpointStoreError(`${context}.id is invalid: ${String(raw.id)}`, 'CORRUPTED_STORE')
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new RemoteEndpointStoreError(`${context}.name must be a non-empty string`, 'CORRUPTED_STORE')
  }
  if (typeof raw.kind !== 'string' || !VALID_KINDS.has(raw.kind as RemoteEndpointKind)) {
    throw new RemoteEndpointStoreError(`${context}.kind is invalid: ${String(raw.kind)}`, 'CORRUPTED_STORE')
  }
  if (typeof raw.color !== 'string' || !VALID_COLORS.has(raw.color as RemoteEndpointColor)) {
    throw new RemoteEndpointStoreError(`${context}.color is invalid: ${String(raw.color)}`, 'CORRUPTED_STORE')
  }
  if (typeof raw.allowAuthResolveEnv !== 'boolean') {
    throw new RemoteEndpointStoreError(`${context}.allowAuthResolveEnv must be a boolean`, 'CORRUPTED_STORE')
  }
  if (typeof raw.createdAt !== 'string' || !raw.createdAt) {
    throw new RemoteEndpointStoreError(`${context}.createdAt must be a non-empty ISO timestamp`, 'CORRUPTED_STORE')
  }
  if (typeof raw.updatedAt !== 'string' || !raw.updatedAt) {
    throw new RemoteEndpointStoreError(`${context}.updatedAt must be a non-empty ISO timestamp`, 'CORRUPTED_STORE')
  }
  const ssh = validateSshConfig(raw.ssh, context)
  return {
    id: raw.id,
    name: raw.name.trim(),
    kind: raw.kind as RemoteEndpointKind,
    color: raw.color as RemoteEndpointColor,
    ssh,
    allowAuthResolveEnv: raw.allowAuthResolveEnv,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

function parseStoreDocument(rawText: string, filePath: string): RemoteEndpointStoreDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new RemoteEndpointStoreError(
      `corrupted remote endpoints store JSON at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      'CORRUPTED_STORE',
      error,
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RemoteEndpointStoreError(`corrupted remote endpoints store at ${filePath}: root must be an object`, 'CORRUPTED_STORE')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== STORE_VERSION) {
    throw new RemoteEndpointStoreError(`unsupported remote endpoints store version at ${filePath}: ${String(record.version)}`, 'CORRUPTED_STORE')
  }
  if (!Array.isArray(record.endpoints)) {
    throw new RemoteEndpointStoreError(`corrupted remote endpoints store at ${filePath}: endpoints must be an array`, 'CORRUPTED_STORE')
  }

  const seenIds = new Set<string>()
  const endpoints: RemoteEndpointConfig[] = []
  for (let i = 0; i < record.endpoints.length; i += 1) {
    const endpoint = validateEndpointConfig(record.endpoints[i], i)
    if (seenIds.has(endpoint.id)) {
      throw new RemoteEndpointStoreError(`duplicate endpoint id in store: ${endpoint.id}`, 'CORRUPTED_STORE')
    }
    seenIds.add(endpoint.id)
    endpoints.push(endpoint)
  }

  const lastKnownInstanceIds: Record<string, string> = {}
  if (record.lastKnownInstanceIds !== undefined) {
    if (!record.lastKnownInstanceIds || typeof record.lastKnownInstanceIds !== 'object' || Array.isArray(record.lastKnownInstanceIds)) {
      throw new RemoteEndpointStoreError(`corrupted remote endpoints store at ${filePath}: lastKnownInstanceIds must be an object`, 'CORRUPTED_STORE')
    }
    for (const [key, value] of Object.entries(record.lastKnownInstanceIds as Record<string, unknown>)) {
      if (!isValidRemoteEndpointId(key) || typeof value !== 'string' || !value.trim()) {
        throw new RemoteEndpointStoreError(`corrupted lastKnownInstanceIds entry for ${key}`, 'CORRUPTED_STORE')
      }
      lastKnownInstanceIds[key] = value.trim()
    }
  }

  return {
    version: STORE_VERSION,
    endpoints,
    lastKnownInstanceIds,
  }
}

function generateEndpointId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const candidate = slug ? `${slug}-${suffix}` : `remote-${suffix}`
  return candidate
}

export function createRemoteEndpointStore(dataDir: string): RemoteEndpointStore {
  const filePath = join(dataDir, STORE_FILENAME)
  let writeChain: Promise<void> = Promise.resolve()

  const load = async (): Promise<RemoteEndpointStoreDocument> => {
    let text: string
    try {
      text = await retryWindowsTransient(() => readFile(filePath, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: STORE_VERSION, endpoints: [], lastKnownInstanceIds: {} }
      }
      throw error
    }
    return parseStoreDocument(text, filePath)
  }

  const mutate = <T>(fn: (doc: RemoteEndpointStoreDocument) => T | Promise<T>): Promise<T> => {
    const run = writeChain.then(async () => {
      const doc = await load()
      const result = await fn(doc)
      await atomicWriteJsonFile(filePath, doc)
      return result
    })
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    filePath,
    load,
    async list(): Promise<RemoteEndpointConfig[]> {
      const doc = await load()
      return doc.endpoints
    },
    async get(endpointId: string): Promise<RemoteEndpointConfig | undefined> {
      if (!isValidRemoteEndpointId(endpointId)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${endpointId}`, 'INVALID_ENDPOINT_ID')
      }
      const doc = await load()
      return doc.endpoints.find((entry) => entry.id === endpointId)
    },
    async upsert(input: RemoteEndpointInput): Promise<RemoteEndpointConfig> {
      if (typeof input.name !== 'string' || !input.name.trim()) {
        throw new RemoteEndpointStoreError('endpoint name must be a non-empty string', 'INVALID_ENDPOINT_CONFIG')
      }
      if (!VALID_KINDS.has(input.kind)) {
        throw new RemoteEndpointStoreError(`invalid endpoint kind: ${String(input.kind)}`, 'INVALID_ENDPOINT_CONFIG')
      }
      if (!VALID_COLORS.has(input.color)) {
        throw new RemoteEndpointStoreError(`invalid endpoint color: ${String(input.color)}`, 'INVALID_ENDPOINT_CONFIG')
      }
      const ssh = validateSshConfig(input.ssh, 'input')
      const id = input.id !== undefined ? input.id : generateEndpointId(input.name)
      if (!isValidRemoteEndpointId(id)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID')
      }

      return mutate((doc) => {
        const now = new Date().toISOString()
        const existingIndex = doc.endpoints.findIndex((entry) => entry.id === id)
        const existing = existingIndex >= 0 ? doc.endpoints[existingIndex] : undefined
        const record: RemoteEndpointConfig = {
          id,
          name: input.name.trim(),
          kind: input.kind,
          color: input.color,
          ssh,
          allowAuthResolveEnv: input.allowAuthResolveEnv ?? existing?.allowAuthResolveEnv ?? false,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        }
        if (existingIndex >= 0) {
          doc.endpoints[existingIndex] = record
        } else {
          doc.endpoints.push(record)
        }
        return record
      })
    },
    async remove(endpointId: string): Promise<boolean> {
      if (!isValidRemoteEndpointId(endpointId)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${endpointId}`, 'INVALID_ENDPOINT_ID')
      }
      return mutate((doc) => {
        const before = doc.endpoints.length
        doc.endpoints = doc.endpoints.filter((entry) => entry.id !== endpointId)
        delete doc.lastKnownInstanceIds[endpointId]
        return doc.endpoints.length < before
      })
    },
    async getLastKnownInstanceId(endpointId: string): Promise<string | undefined> {
      if (!isValidRemoteEndpointId(endpointId)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${endpointId}`, 'INVALID_ENDPOINT_ID')
      }
      const doc = await load()
      return doc.lastKnownInstanceIds[endpointId]
    },
    async setLastKnownInstanceId(endpointId: string, instanceId: string): Promise<void> {
      if (!isValidRemoteEndpointId(endpointId)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${endpointId}`, 'INVALID_ENDPOINT_ID')
      }
      const trimmed = instanceId.trim()
      if (!trimmed) {
        throw new RemoteEndpointStoreError('instanceId must be a non-empty string', 'INVALID_INSTANCE_ID')
      }
      await mutate((doc) => {
        if (!doc.endpoints.some((entry) => entry.id === endpointId)) {
          throw new RemoteEndpointStoreError(`unknown remote endpoint: ${endpointId}`, 'ENDPOINT_NOT_FOUND')
        }
        doc.lastKnownInstanceIds[endpointId] = trimmed
      })
    },
    async detectRebuilt(endpointId: string, currentInstanceId: string): Promise<RemoteEndpointRebuildCheck> {
      if (!isValidRemoteEndpointId(endpointId)) {
        throw new RemoteEndpointStoreError(`invalid endpoint id: ${endpointId}`, 'INVALID_ENDPOINT_ID')
      }
      const trimmed = currentInstanceId.trim()
      if (!trimmed) {
        throw new RemoteEndpointStoreError('currentInstanceId must be a non-empty string', 'INVALID_INSTANCE_ID')
      }
      const previousInstanceId = await this.getLastKnownInstanceId(endpointId)
      if (!previousInstanceId) {
        return { rebuilt: false }
      }
      return {
        rebuilt: previousInstanceId !== trimmed,
        previousInstanceId,
      }
    },
  }
}
