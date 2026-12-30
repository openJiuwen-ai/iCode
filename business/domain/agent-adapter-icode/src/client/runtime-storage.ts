// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launcherName, sameHostPath } from './installation-path.js'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, readlink, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { removeContainedPath } from '@icode-teams/plugin-sdk/node/permissions'
import { upgradeSteps, isChrysPlatform, isVersion, type ChrysUpgradeOperation, type ChrysInstallationProof, type UpgradeStep } from '../shared/chrys.js'
import { readdirWithTransientLockRetry, sha256File } from './runtime-command.js'
import { assertSafeDirectoryMutation, installationIssue, InstallationCheckError, directoryIdentity, optionalLauncherIdentity, verifyDataIdentity } from './installation-verification.js'
import { openUpgradeHistory, publishUpgradeHistory } from './upgrade-migration.js'

export class OperationSaveError extends Error {}
export const maxProcessResults = 512
export const maxOperationControls = 128

function interruptControls(op: ChrysUpgradeOperation) {
  for (const control of [op.control, ...op.controls ?? []]) {
    if (control?.state === 'running') {
      control.state = 'unknown'
      control.error = '前次操作未保存结果，请检查安装状态'
    }
  }
}

export function interruptedOperation(record: ChrysUpgradeOperation): ChrysUpgradeOperation {
  const op = structuredClone(record)
  interruptControls(op)
  if (op.state !== 'preparing') return op
  if (op.recoveryOf) return { ...op, state: 'installing' }
  return { ...op, state: 'finished', result: 'failed', installationEffect: 'unchanged',
    cleanupComplete: true, completedAt: op.updatedAt ?? op.startedAt, error: op.error ?? '客户端已重启，升级被中断' }
}

export function markResultSaveFailure(op: ChrysUpgradeOperation, message: string) {
  interruptControls(op)
  Object.assign(op, { state: 'installing', installationEffect: 'unverified', step: undefined, result: undefined,
    completedAt: undefined, error: message.slice(0, 2048) } satisfies Partial<ChrysUpgradeOperation>)
}

export interface InstallTargetRecord { entry?: unknown; root?: unknown; previous?: unknown }

export function absolutePair(value: unknown): { entry: string; root: string } | undefined {
  const pair = value as { entry?: unknown; root?: unknown } | undefined
  return pair && typeof pair.entry === 'string' && isAbsolute(pair.entry) && typeof pair.root === 'string' && isAbsolute(pair.root)
    ? { entry: resolve(pair.entry), root: resolve(pair.root) } : undefined
}

export async function readInstallTarget(dataDir: string): Promise<InstallTargetRecord | undefined> {
  try { return JSON.parse(await readFile(join(dataDir, 'install-target.json'), 'utf8')) as InstallTargetRecord }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function recordedInstallTarget(dataDir: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const record = await readInstallTarget(dataDir)
  if (record === undefined) return undefined
  try {
    if (typeof record.entry !== 'string' || !isAbsolute(record.entry)) throw new Error('invalid recorded iCode installation target')
    const name = launcherName(record.entry, platform)
    if (!['icode.exe', 'chrys.exe', 'icode', 'chrys'].includes(name) || platform === 'win32' && !name.endsWith('.exe')) return undefined
    return resolve(record.entry)
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error))
  }
}

export async function recordedInstallationRootFor(dataDir: string, entry: string): Promise<string | undefined> {
  const record = await readInstallTarget(dataDir)
  if (!record) return undefined
  if (typeof record.entry === 'string' && isAbsolute(record.entry) && sameHostPath(resolve(record.entry), resolve(entry)))
    return typeof record.root === 'string' && isAbsolute(record.root) ? resolve(record.root) : undefined
  const previous = absolutePair(record.previous)
  return previous !== undefined && sameHostPath(previous.entry, resolve(entry)) ? previous.root : undefined
}

export async function writeInstallTarget(dataDir: string, entry: string, root?: string, previous?: { entry: string; root: string }): Promise<void> {
  const saved = join(dataDir, 'install-target.json')
  const temporary = `${saved}.${randomUUID()}`
  try { await writeFile(temporary, JSON.stringify({ entry, ...(root ? { root } : {}), ...(previous ? { previous } : {}) }), { mode: 0o600, flag: 'wx' }); await rename(temporary, saved) }
  finally { await rm(temporary, { force: true }) }
}

