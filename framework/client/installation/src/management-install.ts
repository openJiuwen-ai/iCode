// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join,resolve } from 'node:path'
import { activateAssets,atomicWrite,prepareAssets,removeCommand,restoreAssets } from './management/assets.js'
import { executeManagement, waitForRestoredWindowsServices } from './management/execute.js'
import { checkBinding,loadInstallation,type InstallationBinding } from './management/installation.js'
import { runCommand,successful } from './management/process.js'
import { launchdPlist,serviceLabel,systemdUnit,unitName } from './management/service-definition.js'
import { checkServiceOwnership } from './management/service-ownership.js'
import { shutdownNodeSupervisor } from './management/node-supervisor.js'
import { cleanupInstallationGitHooks } from './management/uninstall-hooks.js'
import { assertNoOtherNodeInstallerJob } from './node-installer-job.js'

const [action, root, profile, scope, owner, serviceDirectory, commandPath] = process.argv.slice(2)
if (!root || root !== resolve(root)) throw new Error('canonical installation root is required')

interface UninstallNotificationResult { status: 'confirmed' | 'released' | 'unavailable' | 'skipped'; detail: string }

async function notifyServerUninstall(installationRoot: string, purge: boolean): Promise<UninstallNotificationResult> {
  const environmentFile = join(installationRoot, 'state/client.env')
  let content: string
  try {
    content = await readFile(environmentFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'skipped', detail: 'no client environment' }
    throw error
  }
  const values = new Map<string, string>()
  for (const line of content.split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, separator)
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || values.has(key)) {
      console.error('server uninstall notification skipped: invalid client environment entry')
      return { status: 'skipped', detail: 'invalid client environment entry' }
    }
    values.set(key, line.slice(separator + 1))
  }
  const serverUrl = values.get('ICODE_SERVER_URL')
  const nodeCredential = values.get('ICODE_NODE_CREDENTIAL')
  if (!serverUrl || !nodeCredential) return { status: 'skipped', detail: 'no registered node credential' }
  let response: Response
  try {
    response = await fetch(`${serverUrl.replace(/\/$/, '')}/api/node/uninstall`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ purge }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch (error) {
    const detail = (error as Error).message
    console.error(`server uninstall notification unavailable: ${detail}`)
    return { status: 'unavailable', detail }
  }
  if (response.ok) return { status: 'confirmed', detail: `HTTP ${response.status}` }
  if (response.status === 401) return { status: 'released', detail: 'credential no longer held by the server' }
  const detail = `HTTP ${response.status}`
  console.error(`server uninstall notification unavailable (${detail})`)
  return { status: 'unavailable', detail }
}

if (action === 'prepare') {
  const binding = checkBinding({ schemaVersion: 1, root, profile, platform: process.platform, scope, owner, serviceDirectory, commandPath, ...(process.env.ICODE_INSTALL_INSTANCE ? { instance: process.env.ICODE_INSTALL_INSTANCE } : {}) })
  await checkServiceOwnership(binding)
  await prepareAssets(binding, homedir(), [])
} else if (action === 'activate') await activateAssets(root)
else if (action === 'restore') await restoreAssets(root)
else if (action === 'notify-uninstall') console.log((await notifyServerUninstall(root, process.argv[5] === 'purge')).status)
else if (action === 'remove') {
  const binding = checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
  if (binding.root !== root || binding.profile !== profile) throw new Error('uninstall binding mismatch')
  await removeCommand(binding)
} else if (action === 'uninstall-hooks') {
  const binding = checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
  if (binding.root !== root) throw new Error('uninstall binding mismatch')
  const cleaned = await cleanupInstallationGitHooks({ root })
  for (const skipped of cleaned.skipped) console.warn(`git Hook cleanup skipped: ${skipped}`)
  if (cleaned.removed) console.log(`Removed ${cleaned.removed} managed git Hook block(s) from ${cleaned.cleaned.length} file(s)`)
} else if (action === 'services') {
  const { binding } = JSON.parse(await readFile(join(root, 'base-previous/management/transaction.json'), 'utf8')) as { binding: InstallationBinding }
  checkBinding(binding)
  if (binding.platform === 'win32') throw new Error('Windows tasks are registered by install.ps1')
  for (const name of ['daemon', 'gateway'] as const) {
    const path = join(binding.serviceDirectory, binding.platform === 'darwin' ? `${serviceLabel(binding, name)}.plist` : unitName(binding, name))
    await atomicWrite(path, binding.platform === 'darwin' ? launchdPlist(binding, name) : systemdUnit(binding, name), 0o644)
  }
} else if (action === 'register-desktop' || action === 'unregister-desktop') {
  if (process.platform !== 'darwin' || !['prod', 'test'].includes(profile)) throw new Error('macOS desktop profile is required')
  const instance = process.env.ICODE_INSTALL_INSTANCE
  if (instance !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(instance)) throw new Error('invalid installation instance')
  const app = join(homedir(), 'Applications', `${profile === 'test' ? 'iCode Teams Test' : 'iCode Teams'}${instance ? ` (${instance})` : ''}.app`)
  await successful(runCommand, '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', [action === 'register-desktop' ? '-f' : '-u', app])
} else if (action === 'service-manager') {
  const installation = await loadInstallation(root, profile)
  console.log(installation.binding.serviceManager ?? 'native')
} else if (action === 'shutdown-supervisor') {
  const installation = await loadInstallation(root, profile)
  if (installation.binding.serviceManager !== 'node') throw new Error('installation is not managed by the Node supervisor')
  await assertNoOtherNodeInstallerJob(root, '')
  await shutdownNodeSupervisor(installation.binding)
} else if (action === 'wait-restored-windows-services') {
  const installation = await loadInstallation(root, profile)
  await waitForRestoredWindowsServices(installation, join(import.meta.dirname, 'windows-service.ps1'))
} else if (action === 'stop' || action === 'verify') {
  const installation = await loadInstallation(root, profile)
  await executeManagement(installation, action === 'stop' ? 'stop' : 'start', { journalDirectory: join(root, 'logs/operations'), parentTrace: process.env.ICODE_INSTALL_TRACEPARENT })
} else throw new Error('unknown management installation phase')
