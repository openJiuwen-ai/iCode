// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type { ChrysUpgradeOperation, UpgradeStep } from '../shared/chrys.js'
import { installationCheck } from './installation-verification.js'
import { renameWithTransientLockRetry } from './runtime-command.js'
import { acquireChrysLock } from './operation-lock.js'
import { rm, readFile, writeFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'

const preparation = ['pending', 'downloading', 'verified', 'waiting-for-idle']
const mutations = ['installing', 'uninstalling-previous', 'verifying', 'restoring-previous']
const outcomes = ['completed', 'failed', 'rolled-back', 'cancelled'] as const
const phases = [...preparation, ...mutations, 'pending-confirmation', ...outcomes]
const steps: Record<string, UpgradeStep> = {
  pending: 'prepare', downloading: 'download', verified: 'download', 'waiting-for-idle': 'wait',
  installing: 'install', 'uninstalling-previous': 'remove', verifying: 'verify', 'restoring-previous': 'restore',
  'pending-confirmation': 'verify', completed: 'verify', failed: 'install', 'rolled-back': 'restore', cancelled: 'prepare',
}
const previousSteps = { prepare: 'pending', download: 'downloading', wait: 'waiting-for-idle', install: 'installing', remove: 'uninstalling-previous', verify: 'verifying', restore: 'restoring-previous' }
type OldRecord = Omit<ChrysUpgradeOperation, 'state' | 'result' | 'step' | 'failedStep'> & { phase: string; lastRecordedPhase?: string; failedPhase?: string }

function convertIssues(record: OldRecord | ChrysUpgradeOperation, direction: 'upgrade' | 'rollback') {
  for (const item of new Set([record, record.control, ...record.controls ?? []])) {
    if (!item?.issue) continue
    const issue = item.issue as typeof item.issue & { phase?: string }
    if (direction === 'upgrade') {
      if (!issue.phase || !phases.includes(issue.phase)) throw pluginStateError('invalid iCode operation history issue')
      issue.step = steps[issue.phase]
      delete issue.phase
    } else {
      issue.phase = previousSteps[issue.step]
      Reflect.deleteProperty(issue, 'step')
    }
  }
}

function convertRecord(input: OldRecord, index: number, all: OldRecord[]): ChrysUpgradeOperation {
  const { phase, lastRecordedPhase, failedPhase, ...fields } = structuredClone(input)
  const result = outcomes.find(value => value === phase)
  if (!phases.includes(phase) || [lastRecordedPhase, failedPhase].some(value => value !== undefined && !phases.includes(value))
    || result && !fields.completedAt || fields.confirmation && fields.confirmation.outcome !== phase
    || phase === 'completed' && fields.actualVersion !== fields.toVersion
    || phase === 'rolled-back' && (!fields.fromVersion || fields.fromVersion !== fields.actualVersion)
    || fields.proof?.preparationOnly && [phase, lastRecordedPhase, failedPhase].some(value => value && mutations.includes(value))
    || !result && index < all.length - 1 && !(phase === 'pending-confirmation' && all.slice(index + 1).some(next => next.checkOf === fields.id || next.recoveryOf === fields.id)))
    throw pluginStateError('invalid iCode operation history')
  convertIssues({ ...fields, phase }, 'upgrade')
  const stage = failedPhase ?? lastRecordedPhase ?? phase
  const failedStep = fields.proof?.preparationOnly && stage === 'failed' ? 'prepare' : steps[stage]
  const op: ChrysUpgradeOperation = { ...fields, state: 'installing' }
  if (failedPhase) op.failedStep = failedStep
  if (result && fields.cleanupComplete !== false && fields.installationEffect !== 'unverified' && !(phase === 'failed' && fields.cleanupComplete !== true && preparation.includes(stage))) {
    op.state = 'finished'
    op.result = result
  } else if ((preparation.includes(phase) || phase === 'pending-confirmation' || phase === 'failed' && fields.cleanupComplete !== true)
    && (preparation.includes(stage) || fields.proof?.preparationOnly && stage === 'failed')
    && ![failedPhase, lastRecordedPhase].some(value => value && mutations.includes(value))
    && !fields.confirmation && !fields.recoveryTarget && !fields.recoveryOf && !fields.recoveryPath && !fields.checkOf && !fields.actualVersion
    && (!fields.proof || fields.proof.preparationOnly) && !['target-verified', 'previous-restored'].includes(fields.installationEffect ?? '')) {
    Object.assign(op, { state: 'finished', result: 'failed', failedStep, cleanupComplete: true,
      installationEffect: 'unchanged', completedAt: fields.completedAt ?? fields.updatedAt ?? fields.startedAt })
  } else {
    op.failedStep = failedStep
    op.installationEffect = 'unverified'
    op.cleanupComplete = false
  }
  if (op.state !== 'finished' || op.failedStep !== 'wait') delete op.idleWait
  return op
}

function rollbackRecord(record: ChrysUpgradeOperation) {
  const { state, result, failedStep, ...fields } = structuredClone(record)
  const phase = state === 'finished' ? result! : 'pending-confirmation'
  const old: OldRecord = { ...fields, phase: fields.confirmation?.outcome ?? phase, failedPhase: failedStep && previousSteps[failedStep] }
  convertIssues(old, 'rollback')
  return old
}

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
async function optionalFile(file: string) {
  try { return await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
function parseHistory(raw: string) {
  try { return JSON.parse(raw) }
  catch (error) { throw pluginStateError(`iCode operation history is damaged: ${String(error)}`) }
}
async function replaceFile(path: string, bytes: string) {
  await writeFile(`${path}.tmp`, bytes, { mode: 0o600, flush: true })
  await renameWithTransientLockRetry(`${path}.tmp`, path)
}

function rollbackHistory(records: ChrysUpgradeOperation[]) {
  const last = records.at(-1)
  if (last && (last.state !== 'finished' || last.control?.state === 'running')) return undefined
  return JSON.stringify(records.map(rollbackRecord))
}

export async function publishUpgradeHistory(file: string, records: ChrysUpgradeOperation[], migration?: { source?: string; initial: boolean; stable: boolean }) {
  const legacy = join(dirname(file), 'history.json')
  const source = migration ? migration.source : await optionalFile(legacy)
  const rollback = migration?.stable ? source : rollbackHistory(records)
  const bytes = JSON.stringify({ schemaVersion: 2, records, rollbackDigest: rollback && digest(rollback) })
  const pending = migration?.initial || source !== undefined && source !== rollback
  if (pending) await replaceFile(file + '.pending', JSON.stringify({ source: source === undefined ? null : digest(source), target: digest(bytes), initial: migration?.initial }))
  if (migration?.initial) await replaceFile(join(dirname(file), 'history.v1.json'), source ?? '[]')
  await replaceFile(file, bytes)
  if (source !== rollback) {
    if (rollback === undefined) await rm(legacy, { force: true })
    else await replaceFile(legacy, rollback)
  }
  if (pending) await rm(file + '.pending', { force: true })
}

export async function openUpgradeHistory(file: string, fresh: boolean, validate: (records: ChrysUpgradeOperation[]) => void): Promise<ChrysUpgradeOperation[]> {
  const legacy = join(dirname(file), 'history.json')
  const raw = await optionalFile(file)
  const source = await optionalFile(legacy)
  const archive = join(dirname(file), 'history.v1.json')
  const marker = await optionalFile(file + '.pending')
  const pending = marker === undefined ? undefined : parseHistory(marker)
  const sameSource = pending?.source === (source === undefined ? null : digest(source))
  let previous: ChrysUpgradeOperation[] = []
  let previousDigest: string | undefined
  if (raw !== undefined) {
    const stored = parseHistory(raw)
    if (stored?.schemaVersion !== 2 || !Array.isArray(stored.records)) throw pluginStateError('unsupported iCode history schema')
    validate(stored.records)
    const matches = stored.rollbackDigest === (source === undefined ? undefined : digest(source))
    if (matches || source === undefined || sameSource && pending.target === digest(raw)) {
      if (!matches) {
        const receipt = rollbackHistory(stored.records)
        if ((receipt && digest(receipt)) !== stored.rollbackDigest) throw pluginStateError('missing iCode rollback history')
        if (receipt === undefined) await rm(legacy, { force: true })
        else await replaceFile(legacy, receipt)
      }
      if (pending) await rm(file + '.pending', { force: true })
      return stored.records
    }
    if (pending && !sameSource || !stored.rollbackDigest || stored.records.at(-1)?.state === 'installing') throw pluginStateError('conflicting iCode history during recovery')
    previous = stored.records
    previousDigest = stored.rollbackDigest
  }
  if (raw === undefined && !(sameSource && pending.initial) && (!fresh && source === undefined || await optionalFile(archive) !== undefined)) throw pluginStateError('iCode operation history is missing from initialized storage')
  const records = source === undefined ? [] : parseHistory(source)
  if (!Array.isArray(records) || records.some(item => !item || typeof item !== 'object' || !Array.isArray(item.controls ?? [])))
    throw pluginStateError('invalid iCode operation history')
  const prefix = previousDigest && digest(JSON.stringify(records.slice(0, previous.length))) === previousDigest ? previous : []
  const converted = records.map((record, index) => prefix[index] ?? convertRecord(record, index, records))
  for (const [index, record] of previous.entries()) {
    const next = converted[index]
    if (isDeepStrictEqual(record, next)) continue
    if (index === previous.length - 1 && next?.abandonedAt && !record.abandonedAt && (next.revision ?? 0) > (record.revision ?? 0)
      && isDeepStrictEqual({ ...record, abandonedAt: next.abandonedAt, updatedAt: next.updatedAt, revision: next.revision }, next)) continue
    throw pluginStateError('conflicting iCode operation history after rollback')
  }
  const latest = converted.at(-1)
  if (latest?.confirmation) converted.push(installationCheck(latest))
  validate(converted)
  const last = records.at(-1)
  const lock = last?.installationEntry && !outcomes.includes(last.phase) && await stat(dirname(last.installationEntry)).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error
    return false
  }) ? await acquireChrysLock(join(dirname(last.installationEntry), '.chrys-management.lock')) : undefined
  try {
    if (await optionalFile(legacy) !== source || await optionalFile(file) !== raw) throw pluginStateError('iCode operation history changed during migration')
    const stable = Boolean(last && outcomes.includes(last.phase) && converted.at(-1)?.state === 'finished' && last.control?.state !== 'running')
    await publishUpgradeHistory(file, converted, { source, initial: raw === undefined, stable })
    return converted
  } finally { await lock?.() }
}
