// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'

type Stage = 'create-unknown' | 'created' | 'send-unknown' | 'attention' | 'prepared' | 'open-unknown' | 'opened'
export interface PreparationJournalEntry {
  schemaVersion: 1
  requestDigest: string
  stage: Stage
  sessionId?: string
  promptDigest?: string
  diagnostic?: string
}
export interface PreparationPorts {
  authorize(): Promise<void>
  create(): Promise<string>
  beforePrepare?(sessionId: string): Promise<void>
  prepare(sessionId: string): Promise<{ status: 'prepared' } | { status: 'attention'; diagnostic: string }>
  open(sessionId: string): Promise<void>
}

const sha = (v: string) => createHash('sha256').update(v).digest('hex')
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !v.includes('\0')
const stages: Stage[] = ['create-unknown', 'created', 'send-unknown', 'attention', 'prepared', 'open-unknown', 'opened']
async function write(file: string, value: PreparationJournalEntry) {
  const temp = file + '.' + randomUUID()
  try {
    const handle = await open(temp, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await protectPrivatePath(temp)
    await rename(temp, file)
  } finally { await rm(temp, { force: true }) }
}
async function read(file: string): Promise<PreparationJournalEntry | undefined> {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > 8192) throw new Error('Invalid native preparation journal')
    const v = JSON.parse(await readFile(file, 'utf8')) as PreparationJournalEntry
    if (v.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(v.requestDigest) || !stages.includes(v.stage)
      || (v.stage === 'create-unknown' ? v.sessionId !== undefined : !identifier(v.sessionId))
      || v.promptDigest !== undefined && !/^[a-f0-9]{64}$/.test(v.promptDigest)
      || v.diagnostic !== undefined && (!identifier(v.diagnostic) || v.diagnostic.length > 2048)) throw new Error('Invalid native preparation journal')
    return v
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

export class NativePreparationPreCreateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'NativePreparationPreCreateError'
  }
}

export async function prepareNativeSession(directory: string, requestId: string, requestDigest: string, ports: PreparationPorts, until: 'created' | 'prepared' | 'opened' = 'opened', promptDigest?: string, allowed = { create: true, prepare: true }): Promise<PreparationJournalEntry> {
  if (!identifier(requestId) || !/^[a-f0-9]{64}$/.test(requestDigest)) throw new Error('Invalid native preparation identity')
  if (promptDigest !== undefined && !/^[a-f0-9]{64}$/.test(promptDigest)) throw new Error('Invalid native prompt digest')
  await ensurePrivateDirectory(directory)
  const file = join(directory, sha(requestId) + '.json'), release = await acquireProcessLock(file + '.lock')
  try {
    let record = await read(file)
    if (record && record.requestDigest !== requestDigest) throw new Error('Native preparation request identity changed')
    if (record?.promptDigest && promptDigest && record.promptDigest !== promptDigest) throw new Error('Native preparation prompt changed')
    if (!record) {
      if (!allowed.create) {
        await ports.authorize()
        throw new Error('Native preparation was not created for this request')
      }
      try {
        await ports.authorize()
      } catch (error) {
        throw new NativePreparationPreCreateError(error instanceof Error ? error.message : String(error), { cause: error })
      }
      record = { schemaVersion: 1, requestDigest, stage: 'create-unknown' }
      await write(file, record)
      let sessionId: string
      try {
        sessionId = await ports.create()
      } catch (error) {
        const diagnostic = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ').trim().slice(0, 200)
        try { if (diagnostic) await write(file, { ...record, diagnostic }) }
        catch (journalError) { throw new AggregateError([error, journalError], 'Native preparation failed and its diagnostic could not be recorded') }
        throw error
      }
      if (!identifier(sessionId)) throw new Error('Native create returned an invalid session identity')
      record = { ...record, sessionId, stage: 'created' }
      await write(file, record)
    } else {
      await ports.authorize()
    }
    if (record.stage === 'created' && until !== 'created' && allowed.prepare) {
      await ports.authorize()
      await ports.beforePrepare?.(record.sessionId!)
      record.stage = 'send-unknown'
      if (promptDigest) record.promptDigest = promptDigest
      await write(file, record)
      const result = await ports.prepare(record.sessionId!)
      if (result.status === 'attention') {
        if (!identifier(result.diagnostic) || result.diagnostic.length > 2048) throw new Error('Invalid preparation diagnostic')
        record = { ...record, stage: 'attention', diagnostic: result.diagnostic }
      } else if (result.status === 'prepared') record.stage = 'prepared'
      else throw new Error('Invalid native preparation result')
      await write(file, record)
    }
    if (record.stage === 'prepared' && until === 'opened') {
      await ports.authorize()
      record.stage = 'open-unknown'
      await write(file, record)
      await ports.open(record.sessionId!)
      record.stage = 'opened'
      await write(file, record)
    }
    return record
  } finally { release() }
}

export async function reconcileNativeTerminal(directory: string, requestId: string, requestDigest: string, ports: Pick<PreparationPorts, 'authorize'> & { isOpen(sessionId: string): Promise<boolean>; reopenIfExited?(sessionId: string): Promise<boolean> }): Promise<PreparationJournalEntry> {
  if (!identifier(requestId) || !/^[a-f0-9]{64}$/.test(requestDigest)) throw new Error('Invalid native preparation identity')
  const file = join(directory, sha(requestId) + '.json'), release = await acquireProcessLock(file + '.lock')
  try {
    await ports.authorize()
    const record = await read(file)
    if (!record || record.requestDigest !== requestDigest) throw new Error('Native preparation request identity changed')
    if (record.stage === 'open-unknown') {
      let opened = await ports.isOpen(record.sessionId!)
      if (!opened && ports.reopenIfExited) {
        await ports.authorize()
        opened = await ports.reopenIfExited(record.sessionId!)
      }
      if (opened) {
        await ports.authorize()
        record.stage = 'opened'
        await write(file, record)
      }
    }
    return record
  } finally { release() }
}

export async function inspectNativePreparation(directory: string, requestId: string, requestDigest: string, authorize: () => Promise<void>): Promise<PreparationJournalEntry | undefined> {
  if (!identifier(requestId) || !/^[a-f0-9]{64}$/.test(requestDigest)) throw new Error('Invalid native preparation identity')
  await ensurePrivateDirectory(directory)
  const file = join(directory, sha(requestId) + '.json'), release = await acquireProcessLock(file + '.lock')
  try {
    const record = await read(file)
    if (!record) return undefined
    if (record.requestDigest !== requestDigest) throw new Error('Native preparation request identity changed')
    await authorize()
    return record
  } finally { release() }
}
