// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

import { startDaemon, type DaemonRuntime } from '../../../client/daemon/src/runtime.js'
import { coreInstanceAlive, coreProcessExists, readCoreInstance, registerCoreInstance, verifyCoreInstance } from '../../../client/shared/core-instance/core-instance.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry, traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { stopInstalledCore } from '../../../client/updates/src/stop-installed-core.js'

flowTest('concurrent supervision reads see complete Core identities during registration and release', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-identity-publication-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'core-identity-publication', emit(record) { records.push(record) } })
  const operation = flow.operation({
    name: 'core.identity.publish', componentId: 'client-core', terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'core.identity.publish')?.operationId,
    checkpoints: { published: { event: 'core.identity.published', attributes: { componentId: 'client-core', version: '2.0.0' } } },
  })
  await operation.checkpoint('published', async (checkpoint: Assertions) => {
  let finished = false
  let reads = 0
  const reader = (async () => {
    while (!finished) {
      const identity = await readCoreInstance(root)
      if (identity) {
        checkpoint.equal(identity.pid, process.pid)
        checkpoint.match(identity.version, /^2\.0\.\d+$/)
        reads++
      }
    }
  })()
  const result = reader.then(() => undefined, error => error)
  try {
    for (let index = 0; index < 10; index++) {
      const instance = await registerCoreInstance(root, 12345, `2.0.${index}`, telemetry.observe)
      try { checkpoint.equal((await readCoreInstance(root))!.instanceId, instance.identity.instanceId) }
      finally { await instance.release() }
    }
  } finally { finished = true; await result; await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
  checkpoint.equal(await result, undefined)
  checkpoint.ok(reads > 0)
  })
})

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  let cause: unknown
  while (Date.now() < deadline) {
    try { if (await check()) return } catch (error) { cause = error }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('Core lifecycle condition did not converge', { cause })
}

caseTest('Daemon handover preserves the running Core identity, then adopts, restarts and stops it', { category: 'trace-contract', reason: 'An unregistered child Core does not retain or upload shutdown telemetry.', timeout: 30_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-handover-'))
  const options = { port: await freePort(), corePort: await freePort(), dataDir, credential: 'handover-test-credential' }
  let daemon: DaemonRuntime | undefined
  try {
    daemon = await startDaemon(options)
    await until(async () => daemon!.state().status === 'running' && Boolean(await readCoreInstance(dataDir)))
    const before = (await readCoreInstance(dataDir))!
    await verifyCoreInstance(before, options.credential, traceHeaders)
    await checkpoint.rejects(verifyCoreInstance({ ...before, instanceId: '00000000-0000-0000-0000-000000000000' }, options.credential, traceHeaders), /recorded identity/)
    await checkpoint.rejects(verifyCoreInstance(before, 'wrong-credential', traceHeaders), /401/)
    await daemon.close({ preserveCore: true })
    daemon = undefined
    checkpoint.equal(coreProcessExists(before.pid), true)
    await verifyCoreInstance(before, options.credential, traceHeaders)

    daemon = await startDaemon(options)
    checkpoint.equal(daemon.state().corePid, before.pid)
    checkpoint.equal(daemon.state().status, 'running')
    checkpoint.equal((await readCoreInstance(dataDir))!.instanceId, before.instanceId)
    const response = await fetch(`http://127.0.0.1:${options.port}/api/recovery/restart-core`, {
      method: 'POST', headers: { authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' }, body: '{}',
    })
    checkpoint.equal(response.status, 200, await response.text())
    await until(async () => (await readCoreInstance(dataDir))?.pid === daemon!.state().corePid)
    const after = (await readCoreInstance(dataDir))!
    checkpoint.notEqual(after.pid, before.pid)
    checkpoint.notEqual(after.instanceId, before.instanceId)
    await verifyCoreInstance(after, options.credential, traceHeaders)
    await daemon.close()
    daemon = undefined
    checkpoint.equal(coreProcessExists(after.pid), false)
    checkpoint.equal(await readCoreInstance(dataDir), undefined)
  } finally {
    await daemon?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

flowTest('Core instance corruption is explicit and preserves the original record', { category: 'business' }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-identity-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'core-identity-corruption', emit(record) { records.push(record) } })
  const operation = flow.operation({
    name: 'core.identity.read', componentId: 'client-core', terminal: 'error', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'core.identity.read')?.operationId,
    checkpoints: { rejected: { event: 'operation.failed', attributes: { name: 'core.identity.read' } } },
  })
  await operation.checkpoint('rejected', async (checkpoint: Assertions) => {
  try {
    const file = join(dataDir, 'core-instance.json')
    await writeFile(file, '{broken')
    await checkpoint.rejects(readCoreInstance(dataDir, telemetry.observe), SyntaxError)
    checkpoint.equal(await readFile(file, 'utf8'), '{broken')
  } finally { await telemetry.shutdown(); await rm(dataDir, { recursive: true, force: true }) }
  })
})

