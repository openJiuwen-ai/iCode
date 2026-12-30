// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, lstat, mkdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { userInfo } from 'node:os'
import { dirname, join, toNamespacedPath } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { InstallationBinding } from './installation.js'
import type { ServiceAdapter, ServiceName, ServiceState } from './lifecycle.js'
import { acquireFileLock, posixFileLockProbe, windowsFileLockHeld } from '../../../../shared/file-lock/file-lock.js'
import { atomicWrite } from '../../../../shared/atomic-file/atomic-file.js'
import { linuxProcessTreeDrained } from './linux-processes.js'
import { shellQuote } from './assets.js'
import { runCommand } from './process.js'
import { darwinRunnerBinary, darwinRunnerBundle, executorDirectory, verifyPinnedInstaller, verifyPinnedInstallerFile } from '../installer-material.js'
import { requestWindowsControl, windowsControlBinary } from './windows-control.js'
import { clearDrainedWindowsReceipt, clearPreviousBootWindowsReceipt, windowsBoot, windowsProcessTreeDrained } from './windows-processes.js'
import { checkDarwinKernel, darwinDrainReceipt, darwinReceiptExists, darwinTreeStopped } from './darwin-processes.js'

export const supervisorServices = ['daemon', 'gateway'] as const
export const supervisorMessageLimit = 16_384
export type SupervisorRequest =
  | { action: 'inspect' | 'shutdown' }
  | { action: 'start' | 'stop', service: ServiceName }
  | { action: 'owns', pid: number }
  | { action: 'install', job: 'apply' | 'recover', id: string, executor: SupervisorProgram }
export type SupervisorResult = ServiceState[] | boolean

export function supervisorDirectory(root: string) { return join(root, 'installation', 'supervisor') }
export function supervisorReceipt(root: string, service: ServiceName) { return join(supervisorDirectory(root), service + '.json') }

export async function privateSupervisorDirectory(path: string, owner: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || (process.platform !== 'win32' && (String(info.uid) !== owner || (info.mode & 0o077) !== 0))) {
      throw new Error('invalid ownership or permissions for Teams supervisor directory')
    }
    return true
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export const unixSocketMaxBytes = (platform: InstallationBinding['platform']) => platform === 'darwin' ? 103 : 107

function bindingSocketHash(binding: InstallationBinding, length: number) {
  return createHash('sha256').update(JSON.stringify([binding.root, binding.profile, binding.instance ?? null])).digest('hex').slice(0, length)
}

export function legacySupervisorSocketPath(binding: InstallationBinding) {
  return join('/tmp', `icode-teams-${binding.owner}-${bindingSocketHash(binding, 24)}`, 'control.sock')
}

export interface SupervisorSocketLocation {
  directory: string
  parentDirectory?: string
  path: string
  overflow: boolean
}

export function supervisorSocketLocation(
  binding: InstallationBinding,
  options?: { overflowRoot?: string },
): SupervisorSocketLocation {
  const maxBytes = unixSocketMaxBytes(binding.platform)
  const primaryDirectory = supervisorDirectory(binding.root)
  const primaryPath = join(primaryDirectory, 'control.sock')
  if (Buffer.byteLength(primaryPath, 'utf8') <= maxBytes) {
    return { directory: primaryDirectory, path: primaryPath, overflow: false }
  }
  const overflowRoot = options?.overflowRoot ?? join(userInfo().homedir, '.icode-teams-run')
  const directory = join(overflowRoot, bindingSocketHash(binding, 16))
  const path = join(directory, 'c.sock')
  if (Buffer.byteLength(path, 'utf8') > maxBytes) {
    throw new Error(`Teams supervisor socket path exceeds ${maxBytes}-byte POSIX AF_UNIX limit`)
  }
  return { directory, parentDirectory: overflowRoot, path, overflow: true }
}

export async function supervisorSocket(
  binding: InstallationBinding,
  create = false,
  options?: { overflowRoot?: string },
) {
  const location = supervisorSocketLocation(binding, options)
  if (location.parentDirectory && !await privateSupervisorDirectory(location.parentDirectory, binding.owner, create)) {
    return undefined
  }
  if (!await privateSupervisorDirectory(location.directory, binding.owner, create)) return undefined
  return location.path
}

async function legacySupervisorSocket(binding: InstallationBinding) {
  const path = legacySupervisorSocketPath(binding)
  if (!await privateSupervisorDirectory(dirname(path), binding.owner, false)) return undefined
  return path
}

export interface SupervisorProgram { sha256: string, nodeSha256: string }
function checkProgram(value: SupervisorProgram) {
  if (!value || !/^[a-f0-9]{64}$/.test(value.sha256) || !/^[a-f0-9]{64}$/.test(value.nodeSha256)) {
    throw new Error('invalid supervisor program reference')
  }
  return value
}

