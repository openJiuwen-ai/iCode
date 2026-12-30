// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogRedactor, redactLogLine } from '../../../../observability/telemetry/src/telemetry-record.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'

export interface DiagnosticsState {
  inFlight: number
  dropped: number
  failed: number
  timedOut: number
  shutdownIncomplete: boolean
}

export interface DaemonDiagnostics {
  state(): DiagnosticsState
  setProcessEvidence(componentId: string, attributes: Record<string, string | number | boolean>): void
  emitSnapshot(error?: unknown, attributes?: Record<string, string | number | boolean>): void
  ingestRunnerEvents(): Promise<void>
  finishShutdown(): Promise<void>
}

export interface DaemonDiagnosticsOptions {
  dataDir?: string
  installRoot?: string
  coreUrl: string
  corePort: number
  gatewayPort: number
  secrets: () => Array<string | undefined>
  isClosing: () => boolean
  currentChildPid: () => number | undefined
  platformVersions: () => { currentVersion: string; stagedVersion?: string }
  components: () => ComponentState[]
  probeHealthPid: (url: string, signal: AbortSignal) => Promise<number>
  fetchCoreDiagnostic: () => Promise<{ breadcrumbs?: unknown; desired?: unknown } | undefined>
  observeEvent: (name: string, attributes: Record<string, string | number | boolean | undefined>, error?: unknown) => void
  recordProcess: (
    componentId: string,
    phase: string,
    attributes?: Record<string, string | number | boolean>,
    error?: unknown,
    observedAt?: string,
  ) => void
}

async function readTail(file: string, signal: AbortSignal, bytes = 2_048): Promise<string> {
  try {
    signal.throwIfAborted()
    const handle = await open(file, 'r')
    try {
      signal.throwIfAborted()
      const size = (await handle.stat()).size
      signal.throwIfAborted()
      const buffer = Buffer.alloc(Math.min(size, bytes + 1))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length)
      signal.throwIfAborted()
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      if (size <= bytes) return text
      const newline = text.indexOf('\n')
      return newline < 0 ? '' : text.slice(newline + 1)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return ''
  }
}

export function encodeDiagnosticSummary(values: Array<Record<string, unknown>>, fields: string[]) {
  const entries: string[] = []
  let length = 2
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('diagnostic summary entry is invalid')
    const entry = JSON.stringify(Object.fromEntries(fields.filter(field => value[field] !== undefined).map(field => {
      const fieldValue = value[field]
      if (typeof fieldValue === 'string' ? fieldValue.length > 128 : typeof fieldValue === 'number' ? !Number.isFinite(fieldValue) : typeof fieldValue !== 'boolean') {
        throw new Error('diagnostic summary field is invalid')
      }
      return [field, fieldValue]
    })))
    if (length + entry.length + (entries.length ? 1 : 0) > 512) break
    length += entry.length + (entries.length ? 1 : 0)
    entries.push(entry)
  }
  return { json: '[' + entries.join(',') + ']', total: values.length, truncated: entries.length < values.length }
}