flowTest('service Runner replaces the actual Daemon process while its Core remains alive', { category: 'business',  timeout: 45_000 }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-runner-handover-'))
  const daemonPort = await freePort()
  const corePort = await freePort()
  const credential = 'runner-handover-test'
  const traced = processTrace(flow, dataDir, { name: 'client.runner.stop', terminal: 'ok', checkpoints: {
    handover: { event: 'client.runner.stopped', attributes: { component: 'client-daemon' } },
  } })
  const cwd = join(import.meta.dirname, '../../../..')
  const runnerArguments = ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-daemon', 'framework/client/daemon/src/entry/client-daemon.ts']
  const startupGate = join(dataDir, 'release-startup-journal')
  const startupHeld = join(dataDir, 'startup-journal-held')
  const environment: NodeJS.ProcessEnv = { ...traced.env, ICODE_DATA_DIR: dataDir, ICODE_DAEMON_PORT: String(daemonPort), ICODE_CORE_PORT: String(corePort), ICODE_LOCAL_CREDENTIAL: credential }
  if (process.platform === 'linux') {
    const preload = join(dataDir, 'hold-startup-journal.mjs')
    await writeFile(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.promises.writeFile;
fs.promises.writeFile = async (file, data, ...options) => {
  if (String(file).includes('daemon-startup') && String(data).includes('"name":"process.adopted"')) {
    await write(${JSON.stringify(startupHeld)}, String(process.pid));
    while (!fs.existsSync(${JSON.stringify(startupGate)})) await new Promise(resolve => setTimeout(resolve, 10));
  }
  return write(file, data, ...options);
};
syncBuiltinESMExports();`)
    environment.NODE_OPTIONS = `${environment.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim()
  }
  let executable = process.execPath
  let args = runnerArguments
  if (process.platform === 'win32') {
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
    const entry = join(dataDir, 'runner-job.ps1')
    await writeFile(entry, `$ErrorActionPreference='Stop'\n. ${literal(join(cwd, 'framework/client/installation/src/windows-job.ps1'))}\n& ${literal(process.execPath)} ${runnerArguments.map(literal).join(' ')}\nexit $LASTEXITCODE\n`)
    executable = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', entry]
  }
  const runner = spawn(executable, args, {
    cwd,
    env: environment,
    stdio: 'ignore',
  })
  const exited = once(runner, 'exit')
  await traced.operation.checkpoint('handover', async (assert: Assertions) => {
  try {
    await until(async () => {
      if (runner.exitCode !== null) throw new Error(`Runner exited before Core identity registration: ${runner.exitCode}`)
      return Boolean(await readCoreInstance(dataDir))
    })
    const core = (await readCoreInstance(dataDir))!
    const healthUrl = `http://127.0.0.1:${daemonPort}/health`
    const before = await fetch(healthUrl).then(response => response.json()) as { pid: number }
    const response = await fetch(`http://127.0.0.1:${daemonPort}/api/supervision/retire`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: core.instanceId }),
    })
    assert.equal(response.status, 202, await response.text())
    await until(() => !coreProcessExists(before.pid))
    await verifyCoreInstance(core, credential, traceHeaders)
    const eventsFile = join(dataDir, 'runner-events', 'client-daemon.ndjson')
    await until(async () => (await readFile(eventsFile, 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { phase: string; childPid: number })
      .some(event => event.phase === 'started' && event.childPid !== before.pid))
    await until(async () => {
      if (runner.exitCode !== null) throw new Error(`Runner exited: ${runner.exitCode}`)
      const response = await fetch(`http://127.0.0.1:${daemonPort}/api/state`, { headers: { authorization: `Bearer ${credential}` } })
      const state = await response.json() as { corePid?: number; status?: string }
      return state.corePid === core.pid && state.status === 'running'
    })
    const after = await fetch(healthUrl).then(result => result.json()) as { pid: number }
    assert.notEqual(after.pid, before.pid)
    assert.equal((await readCoreInstance(dataDir))!.instanceId, core.instanceId)
    await verifyCoreInstance(core, credential, traceHeaders)
    if (process.platform === 'linux') await until(async () => await readFile(startupHeld, 'utf8') === String(after.pid))
    runner.kill('SIGTERM')
    if (process.platform === 'linux') {
      await until(async () => (await readFile(eventsFile, 'utf8')).trim().split('\n')
        .some(line => JSON.parse(line).phase === 'runner-stopping'))
      const stopping = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) }).then(result => result.json()) as { pid: number }
      assert.equal(stopping.pid, after.pid)
      await writeFile(startupGate, 'release')
    }
    await exited
    await traced.collect()
    await until(async () => {
      if (!coreProcessExists(core.pid)) return true
      throw new Error(`Core ${core.pid} still running after Runner exit: ${process.platform === 'linux' ? await readFile(`/proc/${core.pid}/stat`, 'utf8') : 'PID present'}`)
    })
  } finally {
    if (process.platform === 'linux') await writeFile(startupGate, 'release')
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
    await exited
    await stopInstalledCore(dataDir, credential)
    await rm(dataDir, { recursive: true, force: true })
  }
  })
})

