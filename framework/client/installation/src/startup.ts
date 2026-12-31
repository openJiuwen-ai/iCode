// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../../observability/telemetry/src/operation-journal.js'
import { applyPendingClientEnvironment } from '../../application/src/environment-settings.js'
import { acquireManagementLock, acquireStartupCommandLock } from './management/lock.js'
import { executeManagement, clientInstallationIsStopped, withManagementObserver } from './management/execute.js'
import { loadInstallation } from './management/installation.js'
import type { ClientStatus, LifecycleProbe, ServiceAdapter } from './management/execute.js'
import { installerJobActive } from './installer-executor.js'
import { verifyPinnedInstallerFile } from './installer-material.js'
import { readSupervisorProgram } from './management/node-supervisor.js'
import { windowsControlBinary } from './management/windows-control.js'
import { clearStartupInstallation, completeStartupInstallation, pendingStartupInstallation, prepareStartupUpdate, type StartupProgressListener } from './startup-update.js'

async function resolveWindowsFileLockHelper(root: string, serviceManager: string | undefined): Promise<string | undefined> {
  if (process.platform !== 'win32' || serviceManager !== 'node') return undefined
  const program = await readSupervisorProgram(root)
  if (!program) return undefined
  return verifyPinnedInstallerFile(root, program, windowsControlBinary)
}

export async function startInstalledClient(root: string, profile: string, restart = false, options: {
  progress?: StartupProgressListener; services?: ServiceAdapter; probe?: LifecycleProbe
  execution?: Parameters<typeof completeStartupInstallation>[3]
} = {}): Promise<ClientStatus> {
  const initialInstallation = await loadInstallation(root, profile)
  const hadFileLockHelper = Object.keys(process.env).some(key => key.toUpperCase() === 'ICODE_FILE_LOCK_HELPER')
  const restoreFileLockHelper = () => {
    if (hadFileLockHelper) return
    delete process.env.ICODE_FILE_LOCK_HELPER
  }
  const applyFileLockHelper = async (serviceManager: string | undefined) => {
    if (hadFileLockHelper || options.services !== undefined) return
    const helper = await resolveWindowsFileLockHelper(root, serviceManager)
    if (helper) process.env.ICODE_FILE_LOCK_HELPER = helper
  }
  return withManagementObserver(initialInstallation, async () => {
    const releaseStartup = await acquireStartupCommandLock(root)
    const journal = operationJournal(join(root, 'logs/operations'))
    const telemetry = setupTelemetry({ serviceName: 'cli', emit: record => journal.record(record) })
    try {
      return await telemetry.observe.run('client.startup', { profile, restart }, async operation => {
        let lastProgress = ''
        const progress: StartupProgressListener = value => {
          const serialized = JSON.stringify(value)
          if (lastProgress === serialized) return
          lastProgress = serialized
          operation.event('client.startup.phase', { ...value })
          options.progress?.(value)
        }
        progress({ phase: 'checking' })
        await loadInstallation(root, profile)
        let pending = await pendingStartupInstallation(root)
        if (pending && (pending.phase !== 'prepared' || await (options.execution?.active ?? installerJobActive)(root, pending.target.id, pending.executor, pending.bootstrap?.binding))) {
          await completeStartupInstallation(root, pending, progress, options.execution)
          const postInstallation = await loadInstallation(root, profile)
          await applyFileLockHelper(postInstallation.binding.serviceManager)
          const release = await acquireManagementLock(root, 30_000)
          try {
            const installation = await loadInstallation(root, profile)
            const status = await executeManagement(installation, 'status', options) as ClientStatus
            if (!status.healthy) throw new Error('applied installation is not healthy')
            await clearStartupInstallation(root)
            progress({ phase: 'ready', targetId: pending.target.id })
            operation.result({ updated: true, targetId: pending.target.id })
            return status
          } finally { await release() }
        }
        await applyFileLockHelper(initialInstallation.binding.serviceManager)
        const release = await acquireManagementLock(root)
        try {
          for (const marker of ['base-install.pending', 'state/client-management.pending']) {
            try { await readFile(join(root, marker)); throw new Error(`installation transaction is pending: ${marker}`) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
          let installation = await loadInstallation(root, profile)
          const { services, probe } = options
          if (restart) await executeManagement(installation, 'stop', { services, probe })
          const status = await executeManagement(installation, 'status', { services, probe }) as ClientStatus
          if (status.healthy && !pending) { progress({ phase: 'ready' }); operation.result({ updated: false, alreadyRunning: true }); return status }
          const stopped = () => clientInstallationIsStopped(installation, { services, probe })
          if (!await stopped()) throw new Error('client is partially running; stop it completely before startup update')
          await applyPendingClientEnvironment(root, installation.profile, stopped)
          installation = await loadInstallation(root, profile)
          pending = await prepareStartupUpdate(root, telemetry.observe, progress)
          if (!await stopped()) {
            await clearStartupInstallation(root)
            throw new Error('client processes started during update preparation; restart explicitly to apply the prepared update')
          }
          if (!pending) {
            await clearStartupInstallation(root)
            progress({ phase: 'starting' })
            const started = await executeManagement(installation, 'start', { services, probe }) as ClientStatus
            progress({ phase: 'ready' }); operation.result({ updated: false })
            return started
          }
        } finally { await release() }
        restoreFileLockHelper()
        await completeStartupInstallation(root, pending!, progress, options.execution)
        const updatedInstallation = await loadInstallation(root, profile)
        await applyFileLockHelper(updatedInstallation.binding.serviceManager)
        const releaseVerify = await acquireManagementLock(root, 30_000)
        try {
          const status = await executeManagement(await loadInstallation(root, profile), 'status', options) as ClientStatus
          if (!status.healthy) throw new Error('applied installation is not healthy')
          await clearStartupInstallation(root)
          progress({ phase: 'ready', targetId: pending!.target.id })
          operation.result({ updated: true, targetId: pending!.target.id })
          return status
        } finally { await releaseVerify() }
      })
    } finally {
      try { await telemetry.shutdown(); await journal.close() }
      finally {
        try { await releaseStartup() }
        finally { restoreFileLockHelper() }
      }
    }
  })
}