export async function saveInstallTarget(dataDir: string, entry: string, root?: string): Promise<void> {
  const recorded = await readInstallTarget(dataDir)
  const recordedEntry = recorded && typeof recorded.entry === 'string' && isAbsolute(recorded.entry) ? resolve(recorded.entry) : undefined
  const recordedRoot = recorded && typeof recorded.root === 'string' && isAbsolute(recorded.root) ? resolve(recorded.root) : undefined
  const sameEntry = recordedEntry !== undefined && sameHostPath(recordedEntry, resolve(entry))
  const kept = sameEntry ? recordedRoot : undefined
  const targetRoot = root ?? kept
  const sameRoot = targetRoot !== undefined && sameHostPath(recordedRoot, resolve(targetRoot))
  const previous = sameEntry || sameRoot ? absolutePair(recorded?.previous) : absolutePair(recorded)
  await writeInstallTarget(dataDir, entry, targetRoot, previous)
}

export async function restoreInstallTarget(dataDir: string, platform: NodeJS.Platform, record: InstallTargetRecord | undefined): Promise<void> {
  const names = platform === 'win32' ? ['icode.exe', 'chrys.exe'] : ['icode', 'chrys']
  const entry = record && typeof record.entry === 'string' && isAbsolute(record.entry) && names.includes(launcherName(record.entry, platform)) ? resolve(record.entry) : undefined
  if (!record || entry === undefined) {
    await rm(join(dataDir, 'install-target.json'), { force: true })
    return
  }
  const root = typeof record.root === 'string' && isAbsolute(record.root) ? resolve(record.root) : undefined
  await writeInstallTarget(dataDir, entry, root, absolutePair(record.previous))
}

export async function clearInstallTargetOnUninstall(dataDir: string, removedBinary: string): Promise<void> {
  const record = await readInstallTarget(dataDir).catch(error => error instanceof SyntaxError ? 'damaged' as const : 'unreadable' as const)
  const recordedEntry = record && typeof record === 'object' && typeof record.entry === 'string' && isAbsolute(record.entry) ? resolve(record.entry) : undefined
  const keepRecord = (recordedEntry !== undefined && !sameHostPath(recordedEntry, resolve(removedBinary))) || record === 'unreadable'
  const previous = keepRecord ? undefined : absolutePair(record && typeof record === 'object' ? record.previous : undefined)
  if (previous) await writeInstallTarget(dataDir, previous.entry, previous.root)
  else if (!keepRecord) await rm(join(dataDir, 'install-target.json'), { force: true })
}

export const MAX_IDLE_WAIT_BLOCKERS = 64
export const MAX_BLOCKER_EXECUTABLE_LENGTH = 256

export function boundIdleWaitBlockers(blockers: NonNullable<ChrysUpgradeOperation['idleWait']>['blockers']): NonNullable<ChrysUpgradeOperation['idleWait']>['blockers'] {
  return blockers.slice(0, MAX_IDLE_WAIT_BLOCKERS).map(blocker => ({
    ...blocker,
    executable: blocker.executable.slice(0, MAX_BLOCKER_EXECUTABLE_LENGTH),
    ...(blocker.sessions ? { sessions: blocker.sessions.slice(0,512) } : {}),
  }))
}

function limitHistoryTitles(record: ChrysUpgradeOperation) {
  for (const row of record.idleWait?.blockers ?? []) {
    for (const session of row.sessions ?? []) {
      if (typeof session.title === 'string' && session.title.length > 4096) session.title = session.title.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, '')
    }
  }
}

export async function restoreOperationHistory(historyFile: string, createdDirectory: string | undefined) {
  const records = await openUpgradeHistory(historyFile, Boolean(createdDirectory), validateOperationHistory)
  for (const record of records) {
    Reflect.deleteProperty(record, 'preparationStage')
    if (record.idleWait) Reflect.deleteProperty(record.idleWait, 'totalProcesses')
    limitHistoryTitles(record)
  }
  return records
}