if (process.platform === 'linux') caseTest('Core process liveness distinguishes a stopped process from an unreaped Linux zombie', {
  category: 'harness', reason: 'A real forked process retains its PID after exit until its parent reaps it, as an adopted Core can on CI.', timeout: 10_000,
}, async () => {
  const parent = spawn('python3', ['-u', '-c', `import ctypes, os, signal, sys
pid = os.fork()
if pid == 0:
    ctypes.CDLL(None).prctl(15, b'core ) fixture', 0, 0, 0)
    while True: signal.pause()
print(pid, flush=True)
try:
    sys.stdin.buffer.read(1)
finally:
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
    os.waitpid(pid, 0)
`], { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(parent, 'close')
  const lines = createInterface({ input: parent.stdout })
  try {
    const [line] = await once(lines, 'line')
    const pid = Number(line)
    checkpoint.ok(Number.isSafeInteger(pid) && pid > 0)
    const state = async () => {
      const contents = await readFile(`/proc/${pid}/stat`, 'utf8')
      return contents.slice(contents.lastIndexOf(') ') + 2, contents.lastIndexOf(') ') + 3)
    }
    await until(async () => (await readFile(`/proc/${pid}/stat`, 'utf8')).includes('(core ) fixture)'), 2_000)
    checkpoint.equal(coreProcessExists(pid), true)
    process.kill(pid, 'SIGSTOP')
    await until(async () => await state() === 'T', 2_000)
    checkpoint.equal(coreProcessExists(pid), true, 'a stopped process has not exited')
    process.kill(pid, 'SIGCONT')
    process.kill(pid, 'SIGTERM')
    await until(async () => await state() === 'Z', 2_000)
    checkpoint.doesNotThrow(() => process.kill(pid, 0), 'the unreaped PID still exists in the kernel')
    checkpoint.equal(coreProcessExists(pid), false, 'an exited zombie cannot keep Core shutdown waiting')
    checkpoint.equal(await state(), 'Z', 'the parent has not reaped the process during this check')
  } finally {
    parent.stdin.end()
    await closed
    lines.close()
  }
})

caseTest('Core supervision preserves injected Trace headers, credentials and recorded identity', { category: 'trace-contract', reason: 'Verifies supervision HTTP propagation and identity admission through the public utility with real requests.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-supervision-contract-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'supervision-contract', emit(record) { records.push(record) } })
  let seenHeaders: Record<string, string | string[] | undefined> | undefined
  let requests = 0
  let mismatch = false
  const identity = { schema: 1 as const, instanceId: '00000000-0000-4000-8000-000000000000', pid: process.pid, port: 0, dataDir: root, version: '1.0.0' }
  const server = createHttpServer((request, response) => {
    requests++
    seenHeaders = request.headers
    response.setHeader('content-type', 'application/json')
    if (request.headers.authorization !== 'Bearer correct') { response.writeHead(401); response.end('{}'); return }
    response.end(JSON.stringify({ ...identity, ...(mismatch ? { instanceId: '00000000-0000-4000-8000-000000000001' } : {}) }))
  })
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    identity.port = (server.address() as { port: number }).port
    let injections = 0
    await telemetry.observe.run('core.supervision.contract', {}, async () => {
      await verifyCoreInstance(identity, 'correct', headers => { injections++; traceHeaders(headers) })
    })
    checkpoint.equal((await telemetry.flush()).completed, true)
    const span = records.find(record => record.kind === 'span' && record.name === 'core.supervision.contract')!
    checkpoint.ok(span)
    checkpoint.equal(injections, 1)
    checkpoint.equal(seenHeaders?.authorization, 'Bearer correct')
    checkpoint.equal(seenHeaders?.traceparent, `00-${span.traceId}-${span.spanId}-01`)
    await checkpoint.rejects(verifyCoreInstance(identity, 'wrong', traceHeaders), /401/)
    mismatch = true
    await checkpoint.rejects(verifyCoreInstance(identity, 'correct', traceHeaders), /recorded identity/)
    const before = requests
    await checkpoint.rejects(verifyCoreInstance(identity, 'correct', () => { throw new Error('propagation failed') }), /propagation failed/)
    checkpoint.equal(requests, before, 'failed propagation cannot silently issue an uncorrelated supervision request')
  } finally {
    await closeTestServer(server)
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

async function retainedCoreCleanupFixture(root: string, exitAfterClose: boolean) {
  const { pathToFileURL } = await import('node:url')
  const module = pathToFileURL(join(import.meta.dirname, '../../../client/shared/core-instance/core-instance.ts')).href
  const entry = join(root, 'retained-core.mjs')
  await writeFile(entry, `import { createServer } from 'node:http';
import { registerCoreInstance } from ${JSON.stringify(module)};
const server = createServer((request, response) => {
  if (request.headers.authorization !== 'Bearer retained-cleanup') { response.writeHead(401); response.end(); return }
  response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(owned.identity));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const owned = await registerCoreInstance(process.env.ICODE_DATA_DIR, server.address().port, '2.0.0');
const keepAlive = setInterval(() => {}, 1000);
process.on('message', async message => {
  if (message === 'finish-shutdown' && ${exitAfterClose}) { await owned.release(); clearInterval(keepAlive); process.exit(0); return }
  if (message !== 'close-http') return;
  await new Promise(resolve => server.close(resolve));
  process.send('http-closed');
});
process.send('ready');`)
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, ICODE_DATA_DIR: root }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const closed = once(child, 'close')
  const [ready] = await once(child, 'message')
  checkpoint.equal(ready, 'ready')
  return {
    child, closed,
    async closeHttp() {
      const message = once(child, 'message')
      child.send('close-http')
      checkpoint.equal((await message)[0], 'http-closed')
      checkpoint.equal(coreProcessExists(child.pid!), true, 'HTTP closure must precede process exit in this fixture')
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    },
  }
}

caseTest('retained Core cleanup waits for confirmed exit when HTTP has closed during concurrent shutdown', { category: 'harness', reason: 'A real child publishes the production Core identity, closes its HTTP listener and exits later; native platform handover covers the full service.', timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retained-core-closing-'))
  const fixture = await retainedCoreCleanupFixture(root, true)
  const identity = (await readCoreInstance(root))!
  let connectionFailed!: () => void
  const failedConnection = new Promise<void>(resolve => { connectionFailed = resolve })
  const onRequestError = (message: unknown) => {
    const { request, error } = message as { request: { origin: string; path: string }; error: NodeJS.ErrnoException }
    if (request.origin === `http://127.0.0.1:${identity.port}` && request.path === '/api/supervision' && error.code === 'ECONNREFUSED') connectionFailed()
  }
  subscribe('undici:request:error', onRequestError)
  try {
    await fixture.closeHttp()
    const { stopInstalledCore } = await import('../../../client/updates/src/stop-installed-core.js')
    const stopped = stopInstalledCore(root, 'retained-cleanup')
    await Promise.race([failedConnection, stopped.then(() => { throw new Error('cleanup returned before observing the closed listener') })])
    checkpoint.equal(coreProcessExists(fixture.child.pid!), true, 'the child must retain ownership until cleanup observes the closed listener')
    fixture.child.send('finish-shutdown')
    await stopped
    checkpoint.equal(coreProcessExists(fixture.child.pid!), false, 'an unavailable listener alone cannot complete cleanup')
    checkpoint.equal(await readCoreInstance(root), undefined)
  } finally { unsubscribe('undici:request:error', onRequestError); await fixture.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('retained Core cleanup preserves transport failure while the recorded process remains alive', { category: 'harness', reason: 'Uses an actual closed loopback listener and a live owned child; connection failure must not count as process termination.', timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retained-core-unavailable-'))
  const fixture = await retainedCoreCleanupFixture(root, false)
  try {
    await fixture.closeHttp()
    const { stopInstalledCore } = await import('../../../client/updates/src/stop-installed-core.js')
    await checkpoint.rejects(stopInstalledCore(root, 'retained-cleanup'), error => error instanceof TypeError && error.message === 'fetch failed')
    checkpoint.equal(coreProcessExists(fixture.child.pid!), true)
    checkpoint.equal((await readCoreInstance(root))!.pid, fixture.child.pid)
  } finally { await fixture.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('retained Core cleanup rejects credentials and corrupt identity without stopping the child', { category: 'harness', reason: 'Exercises real identity parsing and HTTP authorization; shutdown cleanup must not hide either failure.', timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retained-core-rejected-'))
  const fixture = await retainedCoreCleanupFixture(root, false)
  try {
    const { stopInstalledCore } = await import('../../../client/updates/src/stop-installed-core.js')
    await checkpoint.rejects(stopInstalledCore(root, 'wrong-credential'), /Core supervision request failed \(401\)/)
    await checkpoint.rejects(stopInstalledCore(root, undefined), /local credential/)
    checkpoint.equal(coreProcessExists(fixture.child.pid!), true)
    const corrupt = '{"schema":1,"pid":0}'
    await writeFile(join(root, 'core-instance.json'), corrupt)
    await checkpoint.rejects(stopInstalledCore(root, 'retained-cleanup'), /invalid Core instance identity/)
    checkpoint.equal(await readFile(join(root, 'core-instance.json'), 'utf8'), corrupt)
    checkpoint.equal(coreProcessExists(fixture.child.pid!), true)
  } finally { await fixture.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('stale Core identity whose PID was recycled by an unrelated live process does not block Daemon startup or cleanup', {
  category: 'harness', reason: 'Reproduces Windows PID reuse after an abrupt Core exit where core-instance.json remains on disk with an unlocked core-instance.lock while another live process holds the old PID.', timeout: 30_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-recycled-pid-'))
  const daemonPort = await freePort()
  const corePort = await freePort()
  const credential = 'recycled-pid-test-credential'
  let daemon: DaemonRuntime | undefined
  try {
    const prior = await registerCoreInstance(dataDir, corePort, '2.0.0')
    await prior.release()
    const stale = { ...prior.identity, pid: process.pid }
    await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(stale))
    checkpoint.equal(coreProcessExists(stale.pid), true)
    checkpoint.equal(await coreInstanceAlive(dataDir, stale), false, 'unlocked core-instance.lock proves the recorded Core exited even when the PID is live')

    const { stopInstalledCore } = await import('../../../client/updates/src/stop-installed-core.js')
    await stopInstalledCore(dataDir, credential)

    daemon = await startDaemon({ port: daemonPort, corePort, dataDir, credential })
    await until(async () => daemon!.state().status === 'running' && (await readCoreInstance(dataDir))?.instanceId !== stale.instanceId)
    const active = (await readCoreInstance(dataDir))!
    checkpoint.notEqual(active.instanceId, stale.instanceId)
    checkpoint.notEqual(active.pid, process.pid)
    checkpoint.equal(await coreInstanceAlive(dataDir, active), true)
    await verifyCoreInstance(active, credential, traceHeaders)
    await daemon.close()
    daemon = undefined
    checkpoint.equal(await readCoreInstance(dataDir), undefined)
  } finally {
    await daemon?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
