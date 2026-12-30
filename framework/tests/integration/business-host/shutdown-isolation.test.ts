// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { singleAccountFixture, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

function failingPlugin(componentId: string, version: string) {
  const bytes = Buffer.from(JSON.stringify({
    componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json',
    files: {
      'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => {
        ctx.effect(() => () => { throw new Error('plugin disposer failed') });
        return ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: async () => version });
      };`,
      'contract.json': '{}',
    },
  }))
  const digest = sha256(bytes)
  const release: ReleaseManifest = { componentId, version, type: 'feature', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, version, digest), publisher: 'test', hostApi: 'server-v1' }
  return { release, bytes }
}

caseTest('Service shutdown reports an earlier failure and still runs every later close stage', { category: 'trace-contract', reason: 'Exercises the Service shutdown sequence itself: a failed bundle stage must not skip log closing, and shutdown evidence may be deliberately absent while the log sink is held.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-shutdown-isolation-'))
  const host = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', publicKey: keys.publicKey, pg: testPgOptions() })
  const original = fs.writeFile
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let finished!: () => void
  const ended = new Promise<void>(resolve => { finished = resolve })
  fs.writeFile = async (...args) => {
    if (args[0] !== join(root, 'logs', 'service', 'current.jsonl')) return original(...args)
    entered()
    await held
    try { return await original(...args) } finally { finished() }
  }
  syncBuiltinESMExports()
  let closing: Promise<void> | undefined
  try {
    const plugin = failingPlugin('failing-service', '1.0.0')
    const applied = await fetch(`${host.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release: plugin.release, artifact: plugin.bytes.toString('base64') }),
    })
    assert.equal(applied.status, 200, await applied.text())
    await started
    closing = host.close()
    await assert.rejects(closing, (error: unknown) => {
      assert.ok(error instanceof AggregateError, `shutdown must aggregate every failed stage, received ${String(error)}`)
      assert.match(error.message, /plugin disposer failed/, 'the failing bundle stage stays visible')
      assert.match(error.message, /log flush deadline exceeded/, 'the log stage still ran after the earlier failure')
      return true
    })
    assert.equal(host.server.listening, false, 'the HTTP listener closes even when a later stage fails')
    assert.equal(host.close(), closing, 'repeated shutdown shares the same outcome instead of ending the pool twice')
  } finally {
    release()
    fs.writeFile = original
    syncBuiltinESMExports()
    await ended
    host.server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Service stops through its IPC channel when no signal can be delivered', { category: 'trace-contract', reason: 'Spawns the real Service entry point and stops it the only way Windows allows, proving the graceful path is reachable without POSIX signals and that the log sink still closes.' }, async () => {
  const fixture = await singleAccountFixture()
  const root = await mkdtemp(join(tmpdir(), 'icode-service-ipc-stop-'))
  const probe = createServer()
  await new Promise<void>(ready => probe.listen(0, '127.0.0.1', ready))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>(ready => probe.close(() => ready()))
  const child = spawn(process.execPath, ['--import', 'tsx', 'framework/service/business-host/src/runtime/index.ts'], {
    env: { ...process.env, ICODE_BUSINESS_DATA: root, ICODE_BUSINESS_TOKEN: 'management', ICODE_BUSINESS_CALL_TOKEN: 'calls', ICODE_BUSINESS_PORT: String(port), ICODE_PG_URL: fixture.pg.url },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  child.stderr!.on('data', chunk => { output += chunk })
  try {
    let healthy = false
    for (let attempt = 0; attempt < 240 && !healthy; attempt++) {
      if (child.exitCode !== null) throw new Error(`Service exited before readiness: ${output}`)
      try { healthy = (await fetch(`http://127.0.0.1:${port}/health`)).ok } catch { }
      if (!healthy) await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(healthy, `Service did not become healthy: ${output}`)
    const exit = once(child, 'exit')
    child.send({ type: 'shutdown' }, () => {})
    const [code, signal] = await exit
    assert.equal(code, 0, `graceful IPC stop must exit 0, received ${String(code)}/${String(signal)}: ${output}`)
    assert.match(await readFile(join(root, 'logs', 'service', 'current.jsonl'), 'utf8'), /service\.listening/)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await fixture.close()
    await rm(root, { recursive: true, force: true })
  }
})

async function shutdownRpcProbe() {
  const { serviceProbe, jsonCall } = await import('../../../../engineering/testing/platform-performance/probes.js')
  const root = await mkdtemp(join(tmpdir(), 'service-http-drain-'))
  const host = await createBusinessHost({ dataDir: root, token: 'performance-management', callToken: 'performance-call', authorizerComponentId: 'performance-authority', pg: testPgOptions() })
  try {
    await serviceProbe(host.url, 'performance-authority')
    await serviceProbe(host.url, 'performance-fast')
    return { root, host, call: (input: unknown) => jsonCall(host.url, '/business/performance-fast/call', { input }, 'performance-session') }
  } catch (error) { await host.close(); await rm(root, { recursive: true, force: true }); throw error }
}

async function waitForAcceptedRpc(call: (input: unknown) => Promise<unknown>) {
  const deadline = Date.now() + 5000
  while (await call({ action: 'active' }) !== 1) {
    assert.ok(Date.now() < deadline, 'the real Worker must accept the request before shutdown')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

caseTest('Service drains an accepted response and rejects a later pipelined request during shutdown', {
  category: 'harness', reason: 'Real HTTP pipelining and a packed Worker prove that stopping intake does not destroy a short accepted response or admit work on an existing socket.', timeout: 20_000,
}, async () => {
  const { createConnection } = await import('node:net')
  const { root, host, call } = await shutdownRpcProbe()
  const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(host.url).port) })
  const received: Buffer[] = []; socket.on('data', chunk => received.push(chunk))
  const closed = new Promise<void>((resolve, reject) => { socket.once('close', () => resolve()); socket.once('error', reject) })
  let closing: Promise<void> | undefined
  try {
    await once(socket, 'connect')
    const body = JSON.stringify({ input: { action: 'sleep', ms: 500 } })
    socket.write(`POST /business/performance-fast/call HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer performance-session\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`)
    await waitForAcceptedRpc(call)
    closing = host.close()
    socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    await closed; await closing
    const text = Buffer.concat(received).toString()
    assert.equal((text.match(/HTTP\/1\.1 200/g) ?? []).length, 1, 'the accepted RPC retains its successful response')
    assert.equal((text.match(/HTTP\/1\.1 503/g) ?? []).length, 1, 'the later request is explicitly refused')
    assert.match(text, /Service is stopping/)
    assert.equal(host.server.listening, false)
  } finally { socket.destroy(); await (closing ?? host.close()); await rm(root, { recursive: true, force: true }) }
})

caseTest('Service interrupts an overdue accepted RPC at the HTTP stage deadline and still closes later stages', {
  category: 'harness', reason: 'A real Worker outlives the five-second HTTP grace; the socket must close, the timeout must remain visible, and host shutdown must still finish within its total budget.', timeout: 20_000,
}, async () => {
  const { root, host, call } = await shutdownRpcProbe()
  let closing: Promise<unknown> | undefined
  try {
    const request = call({ action: 'sleep', ms: 6500 }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
    await waitForAcceptedRpc(call)
    const started = performance.now()
    closing = host.close().then(() => undefined, error => error)
    const error = await closing
    assert.ok(error instanceof AggregateError)
    assert.ok(error.errors.some((cause: unknown) => cause instanceof Error && /Service shutdown http timed out after 5000ms/.test(cause.message)))
    const outcome = await request
    assert.equal(outcome.value, undefined)
    assert.equal(outcome.error?.cause?.code, 'UND_ERR_SOCKET', 'an overdue accepted connection is forcibly closed')
    assert.ok(performance.now() - started < 25_000)
    assert.equal(host.server.listening, false)
  } finally { await (closing ?? host.close()); await rm(root, { recursive: true, force: true }) }
})
