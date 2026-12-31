// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { atomicReadUtf8, atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { problemTriageStatuses, type ProblemTriageState, type ProblemTriageStatus } from '../../telemetry/contracts/evidence.js'

const SCHEMA_VERSION = 1
const MAX_TRIAGE_RECORDS = 5_000
const FINGERPRINT_RE = /^[a-f0-9]{64}$/
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

interface PersistedTriageFile {
  schemaVersion: 1
  items: ProblemTriageState[]
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await atomicWrite(filePath, JSON.stringify(payload, null, 2), 0o600)
}

function validateTriageState(raw: unknown): ProblemTriageState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid problem triage record')
  const item = raw as Record<string, unknown>
  if (typeof item.fingerprint !== 'string' || !FINGERPRINT_RE.test(item.fingerprint)
    || typeof item.status !== 'string' || !(problemTriageStatuses as readonly string[]).includes(item.status)
    || typeof item.updatedBy !== 'string' || !item.updatedBy
    || typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))) {
    throw new Error('corrupted problem triage record')
  }
  if (item.linkedTaskId !== undefined && (typeof item.linkedTaskId !== 'string' || !TASK_ID_RE.test(item.linkedTaskId))) {
    throw new Error('invalid linkedTaskId in problem triage store')
  }
  if (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > 500)) {
    throw new Error('invalid note in problem triage store')
  }
  return {
    fingerprint: item.fingerprint,
    status: item.status as ProblemTriageStatus,
    ...(item.linkedTaskId ? { linkedTaskId: item.linkedTaskId } : {}),
    ...(item.note ? { note: item.note } : {}),
    updatedBy: item.updatedBy,
    updatedAt: item.updatedAt,
  }
}

export interface ProblemTriageUpdateInput {
  fingerprint: string
  status: ProblemTriageStatus
  linkedTaskId?: string | null
  note?: string | null
}

export async function createProblemTriageStore(options: { filePath: string; now?: () => number }) {
  const now = options.now ?? (() => Date.now())
  const records = new Map<string, ProblemTriageState>()
  let writeChain = Promise.resolve()

  try {
    const raw = JSON.parse(await atomicReadUtf8(options.filePath)) as Partial<PersistedTriageFile>
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.items)) {
      throw new Error('invalid problem triage store schema')
    }
    for (const entry of raw.items) {
      const validated = validateTriageState(entry)
      records.set(validated.fingerprint, validated)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const persistSnapshot = async (staged: ReadonlyMap<string, ProblemTriageState>): Promise<Map<string, ProblemTriageState>> => {
    const capped = new Map(staged)
    if (capped.size > MAX_TRIAGE_RECORDS) {
      const ordered = [...capped.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      for (const stale of ordered.slice(MAX_TRIAGE_RECORDS)) capped.delete(stale.fingerprint)
    }
    const payload: PersistedTriageFile = {
      schemaVersion: SCHEMA_VERSION,
      items: [...capped.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
    }
    await atomicWriteJson(options.filePath, payload)
    return capped
  }

  const get = (fingerprint: string): ProblemTriageState | undefined => {
    const item = records.get(fingerprint)
    return item ? { ...item } : undefined
  }

  const list = (): ProblemTriageState[] =>
    [...records.values()].map(item => ({ ...item })).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const update = async (input: ProblemTriageUpdateInput, updatedBy: string): Promise<ProblemTriageState> => {
    if (typeof input.fingerprint !== 'string' || !FINGERPRINT_RE.test(input.fingerprint)) {
      throw new HttpError(400, '无效的问题指纹')
    }
    if (typeof input.status !== 'string' || !(problemTriageStatuses as readonly string[]).includes(input.status)) {
      throw new HttpError(400, '无效的问题处理状态')
    }
    let linkedTaskPatch: { set: boolean; value?: string } = { set: false }
    if (input.linkedTaskId === null || input.linkedTaskId === '') {
      linkedTaskPatch = { set: true, value: undefined }
    } else if (input.linkedTaskId !== undefined) {
      if (typeof input.linkedTaskId !== 'string') throw new HttpError(400, '关联任务 ID 必须为字符串')
      const trimmed = input.linkedTaskId.trim()
      if (!trimmed) {
        linkedTaskPatch = { set: true, value: undefined }
      } else {
        if (!TASK_ID_RE.test(trimmed)) throw new HttpError(400, '关联任务 ID 格式无效')
        linkedTaskPatch = { set: true, value: trimmed }
      }
    }
    let notePatch: { set: boolean; value?: string } = { set: false }
    if (input.note === null || input.note === '') {
      notePatch = { set: true, value: undefined }
    } else if (input.note !== undefined) {
      if (typeof input.note !== 'string') throw new HttpError(400, '备注必须为字符串')
      const trimmed = input.note.trim()
      if (trimmed.length > 500) throw new HttpError(400, '备注长度不能超过 500 字符')
      notePatch = { set: true, value: trimmed || undefined }
    }

    const run = writeChain.then(async () => {
      const existing = records.get(input.fingerprint)
      const linkedTaskId = linkedTaskPatch.set ? linkedTaskPatch.value : existing?.linkedTaskId
      const note = notePatch.set ? notePatch.value : existing?.note
      const next: ProblemTriageState = {
        fingerprint: input.fingerprint,
        status: input.status,
        ...(linkedTaskId ? { linkedTaskId } : {}),
        ...(note ? { note } : {}),
        updatedBy,
        updatedAt: new Date(now()).toISOString(),
      }
      const staged = new Map(records)
      staged.set(next.fingerprint, next)
      const committed = await persistSnapshot(staged)
      records.clear()
      for (const [key, value] of committed) records.set(key, value)
      return { ...next }
    })
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  const close = () => writeChain

  return { get, list, update, close }
}

export type ProblemTriageStore = Awaited<ReturnType<typeof createProblemTriageStore>>
