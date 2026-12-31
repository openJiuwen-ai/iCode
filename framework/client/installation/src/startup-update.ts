// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'
import { ClientUpdateIntent } from '../../updates/src/client-update-intent.js'
import { readStoppedComponents } from '../../updates/src/installed-components.js'
import { startupHandoffFile, commitInstallationJson, readInstallationOwner, readInstallationTransaction } from '../../updates/src/installation-state.js'
import { installationTerminal, type InstallationTransaction } from '../../updates/contracts/installation.js'
import { parseClientEnvironment } from './management/installation.js'
import { installerJobActive, launchInstaller } from './installer-executor.js'

import type { StartupProgressListener } from '../contracts/startup.js'
export type { StartupProgressListener, StartupProgress } from '../contracts/startup.js'

export async function prepareStartupUpdate(root: string, observe: ObserveService, progress: StartupProgressListener): Promise<InstallationTransaction | undefined> {
  const environment = parseClientEnvironment(await readFile(join(root, 'state/client.env'), 'utf8'))
  if (!environment.ICODE_NODE_ID && environment.ICODE_PENDING_NODE_ID && environment.ICODE_PENDING_NODE_CREDENTIAL) return
  if (!environment.ICODE_NODE_ID || !environment.ICODE_NODE_CREDENTIAL || !environment.ICODE_SERVER_URL) throw new Error('installed update management identity is incomplete')
  const intent = new ClientUpdateIntent({ root, nodeId: environment.ICODE_NODE_ID, observe,
    components: () => readStoppedComponents(join(root, 'state')),
    request: async (path, input) => {
      const response = await fetch(new URL(path, environment.ICODE_SERVER_URL), { method: 'POST', redirect: 'error',
        headers: { ...observe.headers(), authorization: `Bearer ${environment.ICODE_NODE_CREDENTIAL}`, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.timeout(10_000) })
      if (!response.ok) { await response.body?.cancel(); throw new Error(`startup update request rejected (${response.status})`) }
      return response.json()
    },
  })
  try {
    await intent.restore()
    const deadline = Date.now() + 10 * 60_000
    for (;;) {
      if (Date.now() >= deadline) throw new Error('startup update preparation timed out')
      progress({ phase: 'checking' })
      const heartbeat = await intent.heartbeat()
      const target = heartbeat?.target ?? (heartbeat?.targetUnchanged ? intent.projection()?.target : undefined)
      if (!target) return
      const current = intent.projection()
      if (!current || current.target.id !== target.id) throw new Error('startup update target did not become current')
      if (current.phase === 'prepared') {
        const record = await intent.authorizeInstallation(target.id)
        await commitInstallationJson(startupHandoffFile(root), { schema: 1, targetId: record.target.id })
        return record
      }
      if (current.phase !== 'preparing') throw new Error(`startup update ${current.phase}: ${current.error ?? target.id}`)
      progress({ phase: 'downloading', targetId: target.id })
      await intent.finishPreparation()
    }
  } finally { await intent.close() }
}

export async function pendingStartupInstallation(root: string): Promise<InstallationTransaction | undefined> {
  let raw: string | undefined
  try { raw = await readFile(startupHandoffFile(root), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (raw !== undefined) {
    const value = JSON.parse(raw)
    if (value.schema !== 1 || !/^[a-f0-9]{64}$/.test(value.targetId)) throw new Error('invalid startup installation handoff')
    const record = await readInstallationTransaction(root, value.targetId)
    if (!record) throw new Error('startup installation handoff has no transaction')
    return record
  }
  const owner = await readInstallationOwner(root)
  return owner && (!installationTerminal(owner.phase) || owner.cleanupError || owner.phase === 'repair-required') ? owner : undefined
}

export async function clearStartupInstallation(root: string) {
  await rm(startupHandoffFile(root), { force: true })
}

export async function completeStartupInstallation(root: string, record: InstallationTransaction, progress: StartupProgressListener,
  execution = { launch: launchInstaller, active: installerJobActive }, timing = { deadlineMs: 10 * 60_000, pollMs: 500 }) {
  const id = record.target.id
  if (record.phase === 'repair-required') throw new Error(record.recoveryError ?? 'installation requires explicit repair')
  const active = await execution.active(root, id, record.executor, record.bootstrap?.binding)
  if (!active && (!installationTerminal(record.phase) || record.cleanupError)) {
    const action = record.bootstrap ? 'full' : record.phase === 'prepared' ? 'apply' : 'recover'
    progress({ phase: action === 'recover' ? 'recovering' : 'installing', targetId: id })
    await execution.launch(root, id, action, record.executor, record.bootstrap?.binding)
  }
  const deadline = Date.now() + timing.deadlineMs
  let nextJobCheck = Date.now() + 15_000
  for (;;) {
    const current = await readInstallationTransaction(root, id)
    if (!current) throw new Error('startup installation transaction disappeared')
    if (installationTerminal(current.phase)) {
      if (current.phase !== 'applied') {
        await clearStartupInstallation(root)
        throw new Error(`startup update ${current.phase}: ${current.error ?? current.recoveryError ?? id}`)
      }
      if (!current.cleanupError) return current
    }
    progress({ phase: current.phase === 'rolling-back' ? 'recovering' : 'installing', targetId: id })
    if (Date.now() >= deadline) throw new Error('startup installation timed out; the transaction remains available for recovery')
    if (Date.now() >= nextJobCheck) {
      if (!await execution.active(root, id, record.executor, record.bootstrap?.binding)) throw new Error('startup installer exited before completing; retry to recover the transaction')
      nextJobCheck = Date.now() + 15_000
    }
    await delay(timing.pollMs)
  }
}
