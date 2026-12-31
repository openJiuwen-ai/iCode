// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'

const credential = 'startup-budget-credential'
const auth = { authorization: `Bearer ${credential}` }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T
  while (Date.now() < deadline) {
    last = await read()
    if (accept(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`condition timed out: ${JSON.stringify(last!)}`)
}

let compiledCore: Promise<string> | undefined
function coreSource(): Promise<string> {
  return compiledCore ??= build({
    entryPoints: ['framework/client/core/src/entry/client-core.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __filename = import.meta.filename; const __dirname = import.meta.dirname;" },
  }).then(result => result.outputFiles![0].text)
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

function stageRecords(records: TelemetryRecord[]): Array<{ stage: string; elapsedMs: number }> {
  return records.filter(record => record.kind === 'event' && record.name === 'process.stage')
    .map(record => ({ stage: String(record.attributes?.stage), elapsedMs: Number(record.attributes?.elapsedMs) }))
}

caseTest('Daemon keeps a slow Core past the legacy five-second readiness window and adopts the same pid through staged startup', {
  category: 'trace-contract', timeout: 90_000,
  reason: 'Cold Core startup takes tens of seconds; the Daemon must stage spawn, identity and business readiness without restarting the same live child or hiding the elapsed budget.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-startup-budget-'))
  const dataDir = join(root, 'state')
  const gate = join(root, 'release-core-startup')
  const records: TelemetryRecord[] = []
  try {
    await withEnv({
      ICODE_CORE_READY_TIMEOUT_MS: undefined, ICODE_CORE_STARTUP_TIMEOUT_MS: undefined,
      ICODE_CORE_IDENTITY_TIMEOUT_MS: undefined, ICODE_CORE_BUSINESS_TIMEOUT_MS: undefined,
    }, async () => {
      await installClientPlatformFixture(dataDir, {
        'core/index.js': `
          import { access as __startupGateAccess } from 'node:fs/promises';
          while (true) {
            try { await __startupGateAccess(${JSON.stringify(gate)}); break }
            catch (error) { if (error.code !== 'ENOENT') throw error }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          ${await coreSource()}
        `,
      })
      const corePort = await freePort()
      const daemon = await startDaemon({
        port: 0, corePort, credential, dataDir, installRoot: root,
        recordTelemetry: record => { records.push(record) },
      })
      try {
        const pid = await eventually(() => daemon.state().corePid, Boolean, 10_000)
        await new Promise(resolve => setTimeout(resolve, 6_000))
        checkpoint.equal(daemon.state().corePid, pid, 'the gated Core keeps the originally spawned pid')
        checkpoint.equal(daemon.state().restarts, 0, 'a slow startup is not a crash')
        checkpoint.equal(daemon.state().coreStartup.stage, 'spawn', 'the startup attempt is waiting for spawn readiness')
        checkpoint.equal(records.some(record => record.name === 'process.not-ready'), false, 'the startup budget must not expire at five seconds')

        await writeFile(gate, 'release')
        await eventually(() => daemon.state().coreStartup, startup => startup.stage === 'ready', 60_000)
        await eventually(() => daemon.state().components[0]?.health, health => health === 'healthy', 10_000)
        checkpoint.equal(daemon.state().corePid, pid, 'late readiness retains the same adopted pid')
        checkpoint.equal(daemon.state().restarts, 0)
        checkpoint.ok((daemon.state().coreStartup.elapsedMs ?? 0) >= 6_000, 'ready elapsedMs covers the gated startup interval')
        checkpoint.deepEqual(stageRecords(records).map(record => record.stage), ['spawn', 'identity', 'business', 'ready'])
        checkpoint.ok((stageRecords(records).at(-1)?.elapsedMs ?? 0) >= 6_000, 'process.stage reports the ready elapsed budget')
        const coreHealthResponse = await fetch(`http://127.0.0.1:${corePort}/health`)
        const coreHealthBody = await coreHealthResponse.text()
        checkpoint.equal(coreHealthResponse.status, 200)
        checkpoint.ok(coreHealthBody.length <= 4096, 'Core health stays within the bounded body budget')
        const coreHealth = JSON.parse(coreHealthBody) as { status?: string; pid?: number; businessReady?: boolean }
        checkpoint.equal(coreHealth.status, 'healthy')
        checkpoint.equal(coreHealth.pid, pid)
        checkpoint.equal(coreHealth.businessReady, true)
        checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: auth }).then(response => response.json()) as { coreStartup?: { stage?: string } }).coreStartup?.stage, 'ready')
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon backs off consecutive Core restarts, stops at its budget, and a manual restart resets the budget', {
  category: 'trace-contract', timeout: 90_000,
  reason: 'An immediately failing Core must not restart at a fixed interval forever; the restart budget must be observable, exhaustion must stop automatic restarts, and the authenticated recovery endpoint must reset it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-restart-budget-'))
  const dataDir = join(root, 'state')
  const crashMarker = join(root, 'crash-core-startup')
  const records: TelemetryRecord[] = []
  try {
    await withEnv({
      ICODE_CORE_RESTART_BUDGET: '3', ICODE_CORE_READY_TIMEOUT_MS: '300',
      ICODE_CORE_STARTUP_TIMEOUT_MS: undefined, ICODE_CORE_IDENTITY_TIMEOUT_MS: undefined, ICODE_CORE_BUSINESS_TIMEOUT_MS: undefined,
    }, async () => {
      await writeFile(crashMarker, 'crash')
      await installClientPlatformFixture(dataDir, {
        'core/index.js': `
          import { existsSync as __crashMarkerExists } from 'node:fs';
          if (__crashMarkerExists(${JSON.stringify(crashMarker)})) process.exit(1);
          ${await coreSource()}
        `,
      })
      const daemon = await startDaemon({
        port: 0, corePort: await freePort(), credential, dataDir, installRoot: root,
        recordTelemetry: record => { records.push(record) },
      })
      try {
        const exhausted = await eventually(() => daemon.state(), state => state.restart?.exhausted === true, 30_000)
        checkpoint.equal(exhausted.restart.attempts, 3, 'the budget counts only performed restarts')
        checkpoint.equal(exhausted.corePid, undefined, 'exhaustion stops the last failed child')
        checkpoint.equal(exhausted.coreStartup.stage, 'failed')
        checkpoint.match(exhausted.coreStartup.error ?? '', /restart budget exhausted/)
        checkpoint.match(exhausted.components[0]?.lastError ?? '', /restart budget exhausted/)
        checkpoint.equal(exhausted.restart.nextDelayMs, undefined)
        checkpoint.ok(exhausted.restarts >= 4, 'the existing restart counter still records every unexpected exit')

        const started = records.filter(record => record.name === 'process.started')
          .map(record => ({ pid: Number(record.attributes?.childPid), at: Date.parse(record.startedAt) }))
        const exited = records.filter(record => record.name === 'process.exited')
          .map(record => ({ pid: Number(record.attributes?.childPid), at: Date.parse(record.startedAt) }))
        checkpoint.equal(started.length, 4, 'the initial spawn and three budgeted restarts')
        checkpoint.equal(new Set(started.map(record => record.pid)).size, 4)
        const gaps = started.slice(1).map((record, index) => record.at - (exited[index]?.at ?? record.at))
        checkpoint.equal(gaps.length, 3)
        checkpoint.ok(gaps.every(gap => gap >= 50), `restart gaps are positive: ${JSON.stringify(gaps)}`)
        checkpoint.ok(gaps[1] >= gaps[0] && gaps[2] >= gaps[1], `restart delays must not shrink: ${JSON.stringify(gaps)}`)
        checkpoint.ok(gaps[2] >= 300, `the third restart backs off to hundreds of milliseconds: ${JSON.stringify(gaps)}`)
        checkpoint.ok(records.some(record => record.kind === 'event' && record.name === 'process.restart.exhausted'
          && record.attributes?.attempts === 3 && record.attributes?.budget === 3))

        await new Promise(resolve => setTimeout(resolve, 500))
        checkpoint.equal(daemon.state().corePid, undefined)
        checkpoint.equal(records.filter(record => record.name === 'process.started').length, 4)

        delete process.env.ICODE_CORE_READY_TIMEOUT_MS
        await rm(crashMarker)
        const response = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, { method: 'POST', headers: auth })
        checkpoint.equal(response.status, 200, await response.clone().text())
        const result = await response.json() as { newPid: number }
        checkpoint.ok(result.newPid > 0)
        await eventually(() => daemon.state().coreStartup, startup => startup.stage === 'ready', 60_000)
        checkpoint.equal(daemon.state().corePid, result.newPid)
        checkpoint.deepEqual(daemon.state().restart, { attempts: 0, exhausted: false })
        await eventually(() => daemon.state().components[0]?.health, health => health === 'healthy', 10_000)
      } finally {
        await daemon.close()
      }
    })
  } finally {
    if (existsSync(crashMarker)) await rm(crashMarker, { force: true })
    await rm(root, { recursive: true, force: true })
  }
})

