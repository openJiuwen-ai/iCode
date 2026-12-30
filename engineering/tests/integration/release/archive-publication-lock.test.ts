// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { bindObservedOperation } from '../../../testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { flowTest, type Flow, type Assertions } from '../../../testing/flow-test.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { withPublicationLock } from '../../../release/archive/publication-lock.js'
import { createChrysArchiveWorker } from '../../../release/archive/chrys-archive-worker.js'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function collectJournals(records: TelemetryRecord[], ...directories: string[]) {
  records.splice(0, records.length, ...(await Promise.all(directories.map(async directory =>
    (await Promise.all((await readdir(directory)).filter(file => file.endsWith('.ndjson')).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))))).flat())
}
function archiveRequest(flow: Flow, records: TelemetryRecord[], path: string, method: string, mode: 'shared' | 'exclusive') {
  const http = bindObservedOperation(flow, () => records, { name: 'archive.http.request', componentId: 'chrys-archive', terminal: 'ok', checkpoints: {
    response: { event: 'http.request.result', attributes: { 'url.path': `/internal/chrys-archive/${path.split('?')[0]}`, 'http.request.method': method, 'http.response.status_code': 200, outcome: 'ok' } },
  } })
  const lock = flow.operation({ name: 'archive.publication.lock', componentId: 'archive-lock', terminal: 'ok', read: http.records,
    operationId: () => http.records().find(record => record.kind === 'span' && record.name === 'archive.publication.lock')?.operationId,
    parent: () => {
      const parent = http.records().find(record => record.kind === 'span' && record.name === 'archive.http.request')
      return parent && { traceId: parent.traceId, spanId: parent.spanId }
    },
    checkpoints: { waiting: { event: 'archive.publication.lock.requested', attributes: { mode } } },
  })
  return { http, lock, fetch(origin: string) {
    return http.run(() => {
      const headers = { authorization: 'Bearer archive-secret' }
      traceHeaders(headers)
      return fetch(`${origin}/internal/chrys-archive/${path}`, { method, headers })
    })
  } }
}


