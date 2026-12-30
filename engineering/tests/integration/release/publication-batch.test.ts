// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { commitPublicationBatch } from '../../../release/src/publication-commit.js'
import { traceHeaders, setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { context, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { bindObservedOperation, observedOperation } from '../../../testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { caseTest, flowTest, checkpoint, type Flow, type Assertions } from '../../../testing/flow-test.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { batchBytes, batchRevision, preparePublicationBatch } from "../../../release/src/publication-batch.js";
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { sha256 } from '../../../release/src/releases.js'
import { combinationId } from '../../../release/src/release-combination.js'
import type { CombinationMember } from '../../../release/contracts/release-combination.js'
import { clientInstallPlatforms } from '../../../release/contracts/client-install.js'
import { withPublicationLock } from '../../../release/archive/publication-lock.js'

function publicationFlow(flow: Flow, root: string) {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const records: TelemetryRecord[] = []
  return async <T>(name: 'catalog' | 'prepare' | 'verify' | 'commit', terminal: 'ok' | 'error', attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>) => {
    const event = terminal === 'error' ? 'operation.failed' : `publication.${name === 'catalog' ? 'catalog.read' : name === 'prepare' ? 'prepared' : name === 'verify' ? 'verified' : 'committed'}`
    const operation = bindObservedOperation(flow, () => records, { name: `publication.${name}`, componentId: 'archive-publication', terminal,
      checkpoints: { result: { event, attributes: { ...(terminal === 'error' ? { name: `publication.${name}` } : {}), ...attributes } } },
    })
    return await operation.checkpoint('result', async (assert: Assertions) => {
      try { return await operation.run(() => body(assert)) }
      finally {
        const current: TelemetryRecord[] = []
        for (const name of ['publication-operations', 'catalog-operations']) {
          const directory = join(root, 'logs', name)
          let files: string[]
          try { files = (await readdir(directory)).filter(file => file.endsWith('.ndjson')) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
          current.push(...(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
        }
        records.splice(0, records.length, ...current)
      }
    })
  }
}

const commit = 'a'.repeat(40)
async function release(root: string, id: string, version: string) {
  const bytes = Buffer.from(`${id}@${version}`), digest = sha256(bytes)
  const directory = join(root, 'releases', id, version)
  await mkdir(directory, { recursive: true }); await mkdir(join(root, 'sha256'), { recursive: true })
  await writeFile(join(directory, 'artifact.json'), bytes)
  await writeFile(join(root, 'sha256', digest), bytes)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId: id, version, source: { ref: 'main', commit }, builtAt: '2026-09-13T00:00:00Z', artifact: 'artifact.json', hostApi: '5', size: bytes.length, sha256: digest }))
}

caseTest('independent components may commit the same release version without a global delivery sequence', { category: 'unit', reason: 'A publication snapshot is audit data; its version cannot bind unrelated component version allocation.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-independent-publications-'))
  try {
    let baselineId: string | undefined
    for (const id of ['control-host', 'business-host']) {
      await release(root, id, '1.0.1-test.20')
      const bytes = await readFile(join(root, 'releases', id, '1.0.1-test.20', 'artifact.json'))
      const metadata = await readFile(join(root, 'releases', id, '1.0.1-test.20', 'manifest.json'))
      const member: CombinationMember = { componentId: id, version: '1.0.1-test.20', sha256: sha256(bytes), metadataSha256: sha256(metadata),
        source: { ref: 'main', commit }, builtAt: '2026-09-13T00:00:00Z', hostApi: '5', dependencies: [] }
      const content = { schemaVersion: 1 as const, channel: 'test' as const, source: member.source, ...(baselineId ? { baselineId } : {}), scope: id, operationKey: sha256(Buffer.from(id)),
        projectDefault: false, createdAt: `2026-09-13T00:00:0${id === 'control-host' ? '1' : '2'}Z`, members: [member], runtimes: [] }
      const combination = { ...content, id: combinationId(content) }
      const batch = await preparePublicationBatch(root, { scope: id, version: member.version, sourceCommit: commit, components: [id], combination })
      await commitPublicationBatch(root, batch)
      baselineId = combination.id
    }
    const catalog = await buildReleaseCatalog(join(root, 'releases'))
    checkpoint.equal(Object.keys(catalog.combinations).length, 2)
    checkpoint.ok(Object.values(catalog.combinations).every(item => item.version === undefined))
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('catalog ignores half batches and interrupted publication until the final verified marker', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-batch-'))
  const check = publicationFlow(flow, root)
  try {
    await release(root, 'one', '1.0.0')
    const before = await check('catalog', 'ok', { batches: 0, components: 0 }, async (assert: Assertions) => {
      const value = await buildReleaseCatalog(join(root, 'releases')); assert.deepEqual(value.releases, {}); return value
    })
    await check('prepare', 'error', {}, async (assert: Assertions) => {
      await assert.rejects(preparePublicationBatch(root, { scope: 'components', version: '1.0.0', sourceCommit: commit, components: ['one', 'two'] }), { code: 'ENOENT' })
    })
    await release(root, 'two', '1.0.0')
    const batch = await check('prepare', 'ok', { scope: 'components', releaseVersion: '1.0.0', components: 2 }, async (assert: Assertions) => {
      const batch = await preparePublicationBatch(root, { scope: 'components', version: '1.0.0', sourceCommit: commit, components: ['one', 'two'] }); assert.deepEqual(batch.components, ['one', 'two']); return batch
    })
    await mkdir(join(root, 'batches'))
    await writeFile(join(root, 'batches', `${batchRevision(batch)}.json.pending`), batchBytes(batch))
    await check('catalog', 'ok', { revision: before.revision, batches: 0 }, async (assert: Assertions) => { assert.deepEqual(await buildReleaseCatalog(join(root, 'releases')), before) })
    await rm(join(root, 'batches', `${batchRevision(batch)}.json.pending`))
    await check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => { assert.equal(await commitPublicationBatch(root, batch), batchRevision(batch)) })
    const after = await check('catalog', 'ok', { components: 2, batches: 1 }, async (assert: Assertions) => {
      const after = await buildReleaseCatalog(join(root, 'releases')); assert.deepEqual(Object.keys(after.releases), ['one', 'two']); assert.notEqual(after.revision, before.revision); return after
    })
    await release(root, 'three', '2.0.0')
    await check('catalog', 'ok', { revision: after.revision, components: 2 }, async (assert: Assertions) => { assert.deepEqual(await buildReleaseCatalog(join(root, 'releases')), after) })
    await writeFile(join(root, 'releases/one/1.0.0/manifest.json'), '{}')
    await check('catalog', 'error', {}, async (assert: Assertions) => { await assert.rejects(buildReleaseCatalog(join(root, 'releases')), /checksum/) })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('publication verifies every file again and explicit legacy migration never discovers extra directories', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-batch-migrate-'))
  const check = publicationFlow(flow, root)
  try {
    await release(root, 'approved', '1.0.0'); await release(root, 'unapproved', '1.0.0')
    const batch = await check('prepare', 'ok', { scope: 'migration', components: 1 }, async (assert: Assertions) => {
      const batch = await preparePublicationBatch(root, { scope: 'migration', version: '1.0.0', sourceCommit: commit, components: ['approved'] }); assert.deepEqual(batch.components, ['approved']); return batch
    })
    const file = join(root, batch.files.find(file => file.path.startsWith('sha256/'))!.path)
    const original = await readFile(file)
    await writeFile(file, 'corrupt')
    await check('commit', 'error', {}, async (assert: Assertions) => { await assert.rejects(commitPublicationBatch(root, batch), /checksum/) })
    await check('catalog', 'ok', { batches: 0, components: 0 }, async (assert: Assertions) => { assert.deepEqual((await buildReleaseCatalog(join(root, 'releases'))).releases, {}) })
    await writeFile(file, original)
    await check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => { assert.equal(await commitPublicationBatch(root, batch), batchRevision(batch)) })
    await check('catalog', 'ok', { batches: 1, components: 1 }, async (assert: Assertions) => { assert.deepEqual(Object.keys((await buildReleaseCatalog(join(root, 'releases'))).releases), ['approved']) })
    await check('prepare', 'error', {}, async (assert: Assertions) => { await assert.rejects(preparePublicationBatch(root, { scope: 'migration', version: '1.0.0', sourceCommit: 'b'.repeat(40), components: ['approved'] }), /source commit/) })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('a mixed-source combination references committed original bytes and rejects damaged or uncommitted history', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-batch-reference-'))
  const check = publicationFlow(flow, root)
  const sourceB = 'b'.repeat(40), builtAt = '2026-09-13T00:00:00Z'
  try {
    const runtime = Buffer.from('r'), runtimeDigest = sha256(runtime)
    await mkdir(join(root, 'client-sha256'), { recursive: true })
    await writeFile(join(root, 'client-sha256', runtimeDigest), runtime)
    await release(root, 'one', '1.0.0')
    const original = await check('prepare', 'ok', { components: 1 }, async (assert: Assertions) => {
      const batch = await preparePublicationBatch(root, { scope: 'components', version: '1.0.0', sourceCommit: commit, components: ['one'] })
      assert.deepEqual(batch.components, ['one']); return batch
    })
    await check('commit', 'ok', { revision: batchRevision(original) }, async (assert: Assertions) => {
      assert.equal(await commitPublicationBatch(root, original), batchRevision(original))
    })
    await release(root, 'two', '2.0.0')
    const newerPath = join(root, 'releases/two/2.0.0/manifest.json')
    const newer = JSON.parse(await readFile(newerPath, 'utf8'))
    await writeFile(newerPath, JSON.stringify({ ...newer, source: { ref: 'main', commit: sourceB } }))
    const member = async (id: string, version: string, publicationBatch?: string): Promise<CombinationMember> => {
      const raw = await readFile(join(root, 'releases', id, version, 'manifest.json'))
      const manifest = JSON.parse(raw.toString('utf8'))
      return { componentId: id, version, sha256: manifest.sha256, metadataSha256: sha256(raw),
        source: manifest.source, builtAt, hostApi: '5', dependencies: [], ...(publicationBatch ? { publicationBatch } : {}) }
    }
    const old = await member('one', '1.0.0', batchRevision(original))
    const fresh = await member('two', '2.0.0')
    const content = { schemaVersion: 1 as const, channel: 'prod' as const, source: { ref: 'main', commit: sourceB },
      version: '2.0.0', scope: 'components', operationKey: 'c'.repeat(64), projectDefault: true,
      createdAt: builtAt, members: [old, fresh], runtimes: clientInstallPlatforms.map(platform => ({
        componentId: 'chrys-engine' as const, platform, version: '2.0.0', fileName: 'runtime.tar.gz', size: 1, sha256: runtimeDigest,
      })) }
    const combination = { ...content, id: combinationId(content) }
    const selected = { scope: 'components', version: '2.0.0', sourceCommit: sourceB, components: ['two'], combination }
    const batch = await check('prepare', 'ok', { components: 1 }, async (assert: Assertions) => {
      const batch = await preparePublicationBatch(root, selected)
      assert.deepEqual(batch.components, ['two'])
      assert.ok(batch.files.every(file => !file.path.includes('/one/')))
      return batch
    })
    await check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => {
      assert.equal(await commitPublicationBatch(root, batch), batchRevision(batch))
    })
    await check('catalog', 'ok', { batches: 2, components: 2 }, async (assert: Assertions) => {
      const catalog = await buildReleaseCatalog(join(root, 'releases'))
      assert.equal(catalog.combinations[combination.id].members[0].source.commit, commit)
      assert.equal(catalog.combinations[combination.id].members[1].source.commit, sourceB)
    })
    const originalArtifact = join(root, 'releases/one/1.0.0/artifact.json')
    await writeFile(originalArtifact, 'damaged')
    await check('prepare', 'error', {}, async (assert: Assertions) => { await assert.rejects(preparePublicationBatch(root, selected), /historical artifact checksum/) })
    await writeFile(originalArtifact, 'one@1.0.0')
    const uncommitted = { ...old, publicationBatch: 'e'.repeat(64) }
    const invalidContent = { ...content, members: [uncommitted, fresh] }
    await check('prepare', 'error', {}, async (assert: Assertions) => {
      await assert.rejects(preparePublicationBatch(root, { ...selected, combination: { ...invalidContent, id: combinationId(invalidContent) } }), { code: 'ENOENT' })
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('concurrent catalog readers observe an entire committed batch after the publication lock releases', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-batch-lock-'))
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const records: TelemetryRecord[] = []
  const lock = (mode: 'shared' | 'exclusive') => bindObservedOperation(flow, () => records, { name: 'archive.publication.lock', componentId: 'archive-lock', terminal: 'ok', checkpoints: {
    held: { event: 'archive.publication.lock.acquired', attributes: { mode } },
  } })
  let finish: (() => void) | undefined
  let writer: Promise<void> | undefined
  try {
    await writeFile(join(root, '.publish.lock'), '')
    await release(root, 'one', '1.0.0')
    let notify!: () => void
    const entered = new Promise<void>(resolve => { notify = resolve }), resume = new Promise<void>(resolve => { finish = resolve })
    const writerOperation = lock('exclusive')
    let writerEntered = false
    writer = writerOperation.run(() => withPublicationLock(join(root, 'releases'), 'exclusive', async () => {
      writerEntered = true; notify(); await resume
      await release(root, 'two', '1.0.0')
      const batch = await preparePublicationBatch(root, { scope: 'components', version: '1.0.0', sourceCommit: commit, components: ['one', 'two'] })
      await commitPublicationBatch(root, batch)
    }))
    await entered
    await writerOperation.checkpoint('held', (assert: Assertions) => { assert.equal(writerEntered, true) })
    const readers = Array.from({ length: 3 }, () => {
      const operation = lock('shared')
      let entries = 0
      const catalogOperation = flow.operation({ name: 'publication.catalog', componentId: 'archive-publication', terminal: 'ok', read: operation.records,
        operationId: () => operation.records().find(record => record.kind === 'span' && record.name === 'publication.catalog')?.operationId,
        parent: () => {
          const parent = operation.records().find(record => record.kind === 'span' && record.name === 'archive.publication.lock')
          return parent && { traceId: parent.traceId, spanId: parent.spanId }
        },
        checkpoints: { read: { event: 'publication.catalog.read', attributes: { components: 2, batches: 1 } } },
      })
      const result = operation.run(() => withPublicationLock(join(root, 'releases'), 'shared', () => { entries++; return buildReleaseCatalog(join(root, 'releases')) }))
      return { operation, catalogOperation, result, entries: () => entries }
    })
    finish!(); await writer
    const catalogs = await Promise.all(readers.map(reader => reader.result))
    for (const [index, reader] of readers.entries()) {
      await reader.operation.checkpoint('held', (assert: Assertions) => { assert.equal(reader.entries(), 1) })
      await reader.catalogOperation.checkpoint('read', (assert: Assertions) => { assert.deepEqual(Object.keys(catalogs[index].releases), ['one', 'two']) })
    }
    for (const name of ['publication-locks', 'publication-operations', 'catalog-operations']) {
      const directory = join(root, 'logs', name)
      records.push(...(await Promise.all(((await readdir(directory)).filter(file => file.endsWith('.ndjson'))).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
    }
  } finally { finish?.(); await writer; await rm(root, { recursive: true, force: true }) }
})

import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
const execute = promisify(execFile)
flowTest('migration CLI requires an approved selection and commits only after an explicit migrate command', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-migration-cli-'))
  const check = publicationFlow(flow, root)
  const records: TelemetryRecord[] = []
  try {
    await release(root, 'approved', '1.0.0'); await release(root, 'unapproved', '1.0.0')
    await writeFile(join(root, '.publish.lock'), '')
    const selection = join(root, 'selection.json'), manifest = join(root, 'review.json')
    await writeFile(selection, JSON.stringify({ scope: 'migration', version: '1.0.0', sourceCommit: commit, components: ['approved'] }))
    const cli = resolve('engineering/release/publication-batch-cli.ts')
    const run = async (action: string, args: string[], terminal: 'ok' | 'error', body: (assert: Assertions, executeCommand: () => Promise<{ stdout: string; stderr: string }>) => Promise<void>) => {
      const operation = bindObservedOperation(flow, () => records, { name: 'publication.cli', componentId: 'archive-publication-cli', terminal, checkpoints: {
        result: { event: terminal === 'ok' ? 'publication.cli.result' : 'operation.failed', attributes: { action, ...(terminal === 'error' ? { name: 'publication.cli' } : {}) } },
      } })
      await operation.checkpoint('result', async (assert: Assertions) => {
        await operation.run(() => body(assert, () => {
          const headers: Record<string, string> = {}; traceHeaders(headers)
          return execute(process.execPath, ['--import', 'tsx', cli, action, ...args], { env: { ...process.env, ICODE_PUBLICATION_TRACEPARENT: headers.traceparent } })
        }))
        const directory = join(root, 'logs/publication-cli')
        records.splice(0, records.length, ...(await Promise.all(((await readdir(directory)).filter(file => file.endsWith('.ndjson'))).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
      })
    }
    await run('describe-migration', [root, selection, manifest], 'ok', async (assert: Assertions, command) => {
      await command()
      const described = JSON.parse(await readFile(manifest, 'utf8')); assert.deepEqual(described.components, ['approved']); assert.equal(described.scope, 'migration')
    })
    await check('catalog', 'ok', { batches: 0, components: 0 }, async (assert: Assertions) => { assert.deepEqual((await buildReleaseCatalog(join(root, 'releases'))).releases, {}) })
    await run('migrate', [root, manifest], 'ok', async (assert: Assertions, command) => {
      const result = await command(); assert.equal(result.stdout.trim(), batchRevision(JSON.parse(await readFile(manifest, 'utf8'))))
    })
    await check('catalog', 'ok', { batches: 1, components: 1 }, async (assert: Assertions) => { assert.deepEqual(Object.keys((await buildReleaseCatalog(join(root, 'releases'))).releases), ['approved']) })
    await run('describe-migration', [root, join(root, 'missing'), manifest], 'error', async (assert: Assertions, command) => { await assert.rejects(command()) })

  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('killing a publisher after its first component cannot change the visible catalog', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-killed-publication-'))
  const check = publicationFlow(flow, root)
  let child: ReturnType<typeof spawn> | undefined
  try {
    const before = await check('catalog', 'ok', { batches: 0 }, async (assert: Assertions) => {
      const before = await buildReleaseCatalog(join(root, 'releases')); assert.deepEqual(before.releases, {}); return before
    })
    const code = `const fs=require('node:fs'); const path=require('node:path'); const dir=path.join(process.argv[1],'releases/one/1.0.0'); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'manifest.json'),'{}'); console.log('first slot written'); setInterval(()=>{},1000);`
    child = spawn(process.execPath, ['-e', code, root], { stdio: ['ignore', 'pipe', 'pipe'] })
    const stopped = once(child, 'close')
    await once(child.stdout!, 'data'); child.kill('SIGKILL'); await stopped
    await check('catalog', 'ok', { revision: before.revision, batches: 0 }, async (assert: Assertions) => { assert.deepEqual(await buildReleaseCatalog(join(root, 'releases')), before) })
  } finally { child?.kill(); await rm(root, { recursive: true, force: true }) }
})

import { createTeamsServer } from '../../../../console/src/server.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import { createArtifactArchive } from '../../support/release/artifact-archive.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import type { NodeRegistration, HeartbeatResponse } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'

flowTest('frozen deployment targets and queued intent survive later publication and restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rollout-snapshot-'))
  const releases = join(root, 'releases'), archive = await createArtifactArchive(join(root, 'sha256'), releases)
  const check = publicationFlow(flow, root)
  const records: TelemetryRecord[] = []
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  const request = async <T>(event: string, attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', async (assert: Assertions) => {
      try { return await operation.run(() => body(assert)) }
      finally {
        await control!.flushTrace()
        const directory = join(root, 'logs/control-operations')
        const files = (await readdir(directory)).filter(file => file.endsWith('.ndjson'))
        records.splice(0, records.length, ...(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
      }
    })
  }
  try {
    const publish = async (version: string) => {
      await release(root, 'sample', version)
      const path = join(releases, 'sample', version, 'manifest.json')
      const raw = JSON.parse(await readFile(path, 'utf8'))
      await writeFile(path, JSON.stringify({ ...raw, publisher: 'icode-teams-official', hostApi: '5', type: 'feature' }))
      const batch = await check('prepare', 'ok', { releaseVersion: version, components: 1 }, async (assert: Assertions) => {
        const value = await preparePublicationBatch(root, { scope: 'components', version, sourceCommit: commit, components: ['sample'] }); assert.equal(value.version, version); assert.deepEqual(value.components, ['sample']); return value
      })
      await check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => { await commitPublicationBatch(root, batch); assert.deepEqual(JSON.parse(await readFile(join(root, 'batches', batchRevision(batch) + '.json'), 'utf8')), batch) })
      return await check('catalog', 'ok', { components: 1 }, async (assert: Assertions) => { const catalog = await buildReleaseCatalog(releases); assert.ok(catalog.releases.sample[version]); return catalog.revision })
    }
    await publish('0.0.1')
    const revision = await publish('1.0.0')
    const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'unused-local-releases'), baselineComponents: [], ...archive.options }
    control = await createTeamsServer(options)
    const post = <T>(path: string, body: unknown, token?: string) => { const headers: Record<string, string> = {}; traceHeaders(headers); return requestJson<T>(`${control!.url}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }) }
    const http = { 'http.request.method': 'POST', outcome: 'ok' }
    const session = await request('http.request.result', { ...http, 'url.path': '/api/admin/bootstrap', 'http.response.status_code': 201 }, async (assert: Assertions) => { const value = await post<Session>('/api/admin/bootstrap', { username: 'snapshot-owner', password: 'snapshot-password' }); assert.ok(value.accessToken); return value })
    const node = await request('http.request.result', { ...http, 'url.path': '/api/nodes/register', 'http.response.status_code': 201 }, async (assert: Assertions) => { const value = await post<NodeRegistration>('/api/nodes/register', { hostname: 'snapshot-node', platform: 'linux' }, session.accessToken); assert.ok(value.nodeId); return value })
    const baselineHash = sha256(Buffer.from('sample@0.0.1'))
    let heldDeployment: { planId: string; preparationId: string } | null = null
    const heartbeat = () => post<HeartbeatResponse>('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'snapshot-node', platform: 'linux', heldDeployment, components: [{ id: 'sample', type: 'feature', version: '0.0.1', health: 'healthy', installation: { version: '0.0.1', digest: baselineHash, artifactSha256: baselineHash, enabled: true } }] }, node.credential)
    await request('http.request.result', { ...http, 'url.path': '/api/node/heartbeat', 'http.response.status_code': 200 }, async (assert: Assertions) => { assert.deepEqual((await heartbeat()).desired, []) })
    const freeze = async (version: string, catalogRevision: string, queued = false) => {
      const preview = await request('http.request.result', { ...http, 'url.path': '/api/deployments/preview', 'http.response.status_code': 201 }, async (assert: Assertions) => {
        const value = await post<any>('/api/deployments/preview', { allLatest: true, scope: 'client', targets: [], nodeIds: [node.nodeId] }, session.accessToken)
        assert.equal(value.catalogRevision, catalogRevision)
        if (queued) {
          assert.equal(value.plan, undefined)
          assert.deepEqual(value.desiredTargets.find((host: { nodeId: string }) => host.nodeId === node.nodeId).targets, [{ componentId: 'sample', version }])
        } else {
          assert.ok(value.plan)
          const target = value.plan.hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).components[0]
          assert.equal(target.release.version, version); assert.equal(target.release.sha256, sha256(Buffer.from(`sample@${version}`)))
          assert.equal(target.baseline.artifactSha256, baselineHash)
        }
        return value
      })
      await request('http.request.result', { ...http, 'url.path': `/api/deployments/${preview.id}/start`, 'http.response.status_code': 200 }, async (assert: Assertions) => { const result = await post<any>(`/api/deployments/${preview.id}/start`, {}, session.accessToken); assert.equal(result.id, preview.id) })
      return preview
    }
    const first = await freeze('1.0.0', revision)
    const nextRevision = await publish('2.0.0')
    const delivered = async (plan: NonNullable<typeof first.plan>) => request('control.heartbeat.selection', { desired: 0 }, async (assert: Assertions) => {
      const result = await heartbeat(), instruction = result.deploymentInstructions!.find(item => item.planId === plan.id)!
      assert.equal(instruction.action, 'prepare'); assert.equal(instruction.host.components[0].release.version, plan.hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).components[0].release.version)
      assert.equal(instruction.host.components[0].release.sha256, plan.hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).components[0].release.sha256)
      assert.deepEqual(result.desired, [])
      heldDeployment = { planId: instruction.planId, preparationId: instruction.preparationId }
    })
    await delivered(first.plan!)
    await control.close(); control = await createTeamsServer(options)
    await delivered(first.plan!)
    const second = await freeze('2.0.0', nextRevision, true)
    await control.close(); control = await createTeamsServer(options)
    await delivered(first.plan!)
    await controlFlow(flow, () => control!).request(`/api/deployments/${first.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const stored = (await response.json()).execution
      assert.deepEqual(stored.plan, first.plan, 'restart and later publication preserve the original version, digest and baseline')
      assert.equal(stored.requestId, first.id)
      assert.equal(stored.withdrawnAt, undefined)
    })
    await controlFlow(flow, () => control!).request(`/api/deployments/${second.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const stored = (await response.json()).preview
      assert.equal(stored.id, second.id)
      assert.deepEqual(stored.desiredTargets, second.desiredTargets, 'queued intent remains fixed while its predecessor owns the device')
      assert.equal(stored.childPlanId, undefined)
      assert.equal(stored.error, undefined)
    })

  } finally { await control?.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

import { prepareLegacyRolloutSnapshots } from '../../../../operations/applications/deployment/src/delivery/snapshot.js'
flowTest('explicit legacy task migration preserves targets and existing snapshots without choosing latest', { category: 'business' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-rollout-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'rollout-migration', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  try {
    await release(root, 'sample', '1.0.0')
    const manifestPath = join(root, 'releases/sample/1.0.0/manifest.json')
    const manifest = { ...JSON.parse(await readFile(manifestPath, 'utf8')), publisher: 'icode-teams-official', hostApi: '5' }
    const catalog = { schemaVersion: 2 as const, revision: 'b'.repeat(64), releases: { sample: { '1.0.0': manifest, '2.0.0': { ...manifest, version: '2.0.0', sha256: 'c'.repeat(64) } } }, platform: {}, features: {}, bootstrap: {}, combinations: {} }
    const state = { rollouts: [{ id: 'preserved-task', componentId: 'sample', version: '1.0.0', nodeIds: ['same-node'], status: 'active' as const, createdBy: 'owner', createdAt: '2026-09-01T00:00:00Z' }], extra: { keep: true } }
    const before = JSON.stringify(state)
    const migrated = await observedOperation(flow, () => records, { name: 'publication.rollouts.prepare', componentId: 'rollout-migration', terminal: 'ok', event: 'publication.rollouts.prepared', attributes: { catalogRevision: catalog.revision, frozen: 1, preserved: 0 } }, async (assert: Assertions) => {
      const migrated = prepareLegacyRolloutSnapshots(state, catalog, telemetry.observe)
      assert.equal(JSON.stringify(state), before)
      assert.equal(migrated.rollouts[0].id, state.rollouts[0].id)
      assert.deepEqual(migrated.rollouts[0].nodeIds, state.rollouts[0].nodeIds)
      assert.equal(migrated.rollouts[0].version, '1.0.0')
      return migrated
    })
    await observedOperation(flow, () => records, { name: 'publication.rollouts.prepare', componentId: 'rollout-migration', terminal: 'ok', event: 'publication.rollouts.prepared', attributes: { catalogRevision: 'd'.repeat(64), frozen: 0, preserved: 1 } }, async (assert: Assertions) => {
      assert.deepEqual(prepareLegacyRolloutSnapshots(migrated, { ...catalog, revision: 'd'.repeat(64), releases: {} }, telemetry.observe), migrated)
    })
    await observedOperation(flow, () => records, { name: 'publication.rollouts.prepare', componentId: 'rollout-migration', terminal: 'error' }, async (assert: Assertions) => {
      assert.throws(() => prepareLegacyRolloutSnapshots(state, { ...catalog, releases: {} }, telemetry.observe), /exact legacy release/)
    })
    const input = join(root, 'control.json'), approved = join(root, 'catalog.json'), output = join(root, 'reviewed.json')
    await writeFile(input, before); await writeFile(approved, JSON.stringify(catalog))
    const operation = bindObservedOperation(flow, () => records, { name: 'publication.cli', componentId: 'archive-publication-cli', terminal: 'ok', checkpoints: {
      result: { event: 'publication.cli.result', attributes: { action: 'describe-rollouts' } },
    } })
    await operation.checkpoint('result', async (assert: Assertions) => {
      await operation.run(() => {
        const headers: Record<string, string> = {}; traceHeaders(headers)
        return execute(process.execPath, ['--import', 'tsx', resolve('engineering/release/publication-batch-cli.ts'), 'describe-rollouts', input, approved, output], { env: { ...process.env, ICODE_PUBLICATION_TRACEPARENT: headers.traceparent } })
      })
      assert.equal(await readFile(input, 'utf8'), before)
      assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), migrated)
      const directory = join(root, 'logs/publication-cli')
      records.push(...(await Promise.all(((await readdir(directory)).filter(file => file.endsWith('.ndjson'))).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
    })

  } finally { await rm(root, { recursive: true, force: true }) }
})


flowTest('client BOM batch and catalog retain exact independent component versions', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-independent-batch-'))
  const check = publicationFlow(flow, root)
  try {
    const components = clientPlatformIds.map((componentId, index) => ({ componentId, version: `${index + 1}.0.0` }))
    await mkdir(join(root, 'client-sha256'))
    for (const item of components) {
      await release(root, item.componentId, item.version)
      const bytes = Buffer.from(`${item.componentId}@${item.version}`)
      await writeFile(join(root, 'client-sha256', sha256(bytes)), bytes)
    }
    await mkdir(join(root, 'releases/platform/9.0.0'), { recursive: true })
    await writeFile(join(root, 'releases/platform/9.0.0/bom.json'), JSON.stringify({ product: 'icode-teams-client', version: '9.0.0', components }))
    const selection = { scope: 'client-full', version: '9.0.0', sourceCommit: commit, components: [...clientPlatformIds, 'platform'] }
    const batch = await check('prepare', 'ok', { scope: 'client-full', releaseVersion: '9.0.0', components: selection.components.length }, async (assert: Assertions) => {
      const batch = await preparePublicationBatch(root, selection)
      assert.deepEqual(batch.componentVersions, Object.fromEntries(components.map(item => [item.componentId, item.version])))
      for (const item of components) assert.ok(batch.files.some(file => file.path === `releases/${item.componentId}/${item.version}/manifest.json`))
      return batch
    })
    await check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => { assert.equal(await commitPublicationBatch(root, batch), batchRevision(batch)) })
    await check('catalog', 'ok', { components: components.length, platforms: 1 }, async (assert: Assertions) => {
      const catalog = await buildReleaseCatalog(join(root, 'releases'))
      for (const item of components) {
        assert.deepEqual(Object.keys(catalog.releases[item.componentId]), [item.version])
        assert.deepEqual(catalog.releases[item.componentId][item.version], JSON.parse(await readFile(join(root, 'releases', item.componentId, item.version, 'manifest.json'), 'utf8')))
      }
      assert.deepEqual(catalog.platform['9.0.0'], { product: 'icode-teams-client', version: '9.0.0', components })
    })
    const invalidSelections: Array<{ selection: Parameters<typeof preparePublicationBatch>[1]; error: RegExp }> = [
      { selection: { ...selection, componentVersions: { 'client-core': '99.0.0' } }, error: /conflicts with BOM/ },
      { selection: { ...selection, components: selection.components.filter(id => id !== 'client-ui') }, error: /omits a BOM component/ },
      { selection: { ...selection, componentVersions: { 'client-ui': '../outside' } }, error: /invalid batch component versions/ },
      { selection: { ...selection, componentVersions: { platform: '10.0.0' } }, error: /invalid batch component versions/ },
      { selection: { ...selection, componentVersions: { 'unselected-plugin': '1.0.0' } }, error: /invalid batch component versions/ },
    ]
    for (const invalid of invalidSelections) await check('prepare', 'error', {}, async (assert: Assertions) => { await assert.rejects(preparePublicationBatch(root, invalid.selection), invalid.error) })

  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('a future test branch does not close the current stable Host patch line', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-stable-after-future-test-'))
  const check = publicationFlow(flow, root)
  const runtime = Buffer.from('verified runtime for three platforms')
  const runtimeDigest = sha256(runtime)
  const ids = ['business-host', 'control-host'] as const
  try {
    await mkdir(join(root, 'client-sha256'), { recursive: true })
    await writeFile(join(root, 'client-sha256', runtimeDigest), runtime)
    const stage = async (channel: 'prod' | 'test', version: string, ref: string, baselineId: string | undefined, createdAt: string) => {
      const source = { ref, commit: channel === 'prod' ? 'a'.repeat(40) : 'b'.repeat(40) }
      const members: CombinationMember[] = []
      for (const id of ids) {
        const artifact = Buffer.from(`${id}@${version}:${ref}`)
        const digest = sha256(artifact)
        const directory = join(root, 'releases', id, version)
        await mkdir(directory, { recursive: true })
        await mkdir(join(root, 'sha256'), { recursive: true })
        await writeFile(join(directory, 'artifact.json'), artifact)
        await writeFile(join(root, 'sha256', digest), artifact)
        const metadata = { componentId: id, version, source, builtAt: createdAt, publisher: 'test', hostApi: 'server-host-v1',
          artifact: 'artifact.json', sha256: digest, size: artifact.length, dependencies: [] }
        const raw = Buffer.from(JSON.stringify(metadata))
        await writeFile(join(directory, 'manifest.json'), raw)
        members.push({ componentId: id, version, sha256: digest, metadataSha256: sha256(raw), source, builtAt: createdAt,
          hostApi: 'server-host-v1', dependencies: [] })
      }
      const content = { schemaVersion: 1 as const, channel, source, ...(baselineId ? { baselineId } : {}), version,
        scope: 'components', operationKey: sha256(Buffer.from(`${ref}:${version}`)), projectDefault: channel === 'prod', createdAt, members,
        runtimes: clientInstallPlatforms.map(platform => ({ componentId: 'chrys-engine' as const, platform, version: '2.0.0',
          fileName: 'runtime.tar.gz', size: runtime.length, sha256: runtimeDigest })) }
      const combination = { ...content, id: combinationId(content) }
      const batch = await check('prepare', 'ok', { components: ids.length }, async (assert: Assertions) => {
        const prepared = await preparePublicationBatch(root, { scope: 'components', version, sourceCommit: source.commit, components: [...ids], combination })
        assert.deepEqual(prepared.components, [...ids])
        return prepared
      })
      return { batch, combination }
    }
    const publish = async (batch: Awaited<ReturnType<typeof stage>>['batch']) => check('commit', 'ok', { revision: batchRevision(batch) }, async (assert: Assertions) => {
      assert.equal(await commitPublicationBatch(root, batch), batchRevision(batch))
    })
    const stable = await stage('prod', '2.9.0', 'main', undefined, '2026-09-13T00:00:00Z')
    await publish(stable.batch)
    const future = await stage('test', '2.10.0-test.1', 'feature/future', stable.combination.id, '2026-09-13T01:00:00Z')
    await publish(future.batch)
    const staleStable = await stage('prod', '2.9.2', 'main', stable.combination.id, '2026-09-13T02:00:00Z')
    const patch = await stage('prod', '2.9.1', 'main', stable.combination.id, '2026-09-13T03:00:00Z')
    await publish(patch.batch)
    await check('commit', 'error', {}, async (assert: Assertions) => {
      await assert.rejects(commitPublicationBatch(root, staleStable.batch), /publication baseline changed/)
    })
    const laggingTest = await stage('test', '2.9.2-test.1', 'feature/lagging', patch.combination.id, '2026-09-13T04:00:00Z')
    await check('commit', 'error', {}, async (assert: Assertions) => {
      await assert.rejects(commitPublicationBatch(root, laggingTest.batch), /component version is not newer than committed history/)
    })
    await check('catalog', 'ok', { batches: 3, components: ids.length }, async (assert: Assertions) => {
      const catalog = await buildReleaseCatalog(join(root, 'releases'))
      assert.equal(catalog.combinations[patch.combination.id].baselineId, stable.combination.id)
      assert.equal(catalog.combinations[future.combination.id].projectDefault, false)
      for (const id of ids) {
        assert.deepEqual(Object.keys(catalog.releases[id]).sort(), ['2.9.0', '2.9.1', '2.10.0-test.1'].sort())
        assert.equal(await readFile(join(root, 'releases', id, '2.10.0-test.1', 'artifact.json'), 'utf8'), `${id}@2.10.0-test.1:feature/future`)
      }
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})