export function createDaemonDiagnostics(options: DaemonDiagnosticsOptions): DaemonDiagnostics {
  const processEvidence = new Map<string, Record<string, string | number | boolean>>()
  const diagnosticTasks = new Set<Promise<void>>()
  const diagnosticState = { dropped: 0, failed: 0, timedOut: 0, shutdownIncomplete: false }
  let diagnosticWait: Promise<void> | undefined

  const collectSnapshot = async (signal: AbortSignal) => {
    const runnerPid = async (id: string) => Number(await readFile(join(options.dataDir ?? '', 'runners', `${id}.pid`), { encoding: 'utf8', signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return '0'
    })) || 0
    const coreDiagnostic = await options.fetchCoreDiagnostic()
    signal.throwIfAborted()
    const redact = createLogRedactor(options.secrets())
    const logTails: string[] = []
    if (options.installRoot) {
      for (const id of ['client-daemon', 'client-core', 'client-web-gateway']) {
        const tail = await readTail(join(options.installRoot, 'logs', id, 'current.jsonl'), signal)
        for (const line of tail.split('\n')) if (line) logTails.push(redactLogLine(line, redact))
      }
    }
    signal.throwIfAborted()
    if (coreDiagnostic && (!Array.isArray(coreDiagnostic.desired) || !Array.isArray(coreDiagnostic.breadcrumbs))) {
      throw new Error('Core diagnostic response is invalid')
    }
    const componentFields = ['id', 'type', 'version', 'desiredVersion', 'health']
    const componentSummary = encodeDiagnosticSummary(options.components() as unknown as Array<Record<string, unknown>>, componentFields)
    const processSummary = encodeDiagnosticSummary(
      [...processEvidence.values()],
      ['componentId', 'version', 'phase', 'runnerPid', 'childPid', 'oldPid', 'newPid', 'exitCode', 'signal'],
    )
    const desiredSummary = coreDiagnostic
      ? encodeDiagnosticSummary(coreDiagnostic.desired as Array<Record<string, unknown>>, componentFields)
      : undefined
    const versions = options.platformVersions()
    return {
      'evidence.kind': 'snapshot',
      platform: process.platform,
      arch: process.arch,
      daemonPid: process.pid,
      daemonRunnerPid: await runnerPid('client-daemon'),
      coreRunnerPid: await runnerPid('client-core'),
      gatewayRunnerPid: await runnerPid('client-web-gateway'),
      corePid: options.currentChildPid() ?? await options.probeHealthPid(`${options.coreUrl}/health`, signal),
      gatewayPid: await options.probeHealthPid(`http://127.0.0.1:${options.gatewayPort}/health`, signal),
      corePort: options.corePort,
      gatewayPort: options.gatewayPort,
      currentVersion: versions.currentVersion,
      stagedVersion: versions.stagedVersion ?? '',
      coreSnapshotAvailable: Boolean(coreDiagnostic),
      components: componentSummary.json,
      componentsTotal: componentSummary.total,
      componentsTruncated: componentSummary.truncated,
      processes: processSummary.json,
      processesTotal: processSummary.total,
      processesTruncated: processSummary.truncated,
      ...(desiredSummary ? { coreDesired: desiredSummary.json, coreDesiredTotal: desiredSummary.total, coreDesiredTruncated: desiredSummary.truncated } : {}),
      recentLogs: [...Array.isArray(coreDiagnostic?.breadcrumbs) ? coreDiagnostic.breadcrumbs.map(value => redact(String(value))) : [], ...logTails].join('\n').slice(-1_024),
    }
  }

  const emitSnapshot = (error?: unknown, attributes: Record<string, string | number | boolean> = {}) => {
    if (options.isClosing() || diagnosticTasks.size) {
      diagnosticState.dropped++
      return
    }
    const abort = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        diagnosticState.timedOut++
        diagnosticState.failed++
        const cause = new Error('optional rescue diagnostic deadline exceeded; file work may still be in progress')
        abort.abort(cause)
        options.observeEvent('diagnostic.snapshot.failed', { ...attributes, 'diagnostic.dropped': diagnosticState.dropped, 'diagnostic.timedOut': diagnosticState.timedOut }, cause)
        resolve()
      }, 1_000)
    })
    const task = collectSnapshot(abort.signal).then(snapshot => {
      if (!abort.signal.aborted) {
        options.observeEvent('diagnostic.snapshot', { ...snapshot, ...attributes, 'diagnostic.dropped': diagnosticState.dropped }, error)
      }
    }).catch(cause => {
      if (!abort.signal.aborted) {
        diagnosticState.failed++
        options.observeEvent('diagnostic.snapshot.failed', { ...attributes, 'diagnostic.dropped': diagnosticState.dropped, 'diagnostic.timedOut': diagnosticState.timedOut }, cause)
      }
    }).finally(() => {
      if (timer) clearTimeout(timer)
      diagnosticTasks.delete(task)
    })
    diagnosticTasks.add(task)
    diagnosticWait = Promise.race([task, deadline])
  }

  const ingestRunnerEvents = async () => {
    if (!options.dataDir) return
    const directory = join(options.dataDir, 'runner-events')
    let names: string[]
    try { names = await readdir(directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return
    }
    for (const name of names.filter(item => item.endsWith('.ndjson'))) {
      const source = join(directory, name)
      const draining = `${source}.drain-${process.pid}-${Date.now()}`
      await rename(source, draining)
    }
    names = await readdir(directory)
    for (const name of names.filter(item => item.includes('.ndjson.drain-'))) {
      const file = join(directory, name)
      const text = await readFile(file, 'utf8')
      for (const line of text.split('\n').filter(Boolean).slice(-200)) {
        try {
          const value = JSON.parse(line) as Record<string, unknown>
          if (typeof value.componentId !== 'string' || !/^[a-z0-9-]+$/.test(value.componentId) || typeof value.phase !== 'string' || !/^[a-z-]+$/.test(value.phase)) continue
          const attributes: Record<string, string | number | boolean> = {}
          for (const [key, item] of Object.entries(value)) {
            if (key !== 'at' && ['string', 'number', 'boolean'].includes(typeof item) && String(item).length <= 1_024) {
              attributes[key] = item as string | number | boolean
            }
          }
          processEvidence.set(value.componentId, attributes)
          const failed = value.phase === 'start-failed'
            ? new Error(typeof value.error === 'string' ? value.error : 'process start failed')
            : value.phase === 'exited' && typeof value.exitCode === 'number' && value.exitCode !== 0
              ? new Error(`process exited with code ${value.exitCode}`)
              : undefined
          const observedAt = typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) ? value.at : undefined
          options.recordProcess(value.componentId, value.phase, attributes, failed, observedAt)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          options.observeEvent('process.invalid-runner-event', { file: name }, new SyntaxError('invalid runner event JSON'))
        }
      }
      await rm(file, { force: true })
    }
  }

  return {
    state: () => ({ ...diagnosticState, inFlight: diagnosticTasks.size }),
    setProcessEvidence: (componentId, attributes) => { processEvidence.set(componentId, attributes) },
    emitSnapshot,
    ingestRunnerEvents,
    async finishShutdown() {
      await diagnosticWait
      diagnosticState.shutdownIncomplete = diagnosticTasks.size > 0
    },
  }
}