function validateOperationHistory(records: ChrysUpgradeOperation[]) {
  if (!Array.isArray(records) || records.some(record => !record || typeof record.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(record.id)
    || !isVersion(record.toVersion) || !['preparing','installing','finished'].includes(record.state)
    || record.state === 'finished' && (!['completed','rolled-back','failed','cancelled'].includes(record.result!) || record.cleanupComplete === false || record.installationEffect === 'unverified')
    || record.state !== 'finished' && record.result !== undefined || record.step !== undefined
    || record.state === 'preparing' && (record.recoveryTarget && !record.recoveryOf || record.proof && !record.proof.preparationOnly)
    || typeof record.startedAt !== 'string' || !Number.isFinite(Date.parse(record.startedAt))
    || record.fromVersion !== undefined && !isVersion(record.fromVersion) || record.actualVersion !== undefined && !isVersion(record.actualVersion)
    || record.updatedAt !== undefined && (typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) || record.completedAt !== undefined && (typeof record.completedAt !== 'string' || !Number.isFinite(Date.parse(record.completedAt)))
    || record.result === 'completed' && record.actualVersion !== record.toVersion || record.result === 'rolled-back' && (!record.fromVersion || record.actualVersion !== record.fromVersion)
    || 'preparationStage' in record && !['checking-sessions', 'waiting-sessions', 'preparing-install'].includes(String(record.preparationStage))
    || record.idleWait !== undefined && (!record.idleWait || typeof record.idleWait.owner !== 'string' || !record.idleWait.owner
      || [record.idleWait.totalSessions, (record.idleWait as { totalProcesses?: number }).totalProcesses].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      || !Number.isFinite(Date.parse(record.idleWait.startedAt)) || !Number.isFinite(Date.parse(record.idleWait.deadline)) || !Number.isFinite(Date.parse(record.idleWait.checkedAt))
      || !Array.isArray(record.idleWait.blockers) || record.idleWait.blockers.length > MAX_IDLE_WAIT_BLOCKERS || record.idleWait.blockers.some(blocker => !blocker || !Number.isSafeInteger(blocker.pid) || blocker.pid < 0
        || typeof blocker.executable !== 'string' || blocker.executable.length > MAX_BLOCKER_EXECUTABLE_LENGTH || !['launcher', 'runtime', 'command', 'process-name', 'injected', 'descendant'].includes(blocker.reason)
        || blocker.canTerminate !== undefined && typeof blocker.canTerminate !== 'boolean'
        || blocker.parentPid !== undefined && (!Number.isSafeInteger(blocker.parentPid) || blocker.parentPid < 0)
        || ['executablePath', 'userId', 'createdAt', 'installationEntry', 'protectedReason'].some(key => { const value = blocker[key as keyof typeof blocker]; return value !== undefined && (typeof value !== 'string' || value.length > 32768) })
        || blocker.sessions !== undefined && (!Array.isArray(blocker.sessions) || blocker.sessions.length > 512 || blocker.sessions.some(session => !session || typeof session.id !== 'string' || session.id.length > 512 || ['title','cwd','metadataError'].some(key => { const value = session[key as keyof typeof session]; return value !== undefined && (typeof value !== 'string' || value.length > 32768) })))))
    || record.requestId !== undefined && !validOperationId(record.requestId)
    || record.abandonedAt !== undefined && (typeof record.abandonedAt !== 'string' || !Number.isFinite(Date.parse(record.abandonedAt)))
    || record.retryOf !== undefined && !validOperationId(record.retryOf)
    || record.revision !== undefined && (!Number.isSafeInteger(record.revision) || record.revision < 1)
    || record.recoveryOf !== undefined && (!validOperationId(record.recoveryOf) || !records.some(parent => parent.id === record.recoveryOf && parent.id !== record.id && parent.state !== 'preparing' && parent.toVersion === record.toVersion))
    || record.checkOf !== undefined && (!validOperationId(record.checkOf) || !records.some(parent => parent.id === record.checkOf && parent.id !== record.id && parent.toVersion === record.toVersion))
    || record.proof !== undefined && (!record.proof || typeof record.proof.entry !== 'string' || !isAbsolute(record.proof.entry) || typeof record.proof.directory !== 'string' || !record.proof.directory
      || record.proof.launcher !== null && (typeof record.proof.launcher !== 'string' || !record.proof.launcher)
      || !validOperationId(record.proof.dataOperationId) || !['unchanged','target-verified','previous-restored'].includes(record.proof.effect)
      || record.proof.preparationOnly !== undefined && (record.proof.preparationOnly !== true || record.proof.effect !== 'unchanged'
        || record.result === 'completed' || record.result === 'rolled-back')
      || record.proof.version !== undefined && !isVersion(record.proof.version)
      || record.proof.root !== undefined && (typeof record.proof.root !== 'string' || !isAbsolute(record.proof.root))
      || record.proof.runtime !== undefined && record.proof.runtime !== null && typeof record.proof.runtime !== 'string'
      || record.proof.dataIdentity !== undefined && !validDataIdentity(record.proof.dataIdentity)
      || record.proof.dataPaths !== undefined && (!record.proof.dataPaths || typeof record.proof.dataPaths.config !== 'string' || !isAbsolute(record.proof.dataPaths.config) || typeof record.proof.dataPaths.sessionRoot !== 'string' || !isAbsolute(record.proof.dataPaths.sessionRoot)))
    || record.verificationScope !== undefined && record.verificationScope !== 'installation'
    || record.connectionWarning !== undefined && (typeof record.connectionWarning !== 'string' || record.connectionWarning.length > 2048)
    || record.cleanupIssue !== undefined && !validIssue(record.cleanupIssue)
    || record.cleanupWarning !== undefined && !validIssue(record.cleanupWarning)
    || record.recoveryIssue !== undefined && !validIssue(record.recoveryIssue)
    || record.issue !== undefined && !validIssue(record.issue)
    || record.recoveryTarget !== undefined && (!record.recoveryTarget || typeof record.recoveryTarget.entry !== 'string' || !isAbsolute(record.recoveryTarget.entry)
      || record.recoveryTarget.root !== undefined && (typeof record.recoveryTarget.root !== 'string' || !isAbsolute(record.recoveryTarget.root))
      || record.recoveryTarget.dataOperationId !== undefined && !validOperationId(record.recoveryTarget.dataOperationId)
      || record.recoveryTarget.dataIdentity !== undefined && !validDataIdentity(record.recoveryTarget.dataIdentity)
      || record.recoveryTarget.identity !== undefined && (!record.recoveryTarget.identity || typeof record.recoveryTarget.identity.directory !== 'string' || !record.recoveryTarget.identity.directory || record.recoveryTarget.identity.launcher !== null && typeof record.recoveryTarget.identity.launcher !== 'string')
      || record.recoveryTarget.dataPaths !== undefined && (!record.recoveryTarget.dataPaths || !validOperationId(record.recoveryTarget.dataOperationId) || typeof record.recoveryTarget.dataPaths.config !== 'string' || !isAbsolute(record.recoveryTarget.dataPaths.config) || typeof record.recoveryTarget.dataPaths.sessionRoot !== 'string' || !isAbsolute(record.recoveryTarget.dataPaths.sessionRoot)))
    || record.repair !== undefined && typeof record.repair !== 'boolean'
    || record.cleanupComplete !== undefined && typeof record.cleanupComplete !== 'boolean'
    || record.installationEffect !== undefined && !['unchanged', 'target-verified', 'previous-restored', 'unverified'].includes(record.installationEffect)
    || record.resultEntry !== undefined && (typeof record.resultEntry !== 'string' || !isAbsolute(record.resultEntry))
    || record.launcherSha256 !== undefined && (typeof record.launcherSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.launcherSha256))
    || record.control !== undefined && !validControl(record.control)
    || record.controls !== undefined && (!Array.isArray(record.controls) || record.controls.length > maxOperationControls || record.controls.some(control => !validControl(control)) || new Set(record.controls.map(control => control.id)).size !== record.controls.length)
    || record.state === 'finished' && !record.completedAt || record.failedStep !== undefined && !upgradeSteps.includes(record.failedStep)
    || record.installationEntry !== undefined && (typeof record.installationEntry !== 'string' || !isAbsolute(record.installationEntry))
    || record.recoveryPath !== undefined && (typeof record.recoveryPath !== 'string' || !isAbsolute(record.recoveryPath))
    || record.error !== undefined && (typeof record.error !== 'string' || record.error.length > 2048)
    || record.confirmation !== undefined && (!record.confirmation || record.confirmation.source !== 'local-operator'
      || !['completed', 'rolled-back', 'failed'].includes(record.confirmation.outcome) || record.result !== undefined && record.confirmation.outcome !== record.result
      || typeof record.confirmation.evidence !== 'string' || !record.confirmation.evidence.trim() || record.confirmation.evidence.length > 1024
      || typeof record.confirmation.expectedUpdatedAt !== 'string' || typeof record.confirmation.confirmedAt !== 'string'
      || !Number.isFinite(Date.parse(record.confirmation.expectedUpdatedAt)) || !Number.isFinite(Date.parse(record.confirmation.confirmedAt))
      || record.confirmation.confirmedAt !== record.completedAt)
    || record.artifact !== undefined && (!record.artifact || !isChrysPlatform(record.artifact.platform) || record.artifact.id !== `${record.toVersion}:${record.artifact.platform}`
      || !/^[a-f0-9]{64}$/.test(record.artifact.sha256) || !Number.isSafeInteger(record.artifact.size) || record.artifact.size < 0))
    || records.slice(0, -1).some((record, index) => record.state !== 'finished' && !(record.state === 'installing' && records.slice(index+1).some(next => next.recoveryOf === record.id || next.checkOf === record.id)))
    || new Set(records.map(record => record.id)).size !== records.length || !validEvidenceLineage(records)) throw pluginStateError('invalid iCode operation history')
}

