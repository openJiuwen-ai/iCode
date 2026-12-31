// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { createProcessHistory, processHistoryLimitBytes } from '../../../client/daemon/src/process-history.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { startDaemon, type DaemonRuntime } from '../../../client/daemon/src/runtime.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const credential = 'process-history-credential'
const auth = { authorization: `Bearer ${credential}` }

interface ProcessHistoryEntry {
  at: string
  componentId: string
  phase: string
  pid?: number
  exitCode?: number
  signal?: string
  runnerPid?: number
  durationMs?: number
  eventLoopLagMs?: number
  error?: string
}

interface DaemonStateView {
  processes: ProcessHistoryEntry[]
  processHistory: { retained: number; invalid: number; persistenceError?: string }
  recovery: { persistenceError?: string }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T
  while (Date.now() < deadline) {
    last = await read()
    if (accept(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`condition timed out: ${JSON.stringify(last!)}`)
}

async function withEnv<T>(values: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.entries(values).map(([key]) => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return await body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function startControlStub(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(request.url === '/api/node/recovery-heartbeat' ? '{"operations":[]}' : '{}')
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return
  await closeTestServer(server)
}

async function readState(daemon: DaemonRuntime): Promise<DaemonStateView> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: auth })
  if (response.status !== 200) throw new Error(`Daemon state request failed (${response.status})`)
  return await response.json() as DaemonStateView
}

caseTest('Daemon retains runner process exit evidence across restarts and drains runner event files', {
  category: 'trace-contract',
  reason: 'A component exit code must survive runner event draining and Daemon restarts so recovery can explain why a process stopped after the runner and its event file are gone.',
  timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-history-'))
  const dataDir = join(root, 'state')
  let control: { server: Server; url: string } | undefined
  let daemon: DaemonRuntime | undefined
  try {
    control = await startControlStub()
    await installClientPlatformFixture(dataDir)
    const eventsDirectory = join(dataDir, 'runner-events')
    await mkdir(eventsDirectory, { recursive: true })
    const observedAt = new Date(Date.now() - 5_000).toISOString()
    await writeFile(join(eventsDirectory, 'client-daemon.ndjson'), JSON.stringify({
      at: observedAt, componentId: 'client-daemon', phase: 'exited', runnerPid: 4_242, eventsDropped: 0, exitCode: 17, signal: '',
    }) + '\n', { mode: 0o600 })
    const corePort = await freePort()
    const start = () => startDaemon({
      port: 0, corePort, credential, dataDir, installRoot: root,
      serverUrl: control!.url, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 100,
    })

    daemon = await start()
    const state = await eventually(() => readState(daemon!), value => value.processes.some(entry =>
      entry.componentId === 'client-daemon' && entry.phase === 'exited' && entry.exitCode === 17))
    const retained = state.processes.find(entry => entry.componentId === 'client-daemon' && entry.phase === 'exited')!
    checkpoint.equal(retained.exitCode, 17, 'the retained runner exit keeps its exit code')
    checkpoint.equal(retained.at, observedAt, 'the retained entry keeps the runner observation time')
    checkpoint.equal(retained.runnerPid, 4_242, 'the runner pid stays attached to the exit evidence')
    checkpoint.equal(retained.signal, undefined, 'an empty signal is not fabricated')
    checkpoint.ok(state.processHistory.retained >= 1, 'the bounded history reports its retained records')

    const drained = await eventually(() => readdir(eventsDirectory), names => names.length === 0)
    checkpoint.deepEqual(drained, [], 'ingested runner event files are drained')

    const history = await eventually(() => readFile(join(dataDir, 'process-history.ndjson'), 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }), text => text.includes('"componentId":"client-daemon"'))
    const persisted = history.split('\n').filter(Boolean).map(line => JSON.parse(line) as ProcessHistoryEntry)
    checkpoint.ok(persisted.some(entry => entry.componentId === 'client-daemon' && entry.phase === 'exited' && entry.exitCode === 17),
      'the exit evidence is persisted in the bounded history file')

    await daemon.close()
    daemon = undefined
    daemon = await start()
    const restarted = await eventually(() => readState(daemon!), value => value.processes.some(entry =>
      entry.componentId === 'client-daemon' && entry.phase === 'exited' && entry.exitCode === 17))
    checkpoint.ok(restarted.processes.some(entry => entry.componentId === 'client-daemon' && entry.phase === 'exited'
      && entry.exitCode === 17 && entry.at === observedAt), 'a restarted Daemon still reports the retained exit evidence')
  } finally {
    await daemon?.close()
    await closeServer(control?.server)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon records an immediately exiting client-core with its exit code', {
  category: 'trace-contract',
  reason: 'The Daemon-owned Core exit code must stay queryable after the process is gone; otherwise a crash loop has no persistent explanation once telemetry delivery is unavailable.',
  timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-exit-history-'))
  const dataDir = join(root, 'state')
  let control: { server: Server; url: string } | undefined
  let daemon: DaemonRuntime | undefined
  try {
    control = await startControlStub()
    await withEnv({ ICODE_CORE_RESTART_BUDGET: '1', ICODE_CORE_READY_TIMEOUT_MS: '300' }, async () => {
      await installClientPlatformFixture(dataDir, { 'core/index.js': 'process.exit(3)' })
      daemon = await startDaemon({
        port: 0, corePort: await freePort(), credential, dataDir, installRoot: root,
        serverUrl: control!.url, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 100,
      })
      const state = await eventually(() => readState(daemon!), value => value.processes.some(entry =>
        entry.componentId === 'client-core' && entry.phase === 'exited' && entry.exitCode === 3))
      const exit = state.processes.find(entry => entry.componentId === 'client-core' && entry.phase === 'exited')!
      checkpoint.equal(exit.exitCode, 3, 'the owned Core exit code is retained')
      checkpoint.equal(exit.signal, undefined, 'a clean exit signal is not fabricated')
      checkpoint.ok(Number.isFinite(Date.parse(exit.at)), 'the retained Core exit carries its observation time')

      const exhausted = await eventually(() => readState(daemon!), value => value.processes.some(entry =>
        entry.componentId === 'client-core' && entry.phase === 'restart.exhausted'), 30_000)
      checkpoint.equal(exhausted.processes[0]?.phase, 'restart.exhausted', 'process history is ordered newest first')
      checkpoint.ok(exhausted.processes.filter(entry => entry.componentId === 'client-core' && entry.phase === 'exited'
        && entry.exitCode === 3).length >= 1, 'exhaustion keeps the earlier exit evidence')
    })
  } finally {
    await daemon?.close()
    await closeServer(control?.server)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon quarantines a corrupt process history instead of silently discarding it', {
  category: 'trace-contract',
  reason: 'A damaged bounded history must be renamed and counted so operators can see evidence loss while the Daemon keeps serving state.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-history-corrupt-'))
  const dataDir = join(root, 'state')
  let daemon: DaemonRuntime | undefined
  try {
    await installClientPlatformFixture(dataDir)
    await writeFile(join(dataDir, 'process-history.ndjson'), '{"at":"not-a-timestamp","componentId":"client-daemon","phase":"exited"}\n{broken\n', { mode: 0o600 })
    daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
    try {
      const names = await readdir(dataDir)
      checkpoint.ok(names.some(name => /^process-history\.ndjson\.corrupt-\d+$/.test(name)),
        'the corrupt history file is quarantined with an explicit suffix')
      const state = await readState(daemon)
      checkpoint.ok(state.processHistory.invalid >= 1, 'the corrupt file is counted instead of silently dropped')
      checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/health`).then(response => response.json()) as { status?: string }).status, 'healthy',
        'a corrupt history file must not stop the Daemon')
    } finally {
      await daemon.close()
      daemon = undefined
    }
  } finally {
    await daemon?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Bounded process history keeps the newest lifecycle records and reloads them after a restart', {
  category: 'unit',
  reason: 'Persisted process evidence must stay within its byte bound instead of growing without limit, while the newest records still survive a Daemon restart.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-history-bound-'))
  try {
    const file = join(root, 'process-history.ndjson')
    const history = createProcessHistory({ file })
    await history.restore()
    const base = Date.now() - 5_000
    for (let index = 0; index < 4_000; index++) {
      history.append({ at: new Date(base + index).toISOString(), componentId: 'client-core', phase: 'exited', exitCode: index % 256 })
    }
    await history.close()
    const size = (await stat(file)).size
    checkpoint.ok(size <= processHistoryLimitBytes, `the history file stays within its bound: ${size}`)
    checkpoint.ok(history.state().retained > 0 && history.state().retained < 4_000, 'older records are dropped instead of growing the file')
    checkpoint.equal(history.recent(1)[0]?.exitCode, 3999 % 256, 'the newest record is retained')

    const reloaded = createProcessHistory({ file })
    await reloaded.restore()
    checkpoint.equal(reloaded.state().invalid, 0)
    checkpoint.equal(reloaded.state().persistenceError, undefined)
    checkpoint.equal(reloaded.state().retained, history.state().retained)
    checkpoint.deepEqual(reloaded.recent(3), history.recent(3), 'restored history keeps the newest ordering')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Process history keeps the pid, duration, lag and error that separate a crash from an unresponsive Core', {
  category: 'trace-contract',
  reason: 'Persisted failure evidence must carry the supervised pid, probe duration, reported lag and probe error so a crash, an unresponsive process and a false probe stay distinguishable once telemetry delivery is gone.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-history-evidence-'))
  try {
    const file = join(root, 'process-history.ndjson')
    const at = new Date().toISOString()
    const record = { at, componentId: 'client-core', phase: 'liveness.failed', pid: 4_321, durationMs: 500, eventLoopLagMs: 60_000, error: 'event loop lag 60000ms exceeds 5000ms' }
    const history = createProcessHistory({ file })
    await history.restore()
    history.append(record)
    await history.close()

    const restored = createProcessHistory({ file })
    await restored.restore()
    checkpoint.equal(restored.state().invalid, 0)
    checkpoint.deepEqual(restored.recent(1), [record], 'the failure evidence survives a restart unchanged')
    await restored.close()

    await writeFile(file, JSON.stringify({ at, componentId: 'client-core', phase: 'liveness.failed', pid: 'none' }) + '\n', { mode: 0o600 })
    const rejected = createProcessHistory({ file })
    await rejected.restore()
    checkpoint.equal(rejected.state().invalid, 1, 'a record with an invalid pid is quarantined instead of trusted')
    checkpoint.equal(rejected.state().retained, 0)
    await rejected.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Process history write failures stay visible and are reported once per failure episode', {
  category: 'unit',
  reason: 'A history file that cannot be read or written must surface the error in state and emit one failure event instead of silently losing evidence or flooding telemetry.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-process-history-unwritable-'))
  try {
    const file = join(root, 'process-history.ndjson')
    await mkdir(file)
    const failures: Error[] = []
    const history = createProcessHistory({ file, onPersistError: error => failures.push(error) })
    await history.restore()
    checkpoint.match(history.state().persistenceError ?? '', /process history could not be read/)

    history.append({ at: new Date().toISOString(), componentId: 'client-core', phase: 'exited', exitCode: 3 })
    await eventually(() => failures.length, count => count === 1)
    checkpoint.equal(history.state().retained, 1, 'the in-memory history still serves the latest evidence')
    checkpoint.match(history.state().persistenceError ?? '', /process history could not be saved/)

    history.append({ at: new Date().toISOString(), componentId: 'client-core', phase: 'started' })
    await new Promise(resolve => setTimeout(resolve, 200))
    checkpoint.equal(failures.length, 1, 'the same persistence failure is not reported again')
    checkpoint.match(history.state().persistenceError ?? '', /process history could not be saved/)
    await history.close()
    checkpoint.equal(failures.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon emits recovery.persistence.failed when rescue evidence cannot be persisted', {
  category: 'trace-contract',
  reason: 'Recovery journal write failures otherwise only reach a log warning; they must become durable telemetry evidence so lost rescue records are visible.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-recovery-persistence-'))
  const dataDir = join(root, 'state')
  const records: TelemetryRecord[] = []
  let daemon: DaemonRuntime | undefined
  try {
    await installClientPlatformFixture(dataDir)
    await mkdir(join(dataDir, 'recovery-events.ndjson'))
    daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root,
      recordTelemetry: record => { records.push(record) } })
    const state = await readState(daemon)
    checkpoint.match(state.recovery.persistenceError ?? '', /optional rescue evidence/)
    const failures = records.filter(record => record.kind === 'event' && record.name === 'recovery.persistence.failed')
    checkpoint.ok(failures.length >= 1, 'a recovery persistence failure must be emitted as an event')
    const messages = failures.map(record => record.error?.message ?? '')
    checkpoint.ok(messages.every(message => /optional rescue evidence/.test(message)), 'the event carries the explicit persistence error')
    checkpoint.equal(new Set(messages).size, messages.length, 'the same persistence error is not repeated on every heartbeat')
  } finally {
    await daemon?.close()
    await rm(root, { recursive: true, force: true })
  }
})
