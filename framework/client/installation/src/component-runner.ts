// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { parseClientEnvironment } from '../../application/src/bound-installation.js'
import { clientPaths } from '../../application/src/paths.js'
import { prepareClientStartup } from '../../application/src/prepare-startup.js'
import { readInstallationOwner } from '../../updates/src/installation-state.js'
import { installationTerminal } from '../../updates/contracts/installation.js'
import { stopInstalledCore } from '../../updates/src/stop-installed-core.js'
import { launchInstaller } from './installer-executor.js'
import { activePlatformComponent } from './platform-component-store.js'
import { resolveClientEnvironment } from '../../../shared/process-environment/environment.js'

export const WINDOWS_STDIN_SHUTDOWN_PRELOAD =
  'data:text/javascript,process.stdin.resume();process.stdin.once("end",()=>process.emit("SIGTERM"));process.stdin.unref();'

export type ManagedComponentId = 'client-daemon' | 'client-web-gateway'

export interface ManagedChildExit {
  pid: number
  exitCode: number | null
  signal: string | null
}

export interface ManagedSpawnRequest {
  exec: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

export interface ManagedContainerCallbacks {
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onEscalated?: (pid: number) => void
  onChildExited?: (info: ManagedChildExit) => void
  onDrained?: () => void
}

export interface ManagedContainerControl {
  ready: Promise<number>
  setCallbacks(callbacks: ManagedContainerCallbacks): void
  spawn(request: ManagedSpawnRequest): Promise<number>
  stopChild(timeoutMs?: number): Promise<void>
  owns(pid: number): Promise<boolean>
  drain(): void
}

interface ContainerEventFrame {
  event?: string
  pid?: number
  owned?: boolean
  code?: number | null
  signal?: string | null
  data?: string
  error?: string
}

export function createManagedContainerControl(stdin: Writable, eventsStream: Readable): ManagedContainerControl {
  const lines = createInterface({ input: eventsStream, crlfDelay: Infinity })
  let readySettled = false
  let drained = false
  let closed = false
  let callbacks: ManagedContainerCallbacks = {}
  let stdoutDecoder = new StringDecoder('utf8')
  let stderrDecoder = new StringDecoder('utf8')
  let activeChildPid: number | undefined

  let pendingSpawn: { resolve: (pid: number) => void; reject: (error: Error) => void } | undefined
  let pendingStop: { resolve: () => void; reject: (error: Error) => void } | undefined
  let pendingOwns: { pid: number; resolve: (owned: boolean) => void; reject: (error: Error) => void } | undefined

  const writeCommand = (payload: Record<string, unknown>): Promise<void> => new Promise((resolveWrite, rejectWrite) => {
    if (closed || stdin.writableEnded) {
      rejectWrite(new Error('managed service container control stream is closed'))
      return
    }
    stdin.write(JSON.stringify(payload) + '\n', error => {
      if (error) rejectWrite(error)
      else resolveWrite()
    })
  })

  const ready = new Promise<number>((resolveReady, rejectReady) => {
    const readyTimer = setTimeout(() => {
      fail(new Error('managed service container did not become ready'))
    }, 30_000)
    readyTimer.unref()

    const fail = (error: Error) => {
      clearTimeout(readyTimer)
      closed = true
      if (!readySettled) {
        readySettled = true
        rejectReady(error)
      }
      pendingSpawn?.reject(error)
      pendingSpawn = undefined
      pendingStop?.reject(error)
      pendingStop = undefined
      pendingOwns?.reject(error)
      pendingOwns = undefined
      if (!stdin.writableEnded) stdin.end()
    }

    lines.on('line', raw => {
      const line = raw.trim()
      if (!line) return
      let frame: ContainerEventFrame
      try {
        frame = JSON.parse(line) as ContainerEventFrame
      } catch {
        fail(new Error('invalid managed service container reply'))
        return
      }
      switch (frame.event) {
        case 'ready':
          if (readySettled || typeof frame.pid !== 'number' || !Number.isSafeInteger(frame.pid) || frame.pid <= 0) {
            fail(new Error('invalid managed service container readiness reply'))
            return
          }
          readySettled = true
          clearTimeout(readyTimer)
          resolveReady(frame.pid)
          return

        case 'spawned':
          if (!readySettled || !pendingSpawn || typeof frame.pid !== 'number' || !Number.isSafeInteger(frame.pid) || frame.pid <= 0) {
            fail(new Error('unexpected managed service spawn reply'))
            return
          }
          activeChildPid = frame.pid
          stdoutDecoder = new StringDecoder('utf8')
          stderrDecoder = new StringDecoder('utf8')
          pendingSpawn.resolve(frame.pid)
          pendingSpawn = undefined
          return

        case 'spawn-error':
          if (!pendingSpawn) {
            fail(new Error(`unexpected managed service spawn error: ${frame.error ?? 'unknown'}`))
            return
          }
          pendingSpawn.reject(new Error(frame.error || 'managed service spawn failed'))
          pendingSpawn = undefined
          return

        case 'stdout':
          if (typeof frame.data === 'string') {
            const text = stdoutDecoder.write(Buffer.from(frame.data, 'base64'))
            if (text) callbacks.onStdout?.(text)
          }
          return

        case 'stderr':
          if (typeof frame.data === 'string') {
            const text = stderrDecoder.write(Buffer.from(frame.data, 'base64'))
            if (text) callbacks.onStderr?.(text)
          }
          return

        case 'termination-escalated':
          if (typeof frame.pid === 'number') callbacks.onEscalated?.(frame.pid)
          return

        case 'stop-error':
          if (pendingStop) {
            pendingStop.reject(new Error(frame.error || 'owned child termination signal failed'))
            pendingStop = undefined
          }
          return

        case 'exited': {
          const tailOut = stdoutDecoder.end()
          if (tailOut) callbacks.onStdout?.(tailOut)
          const tailErr = stderrDecoder.end()
          if (tailErr) callbacks.onStderr?.(tailErr)
          const pid = typeof frame.pid === 'number' ? frame.pid : (activeChildPid ?? 0)
          activeChildPid = undefined
          const exitCode = typeof frame.code === 'number' ? frame.code : null
          const signal = typeof frame.signal === 'string' ? frame.signal : null
          if (pendingStop) {
            pendingStop.resolve()
            pendingStop = undefined
          }
          callbacks.onChildExited?.({ pid, exitCode, signal })
          return
        }

        case 'owned':
          if (!pendingOwns || frame.pid !== pendingOwns.pid || typeof frame.owned !== 'boolean') {
            fail(new Error('invalid managed service ownership reply'))
            return
          }
          pendingOwns.resolve(frame.owned)
          pendingOwns = undefined
          return

        case 'drained':
          drained = true
          pendingOwns?.resolve(false)
          pendingOwns = undefined
          callbacks.onDrained?.()
          return

        default:
          fail(new Error('invalid managed service container event'))
      }
    })

    lines.once('close', () => {
      if (!drained) fail(new Error('managed service container control closed'))
      else {
        closed = true
        pendingOwns?.resolve(false)
        pendingOwns = undefined
      }
    })
  })

  return {
    ready,
    setCallbacks(next) { callbacks = next },
    async spawn(request) {
      if (!readySettled || closed || drained) throw new Error('managed service container is not ready')
      if (pendingSpawn) throw new Error('managed service container is already spawning a child')
      let timer: NodeJS.Timeout | undefined
      try {
        return await new Promise<number>((resolveSpawn, rejectSpawn) => {
          pendingSpawn = { resolve: resolveSpawn, reject: rejectSpawn }
          timer = setTimeout(() => {
            pendingSpawn = undefined
            rejectSpawn(new Error('managed service child spawn timed out'))
          }, 15_000)
          timer.unref()
          void writeCommand({ cmd: 'spawn', ...request }).catch(error => {
            if (pendingSpawn) {
              pendingSpawn = undefined
              rejectSpawn(error instanceof Error ? error : new Error(String(error)))
            }
          })
        })
      } finally {
        clearTimeout(timer)
      }
    },
    async stopChild(timeoutMs = 5_000) {
      if (activeChildPid === undefined) return
      if (closed || drained) return
      if (pendingStop) throw new Error('managed service container is already stopping its child')
      let timer: NodeJS.Timeout | undefined
      try {
        await new Promise<void>((resolveStop, rejectStop) => {
          pendingStop = { resolve: resolveStop, reject: rejectStop }
          timer = setTimeout(() => {
            pendingStop = undefined
            rejectStop(new Error('owned child did not exit within 10 seconds'))
          }, Math.max(10_000, timeoutMs + 5_000))
          timer.unref()
          void writeCommand({ cmd: 'stop-child', timeoutMs }).catch(error => {
            if (pendingStop) {
              pendingStop = undefined
              rejectStop(error instanceof Error ? error : new Error(String(error)))
            }
          })
        })
      } finally {
        clearTimeout(timer)
      }
    },
    async owns(pid: number) {
      if (!readySettled || closed || drained) return false
      if (pendingOwns) throw new Error('managed service container is already checking ownership')
      let timer: NodeJS.Timeout | undefined
      try {
        return await new Promise<boolean>((resolveOwns, rejectOwns) => {
          pendingOwns = { pid, resolve: resolveOwns, reject: rejectOwns }
          timer = setTimeout(() => {
            pendingOwns = undefined
            rejectOwns(new Error('managed service ownership check timed out'))
          }, 5_000)
          timer.unref()
          void writeCommand({ cmd: 'owns', pid }).catch(error => {
            if (pendingOwns) {
              pendingOwns = undefined
              rejectOwns(error instanceof Error ? error : new Error(String(error)))
            }
          })
        })
      } finally {
        clearTimeout(timer)
      }
    },
    drain() {
      drained = true
      if (!stdin.writableEnded) stdin.end(JSON.stringify({ cmd: 'drain' }) + '\n')
    },
  }
}

export interface ManagedComponentOptions {
  root: string
  profile: 'prod' | 'test'
  componentId: ManagedComponentId
  nodeBinary: string
  windows: boolean
  windowsFileLockHelper?: string
  containerPid: number
  container: ManagedContainerControl
  recoverInstallation?: (targetId: string, executor: { sha256: string; nodeSha256: string }) => Promise<void>
  onExternalStop?: () => void
  onFatalError?: (error: Error) => void
}

export interface ManagedComponentController {
  start(): Promise<void>
  stop(): Promise<void>
  disposeAbrupt(): Promise<void>
}

const ENROLLMENT_KEYS = [
  'ICODE_NODE_ID',
  'ICODE_NODE_CREDENTIAL',
  'ICODE_PENDING_NODE_ID',
  'ICODE_PENDING_NODE_CREDENTIAL',
] as const

function extractSecretValues(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(([name, value]) => value && /authorization|cookie|credential|password|secret|token/i.test(name))
    .map(([, value]) => value!)
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

async function withTraceParent<T>(traceparent: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!traceparent || process.env.ICODE_INSTALL_TRACEPARENT) return work()
  process.env.ICODE_INSTALL_TRACEPARENT = traceparent
  try {
    return await work()
  } finally {
    if (process.env.ICODE_INSTALL_TRACEPARENT === traceparent) delete process.env.ICODE_INSTALL_TRACEPARENT
  }
}

function createRunnerEventLog(options: {
  componentId: string
  runnerPid: number
  eventFile: string
  observeRoot: string
  getLogger: () => ReturnType<Context['logger']> | undefined
  wrapObserve?: <T>(work: () => Promise<T>) => Promise<T>
}) {
  const { componentId, runnerPid, eventFile, observeRoot, getLogger } = options
  const wrapObserve = options.wrapObserve ?? (<T>(work: () => Promise<T>) => work())
  let eventWrites = Promise.resolve()
  let pendingEvents = 0
  let droppedEvents = 0
  let eventsClosed = false
  let evidenceFailureReported = false

  function record(phase: string, fields: Record<string, string | number | boolean | null | undefined> = {}): void {
    if (eventsClosed || pendingEvents >= 64) {
      if (++droppedEvents === 1) getLogger()?.info('runner.events.dropped', { queued: pendingEvents, dropped: droppedEvents })
      return
    }
    pendingEvents++
    const line = JSON.stringify({ at: new Date().toISOString(), componentId, phase, runnerPid, eventsDropped: droppedEvents, ...fields }) + '\n'
    eventWrites = eventWrites.then(async () => {
      await mkdir(dirname(eventFile), { recursive: true })
      await appendFile(eventFile, line, { mode: 0o600 })
      if ((await stat(eventFile)).size > 256 * 1_024) {
        const lines = (await readFile(eventFile, 'utf8')).trim().split('\n').slice(-200)
        await writeFile(eventFile, lines.join('\n') + '\n', { mode: 0o600 })
      }
    }).catch(error => {
      console.error('[component-runner] event persistence failed:', error)
      if (!evidenceFailureReported) {
        evidenceFailureReported = true
        void wrapObserve(() => observeLocal(observeRoot, 'client.runner.evidence', { component: componentId }, operation => {
          operation.event('client.runner.evidence.failed', { component: componentId })
          throw error
        })).then(undefined, () => { droppedEvents++ })
      }
    })
    eventWrites = eventWrites.finally(() => { pendingEvents-- })
  }

  async function flush(): Promise<void> {
    eventsClosed = true
    getLogger()?.info('runner.events.state', { queued: pendingEvents, dropped: droppedEvents })
    let eventDeadline: NodeJS.Timeout | undefined
    try {
      await Promise.race([eventWrites, new Promise<never>((_, reject) => {
        eventDeadline = setTimeout(() => reject(new Error('event storage deadline exceeded; optional evidence may be incomplete')), 1_000)
      })])
    } finally {
      clearTimeout(eventDeadline)
    }
  }

  return {
    record,
    flush,
    noteDropped() { droppedEvents++ },
  }
}

async function recoverPendingInstallation(
  installRoot: string,
  operation: { event(name: string, attributes?: Record<string, string | number | boolean>): void },
  logger: ReturnType<Context['logger']> | undefined,
  recover: (targetId: string, executor: { sha256: string; nodeSha256: string }, binding: Parameters<typeof launchInstaller>[4]) => Promise<void>,
): Promise<void> {
  const transaction = await readInstallationOwner(installRoot)
  if (!transaction || transaction.phase === 'repair-required') return
  try {
    await recover(transaction.target.id, transaction.executor, transaction.bootstrap?.binding)
  } catch (error) {
    if (!installationTerminal(transaction.phase)) throw error
    operation.event('client.runner.installation-cleanup-failed', {
      targetId: transaction.target.id,
      phase: transaction.phase,
      error: error instanceof Error ? error.message : String(error),
    })
    logger?.warn('runner.installation-cleanup.failed', { targetId: transaction.target.id, error })
  }
  operation.event('client.runner.installation-resumed', { targetId: transaction.target.id, phase: transaction.phase })
}

export function createManagedComponentController(options: ManagedComponentOptions): ManagedComponentController {
  const { root, profile, componentId, nodeBinary, windows, windowsFileLockHelper, containerPid, container } = options
  if (!isClientPlatformId(componentId) || !['client-daemon', 'client-web-gateway'].includes(componentId)) {
    throw new Error('unsupported supervised platform component')
  }
  const dataDir = join(root, 'state')
  const logDir = join(root, 'logs')
  const pidFile = resolve(dataDir, 'runners', `${componentId}.pid`)
  const stopFile = resolve(dataDir, 'runners', `${componentId}.stop`)
  const eventFile = resolve(dataDir, 'runner-events', `${componentId}.ndjson`)

  let context: Context | undefined
  let logs: ReturnType<typeof installLogger> | undefined
  let logger: ReturnType<Context['logger']> | undefined
  let baseServiceEnv: Record<string, string> = {}
  let localCredential: string | undefined
  let traceParentFromEnv: string | undefined
  let activeChildPid: number | undefined
  let activeVersion: string | undefined
  let closing = false
  let disposed = false
  let pendingRestart: NodeJS.Timeout | undefined
  let stopPollTimer: NodeJS.Timeout | undefined
  let stopPromise: Promise<void> | undefined

  const events = createRunnerEventLog({
    componentId,
    runnerPid: containerPid,
    eventFile,
    observeRoot: root,
    getLogger: () => logger,
    wrapObserve: work => withTraceParent(traceParentFromEnv, work),
  })
  const record = events.record

  function scheduleStopPoll(): void {
    if (closing || disposed) return
    stopPollTimer = setTimeout(() => {
      stopPollTimer = undefined
      if (closing || disposed) return
      void stat(stopFile).then(
        () => {
          if (!closing) options.onExternalStop?.()
        },
        error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            logger?.error('runner.stop-request.failed', error)
          }
          scheduleStopPoll()
        },
      )
    }, 100)
    stopPollTimer.unref()
  }

  async function launchChild(isInitial: boolean): Promise<void> {
    if (closing || disposed) return
    await withTraceParent(traceParentFromEnv, () => observeLocal(root, 'client.runner.start', { component: componentId }, async operation => {
      if (componentId === 'client-daemon' && options.recoverInstallation) {
        const recoverInstallation = options.recoverInstallation
        await recoverPendingInstallation(root, operation, logger, (targetId, executor) => recoverInstallation(targetId, executor))
      }

      const selected = await activePlatformComponent(dataDir, componentId)
      const entry = resolve(selected.directory, componentId === 'client-daemon' ? 'daemon/index.js' : 'ui/server.js')
      const saved = parseClientEnvironment(await readFile(resolve(dataDir, 'client.env'), 'utf8'))
      if (saved.ICODE_INSTALL_TRACEPARENT) traceParentFromEnv = saved.ICODE_INSTALL_TRACEPARENT
      const resolvedBase = toStringEnv(await resolveClientEnvironment())
      const childEnv: Record<string, string> = isInitial
        ? { ...resolvedBase, ...baseServiceEnv, ...saved }
        : { ...resolvedBase, ...baseServiceEnv }
      for (const key of ENROLLMENT_KEYS) {
        delete childEnv[key]
        if (saved[key] !== undefined) childEnv[key] = saved[key]
      }
      delete childEnv.ICODE_INSTALLER_SHA256
      childEnv.ICODE_INSTALL_ROOT = root
      childEnv.ICODE_DATA_DIR = childEnv.ICODE_DATA_DIR || dataDir
      childEnv.ICODE_PROFILE = childEnv.ICODE_PROFILE || profile
      childEnv.ICODE_COMPONENT_VERSION = selected.version
      if (windows && windowsFileLockHelper) childEnv.ICODE_FILE_LOCK_HELPER = windowsFileLockHelper
      localCredential = childEnv.ICODE_LOCAL_CREDENTIAL

      if (closing || disposed) return
      operation.event('client.runner.selected', { component: componentId, version: selected.version })
      record('selected', { version: selected.version, entry: entry.split(/[\\/]/).at(-1) })

      const spawnArgs = windows
        ? ['--import', WINDOWS_STDIN_SHUTDOWN_PRELOAD, entry]
        : [entry]
      activeVersion = selected.version
      try {
        const childPid = await container.spawn({ exec: nodeBinary, args: spawnArgs, cwd: root, env: childEnv })
        activeChildPid = childPid
        record('started', { version: selected.version, childPid })
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        record('start-failed', { version: selected.version, errorType: err.name, error: err.message })
        logger?.error('runner.child-start.failed', { componentId, error: err })
        throw err
      }
    }))
  }

  async function finalizeResources(): Promise<void> {
    if (disposed) return
    disposed = true
    if (stopPollTimer) { clearTimeout(stopPollTimer); stopPollTimer = undefined }
    if (pendingRestart) { clearTimeout(pendingRestart); pendingRestart = undefined }
    await events.flush()
    if (context) await context.fiber.dispose()
    if (logs) await logs.flush()
  }

  return {
    async start() {
      const prepared = await prepareClientStartup(root, profile)
      const saved = parseClientEnvironment(await readFile(resolve(dataDir, 'client.env'), 'utf8'))
      baseServiceEnv = { ...prepared, ...saved }
      if (baseServiceEnv.ICODE_INSTALL_TRACEPARENT) traceParentFromEnv = baseServiceEnv.ICODE_INSTALL_TRACEPARENT
      localCredential = baseServiceEnv.ICODE_LOCAL_CREDENTIAL ?? process.env.ICODE_LOCAL_CREDENTIAL

      context = new Context()
      logs = installLogger(context, logDir, `runner-${componentId}`, {
        secrets: extractSecretValues({ ...process.env, ...baseServiceEnv }),
      })
      logger = context.logger('component-runner')

      container.setCallbacks({
        onStdout(chunk) {
          logger?.info('child.stdout', { componentId, output: chunk })
        },
        onStderr(chunk) {
          const output = logs ? logs.redact(chunk) : chunk
          logger?.warn('child.stderr', { componentId, output })
          record('child-stderr', { output: output.slice(0, 1024), outputTruncated: output.length > 1024 })
        },
        onEscalated(pid) {
          record('termination-escalated', { childPid: pid })
        },
        onChildExited({ exitCode, signal }) {
          record('exited', { version: activeVersion, exitCode, signal })
          activeChildPid = undefined
          if (closing || disposed) return
          pendingRestart = setTimeout(() => {
            pendingRestart = undefined
            if (closing || disposed) return
            void launchChild(false).catch(error => {
              const err = error instanceof Error ? error : new Error(String(error))
              logger?.error('runner.start.failed', err)
              options.onFatalError?.(err)
            })
          }, 1_000)
        },
      })

      await mkdir(dirname(pidFile), { recursive: true })
      await rm(stopFile, { force: true })
      await writeFile(pidFile, String(containerPid), { mode: 0o600 })
      record('runner-started')
      scheduleStopPoll()

      try {
        await launchChild(true)
      } catch (error) {
        logger.error('runner.start.failed', error)
        await rm(pidFile, { force: true })
        await rm(stopFile, { force: true })
        await finalizeResources().catch(() => {
          console.error('[component-runner] cleanup after start failure did not complete cleanly')
          events.noteDropped()
        })
        throw error
      }
    },

    stop() {
      if (stopPromise) return stopPromise
      stopPromise = withTraceParent(traceParentFromEnv, () => observeLocal(root, 'client.runner.stop', { component: componentId }, async operation => {
        record('runner-stopping', { childPid: activeChildPid })
        closing = true
        if (stopPollTimer) { clearTimeout(stopPollTimer); stopPollTimer = undefined }
        if (pendingRestart) { clearTimeout(pendingRestart); pendingRestart = undefined }
        await container.stopChild(5_000)
        if (componentId === 'client-daemon') {
          await stopInstalledCore(dataDir, localCredential)
        }
        await rm(pidFile, { force: true })
        await rm(stopFile, { force: true })
        await finalizeResources()
        operation.event('client.runner.stopped', { component: componentId, childExited: activeChildPid === undefined })
      }))
      return stopPromise
    },

    async disposeAbrupt() {
      closing = true
      if (stopPollTimer) { clearTimeout(stopPollTimer); stopPollTimer = undefined }
      if (pendingRestart) { clearTimeout(pendingRestart); pendingRestart = undefined }
      await rm(pidFile, { force: true })
      await rm(stopFile, { force: true })
      await finalizeResources()
    },
  }
}