function legacyCoreSource(readyFile?: string): string {
  return `
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const dataDir = process.env.ICODE_DATA_DIR
const port = Number(process.env.ICODE_CORE_PORT)
const credential = process.env.ICODE_LOCAL_CREDENTIAL
const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir, version: process.env.ICODE_COMPONENT_VERSION }
await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(identity))
createServer(async (request, response) => {
  if (request.url === '/health') {
    const businessReady = ${readyFile ? `existsSync(${JSON.stringify(readyFile)})` : 'undefined'}
    if (businessReady === false && existsSync(join(dataDir, 'observe-business-probe'))) {
      await writeFile(join(dataDir, 'business-pending-' + process.pid), '')
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady }))
  }
  if (request.url === '/api/supervision') {
    if (request.headers.authorization !== 'Bearer ' + credential) { response.writeHead(401).end(); return }
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify(identity))
  }
  if (request.url === '/api/supervision/stop') {
    response.writeHead(202, { 'content-type': 'application/json' })
    response.end('{"accepted":true}')
    setTimeout(() => process.exit(0), 10)
    return
  }
  response.writeHead(404).end()
}).listen(port, '127.0.0.1')
`
}

caseTest('Daemon proves base readiness independently of business readiness', {
  category: 'trace-contract',
  reason: 'The supervisor requires a healthy process with the verified identity; business readiness belongs to the plugin health report.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-core-'))
  const dataDir = join(root, 'state')
  await installClientPlatformFixture(dataDir, { 'core/index.js': legacyCoreSource() })
  try {
    await withEnv({ ICODE_CORE_BUSINESS_TIMEOUT_MS: '1500', ICODE_CORE_READY_TIMEOUT_MS: '20000' }, async () => {
      const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
      try {
        const ready = await eventually(() => daemon.state(), state => state.coreStartup.stage === 'ready', 20_000)
        checkpoint.equal(ready.coreStartup.contract, 'base')
        checkpoint.equal(ready.status, 'running')
        checkpoint.ok(ready.corePid)
        checkpoint.equal(ready.components[0]?.health, 'healthy')
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon rejects an invalid restart budget instead of silently disabling restarts', {
  category: 'unit', reason: 'A zero or non-numeric restart budget would silently disable automatic recovery; configuration must fail explicitly.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-restart-budget-config-'))
  try {
    for (const value of ['0', '-1', 'many']) {
      await withEnv({ ICODE_CORE_RESTART_BUDGET: value }, async () => {
        await checkpoint.rejects(startDaemon({ port: 0, corePort: await freePort(), credential, dataDir: root }),
          /ICODE_CORE_RESTART_BUDGET must be a positive integer/)
      })
    }
    for (const name of ['ICODE_CORE_READY_TIMEOUT_MS', 'ICODE_CORE_STARTUP_TIMEOUT_MS', 'ICODE_CORE_IDENTITY_TIMEOUT_MS', 'ICODE_CORE_BUSINESS_TIMEOUT_MS']) {
      await withEnv({ [name]: 'soon' }, async () => {
        await checkpoint.rejects(startDaemon({ port: 0, corePort: await freePort(), credential, dataDir: root }),
          new RegExp(`${name} must be a positive integer`))
      })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('Daemon restart finishes while business is unavailable and leaves the management lock available', {
  category: 'trace-contract', timeout: 90_000,
  reason: 'A combined plan upgrades Core and plugins: once identity is proven the new Core acquires the same management lock for the remaining items, so the Daemon must not hold it while waiting for business readiness.',
}, async () => {
  const { acquireFileLock } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-core-switch-lock-'))
  const dataDir = join(root, 'state')
  const gate = join(root, 'block-business-ready')
  try {
    await withEnv({
      ICODE_CORE_READY_TIMEOUT_MS: undefined, ICODE_CORE_STARTUP_TIMEOUT_MS: undefined,
      ICODE_CORE_IDENTITY_TIMEOUT_MS: undefined, ICODE_CORE_BUSINESS_TIMEOUT_MS: undefined,
    }, async () => {
      await installClientPlatformFixture(dataDir, {
        'core/index.js': `
          import { existsSync } from 'node:fs';
          import { createServer } from 'node:http';
          import { writeFile } from 'node:fs/promises';
          import { randomUUID } from 'node:crypto';
          import { join } from 'node:path';
          const dataDir = process.env.ICODE_DATA_DIR;
          const port = Number(process.env.ICODE_CORE_PORT);
          const credential = process.env.ICODE_LOCAL_CREDENTIAL;
          const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir, version: process.env.ICODE_COMPONENT_VERSION };
          await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(identity));
          createServer((request, response) => {
            if (request.url === '/health') {
              response.writeHead(200, { 'content-type': 'application/json' });
              return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady: !existsSync(${JSON.stringify(gate)}), eventLoopLagMs: 0 }));
            }
            if (request.url === '/api/supervision') {
              if (request.headers.authorization !== 'Bearer ' + credential) { response.writeHead(401).end(); return }
              response.writeHead(200, { 'content-type': 'application/json' });
              return response.end(JSON.stringify(identity));
            }
            if (request.url === '/api/supervision/stop') {
              response.writeHead(202, { 'content-type': 'application/json' });
              response.end('{"accepted":true}');
              setTimeout(() => process.exit(0), 10);
              return;
            }
            response.writeHead(404).end();
          }).listen(port, '127.0.0.1');
        `,
      })
      const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
      try {
        await eventually(() => daemon.state().coreStartup, startup => startup.stage === 'ready', 60_000)
        const previousPid = daemon.state().corePid
        checkpoint.ok(previousPid)
        await writeFile(gate, 'block')
        const restarting = fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, {
          method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}',
        })
        await eventually(() => daemon.state(), state => Boolean(state.corePid && state.corePid !== previousPid) && state.coreStartup.stage === 'ready', 30_000)
        const release = await acquireFileLock(join(root, 'client-management.lock'))
        await release()
        checkpoint.equal((await restarting).status, 200, 'restart completes independently of business readiness')
        await rm(gate, { force: true })
        await eventually(() => daemon.state().coreStartup, startup => startup.stage === 'ready', 60_000)
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('Device activation waits for plugin readiness after releasing the management lock', {
  category: 'trace-contract', timeout: 30_000,
  reason: 'The Gateway must not admit a queued business request when the replacement Core has only proved its identity.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-device-activation-'))
  const dataDir = join(root, 'state')
  const readyFile = join(root, 'plugins-ready')
  const phases: string[] = []
  const nodeId = 'activation-node'
  const server = createServer(async (request, response) => {
    if (request.url === '/api/nodes/register-account') {
      request.resume()
      response.end(JSON.stringify({ nodeId, userId: 'u1', username: 'owner' }))
      return
    }
    if (request.url === '/api/supervision/core-activation' && request.headers.authorization === auth.authorization) {
      let body = ''
      for await (const chunk of request) body += chunk
      phases.push(JSON.parse(body).phase)
      response.end()
      return
    }
    request.resume()
    response.writeHead(404).end()
  })
  try {
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
    const gatewayPort = (server.address() as { port: number }).port
    const serverUrl = `http://127.0.0.1:${gatewayPort}`
    await installClientPlatformFixture(dataDir, { 'core/index.js': legacyCoreSource(readyFile) })
    await writeFile(join(dataDir, 'client.env'), `ICODE_SERVER_URL=${serverUrl}\nICODE_LOCAL_CREDENTIAL=${credential}\nICODE_PENDING_NODE_ID=${nodeId}\nICODE_PENDING_NODE_CREDENTIAL=pending\n`)
    const daemon = await startDaemon({ port: 0, corePort: await freePort(), gatewayPort, credential, dataDir, installRoot: root,
      serverUrl, pendingNodeId: nodeId, pendingNodeCredential: 'pending', nodeHostname: 'test', nodePlatform: process.platform })
    try {
      const first = await eventually(() => daemon.state(), s => s.coreStartup.stage === 'ready', 10_000)
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/device/register`, {
        method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken: 'a'.repeat(43) }),
      })
      checkpoint.equal(response.status, 200)
      const replacement = await eventually(() => daemon.state(), s => s.coreStartup.stage === 'ready' && s.corePid !== first.corePid, 10_000)
      const { acquireFileLock } = await import('../../../shared/file-lock/file-lock.js')
      const release = await acquireFileLock(join(root, 'client-management.lock'))
      try {
        await writeFile(join(dataDir, 'observe-business-probe'), '')
        await eventually(() => existsSync(join(dataDir, 'business-pending-' + replacement.corePid)), Boolean, 5_000)
        checkpoint.deepEqual(phases, ['drain'])
        await writeFile(readyFile, '')
        await eventually(() => phases, p => p.length > 1, 5_000)
        checkpoint.deepEqual(phases, ['drain', 'ready'])
      } finally { await release() }
    } finally { await daemon.close() }
  } finally {
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})