export function supervisorProgramDirectory(root: string, value: SupervisorProgram) {
  return executorDirectory(root, checkProgram(value))
}

export async function readSupervisorProgram(root: string): Promise<SupervisorProgram | undefined> {
  let content: string
  try { content = await readFile(join(supervisorDirectory(root), 'current.json'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  return checkProgram(JSON.parse(content))
}

export async function setSupervisorProgram(binding: InstallationBinding, program: SupervisorProgram) {
  await privateSupervisorDirectory(supervisorDirectory(binding.root), binding.owner, true)
  const pin = supervisorProgramDirectory(binding.root, program)
  const directory = supervisorDirectory(binding.root)
  if (binding.platform === 'win32') {
    const escape = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    await atomicWrite(join(directory, 'launch.ps1'), '\ufeff' + [
      "$ErrorActionPreference = 'Stop'",
      `$Root = ${escape(binding.root)}`,
      `if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne '${binding.owner}') { throw 'launcher requires the bound Windows user' }`,
      `if ((!$args.Count -or $args[0] -in @('open','start','restart')) -and [IO.File]::Exists("$Root\\installation\\owner.json")) {`,
      `  & ${escape(join(pin, 'node.exe'))} ${escape(join(pin, 'deploy/client-update.js'))} resume-before-cli $Root`,
      '  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      '}',
      `& "$Root\\runtime\\node.exe" "$Root\\app\\dist\\deploy\\platform-command.js" $Root client-cli cli/index.js --installation $Root ${binding.profile} @args`,
      'exit $LASTEXITCODE',
    ].join('\r\n'), 0o700)
  } else {
    const root = shellQuote(binding.root)
    const recover = [join(pin, 'node'), join(pin, 'deploy/client-update.js'), 'resume-before-cli', binding.root].map(shellQuote).join(' ')
    await atomicWrite(join(directory, 'launch.sh'),
      `#!/bin/sh\nset -eu\ncase "\${1-}" in ''|open|start|restart)\n  if [ -f ${root}/installation/owner.json ]; then ${recover}; fi;;\nesac\nexec ${root}/runtime/bin/node ${root}/app/dist/deploy/platform-command.js ${root} client-cli cli/index.js --installation ${root} ${binding.profile} "$@"\n`, 0o700)
  }
  await atomicWrite(join(supervisorDirectory(binding.root), 'current.json'), JSON.stringify(checkProgram(program)), 0o600)
}

function rpcResult(response: string): SupervisorResult {
  const value = JSON.parse(response) as { result?: SupervisorResult, error?: string }
  if (typeof value.error === 'string') throw new Error(value.error)
  if (typeof value.result !== 'boolean' && !Array.isArray(value.result)) throw new Error('invalid Teams supervisor response')
  return value.result
}

function rpc(path: string, request: SupervisorRequest): Promise<SupervisorResult | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    const chunks: Buffer[] = []
    let connected = false
    let length = 0
    socket.setTimeout(65_000, () => socket.destroy(new Error('Teams supervisor request timed out')))
    socket.once('connect', () => { connected = true; socket.end(JSON.stringify({ version: 1, ...request })) })
    socket.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > supervisorMessageLimit) socket.destroy(new Error('oversized Teams supervisor response'))
      else chunks.push(chunk)
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (!connected && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) resolve(undefined)
      else reject(error)
    })
    socket.once('end', () => {
      try {
        resolve(rpcResult(Buffer.concat(chunks).toString('utf8')))
      } catch (error) { reject(error) }
    })
  })
}

export async function querySupervisor(binding: InstallationBinding, request: SupervisorRequest) {
  if (binding.platform === 'win32') {
    const program = await readSupervisorProgram(binding.root)
    if (!program) return undefined
    return windowsQuery(binding, await verifyPinnedInstallerFile(binding.root, program, windowsControlBinary), request)
  }
  const socket = await supervisorSocket(binding)
  if (socket) {
    const result = await rpc(socket, request)
    if (result !== undefined) return result
  }
  if (await supervisorLockHeld(binding)) {
    const legacy = await legacySupervisorSocket(binding)
    if (legacy) return rpc(legacy, request)
  }
  return undefined
}

async function windowsQuery(binding: InstallationBinding, binary: string, request: SupervisorRequest) {
  const response = await requestWindowsControl(binary, binding, JSON.stringify({ version: 1, ...request }))
  return response === undefined ? undefined : rpcResult(response)
}

async function darwinServiceBinary(binding: InstallationBinding) {
  const program = await readSupervisorProgram(binding.root)
  if (!program) throw new Error('cannot verify macOS process ownership without a pinned supervisor')
  return verifyPinnedInstallerFile(binding.root, program, darwinRunnerBinary())
}