async function runStandaloneComponentRunner(): Promise<void> {
  const componentId = process.argv[2]
  const configuredEntry = process.argv[3]
  if (!/^[a-z0-9-]+$/.test(componentId ?? '') || !configuredEntry) throw new Error('usage: component-runner <component-id> <source-entry>')

  const { installRoot, dataDir, logDir } = clientPaths()
  if (installRoot) {
    const profile = process.env.ICODE_PROFILE ?? 'prod'
    if (profile !== 'prod' && profile !== 'test') throw new Error('invalid installed client profile')
    Object.assign(process.env, await prepareClientStartup(installRoot, profile))
  }
  const context = new Context()
  const logs = installLogger(context, logDir, `runner-${componentId}`, { secrets: extractSecretValues(process.env) })
  const logger = context.logger('component-runner')
  const pidFile = resolve(dataDir, 'runners', `${componentId}.pid`)
  const stopFile = resolve(dataDir, 'runners', `${componentId}.stop`)
  let child: ChildProcess | undefined
  let closing = false
  let pendingStart: NodeJS.Timeout | undefined
  const events = createRunnerEventLog({
    componentId,
    runnerPid: process.pid,
    eventFile: resolve(dataDir, 'runner-events', `${componentId}.ndjson`),
    observeRoot: installRoot ?? dataDir,
    getLogger: () => logger,
  })
  const record = events.record

  const target = async () => {
    if (!installRoot) return { entry: isAbsolute(configuredEntry) ? configuredEntry : resolve(configuredEntry), version: process.env.ICODE_COMPONENT_VERSION ?? '2.0.0' }
    if (!isClientPlatformId(componentId) || !['client-daemon', 'client-web-gateway'].includes(componentId)) throw new Error('unsupported supervised platform component')
    const selected = await activePlatformComponent(dataDir, componentId)
    return { entry: resolve(selected.directory, componentId === 'client-daemon' ? 'daemon/index.js' : 'ui/server.js'), version: selected.version, sha256: selected.sha256 }
  }

  async function start(): Promise<void> {
    if (closing) return
    await observeLocal(installRoot ?? dataDir, 'client.runner.start', { component: componentId }, async operation => {
      if (installRoot && componentId === 'client-daemon') {
        await recoverPendingInstallation(installRoot, operation, logger, (targetId, executor, binding) =>
          launchInstaller(installRoot, targetId, 'recover', executor, binding))
      }
      const selected = await target()
      const environment = await resolveClientEnvironment()
      if (installRoot) {
        const saved = parseClientEnvironment(await readFile(resolve(dataDir, 'client.env'), 'utf8'))
        for (const key of ENROLLMENT_KEYS) {
          delete environment[key]
          if (saved[key] !== undefined) environment[key] = saved[key]
        }
      }
      if (closing) return
      operation.event('client.runner.selected', { component: componentId, version: selected.version })
      record('selected', { version: selected.version, entry: selected.entry.split(/[\\/]/).at(-1) })
      child = spawn(process.execPath, [...(selected.entry.endsWith('.ts') ? ['--import', 'tsx'] : []), selected.entry], { env: { ...environment, ICODE_COMPONENT_VERSION: selected.version }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stdout?.on('data', chunk => logger.info('child.stdout', { componentId, output: String(chunk) }))
      child.stderr?.on('data', chunk => {
        const output = logs.redact(String(chunk))
        logger.warn('child.stderr', { componentId, output })
        record('child-stderr', { output: output.slice(0, 1024), outputTruncated: output.length > 1024 })
      })
      record('started', { version: selected.version, childPid: child.pid })
      child.once('error', error => {
        record('start-failed', { version: selected.version, errorType: error.name, error: error.message })
        logger.error('runner.child-start.failed', { componentId, error })
      })
      child.once('exit', (exitCode, signal) => {
        record('exited', { version: selected.version, exitCode, signal })
        child = undefined
        if (closing) return
        if (!closing) pendingStart = setTimeout(() => { pendingStart = undefined; void start() }, 1_000)
      })
    })
  }

  async function stop(): Promise<void> {
    return observeLocal(installRoot ?? dataDir, 'client.runner.stop', { component: componentId }, async operation => {
      record('runner-stopping', { childPid: child?.pid })
      closing = true
      clearInterval(stopPoll)
      if (pendingStart) clearTimeout(pendingStart)
      const owned = child
      if (owned?.pid && owned.exitCode === null && owned.signalCode === null) {
        let forceTimer: NodeJS.Timeout | undefined
        let deadlineTimer: NodeJS.Timeout | undefined
        let onExit!: () => void
        try {
          await new Promise<void>((resolveExit, reject) => {
            onExit = resolveExit
            owned.once('exit', onExit)
            forceTimer = setTimeout(() => {
              record('termination-escalated', { childPid: owned.pid })
              try { if (!owned.kill('SIGKILL')) reject(new Error('owned child force termination signal failed')) } catch (error) { reject(error) }
            }, 5_000)
            deadlineTimer = setTimeout(() => reject(new Error('owned child did not exit within 10 seconds')), 10_000)
            if (process.platform === 'win32' && owned.connected) owned.send({ type: 'shutdown' }, error => { if (error) reject(error) })
            else if (!owned.kill('SIGTERM')) reject(new Error('owned child termination signal failed'))
          })
        } finally {
          clearTimeout(forceTimer)
          clearTimeout(deadlineTimer)
          owned.removeListener('exit', onExit)
        }
      }
      if (installRoot && componentId === 'client-daemon') await stopInstalledCore(dataDir, process.env.ICODE_LOCAL_CREDENTIAL)
      await rm(pidFile, { force: true })
      await rm(stopFile, { force: true })
      await events.flush()
      await context.fiber.dispose()
      await logs.flush()
      operation.event('client.runner.stopped', { component: componentId, childExited: owned === undefined || owned.exitCode !== null || owned.signalCode !== null })
    })
  }

  await mkdir(dirname(pidFile), { recursive: true })
  await rm(stopFile, { force: true })
  await writeFile(pidFile, String(process.pid), { mode: 0o600 })
  record('runner-started')
  const stopPoll = setInterval(() => {
    if (closing) return
    void stat(stopFile).then(() => stop().then(() => process.exit(0), error => {
      logger.error('runner.shutdown.failed', error)
      void logs.flush().then(() => process.exit(1), cause => { console.error('[component-runner] shutdown log failed:', cause); process.exit(1) })
    }), error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error('runner.stop-request.failed', error)
    })
  }, 100)
  stopPoll.unref()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    if (closing) return
    void stop().then(() => process.exit(0), error => {
      logger.error('runner.shutdown.failed', error)
      void logs.flush().then(() => process.exit(1), cause => { console.error('[component-runner] shutdown log failed:', cause); process.exit(1) })
    })
  })
  try {
    await start()
  } catch (error) {
    logger.error('runner.start.failed', error)
    const [flushed] = await Promise.allSettled([logs.flush()])
    if (flushed.status === 'rejected') console.error('[component-runner] startup log failed:', flushed.reason)
    await context.fiber.dispose()
    process.exitCode = 1
  }
}

const invokedEntry = basename(process.argv[1] ?? '')
if (invokedEntry === 'component-runner.js' || invokedEntry === 'component-runner.ts') {
  await runStandaloneComponentRunner()
}