function validEvidenceLineage(records: ChrysUpgradeOperation[]): boolean {
  const seen = new Map<string, Set<string>>()
  for (const record of records) {
    const ancestors = new Set([record.id])
    for (const parent of [record.recoveryOf, record.checkOf]) {
      if (!parent) continue
      const chain = seen.get(parent)
      if (!chain) return false
      for (const id of chain) ancestors.add(id)
    }
    for (const id of [record.proof?.dataOperationId, record.recoveryTarget?.dataOperationId]) if (id && !ancestors.has(id)) return false
    seen.set(record.id, ancestors)
  }
  return true
}

const validOperationId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
const validDataIdentity = (value: NonNullable<NonNullable<ChrysUpgradeOperation['proof']>['dataIdentity']>) => value && ['config', 'sessionRoot'].every(key => { const identity = value[key as keyof typeof value]; return identity === null || typeof identity === 'string' && identity.length > 0 && identity.length <= 32768 })
function validIssue(issue: NonNullable<ChrysUpgradeOperation['issue']>) {
  return issue && typeof issue.code === 'string' && issue.code.length <= 128 && upgradeSteps.includes(issue.step) && typeof issue.message === 'string' && issue.message.length <= 2048 && typeof issue.guidance === 'string' && issue.guidance.length <= 2048
    && [issue.path, issue.sourcePath, issue.destinationPath].every(value => value === undefined || typeof value === 'string' && value.length <= 32768)
    && [issue.syscall, issue.systemCode].every(value => value === undefined || typeof value === 'string' && value.length <= 128)
    && (issue.changedFiles === undefined || Array.isArray(issue.changedFiles) && issue.changedFiles.length <= 128 && issue.changedFiles.every(path => typeof path === 'string' && path.length <= 32768))
}
function validControl(control: NonNullable<ChrysUpgradeOperation['control']>) {
  return Boolean(control && validOperationId(control.id) && ['cancel', 'terminate', 'reconcile'].includes(control.kind) && ['running', 'completed', 'failed', 'unknown'].includes(control.state)
    && typeof control.startedAt === 'string' && Number.isFinite(Date.parse(control.startedAt))
    && (control.completedAt === undefined || typeof control.completedAt === 'string' && Number.isFinite(Date.parse(control.completedAt)))
    && (control.error === undefined || typeof control.error === 'string' && control.error.length <= 2048)
    && (control.issue === undefined || validIssue(control.issue))
    && (control.results === undefined || Array.isArray(control.results) && control.results.length <= maxProcessResults && control.results.every(row => row && Number.isSafeInteger(row.pid) && row.pid > 0 && ['exited', 'terminated', 'failed'].includes(row.state) && (row.error === undefined || typeof row.error === 'string' && row.error.length <= 512))))
}

