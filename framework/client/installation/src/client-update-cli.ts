// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ClientInstaller } from '../../updates/src/installation.js'
import { commitInstallationJson, installationDirectory, readInstallationOwner, readInstallationTransaction } from '../../updates/src/installation-state.js'
import type { InstallationTarget, InstallationPermit } from '../../updates/contracts/installation.js'
import { verifyPinnedInstaller, installerJobActive, launchInstaller, retireFullInstallerJob } from './installer-executor.js'
import { installationTerminal } from '../../updates/contracts/installation.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { clearStartupInstallation, pendingStartupInstallation } from './startup-update.js'
import { acquireWindowsInstallerJob } from './node-installer-job.js'

if (process.env.ICODE_NODE_INSTALLER_JOB === '1') {
  process.on('SIGHUP', () => process.stderr.write('Local installer job received SIGHUP\n'))
}

const [action, root, inputId] = process.argv.slice(2)
if (!root || resolve(root) !== root) throw new Error('canonical installation root is required')
if (action === 'resume-before-cli') {
  const initial = await readInstallationOwner(root)
  if (initial) {
    const id = initial.target.id
    const binding = initial.bootstrap?.binding
    if (!await installerJobActive(root, id, initial.executor, binding)) {
      if (initial.phase === 'repair-required') throw new Error(initial.recoveryError ?? 'installation requires repair')
      const recovery = initial.bootstrap ? 'full' : initial.phase === 'prepared' ? 'apply' : 'recover'
      await launchInstaller(root, id, recovery, initial.executor, binding)
    }
    const deadline = Date.now() + 180_000
    while (await installerJobActive(root, id, initial.executor, binding)) {
      if (Date.now() >= deadline) throw new Error('installation recovery is still running')
      await delay(100)
    }
    const record = await readInstallationTransaction(root, id)
    if (!record || !['applied', 'rolled-back'].includes(record.phase) || record.cleanupError) {
      throw new Error(record?.cleanupError ?? record?.recoveryError ?? record?.error ?? 'installation recovery did not finish')
    }
    if (record.phase === 'rolled-back') {
      if ((await pendingStartupInstallation(root))?.target.id === id) await clearStartupInstallation(root)
      process.stderr.write('Interrupted installation rolled back\n')
    }
  }
  process.exit(0)
}
const id = action === 'bootstrap' ? (JSON.parse(await readFile(join(root, 'installation/owner.json'), 'utf8')) as { id: string }).id : inputId
if (!/^[a-f0-9]{64}$/.test(id ?? '')) throw new Error('usage: client-update <prepare|apply|recover|cancel|status> <canonical root> <target id>')
const directory = installationDirectory(root, id)
const installer = new ClientInstaller(root)
const summary = (record: Awaited<ReturnType<ClientInstaller['prepare']>>) => ({ id: record.target.id, phase: record.phase, error: record.error })
if (process.platform === 'win32' && process.env.ICODE_NODE_INSTALLER_JOB === '1') {
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'ICODE_FILE_LOCK_HELPER') delete process.env[key]
  }
  const ownHelper = join(dirname(process.argv[1]!), 'win32-x64', 'control-pipe.exe')
  try {
    const info = await lstat(ownHelper)
    if (!info.isFile()) throw new Error('installer job Windows lock helper must be a regular file')
    process.env.ICODE_FILE_LOCK_HELPER = ownHelper
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
const releaseJob = process.platform === 'win32' && process.env.ICODE_NODE_INSTALLER_JOB === '1'
  ? await acquireWindowsInstallerJob(root, id) : undefined
try {
  if (action === 'prepare') console.log(JSON.stringify(summary(await installer.prepare(JSON.parse(await readFile(join(directory, 'target.json'), 'utf8')) as InstallationTarget))))
  else if (action === 'apply') console.log(JSON.stringify(summary(await installer.apply(id, JSON.parse(await readFile(join(directory, 'permit.json'), 'utf8')) as InstallationPermit))))
  else if (action === 'full') {
    try {
      const existing = await readInstallationTransaction(root, id)
      const result = existing?.phase === 'prepared' ? await installer.apply(id) : await installer.recover(id)
      console.log(JSON.stringify(summary(result)))
      if (result.phase === 'repair-required' && result.bootstrap) await retireFullInstallerJob(result.bootstrap.binding, id, result.executor)
    } catch (error) {
      const record = await readInstallationTransaction(root, id)
      if (record?.phase === 'prepared') {
        record.phase = 'failed'; record.error = error instanceof Error ? error.message : String(error)
        await commitInstallationJson(join(directory, 'record.json'), record)
      }
      if (record?.bootstrap && installationTerminal(record.phase) && !record.cleanupError) {
        await retireFullInstallerJob(record.bootstrap.binding, id, record.executor)
        console.log(JSON.stringify(summary(record)))
      } else throw error
    }
  }
  else if (action === 'recover') console.log(JSON.stringify(summary(await installer.recover(id))))
  else if (action === 'restore-pointer') await installer.restorePointer(id)
  else if (action === 'bootstrap') {
    const record = await readInstallationTransaction(root, id)
    if (!record) throw new Error('bootstrap recovery has no bound installer')
    const pinned = await verifyPinnedInstaller(root, record.executor)
    await promisify(execFile)(pinned.node, [pinned.entry, 'restore-pointer', root, id], { timeout: 15_000 })
  }
  else if (action === 'cancel') await installer.cancel(id, 'target withdrawn or superseded before installation', { retirePayloads: false })
  else if (action === 'status') console.log(JSON.stringify(await readInstallationTransaction(root, id)))
  else throw new Error('unknown installation command')
} finally {
  await releaseJob?.()
}
