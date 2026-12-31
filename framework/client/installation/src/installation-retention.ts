// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicRemoveIfPresent, atomicRemoveTree } from '../../../shared/atomic-file/atomic-file.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { installationTerminal, type InstallationTransaction } from '../../updates/contracts/installation.js'
import { commitInstallationJson, InvalidInstallationJournalError, readInstallationOwner, readInstallationTransaction } from '../../updates/src/installation-state.js'
import { readSupervisorProgram } from './management/node-supervisor.js'
import { nodeInstallerJobActive } from './node-installer-job.js'

const hash = /^[a-f0-9]{64}$/

export const RETAINED_HISTORY_LIMIT = 10

async function entries(path: string) {
  try { return await readdir(path, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
async function json(path: string) {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
}

export interface RetireInstallationOptions {
  retainCurrentExecutor?: boolean
}

interface IntentSnapshot {
  current?: { target?: { id?: string; executor?: { sha256?: string } } }
  next?: { id?: string; executor?: { sha256?: string } }
}

export async function retireInstallationPayloads(root: string, current: InstallationTransaction, options: RetireInstallationOptions = {}) {
  const directory = join(root, 'installation/transactions'), state = join(root, 'state')
  const unfinished: InstallationTransaction[] = [], settled: InstallationTransaction[] = [], damaged: string[] = []
  const owner = await readInstallationOwner(root)
  const intent = await json(join(state, 'client-update.json')) as IntentSnapshot | undefined
  const intentCurrentId = typeof intent?.current?.target?.id === 'string' && hash.test(intent.current.target.id) ? intent.current.target.id : undefined
  const intentNextId = typeof intent?.next?.id === 'string' && hash.test(intent.next.id) ? intent.next.id : undefined
  const fullRepairApplied = current.phase === 'applied' && Boolean(current.bootstrap)

  for (const entry of await entries(directory)) {
    if (!hash.test(entry.name) || !entry.isDirectory()) continue
    let record: InstallationTransaction | undefined
    try { record = await readInstallationTransaction(root, entry.name) }
    catch (error) {
      if (!(error instanceof InvalidInstallationJournalError)) throw error
      damaged.push(entry.name); continue
    }
    if (!record) continue
    const ownedByOther = owner !== undefined && owner.target.id === record.target.id && record.target.id !== current.target.id
    if (record.phase === 'repair-required') {
      if (!ownedByOther && record.target.id !== current.target.id && (record.repairResolvedBy !== undefined || fullRepairApplied)) {
        if (record.repairResolvedBy === undefined && fullRepairApplied) {
          record = { ...record, repairResolvedBy: current.target.id }
          await commitInstallationJson(join(directory, record.target.id, 'record.json'), record)
        }
        settled.push(record)
      } else {
        unfinished.push(record)
      }
      continue
    }
    const supersededPrepared = ['preparing', 'prepared'].includes(record.phase)
      && !ownedByOther
      && record.target.id !== current.target.id
      && current.phase === 'applied'
      && intent !== undefined
      && record.target.id !== intentCurrentId
      && record.target.id !== intentNextId
    if ((installationTerminal(record.phase) && !ownedByOther) || supersededPrepared) settled.push(record)
    else unfinished.push(record)
  }
  const unfinishedStagePrefixes = new Set(unfinished.map(record => record.target.id.slice(0, 12)))
  const removals: string[] = []
  for (const record of settled) {
    for (const name of [
      'candidate', 'downloads', 'runtime', 'replaced-app', 'replaced-runtime',
      'previous/app', 'previous/runtime', 'previous/executors',
      'previous/platform-artifacts', 'previous/native-artifacts', 'previous/native-release-artifacts', 'previous/builtin-skills',
      'previous/native-inventory.json', 'previous/platform-components.json', 'previous/platform.json',
      'previous/product-release.json', 'previous/install-plan.json', 'previous/uninstall.ps1', 'previous/uninstall.sh',
    ]) {
      removals.push(join(directory, record.target.id, name))
    }
    const stagePrefix = record.target.id.slice(0, 12)
    if (!unfinishedStagePrefixes.has(stagePrefix)) {
      removals.push(join(root, 'installation', 's', stagePrefix))
    }
  }
  await Promise.all(removals.map(path => atomicRemoveTree(path)))
  const stageRoot = join(root, 'installation', 's')
  const currentStagePrefix = current.target.id.slice(0, 12)
  for (const entry of await entries(stageRoot)) {
    if (!/^[a-f0-9]{12}$/.test(entry.name) || entry.name === currentStagePrefix || unfinishedStagePrefixes.has(entry.name)) continue
    const path = join(stageRoot, entry.name)
    if ((await lstat(path)).isSymbolicLink()) throw new Error('refusing redirected installation stage')
    await atomicRemoveTree(path)
  }
  const keep = new Set<string>()
  const pendingDownloads = new Set<string>()
  const pendingExecutorShas = new Set<string>()
  const collect = (target: Set<string>, value: unknown) => {
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (['sha256', 'digest', 'sourceSha256', 'artifactSha256'].includes(key) && typeof item === 'string' && hash.test(item)) target.add(item)
      else if (item && typeof item === 'object') collect(target, item)
    }
  }
  const platformComponents = await json(join(state, 'platform-components.json')) as { components?: Array<{ componentId?: unknown; sha256?: unknown }> } | undefined
  collect(keep, platformComponents)
  for (const name of ['native-inventory.json', 'builtin-skills/inventory.json']) collect(keep, await json(join(state, name)))
  const activeInstallerSha256 = Array.isArray(platformComponents?.components)
    ? platformComponents.components.find(item => item?.componentId === 'client-installer' && typeof item.sha256 === 'string' && hash.test(item.sha256))?.sha256 as string | undefined
    : undefined
  for (const record of unfinished) {
    collect(keep, record.target); collect(keep, record.executor)
    collect(pendingDownloads, record.target); collect(pendingDownloads, record.executor)
  }
  const settledIds = new Set(settled.map(record => record.target.id))
  if (intent && typeof intent === 'object') {
    if (intent.current?.target && typeof intent.current.target.id === 'string' && !settledIds.has(intent.current.target.id)) {
      collect(pendingDownloads, intent.current.target)
      if (typeof intent.current.target.executor?.sha256 === 'string' && hash.test(intent.current.target.executor.sha256)) {
        pendingExecutorShas.add(intent.current.target.executor.sha256)
      }
    }
    if (intent.next && typeof intent.next.id === 'string' && !settledIds.has(intent.next.id)) {
      collect(pendingDownloads, intent.next)
      if (typeof intent.next.executor?.sha256 === 'string' && hash.test(intent.next.executor.sha256)) {
        pendingExecutorShas.add(intent.next.executor.sha256)
      }
    }
  }
  const prune = async (path: string, retained: ReadonlySet<string>, filename = false) => {
    const targets: string[] = []
    for (const entry of await entries(path)) {
      const digest = filename ? entry.name.replace(/\.json$/, '') : entry.name
      if (!hash.test(digest) || retained.has(digest) || filename && entry.name !== digest + '.json') continue
      const file = join(path, entry.name)
      if ((await lstat(file)).isSymbolicLink()) throw new Error('refusing redirected installation cache')
      targets.push(file)
    }
    await Promise.all(targets.map(file => atomicRemoveTree(file)))
  }
  await Promise.all([
    ...clientPlatformIds.map(id => prune(join(state, 'platform-artifacts', id), keep)),
    prune(join(state, 'native-artifacts'), keep),
    prune(join(state, 'builtin-skills'), keep),
    prune(join(state, 'update-downloads/artifacts'), pendingDownloads),
    prune(join(state, 'native-release-artifacts'), keep, true),
  ])
  const supervisor = await readSupervisorProgram(root)
  const retainCurrentExecutor = options.retainCurrentExecutor !== false
  for (const entry of await entries(join(root, 'installation/executors'))) {
    const match = /^([a-f0-9]{64})-([a-f0-9]{64})$/.exec(entry.name)
    if (!match || supervisor?.sha256 === match[1] && supervisor.nodeSha256 === match[2]
      || (retainCurrentExecutor && current.executor.sha256 === match[1] && current.executor.nodeSha256 === match[2])
      || (!supervisor && activeInstallerSha256 === match[1])
      || pendingExecutorShas.has(match[1]!)
      || unfinished.some(record => record.executor.sha256 === match[1] && record.executor.nodeSha256 === match[2]
        || record.supervisorBaseline?.sha256 === match[1] && record.supervisorBaseline.nodeSha256 === match[2])) continue
    const path = join(root, 'installation/executors', entry.name)
    if ((await lstat(path)).isSymbolicLink()) throw new Error('refusing redirected installer cache')
    await atomicRemoveTree(path)
  }

  if (settled.length > RETAINED_HISTORY_LIMIT) {
    const pinnedTransactions = new Set<string>([current.target.id])
    if (intentCurrentId) pinnedTransactions.add(intentCurrentId)
    if (intentNextId) pinnedTransactions.add(intentNextId)
    const timed = await Promise.all(settled.map(async record => {
      const recordPath = join(directory, record.target.id, 'record.json')
      const info = await lstat(recordPath)
      return { id: record.target.id, mtimeMs: info.mtimeMs, pinned: pinnedTransactions.has(record.target.id) }
    }))
    timed.sort((left, right) => right.mtimeMs - left.mtimeMs || right.id.localeCompare(left.id))
    let kept = timed.filter(item => item.pinned).length
    const excessTransactions: string[] = []
    for (const item of timed) {
      if (item.pinned) continue
      if (kept < RETAINED_HISTORY_LIMIT) {
        kept++
      } else {
        const txPath = join(directory, item.id)
        if ((await lstat(txPath)).isSymbolicLink()) throw new Error('refusing redirected installation transaction')
        excessTransactions.push(txPath)
      }
    }
    await Promise.all(excessTransactions.map(path => atomicRemoveTree(path)))
  }

  const jobsRoot = join(root, 'installation', 'jobs')
  const jobFiles = new Map<string, Array<{ path: string; mtimeMs: number }>>()
  for (const entry of await entries(jobsRoot)) {
    const match = /^([a-f0-9]{64})\.(lock|log)$/.exec(entry.name)
    if (!match) continue
    const filePath = join(jobsRoot, entry.name)
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) throw new Error('refusing redirected installer job file')
    const id = match[1]!
    const list = jobFiles.get(id) ?? []
    list.push({ path: filePath, mtimeMs: info.mtimeMs })
    jobFiles.set(id, list)
  }
  if (jobFiles.size > RETAINED_HISTORY_LIMIT) {
    const protectedJobs = new Set<string>([
      current.target.id,
      ...unfinished.map(record => record.target.id),
      ...damaged,
    ])
    if (intentCurrentId) protectedJobs.add(intentCurrentId)
    if (intentNextId) protectedJobs.add(intentNextId)
    const finishedJobs: Array<{ id: string; mtimeMs: number; files: string[] }> = []
    for (const [id, files] of jobFiles.entries()) {
      if (protectedJobs.has(id)) continue
      if (await nodeInstallerJobActive(root, id)) continue
      finishedJobs.push({
        id,
        mtimeMs: Math.max(...files.map(item => item.mtimeMs)),
        files: files.map(item => item.path),
      })
    }
    const pinnedFinishedCount = jobFiles.has(current.target.id) ? 1 : 0
    const keepFinished = Math.max(0, RETAINED_HISTORY_LIMIT - pinnedFinishedCount)
    if (finishedJobs.length > keepFinished) {
      finishedJobs.sort((left, right) => right.mtimeMs - left.mtimeMs || right.id.localeCompare(left.id))
      const excessJobFiles = finishedJobs.slice(keepFinished).flatMap(item => item.files)
      await Promise.all(excessJobFiles.map(file => atomicRemoveIfPresent(file)))
    }
  }

  return { retired: settled.map(record => record.target.id), retainedDamaged: damaged }
}
