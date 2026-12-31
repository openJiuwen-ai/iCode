// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { open, lstat, realpath, rmdir, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join, toNamespacedPath } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import { assertInstallationOwner, checkBinding } from './management/installation.js'
import { darwinRunnerBinary, darwinRunnerBundle, linuxRunnerBinary, verifyPinnedInstaller } from './installer-material.js'
import { launchNodeInstallerJob, nodeInstallerJobActive } from './node-installer-job.js'
import {
  createManagedComponentController,
  createManagedContainerControl,
  type ManagedComponentController,
  type ManagedContainerControl,
} from './component-runner.js'
import type { ServiceName, ServiceState } from './management/lifecycle.js'
import { linuxProcess, linuxProcessNamespace, linuxProcessReceipt } from './management/linux-processes.js'
import {
  privateSupervisorDirectory, supervisorDirectory, supervisorMessageLimit, supervisorReceipt, supervisorServices, supervisorSocket,
  supervisorSocketLocation, supervisorTreeDrained, type SupervisorRequest, type SupervisorResult,
} from './management/node-supervisor.js'
import { serveWindowsControl, windowsControlArguments } from './management/windows-control.js'
import { cleanupFailedWindowsLaunch, clearPreviousBootWindowsReceipt, windowsBoot, windowsManagerBirth, windowsProcessReservation } from './management/windows-processes.js'
import { darwinDrainReceipt, darwinReceiptExists, darwinRunnerOwns, darwinRunnerReady, reserveDarwinProcess } from './management/darwin-processes.js'

const binding = checkBinding(JSON.parse(process.argv[2] ?? 'null'))
if (binding.serviceManager !== 'node' || await realpath(binding.root) !== binding.root) throw new Error('Teams supervisor requires a canonical Node installation')
await assertInstallationOwner(binding)
delete process.env.ICODE_INSTALLER_SHA256

const root = binding.root
const directory = supervisorDirectory(root)
const programDirectory = dirname(process.argv[1]!)
const windows = binding.platform === 'win32'
const darwin = binding.platform === 'darwin'
const darwinBinary = join(programDirectory, '..', darwinRunnerBinary())
const controlBinary = join(programDirectory, 'win32-x64/control-pipe.exe')
const managerBirth = windows ? await windowsManagerBirth(controlBinary, binding) : undefined
if (windows) process.env.ICODE_FILE_LOCK_HELPER = controlBinary
let bootIdentity: Promise<string> | undefined
const boot = () => bootIdentity ??= windowsBoot(controlBinary, binding)
await privateSupervisorDirectory(directory, binding.owner, true)
const release = await acquireFileLock(join(directory, 'manager.lock'), { waitMs: 5_000 })
interface Service {
  desired: boolean
  child?: ChildProcess
  ready?: Promise<void>
  closed?: Promise<void>
  timer?: NodeJS.Timeout
  failures: number
  failure?: string
  container?: ManagedContainerControl
  controller?: ManagedComponentController
}
const services = new Map<ServiceName, Service>(supervisorServices.map(name => [name, { desired: false, failures: 0 }]))
const service = (name: ServiceName) => services.get(name)!
const drained = (name: ServiceName) => supervisorTreeDrained(binding, name, boot)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
let shuttingDown = false
let mutations = Promise.resolve()

function mutate<T>(work: () => Promise<T>) {
  const next = mutations.then(work)
  mutations = next.then(() => undefined, error => { process.stderr.write(`Teams supervisor command: ${message(error)}\n`) })
  return next
}

async function state(name: ServiceName): Promise<ServiceState> {
  const slot = service(name)
  if (slot.desired && slot.child && !slot.failure) return { name, state: 'running', detail: 'managed by Teams' }
  if (slot.desired || !await drained(name)) return { name, state: 'failed', detail: slot.failure ?? 'process runner has not confirmed shutdown' }
  if (slot.failure) return { name, state: 'failed', inactive: true, detail: slot.failure }
  return { name, state: 'stopped', detail: 'stopped' }
}