export async function saveOperationHistory(historyFile: string, history: Map<string, ChrysUpgradeOperation>, operation: ChrysUpgradeOperation): Promise<void> {
  const copy = structuredClone(operation)
  delete copy.step
  if (copy.state !== 'finished' || copy.failedStep !== 'wait') delete copy.idleWait
  const records = [...history.values()].filter(record => record.id !== operation.id)
  limitHistoryTitles(copy)
  records.push(copy)
  validateOperationHistory(records)
  try {
    await publishUpgradeHistory(historyFile, records)
  } catch (error) { throw new OperationSaveError(`iCode operation persistence failed (${(error as NodeJS.ErrnoException).code ?? 'write error'})`) }
  history.set(operation.id, copy)
}

export function derivedRuntimePaths(runtimeRoot: string | undefined, operationId: string): { runtimeRoot?: string; runtime: string; staging: string; backup: string } {
  if (!runtimeRoot) return { runtime: '', staging: '', backup: '' }
  const runtime = join(runtimeRoot, 'runtime')
  return { runtimeRoot, runtime, staging: join(runtimeRoot, `runtime.staged-${operationId}`), backup: join(runtimeRoot, `runtime.previous-${operationId}`) }
}

export function cacheWarning(error: unknown, step: UpgradeStep) {
  const disposable = error instanceof InstallationCheckError
    ? ['configuration-access', 'session-access', 'data-overlap'].includes(error.code)
    : ['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')
  if (!disposable) throw error
  return { ...installationIssue(error, step), code: 'cache-cleanup', message: '已保留未能清理的临时文件', guidance: '无需重新安装。' }
}

