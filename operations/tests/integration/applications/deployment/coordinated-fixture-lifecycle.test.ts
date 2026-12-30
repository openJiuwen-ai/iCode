// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:net'
import { access } from 'node:fs/promises'
import { dirname } from 'node:path'
import { caseTest, checkpoint as assert, Flow } from '../../../../../engineering/testing/flow-test.js'
import { createDeploymentApplication } from '../../../../../console/tests/support/deployment-application.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'

async function bindAndRelease(origin: string) {
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(Number(new URL(origin).port), '127.0.0.1', resolve)
    })
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

caseTest('Control initialization failure releases the archive before any Service starts', {
  category: 'harness', reason: 'Exercises partial acquisition of real local fixture resources; no deployment or business result is claimed.',
}, async () => {
  const failure = new Error('Control initialization rejected')
  let root = '', archive = '', serviceStarted = false
  await assert.rejects(coordinatedFixture(new Flow(), {
    async createControl(options) {
      assert.equal(options.port, 0)
      assert.deepEqual(options.environmentPlugins, { defaults: [], disabled: [], config: {} })
      root = dirname(options.dataFile!)
      archive = options.artifactArchiveOrigin!
      throw failure
    },
    async createService() { serviceStarted = true; throw new Error('Service must not start') },
  }), error => error === failure)
  assert.equal(serviceStarted, false)
  await assert.rejects(access(root), { code: 'ENOENT' })
  await bindAndRelease(archive)
})

for (const cleanupFails of [false, true]) caseTest(`Service startup failure releases Control, archive and directory${cleanupFails ? ' even when Control cleanup fails' : ''}`, {
  category: 'harness', reason: 'Proves actual port ownership before Service startup and exhaustive cleanup after an injected acquisition failure, without PostgreSQL or installed clients.',
}, async () => {
  const failure = new Error('Service initialization rejected'), cleanupFailure = new Error('Control cleanup rejected')
  let root = '', archive = '', origin = ''
  await assert.rejects(coordinatedFixture(new Flow(), {
    async createControl(options) {
      root = dirname(options.dataFile!)
      archive = options.artifactArchiveOrigin!
      const control = await createDeploymentApplication(options)
      return { ...control, async close() { await control.close(); if (cleanupFails) throw cleanupFailure } }
    },
    async createService(options) {
      origin = options.controlUrl!
      await assert.rejects(bindAndRelease(origin), { code: 'EADDRINUSE' })
      throw failure
    },
  }), error => {
    if (!cleanupFails) return error === failure
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors[0], failure)
    assert.equal(error.errors[1].errors[0].cause, cleanupFailure)
    return true
  })
  await assert.rejects(access(root), { code: 'ENOENT' })
  await bindAndRelease(origin)
  await bindAndRelease(archive)
})

for (const restart of [false, true]) caseTest(`coordinated fixture waits for Control inventory after ${restart ? 'baseline installation' : 'initial Core startup'}`, {
  category: 'harness', reason: 'Holds the real Core heartbeat while local startup completes, then observes repeated stale Control reads before allowing the exact installation inventory to arrive.', timeout: 20_000,
}, async t => {
  let release!: () => void, observed!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  t.signal.addEventListener('abort', release, { once: true })
  const staleReads = new Promise<void>(resolve => { observed = resolve })
  let heartbeats = 0, reads = 0, holding = false
  const createControl: NonNullable<Parameters<typeof coordinatedFixture>[1]>['createControl'] = async options => {
    const control = await createDeploymentApplication(options)
    const listeners = control.server.listeners('request') as Array<(...args: unknown[]) => void>
    control.server.removeAllListeners('request')
    control.server.on('request', (request, response) => {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      const dispatch = () => {
        for (const listener of listeners) listener.call(control.server, request, response)
      }
      if (path === '/api/node/heartbeat' && ++heartbeats === (restart ? 2 : 1)) {
        holding = true
        void held.then(() => {
          holding = false
          dispatch()
        })
        return
      }
      if (path === '/api/nodes' && holding && ++reads === 2) observed()
      dispatch()
    })
    return control
  }
  let fixture: Awaited<ReturnType<typeof coordinatedFixture>> | undefined
  let pending: Promise<unknown> | undefined
  let expectedId = 'client-core', expectedSha: string | undefined
  try {
    if (restart) {
      fixture = await coordinatedFixture(new Flow(), { heartbeatMs: 3_600_000, createControl })
      const release = await fixture.publish('baseline-client', '1.0.0', 'client')
      expectedId = release.componentId; expectedSha = release.sha256
      pending = fixture.installClientBaseline([release])
    } else {
      pending = coordinatedFixture(new Flow(), { heartbeatMs: 3_600_000, createControl }).then(value => { fixture = value })
    }
    await Promise.race([staleReads, pending.then(() => { throw new Error('fixture returned before Control received its inventory') })])
    assert.ok(holding)
    release()
    await pending
    const nodes = await fixture!.get<import('../../../../devices/contracts/device.js').NodeState[]>('/api/nodes')
    const component = nodes.find(node => node.id === fixture!.node.nodeId)!.components.find(item => item.id === expectedId)
    assert.ok(component?.installation)
    if (restart) assert.equal(component.installation.artifactSha256, expectedSha)
    else assert.equal(component.installation.version, '1.0.0')
  } finally {
    release()
    t.signal.removeEventListener('abort', release)
    try { await pending } finally { await fixture?.close() }
  }
})

caseTest('coordinated fixture propagates Control inventory read errors and releases startup resources', {
  category: 'harness', reason: 'Readiness must fail on an HTTP error rather than return local readiness or silently retry a broken Control read.', timeout: 20_000,
}, async t => {
  const originalFetch = globalThis.fetch
  let origin = '', archive = '', root = ''
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (new URL(String(args[0])).pathname === '/api/nodes') return new Response('inventory unavailable', { status: 503 })
    return originalFetch(...args)
  })
  await assert.rejects(coordinatedFixture(new Flow(), {
    async createControl(options) {
      root = dirname(options.dataFile!); archive = options.artifactArchiveOrigin!
      const control = await createDeploymentApplication(options); origin = control.url
      return control
    },
  }), /503|inventory unavailable/)
  await assert.rejects(access(root), { code: 'ENOENT' })
  await bindAndRelease(origin)
  await bindAndRelease(archive)
})

caseTest('coordinated fixture aborts a hung inventory read and cleans up within its readiness budget', {
  category: 'harness', reason: 'A stalled response must be cancelled by the readiness deadline; the polling loop alone cannot bound a read that never settles.', timeout: 20_000,
}, async t => {
  const originalFetch = globalThis.fetch
  let root = '', origin = '', aborted = false
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (new URL(String(args[0])).pathname !== '/api/nodes') return originalFetch(...args)
    return new Promise<Response>((_resolve, reject) => {
      const signal = args[1]?.signal
      if (!signal) { reject(new Error('inventory request has no cancellation signal')); return }
      const cancel = () => { aborted = true; reject(signal.reason) }
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
    })
  })
  await assert.rejects(coordinatedFixture(new Flow(), {
    async createControl(options) {
      root = dirname(options.dataFile!)
      const control = await createDeploymentApplication(options); origin = control.url
      return control
    },
  }), { name: 'TimeoutError' })
  assert.equal(aborted, true)
  await assert.rejects(access(root), { code: 'ENOENT' })
  await bindAndRelease(origin)
})