flowTest('Archive readers share the lock, failed operations release it, and missing or invalid locks fail explicitly', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const root = await mkdtemp(join(tmpdir(), 'icode-lock-errors-'))
  const releases = join(root, 'releases'), lock = join(root, '.publish.lock')
  const records: TelemetryRecord[] = []
  const collect = async () => {
    const directory = join(root, 'logs/publication-locks')
    records.splice(0, records.length, ...(await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
  }
  const bind = (mode: 'shared' | 'exclusive', terminal: 'ok' | 'error', event = terminal === 'ok' ? 'archive.publication.lock.released' : 'operation.failed') => bindObservedOperation(flow, () => records, {
    name: 'archive.publication.lock', componentId: 'archive-lock', terminal, checkpoints: { result: { event, attributes: { mode, ...(event === 'operation.failed' ? { name: 'archive.publication.lock' } : { completed: true, code: 0, signal: 'none' }) } } },
  })
  try {
    for (const invalid of ['missing', 'directory']) {
      if (invalid === 'directory') await mkdir(lock)
      const operation = bind('shared', 'error')
      await operation.checkpoint('result', async (assert: Assertions) => {
        await assert.rejects(operation.run(() => withPublicationLock(releases, 'shared', async () => 'unexpected')), /publication lock ended/)
        await collect()
      })
    }
    await rm(lock, { recursive: true })
    await writeFile(lock, '')
    let release!: () => void, entered!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const firstOperation = bind('shared', 'ok')
    const first = firstOperation.run(() => withPublicationLock(releases, 'shared', async () => { entered(); await held; return 'first' }))
    await started
    try {
      const secondOperation = bind('shared', 'ok')
      await secondOperation.checkpoint('result', async (assert: Assertions) => {
        assert.equal(await secondOperation.run(() => withPublicationLock(releases, 'shared', async () => 'second')), 'second')
        await collect()
      })
    } finally {
      release()
      await firstOperation.checkpoint('result', async (assert: Assertions) => { assert.equal(await first, 'first'); await collect() })
    }
    const failed = bindObservedOperation(flow, () => records, { name: 'archive.publication.lock', componentId: 'archive-lock', terminal: 'error', checkpoints: {
      result: { event: 'archive.publication.lock.released', attributes: { mode: 'exclusive', completed: false } },
    } })
    await failed.checkpoint('result', async (assert: Assertions) => {
      await assert.rejects(failed.run(() => withPublicationLock(releases, 'exclusive', async () => { throw new Error('catalog corrupt') })), /catalog corrupt/)
      await collect()
    })
    const released = bind('exclusive', 'ok')
    await released.checkpoint('result', async (assert: Assertions) => {
      assert.equal(await released.run(() => withPublicationLock(releases, 'exclusive', async () => 'released')), 'released')
      await collect()
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})


flowTest('Chrys sync waits until an installation snapshot releases its shared publication lock', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-snapshot-lock-'))
  const releases = join(root, 'releases')
  let githubRequests = 0
  const github = createServer((_request, response) => { githubRequests++; response.end('[]') })
  let worker: ReturnType<typeof createChrysArchiveWorker> | undefined
  let release: (() => void) | undefined
  let snapshot: Promise<void> | undefined
  try {
    await writeFile(join(root, '.publish.lock'), '')
    await writeFile(join(root, 'service-token'), 'archive-secret')
    await writeFile(join(root, 'github-token'), 'github-secret')
    await new Promise<void>(resolve => github.listen(0, '127.0.0.1', resolve))
    worker = createChrysArchiveWorker({ root: join(root, 'chrys'), teamsReleaseRoot: releases, githubTokenFile: join(root, 'github-token'), serviceTokenFile: join(root, 'service-token'), retention: 2,
      releasesUrl: `http://127.0.0.1:${(github.address() as { port: number }).port}/releases` })
    await new Promise<void>(resolve => worker!.listen(0, '127.0.0.1', resolve))
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const records: TelemetryRecord[] = []
    const snapshotOperation = bindObservedOperation(flow, () => records, { name: 'archive.publication.lock', componentId: 'archive-lock', terminal: 'ok', checkpoints: {
      held: { event: 'archive.publication.lock.acquired', attributes: { mode: 'shared' } },
    } })
    let snapshotHeld = false
    snapshot = snapshotOperation.run(() => withPublicationLock(releases, 'shared', async () => { snapshotHeld = true; entered(); await held }))
    await started
    await snapshotOperation.checkpoint('held', (assert: Assertions) => { assert.equal(snapshotHeld, true) })
    const operation = archiveRequest(flow, records, 'sync', 'POST', 'exclusive')
    const sync = operation.fetch(`http://127.0.0.1:${(worker.address() as { port: number }).port}`)
    await pause(150)
    const requestsWhileHeld = githubRequests
    const releasedAt = Date.now()
    release!()
    await snapshot
    await operation.http.checkpoint('response', async (assert: Assertions) => {
      const response = await sync
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { releasesAdded: 0 })
      assert.equal(githubRequests, 1)
    })
    await worker.flushTrace()
    await collectJournals(records, join(root, 'logs/publication-locks'), join(root, 'chrys/logs/operations'), join(root, 'chrys/logs/publication-locks'))
    await operation.lock.checkpoint('waiting', (assert: Assertions) => {
      assert.equal(requestsWhileHeld, 0, 'sync must not start its external fetch while a snapshot is being read')
      const own = operation.http.records()
      const requested = own.find(record => record.name === 'archive.publication.lock.requested')!
      const acquired = own.find(record => record.name === 'archive.publication.lock.acquired')!
      assert.ok(Date.parse(requested.startedAt) <= releasedAt, 'sync entered the lock before snapshot release')
      assert.ok(Date.parse(acquired.startedAt) >= releasedAt, 'sync acquired the lock only after snapshot release')
    })
  } finally {
    release?.()
    await snapshot
    if (worker) { await new Promise<void>((resolve, reject) => worker!.close(error => error ? reject(error) : resolve())); await worker.closeTrace() }
    await new Promise<void>((resolve, reject) => github.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