async function removeRuntimeDirectory(root: string, target: string, ...protectedPaths: ChrysInstallationProof['dataPaths'][]) {
  const info = await lstat(target).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return
  if (!info.isDirectory() || info.isSymbolicLink()) throw new InstallationCheckError('data-overlap', '无法安全清理旧版本', '已保留原文件。', undefined, target)
  for (const paths of protectedPaths) await assertSafeDirectoryMutation(paths, [target])
  await removeContainedPath(root, target, { force: true })
}

export async function cleanupDerivedRuntimePaths(runtimeRoot: string | undefined, operationId: string, keepBackup: boolean, dataPaths?: ChrysInstallationProof['dataPaths']): Promise<string | undefined> {
  if (!runtimeRoot) return undefined
  const { staging, backup } = derivedRuntimePaths(runtimeRoot, operationId)
  await removeRuntimeDirectory(runtimeRoot, staging, dataPaths)
  if (keepBackup) {
    const present = await stat(backup).then(() => true, error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      throw error
    })
    return present ? `failed iCode runtime backup kept at ${backup}` : undefined
  }
  await removeRuntimeDirectory(runtimeRoot, backup, dataPaths)
}

export async function clearOrphanedRuntimePaths(runtimeRoot: string | undefined, history: ReadonlyMap<string, ChrysUpgradeOperation>, dataPaths?: ChrysInstallationProof['dataPaths']): Promise<void> {
  if (!runtimeRoot) return
  const entries = await readdir(runtimeRoot).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    const match = entry.match(/^runtime\.(?:staged|previous)-([a-f0-9-]{36})$/)
    if (match) {
      const previous = history.get(match[1])
      if (!previous?.cleanupComplete || previous.state !== 'finished' || previous.recoveryPath
        || !['target-verified', 'previous-restored', 'unchanged'].includes(previous.installationEffect ?? '')
        || !sameHostPath(previous.proof?.root ?? previous.recoveryTarget?.root, runtimeRoot)) continue
      await removeRuntimeDirectory(runtimeRoot, join(runtimeRoot, entry), dataPaths, previous.proof?.dataPaths ?? previous.recoveryTarget?.dataPaths)
    }
  }
}

export async function snapshotUserData(dataPaths: { config: string; sessionRoot: string } | undefined): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (!dataPaths) return result
  const walk = async (path: string): Promise<void> => {
    let info
    try { info = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (info.isSymbolicLink()) { result.set(path, `link:${await readlink(path)}`); return }
    if (info.isFile()) {
      result.set(path, `file:${await sha256File(path)}`)
      return
    }
    if (!info.isDirectory()) throw new Error(`unsupported iCode data entry: ${path}`)
    const entries = await readdirWithTransientLockRetry(path)
    for (const entry of entries) await walk(join(path, entry))
  }
  for (const name of ['settings.yaml', '.env', 'agents', 'models', 'mcp', 'skills', 'hooks']) await walk(join(dataPaths.config, name))
  return result
}