export function windowsBootProbe(binding: InstallationBinding, executor?: SupervisorProgram) {
  let identity: Promise<string> | undefined
  return () => identity ??= (async () => {
    const program = executor ?? await readSupervisorProgram(binding.root)
    if (!program) throw new Error('cannot verify Windows boot identity without a pinned supervisor')
    return windowsBoot(await verifyPinnedInstallerFile(binding.root, program, windowsControlBinary), binding)
  })()
}

async function windowsReceiptPresent(path: string) {
  try { await lstat(path); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

export async function supervisorTreeDrained(binding: InstallationBinding, name: ServiceName, boot?: () => Promise<string>) {
  const path = supervisorReceipt(binding.root, name)
  if (binding.platform === 'darwin') {
    return !await darwinReceiptExists(path) || darwinTreeStopped(await darwinServiceBinary(binding), path)
  }
  if (binding.platform !== 'win32') return linuxProcessTreeDrained(path)
  return windowsProcessTreeDrained(path, boot ?? windowsBootProbe(binding))
}

async function supervisorLockHeld(binding: InstallationBinding) {
  const lock = join(supervisorDirectory(binding.root), 'manager.lock')
  try {
    const info = await lstat(lock)
    if (!info.isFile() || (binding.platform !== 'win32' && String(info.uid) !== binding.owner)) throw new Error('invalid Teams supervisor ownership lock')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (binding.platform === 'win32') return windowsFileLockHeld(lock)
  const probe = posixFileLockProbe(lock)
  const result = await runCommand(probe.file, probe.args)
  if (result.code === 0) return false
  if (result.code === 75) return true
  throw new Error(`could not inspect Teams supervisor ownership lock (${result.code}): ${result.stderr}`)
}

export async function shutdownNodeSupervisor(binding: InstallationBinding) {
  const reply = await querySupervisor(binding, { action: 'shutdown' })
  if (reply !== undefined && reply !== true) throw new Error('Teams supervisor did not shut down')
  const deadline = Date.now() + 5_000
  while (await supervisorLockHeld(binding)) {
    if (Date.now() >= deadline) throw new Error('Teams supervisor did not release its ownership lock')
    await delay(100)
  }
}

export async function clearDrainedWindowsReceipts(binding: InstallationBinding, boot?: () => Promise<string>) {
  if (binding.platform !== 'win32') return
  const currentBoot = boot ?? windowsBootProbe(binding)
  for (const name of supervisorServices) {
    await clearDrainedWindowsReceipt(supervisorReceipt(binding.root, name), currentBoot)
  }
}

export async function startNodeSupervisor(binding: InstallationBinding, program: SupervisorProgram) {
  const directory = supervisorDirectory(binding.root)
  await privateSupervisorDirectory(directory, binding.owner, true)
  const release = await acquireFileLock(join(directory, 'launch.lock'), { waitMs: 15_000 })
  try {
    const windows = binding.platform === 'win32'
    const binary = windows ? await verifyPinnedInstallerFile(binding.root, program, windowsControlBinary) : undefined
    const inspect = () => binary ? windowsQuery(binding, binary, { action: 'inspect' }) : querySupervisor(binding, { action: 'inspect' })
    if (await inspect() !== undefined) return
    if (await supervisorLockHeld(binding)) throw new Error('Teams supervisor is running without a reachable control socket')
    if (binding.platform === 'darwin') {
      const runner = await verifyPinnedInstallerFile(binding.root, program, darwinRunnerBinary())
      await verifyPinnedInstallerFile(binding.root, program, `${darwinRunnerBundle()}/Contents/Info.plist`)
      await checkDarwinKernel(runner)
      for (const name of supervisorServices) {
        const receipt = supervisorReceipt(binding.root, name)
        if (await darwinReceiptExists(receipt)) await darwinDrainReceipt(runner, receipt)
      }
    }
    let identity: Promise<string> | undefined
    const boot = binary ? () => identity ??= windowsBoot(binary, binding) : undefined
    const drainDeadline = Date.now() + (windows ? 27_000 : 0)
    while (!(await Promise.all(supervisorServices.map(name => supervisorTreeDrained(binding, name, boot)))).every(Boolean)) {
      if (Date.now() >= drainDeadline) throw new Error('cannot launch the Teams supervisor before the previous service runners are drained')
      await delay(100)
    }
    if (boot) {
      for (const name of supervisorServices) {
        await clearPreviousBootWindowsReceipt(supervisorReceipt(binding.root, name), boot)
      }
    }
    const pin = windows ? (await verifyPinnedInstaller(binding.root, program)).directory : supervisorProgramDirectory(binding.root, program)
    const log = await open(join(directory, 'supervisor.log'), 'a', 0o600)
    let spawnFailure: Error | undefined
    try {
      const env = { ...process.env }
      delete env.ICODE_INSTALLER_SHA256
      const child = spawn(toNamespacedPath(join(pin, windows ? 'node.exe' : 'node')), [join(pin, 'deploy/user-supervisor.js'), JSON.stringify(binding)], {
        cwd: binding.root, detached: true, windowsHide: true, env, stdio: ['ignore', log.fd, log.fd],
      })
      child.once('error', error => { spawnFailure = error })
      child.unref()
    } finally { await log.close() }
    const deadline = Date.now() + (windows ? 35_000 : 12_000)
    while (Date.now() < deadline) {
      if (spawnFailure) throw spawnFailure
      if (await inspect() !== undefined) return
      await delay(windows ? 120 : 50)
    }
    throw new Error('Teams supervisor did not start; inspect installation/supervisor/supervisor.log')
  } finally { await release() }
}

export class NodeSupervisorAdapter implements ServiceAdapter {
  private verifiedWindowsControl?: { key: string; binary: string }
  private launched = false
  constructor(private readonly binding: InstallationBinding, private readonly launch: (binding: InstallationBinding) => Promise<void>,
    private readonly executor?: SupervisorProgram) {}

  private async query(request: SupervisorRequest): Promise<SupervisorResult | undefined> {
    if (this.binding.platform !== 'win32') return querySupervisor(this.binding, request)
    const program = await readSupervisorProgram(this.binding.root)
    if (!program) return undefined
    const key = `${program.sha256}-${program.nodeSha256}`
    if (this.verifiedWindowsControl?.key !== key) {
      const binary = await verifyPinnedInstallerFile(this.binding.root, program, windowsControlBinary)
      this.verifiedWindowsControl = { key, binary }
    }
    return windowsQuery(this.binding, this.verifiedWindowsControl.binary, request)
  }

  async inspect(): Promise<ServiceState[]> {
    const result = await this.query({ action: 'inspect' })
    if (result !== undefined) {
      if (!Array.isArray(result)) throw new Error('invalid supervisor service status')
      return result
    }
    const held = await supervisorLockHeld(this.binding)
    const boot = this.binding.platform === 'win32' ? windowsBootProbe(this.binding, this.executor) : undefined
    return Promise.all(supervisorServices.map(async name => !held && await supervisorTreeDrained(this.binding, name, boot)
      ? { name, state: 'stopped', detail: 'supervisor is stopped' }
      : { name, state: 'failed', detail: 'process runner has not confirmed shutdown' }))
  }

  async start(service: ServiceName) {
    if (!this.launched) {
      await this.launch(this.binding)
      this.launched = true
    }
    let started = await this.query({ action: 'start', service })
    if (started === undefined) {
      await this.launch(this.binding)
      started = await this.query({ action: 'start', service })
    }
    if (started !== true) throw new Error('Teams supervisor is unavailable')
  }

  async stop(service: ServiceName) {
    const result = await this.query({ action: 'stop', service })
    if (result === true) return
    if (result === undefined && this.binding.platform === 'darwin') {
      const receipt = supervisorReceipt(this.binding.root, service)
      if (await darwinReceiptExists(receipt)) {
        const release = await acquireFileLock(join(supervisorDirectory(this.binding.root), 'launch.lock'), { waitMs: 15_000 })
        try {
          if (await this.query({ action: 'stop', service }) === true) return
          if (await supervisorLockHeld(this.binding)) throw new Error('macOS supervisor still owns its process runner')
          await darwinDrainReceipt(await darwinServiceBinary(this.binding), receipt)
        } finally { await release() }
      }
    }
    if (result === undefined && this.binding.platform === 'win32') {
      const boot = windowsBootProbe(this.binding, this.executor)
      const receipt = supervisorReceipt(this.binding.root, service)
      if (await windowsReceiptPresent(receipt)) {
        const release = await acquireFileLock(join(supervisorDirectory(this.binding.root), 'launch.lock'), { waitMs: 15_000 })
        try {
          if (await this.query({ action: 'stop', service }) === true) return
          if (await supervisorLockHeld(this.binding) || !await supervisorTreeDrained(this.binding, service, boot)) {
            throw new Error('Teams supervisor could not confirm service shutdown')
          }
          await clearPreviousBootWindowsReceipt(receipt, boot)
          return
        } finally { await release() }
      }
      if (await supervisorLockHeld(this.binding) || !await supervisorTreeDrained(this.binding, service, boot)) {
        throw new Error('Teams supervisor could not confirm service shutdown')
      }
      return
    }
    if (result !== undefined || await supervisorLockHeld(this.binding) || !await supervisorTreeDrained(this.binding, service)) {
      throw new Error('Teams supervisor could not confirm service shutdown')
    }
  }

  async owns(pid: number) { return await this.query({ action: 'owns', pid }) === true }

  async stopped() {
    const states = await this.inspect()
    return states.every(state => state.state === 'stopped' || state.inactive === true)
  }
}