async function reserveLinux() {
  const identity = await linuxProcess(process.pid)
  if (!identity) throw new Error('Teams supervisor process identity disappeared')
  return { pid: process.pid, pidStart: identity.start, ...await linuxProcessNamespace(), drained: false }
}

async function begin(name: ServiceName) {
  if (shuttingDown) throw new Error('Teams supervisor is shutting down')
  const slot = service(name)
  if (slot.child) return slot.ready
  if (!await drained(name)) throw new Error('previous service process runner has not confirmed shutdown')
  const command = name === 'daemon' ? 'client-daemon' : 'client-web-gateway'
  let child: ChildProcess
  let launchFailure: Error | undefined
  const receipt = supervisorReceipt(root, name)
  const reservation = windows ? windowsProcessReservation(await boot()) : darwin ? await reserveDarwinProcess(darwinBinary) : await reserveLinux()
  const logPath = join(directory, name + '.log')
  const log = await open(logPath, 'a', 0o600)
  let reserved = false
  let container: ManagedContainerControl | undefined
  try {
    await atomicWrite(receipt, JSON.stringify(reservation), 0o600)
    reserved = true
    if ('launch' in reservation && 'manager' in reservation) {
      const bundle = join(programDirectory, '..', darwinRunnerBundle())
      child = spawn('/usr/bin/open', ['-W', '-n', '-g', '-j', '-a', bundle, '--args', 'run', receipt, reservation.launch, root, command, logPath],
        { stdio: ['ignore', log.fd, log.fd] })
    } else if ('launch' in reservation) {
      const runner = spawn(toNamespacedPath(controlBinary), ['run-managed-service', ...windowsControlArguments(binding),
        root, command, reservation.launch, String(process.pid), managerBirth!],
        { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', log.fd] })
      container = createManagedContainerControl(runner.stdin!, runner.stdout!)
      child = runner
    } else {
      child = spawn(join(programDirectory, '..', linuxRunnerBinary()), ['--managed', receipt], {
        env: { ...process.env, ICODE_INSTALL_ROOT: root }, stdio: ['pipe', log.fd, log.fd, 'pipe'],
      })
      container = createManagedContainerControl(child.stdin!, child.stdio[3] as Readable)
    }
    child.on('error', error => { launchFailure = error })
  } catch (error) {
    await log.close()
    if (reserved) {
      try { await atomicWrite(receipt, JSON.stringify({ ...reservation, drained: true }), 0o600) }
      catch (drainError) { throw new AggregateError([error, drainError], 'service launch and receipt cleanup failed') }
    }
    throw error
  }
  slot.child = child
  slot.failure = undefined
  slot.container = container
  child.stdin?.on('error', error => { process.stderr.write(`${name} process runner control pipe: ${message(error)}\n`) })

  slot.closed = new Promise<void>(resolve => {
    child.once('close', (code, signal) => {
      if (slot.timer) { clearTimeout(slot.timer); slot.timer = undefined }
      const orphanedController = slot.controller
      slot.child = undefined
      slot.ready = undefined
      slot.container = undefined
      slot.controller = undefined
      if (orphanedController) {
        void orphanedController.disposeAbrupt().catch(error => {
          process.stderr.write(`${name} controller cleanup: ${message(error)}\n`)
        })
      }
      if (launchFailure || code !== 0) slot.failure = launchFailure ? message(launchFailure) : `process runner exited (${signal ?? code})`
      if (slot.desired && !shuttingDown) {
        slot.failures++
        if (slot.failures <= 3) {
          slot.timer = setTimeout(() => {
            slot.timer = undefined
            if (slot.desired) void mutate(() => begin(name)).catch(error => { slot.failure = message(error) })
          }, 1_000)
        } else slot.failure = 'service repeatedly exited'
      }
      resolve()
    })
  })
  const closed = slot.closed

  const startup = (async () => {
    if (darwin) {
      await Promise.all([darwinRunnerReady(darwinBinary, receipt, child), log.close()])
      return
    }
    const [containerPid] = await Promise.all([container!.ready, log.close()])
    const nodeBinary = join(root, windows ? 'runtime/node.exe' : 'runtime/bin/node')
    const controller = createManagedComponentController({
      root,
      profile: binding.profile,
      componentId: command,
      nodeBinary,
      windows,
      windowsFileLockHelper: windows ? controlBinary : undefined,
      containerPid,
      container: container!,
      recoverInstallation: async (targetId, executor) => {
        if (await nodeInstallerJobActive(root, targetId)) return
        const pinned = await verifyPinnedInstaller(root, executor)
        await launchNodeInstallerJob(root, targetId, pinned.node, [pinned.entry, 'recover', root, targetId])
      },
      onExternalStop: () => {
        void mutate(() => stop(name))
      },
      onFatalError: error => {
        slot.failure = message(error)
        slot.desired = false
        container!.drain()
      },
    })
    slot.controller = controller
    await controller.start()
  })()
  slot.ready = startup

  try { await startup }
  catch (error) {
    slot.controller = undefined
    container?.drain()
    if (darwin) {
      try { await darwinDrainReceipt(darwinBinary, receipt) }
      catch (drainError) { throw new AggregateError([error, drainError], 'macOS service launch and cleanup failed') }
    }
    if (!child.pid && launchFailure) {
      await atomicWrite(receipt, JSON.stringify({ ...reservation, drained: true }), 0o600)
    } else if (windows && 'launch' in reservation && !('manager' in reservation)) {
      try { await cleanupFailedWindowsLaunch(receipt, reservation, closed, atomicWrite) }
      catch (drainError) { throw new AggregateError([error, drainError], 'Windows service launch and receipt cleanup failed') }
    } else if (!darwin) {
      await Promise.race([closed, delay(15_000, undefined, { ref: false })])
    }
    throw launchFailure ?? error
  }
  if (launchFailure) throw launchFailure
  if (slot.child === child) {
    slot.timer = setTimeout(() => { slot.failures = 0 }, 30_000)
    slot.timer.unref()
  }
}

async function stop(name: ServiceName) {
  const slot = service(name)
  slot.desired = false
  if (slot.timer) { clearTimeout(slot.timer); slot.timer = undefined }
  if (darwin) {
    const receipt = supervisorReceipt(root, name)
    if (await darwinReceiptExists(receipt)) await darwinDrainReceipt(darwinBinary, receipt)
  }
  let controllerError: unknown
  if (slot.controller) {
    const controller = slot.controller
    slot.controller = undefined
    try { await controller.stop() }
    catch (error) { controllerError = error }
  }
  if (slot.child) {
    if (slot.container) slot.container.drain()
    else if (!darwin) slot.child.kill('SIGTERM')
    await Promise.race([slot.closed!, delay(45_000, undefined, { ref: false }).then(() => {
      throw new Error(`${name} process runner did not finish shutting down`)
    })])
  }
  if (controllerError) throw controllerError
  if (!await drained(name)) throw new Error(`${name} process runner could not confirm its processes exited`)
  if (windows) await clearPreviousBootWindowsReceipt(supervisorReceipt(root, name), boot)
  return true as const
}

async function owns(pid: number) {
  if (windows) {
    for (const name of supervisorServices) if (await service(name).container?.owns(pid)) return true
    return false
  }
  if (darwin) {
    for (const name of supervisorServices) {
      if (service(name).child && await darwinRunnerOwns(darwinBinary, supervisorReceipt(root, name), pid)) return true
    }
    return false
  }
  const runners = new Map<number, string>()
  for (const name of supervisorServices) {
    const child = service(name).child
    if (!child?.pid) continue
    const receipt = await linuxProcessReceipt(supervisorReceipt(root, name))
    if (receipt && !receipt.drained && receipt.pid === child.pid) runners.set(receipt.pid, receipt.pidStart)
  }
  for (let depth = 0; pid > 1 && depth < 128; depth++) {
    const identity = await linuxProcess(pid)
    if (!identity) return false
    const start = runners.get(identity.parent)
    if (start !== undefined) return (await linuxProcess(identity.parent))?.start === start
    pid = identity.parent
  }
  return false
}

function request(input: Buffer): SupervisorRequest {
  const value = JSON.parse(input.toString('utf8')) as SupervisorRequest & { version?: number }
  if (!value || value.version !== 1) throw new Error('unsupported Teams supervisor protocol')
  if (value.action === 'inspect' || value.action === 'shutdown') return value
  if ((value.action === 'start' || value.action === 'stop') && supervisorServices.includes(value.service)) return value
  if (value.action === 'owns' && Number.isSafeInteger(value.pid) && value.pid > 1) return value
  if (value.action === 'install' && (value.job === 'apply' || value.job === 'recover') && /^[a-f0-9]{64}$/.test(value.id)
    && /^[a-f0-9]{64}$/.test(value.executor?.sha256) && /^[a-f0-9]{64}$/.test(value.executor?.nodeSha256)) return value
  throw new Error('invalid Teams supervisor request')
}

async function dispatch(input: Buffer): Promise<{ reply: string; close?: true }> {
  try {
    const command = request(input)
    let result: SupervisorResult
    switch (command.action) {
      case 'inspect': result = await Promise.all(supervisorServices.map(state)); break
      case 'start': result = await mutate(async () => {
        const slot = service(command.service)
        slot.desired = true
        if (!slot.child) slot.failures = 0
        await begin(command.service)
        return true
      }); break
      case 'stop': result = await mutate(() => stop(command.service)); break
      case 'owns': result = await owns(command.pid); break
      case 'install': result = await mutate(async () => {
        if (shuttingDown) throw new Error('Teams supervisor is shutting down')
        const pinned = await verifyPinnedInstaller(root, command.executor)
        await launchNodeInstallerJob(root, command.id, pinned.node, [pinned.entry, command.job, root, command.id])
        return true
      }); break
      case 'shutdown': return await mutate(async () => {
        if ([...services.values()].some(slot => slot.desired || slot.child) || !(await Promise.all(supervisorServices.map(drained))).every(Boolean)) {
          throw new Error('stop both services before shutting down the Teams supervisor')
        }
        shuttingDown = true
        return { reply: JSON.stringify({ result: true }), close: true }
      })
    }
    return { reply: JSON.stringify({ result }) }
  } catch (error) {
    return { reply: JSON.stringify({ error: message(error) }) }
  }
}

async function unixControl() {
  const location = supervisorSocketLocation(binding)
  const socketPath = (await supervisorSocket(binding, true))!
  try {
    if (!(await lstat(socketPath)).isSocket()) throw new Error('invalid stale Teams supervisor socket')
    await unlink(socketPath)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const server = createServer({ allowHalfOpen: true }, socket => {
    let size = 0
    const chunks: Buffer[] = []
    socket.setTimeout(10_000, () => socket.destroy())
    socket.on('error', error => process.stderr.write(`Teams supervisor socket: ${message(error)}\n`))
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > supervisorMessageLimit) socket.destroy(new Error('oversized Teams supervisor request'))
      else chunks.push(chunk)
    })
    socket.once('end', () => {
      socket.setTimeout(0)
      void dispatch(Buffer.concat(chunks)).then(({ reply, close }) => {
        socket.end(reply)
        if (close) server.close()
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => { server.off('error', reject); resolve() })
  })
  const closed = new Promise<void>((resolve, reject) => {
    server.once('close', () => {
      if (!location.overflow) { resolve(); return }
      void rmdir(location.directory).then(
        () => resolve(),
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTEMPTY') resolve()
          else reject(error)
        },
      )
    })
    server.once('error', reject)
  })
  return { close: () => server.close(), closed }
}

async function drainServices() {
  const results = await mutate(() => Promise.allSettled(supervisorServices.map(stop)))
  for (const result of results) if (result.status === 'rejected') {
    process.exitCode = 1
    process.stderr.write(`${message(result.reason)}\n`)
  }
}

try {
  const control = managerBirth ? serveWindowsControl(controlBinary, binding, managerBirth, dispatch) : await unixControl()
  process.on('SIGHUP', () => process.stderr.write('Teams supervisor received SIGHUP\n'))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    shuttingDown = true
    void drainServices().then(() => control.close())
  })
  try {
    await control.closed
  } finally {
    if (!shuttingDown) {
      shuttingDown = true
      await drainServices()
    }
  }
} finally {
  await release()
}