export async function verifyUserData(dataPaths: { config: string; sessionRoot: string } | undefined, before: Map<string, string>): Promise<void> {
  if (!dataPaths) return
  const after = await snapshotUserData(dataPaths)
  const sessions = join(dataPaths.sessionRoot, 'sessions')
  const persistentBefore = new Map([...before].filter(([path]) => {
    const rel = relative(sessions, path)
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
  }))
  const changes = [...new Set([...persistentBefore.keys(), ...after.keys()])].filter(path => persistentBefore.get(path) !== after.get(path))
  if (changes.length) throw new InstallationCheckError('data-changed', '升级期间配置文件发生了变化', '已保留当前配置。请核对更改后再检查安装。', changes)
}

export async function saveUserDataCheckpoint(dataDir: string, id: string, before: Map<string, string>): Promise<void> {
  if (!validOperationId(id)) throw new Error('invalid iCode data checkpoint id')
  const path = join(dataDir, 'operations', `${id}.data.json`)
  await writeFile(`${path}.tmp`, JSON.stringify([...before]), { mode: 0o600, flush: true })
  await rename(`${path}.tmp`, path)
}

export async function readUserDataCheckpoint(dataDir: string, id: string): Promise<Map<string, string>> {
  if (!validOperationId(id)) throw new Error('invalid iCode data checkpoint id')
  let entries: unknown
  try { entries = JSON.parse(await readFile(join(dataDir, 'operations', `${id}.data.json`), 'utf8')) }
  catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    throw new InstallationCheckError(missing ? 'evidence-missing' : 'evidence-unreadable', missing ? '原始数据校验记录缺失' : error instanceof SyntaxError ? '原始数据校验记录损坏' : '原始数据校验记录无法读取', '恢复已停止。查看诊断并联系维护者修复原始记录；不会重新采集数据冒充安装前的记录。')
  }
  const invalid = new InstallationCheckError('evidence-unreadable', '原始数据校验记录损坏', '请恢复原始记录后再检查。')
  if (!Array.isArray(entries) || entries.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !isAbsolute(row[0]) || typeof row[1] !== 'string' || !/^(file:[a-f0-9]{64}|link:.*)$/.test(row[1]))) throw invalid
  const result = new Map<string, string>(entries)
  if (result.size !== entries.length) throw invalid
  return result
}

export async function readLegacyCheckpoint(dataDir: string, history: ReadonlyMap<string, ChrysUpgradeOperation>, target: NonNullable<ChrysUpgradeOperation['recoveryTarget']>) {
  const { dataOperationId } = target
  const source = dataOperationId && history.get(dataOperationId)
  if (!source) throw new InstallationCheckError('evidence-missing', '缺少原始安装任务', '请先恢复原任务记录。')
  if (target.dataIdentity || !source.verificationScope) await verifyDataIdentity(target.dataPaths, target.dataIdentity)
  if (source.verificationScope === 'installation') return
  const before = await readUserDataCheckpoint(dataDir, source.id)
  await verifyUserData(target.dataPaths, before)
  return before
}

export async function readRecoveryCheckpoint(dataDir: string, target: ChrysUpgradeOperation['recoveryTarget'], history: ReadonlyMap<string, ChrysUpgradeOperation>) {
  if (!target?.identity || !target.dataOperationId) throw new InstallationCheckError('evidence-missing', '缺少原任务的安装或数据记录，无法安全恢复', '查看诊断并联系维护者恢复原始记录；不能用当前数据替代安装前的数据。')
  if (await directoryIdentity(dirname(target.entry)) !== target.identity.directory || await optionalLauncherIdentity(target.entry) !== target.identity.launcher)
    throw new InstallationCheckError('target-changed', '恢复目标的安装身份已变化', '检查安装位置和诊断；不能覆盖其他安装。')
  return readLegacyCheckpoint(dataDir, history, target)
}
