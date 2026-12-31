// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { promises as fsPromises } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { appendFile, mkdtemp, mkdir, open, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { clientPlatformFiles, clientPlatformIds, type ClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import { ARTIFACT_ENVELOPE_FILE, ARTIFACT_OMITTED_FILE } from '../../../../shared/installation/artifact-envelope.js'
import { isCurrentPlatformInstallerFile } from '../../../../client/installation/src/installer-material.js'
import { activePlatformComponent, createPlatformComponentCache, createPlatformUiHostCapabilitiesReader, platformComponentByDigest, readPlatformInventory, selectPlatformComponent, stagePlatformComponent, verifyPlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

function artifact(componentId: ClientPlatformId, version: string, entry?: string) {
  const bytes = Buffer.from(JSON.stringify({ componentId, version, files: Object.fromEntries(clientPlatformFiles[componentId].map(name =>
    [name, Buffer.from(entry ?? `${componentId}@${version}:${name}`).toString('base64')])) }))
  return { bytes, reference: { componentId, version, sha256: sha256(bytes) } }
}

caseTest('verified platform capabilities survive streaming storage and malformed declarations fail before selection', { category: 'unit', reason: 'Exercises actual platform bytes and the streaming reader used by installed Core, UI and installer capabilities.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-ui-api-'))
  try {
    const value = JSON.parse(artifact('client-ui', '2.0.0').bytes.toString())
    for (const supportedUiApis of [['5', '5'], ['05'], [5], []]) {
      const bytes = Buffer.from(JSON.stringify({ ...value, supportedUiApis }))
      await checkpoint.rejects(stagePlatformComponent(root, { componentId: 'client-ui', version: '2.0.0', sha256: sha256(bytes) }, bytes), /invalid supported UI APIs/)
    }
    const bytes = Buffer.from(JSON.stringify({ ...value, supportedUiApis: ['2', '3', '4', '5'] }))
    const reference = { componentId: 'client-ui' as const, version: '2.0.0', sha256: sha256(bytes) }
    const staged = await stagePlatformComponent(root, reference, bytes)
    checkpoint.deepEqual(staged.supportedUiApis, ['2', '3', '4', '5'])
    checkpoint.deepEqual((await verifyPlatformComponent(root, reference)).supportedUiApis, staged.supportedUiApis)
    const bad = Buffer.from(JSON.stringify({ ...value, componentId: 'client-cli', supportedUiApis: ['5'] }))
    await checkpoint.rejects(stagePlatformComponent(root, { componentId: 'client-cli', version: '2.0.0', sha256: sha256(bad) }, bad), /invalid supported UI APIs/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
async function initialize(directory: string, entry?: string) {
  const references = []
  for (const id of clientPlatformIds) {
    const value = artifact(id, '1.0.0', id === 'client-daemon' ? entry : undefined)
    await stagePlatformComponent(directory, value.reference, value.bytes)
    references.push(value.reference)
  }
  await writePlatformInventory(directory, references)
  return references
}
caseTest('switching Core layouts preserves the complete earlier artifact for verified rollback', {
  category: 'unit', reason: 'Checks immutable inventory selection across the change in packaged Core files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-layout-'))
  try {
    const refs = await initialize(root)
    const legacy = JSON.parse(artifact('client-core', '1.0.1').bytes.toString())
    const oldFile = 'core/pnpm.mjs'
    legacy.files[oldFile] = Buffer.from('historical bytes').toString('base64')
    const bytes = Buffer.from(JSON.stringify(legacy))
    const previous = { componentId: 'client-core' as const, version: '1.0.1', sha256: sha256(bytes) }
    const next = artifact('client-core', '1.0.2')
    await stagePlatformComponent(root, previous, bytes)
    await stagePlatformComponent(root, next.reference, next.bytes)
    for (const selected of [previous, next.reference, previous]) {
      await writePlatformInventory(root, refs.map(ref => ref.componentId === 'client-core' ? selected : ref))
      const active = await activePlatformComponent(root, 'client-core')
      checkpoint.equal(active.version, selected.version)
      const historical = readFile(join(active.directory, oldFile), 'utf8')
      if (selected === previous) checkpoint.equal(await historical, 'historical bytes')
      else await checkpoint.rejects(historical, { code: 'ENOENT' })
    }
    const stored = await verifyPlatformComponent(root, previous)
    await writeFile(join(stored.directory, oldFile), 'changed')
    await checkpoint.rejects(verifyPlatformComponent(root, previous), /file mismatch/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000
  let cause: unknown
  while (Date.now() < deadline) {
    try { if (await check()) return } catch (error) { cause = error }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('component did not converge', { cause })
}

flowTest('component selection changes atomically while previous UI resources remain immutable', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-store-'))
  const { setupTelemetry } = await import('../../../../../observability/telemetry/src/telemetry.js')
  const records: import('../../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'platform-component-selection', emit: record => { records.push(record) } })
  await observedOperation(flow, () => records, { name: 'client.platform.inventory.select', componentId: 'client-platform', terminal: 'ok',
    event: 'client.platform.inventory.selected', attributes: { components: clientPlatformIds.length } }, async (assert: Assertions) => {
  try {
    const refs = await initialize(root)
    const previous = await activePlatformComponent(root, 'client-ui')
    const next = artifact('client-ui', '2.0.0')
    await stagePlatformComponent(root, next.reference, next.bytes)
    assert.equal((await activePlatformComponent(root, 'client-ui')).version, '1.0.0')
    await writePlatformInventory(root, refs.map(item => item.componentId === 'client-ui' ? next.reference : item), telemetry.observe)
    assert.equal((await activePlatformComponent(root, 'client-ui')).version, '2.0.0')
    await verifyPlatformComponent(root, previous)
    await assert.rejects(writePlatformInventory(root, refs.slice(1)), /incomplete/)
    assert.equal((await activePlatformComponent(root, 'client-ui')).version, '2.0.0')
    const selected = await activePlatformComponent(root, 'client-ui')
    await writeFile(join(selected.directory, 'ui/app.js'), 'damaged')
    await assert.rejects(activePlatformComponent(root, 'client-ui'), /file mismatch/)
    assert.equal((await readPlatformInventory(root)).components.find(item => item.componentId === 'client-ui')!.version, '2.0.0')
    await rm(join(root, 'platform-components.json'))
    await assert.rejects(activePlatformComponent(root, 'client-ui'), { code: 'ENOENT' })
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
  })
})

caseTest('concurrent platform selections serialize the complete inventory transaction', { category: 'unit', reason: 'Exercises the atomic installed-state store under concurrent component completion.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-concurrent-'))
  try {
    await initialize(root)
    const next = clientPlatformIds.map(id => artifact(id, '2.0.0'))
    await Promise.all(next.map(item => stagePlatformComponent(root, item.reference, item.bytes)))
    await Promise.all(next.map(item => selectPlatformComponent(root, item.reference)))
    const inventory = await readPlatformInventory(root)
    checkpoint.deepEqual(inventory.components.map(item => [item.componentId, item.version]), clientPlatformIds.map(id => [id, '2.0.0']))
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('installed Runner uses verified component selection and reloads it after component exit', { category: 'business',  timeout: 20_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-selected-runner-'))
  const dataDir = join(root, 'state')
  await mkdir(dataDir)
  const entry = `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(join(process.env.ICODE_DATA_DIR,'selected.log'),process.env.ICODE_COMPONENT_VERSION+'\\n');
setInterval(()=>{const file=join(process.env.ICODE_DATA_DIR,'restart-test');if(existsSync(file)){unlinkSync(file);process.exit(0)}},25);`
  const references = await initialize(dataDir, entry)
  await writeFile(join(dataDir, 'client.env'), `ICODE_INSTALL_ROOT=${root}\n`)
  const runner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-daemon', join(root, 'must-not-run.js')], {
    cwd: join(import.meta.dirname, '../../../../..'), env: { ...process.env, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir }, stdio: 'ignore',
  })
  const exited = once(runner, 'exit')
  let records: import('../../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const operation = flow.operation({ name: 'client.runner.start', componentId: 'cli', terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'event' && record.name === 'client.runner.selected' && record.attributes?.version === '2.0.0')?.operationId,
    checkpoints: { selected: { event: 'client.runner.selected', attributes: { component: 'client-daemon', version: '2.0.0' } } } })
  await operation.checkpoint('selected', async (assert: Assertions) => {
  try {
    await until(async () => (await readFile(join(dataDir, 'selected.log'), 'utf8')) === '1.0.0\n')
    const next = artifact('client-daemon', '2.0.0', entry)
    await stagePlatformComponent(dataDir, next.reference, next.bytes)
    await writePlatformInventory(dataDir, references.map(item => item.componentId === 'client-daemon' ? next.reference : item))
    await writeFile(join(dataDir, 'restart-test'), 'restart only the test-owned component')
    await until(async () => (await readFile(join(dataDir, 'selected.log'), 'utf8')) === '1.0.0\n2.0.0\n')
    assert.equal(await readFile(join(dataDir, 'selected.log'), 'utf8'), '1.0.0\n2.0.0\n')
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
    await exited
    const directory = join(root, 'logs/operations')
    records = (await Promise.all((await readdir(directory)).map(async file => (await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))).flat()
    await rm(root, { recursive: true, force: true })
  }
  })
})


caseTest('platform artifacts enforce the same dependency range declarations as plugins', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-dependencies-'))
  try {
    await initialize(root)
    const source = JSON.parse(artifact('client-ui', '2.0.0').bytes.toString())
    for (const dependencies of [
      [{ componentId: 'client-core', range: 'latest' }],
      [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }],
      [{ componentId: 'client-core', range: '>=2.0.0 <3.0.0-0' }, { componentId: 'client-core', range: '>=2.0.0 <3.0.0-0' }],
    ]) {
      const bytes = Buffer.from(JSON.stringify({ ...source, dependencies }))
      await checkpoint.rejects(stagePlatformComponent(root, { componentId: 'client-ui', version: '2.0.0', sha256: sha256(bytes) }, bytes), /dependency/)
      checkpoint.equal((await activePlatformComponent(root, 'client-ui')).version, '1.0.0')
    }
    const bytes = Buffer.from(JSON.stringify({ ...source, dependencies: [{ componentId: 'client-core', range: ">=2.0.0 <3.0.0-0" }] }))
    const candidate = await stagePlatformComponent(root, { componentId: 'client-ui', version: '2.0.0', sha256: sha256(bytes) }, bytes)
    checkpoint.deepEqual(candidate.dependencies, [{ componentId: 'client-core', range: '>=2.0.0 <3.0.0-0' }], 'valid preparation does not require activating its provider early')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('large platform files retain byte equality and immutable addressing checks', { category: 'unit', reason: 'Verifies the installed artifact integrity contract across multiple read and decoding chunks.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-large-'))
  try {
    const payload = Buffer.alloc(3 * 1024 * 1024 + 5)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: '2.0.0', files: Object.fromEntries(
      clientPlatformFiles['client-core'].map(name => [name, payload.toString('base64')])) }))
    const reference = { componentId: 'client-core' as const, version: '2.0.0', sha256: sha256(bytes) }
    const selected = await stagePlatformComponent(root, reference, bytes)
    checkpoint.deepEqual(await readFile(join(selected.directory, 'core/index.js')), payload)
    checkpoint.equal((await platformComponentByDigest(root, 'client-core', reference.sha256)).version, '2.0.0')
    await stagePlatformComponent(root, reference, bytes)
    await checkpoint.rejects(verifyPlatformComponent(root, { ...reference, version: '3.0.0' }), /identity mismatch/)
    const file = join(selected.directory, 'core/index.js')
    const handle = await open(file, 'r+')
    try { await handle.write(Buffer.from([255]), 0, 1, 1024 * 1024 + 3) } finally { await handle.close() }
    await checkpoint.rejects(verifyPlatformComponent(root, reference), /file mismatch/)
    await writeFile(file, payload)
    await truncate(file, payload.length - 1)
    await checkpoint.rejects(verifyPlatformComponent(root, reference), /file mismatch/)
    await writeFile(file, payload)
    await appendFile(file, Buffer.from([0]))
    await checkpoint.rejects(verifyPlatformComponent(root, reference), /file mismatch/)
    await rm(file)
    const target = join(root, 'same-bytes-outside-component')
    await writeFile(target, payload)
    await symlink(target, file)
    await checkpoint.rejects(verifyPlatformComponent(root, reference), /file mismatch/)
    await checkpoint.rejects(readFile(join(selected.directory, 'artifact.json')), { code: 'ENOENT' })
    const envelopeBytes = await readFile(join(selected.directory, ARTIFACT_ENVELOPE_FILE))
    await writeFile(join(selected.directory, ARTIFACT_ENVELOPE_FILE), Buffer.concat([envelopeBytes, Buffer.from(' ')]))
    await checkpoint.rejects(platformComponentByDigest(root, 'client-core', reference.sha256), /checksum mismatch/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('platform artifact decoding rejects malformed encoding and redirected ownership', { category: 'unit', reason: 'Guards canonical Base64, component namespaces and path validation while reducing verification allocations.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-encoding-'))
  try {
    const source = JSON.parse(artifact('client-ui', '2.0.0').bytes.toString())
    for (const encoded of ['', 'Zg', 'Zh==', 'Zm9=', 'AAA\n', 'Zg==\n', 'Zg==Zg==', 'AAAA'.repeat(16_383) + 'Zg==' + 'AAAA', 'AAAA'.repeat(16_384) + '!AAA']) {
      const bytes = Buffer.from(JSON.stringify({ ...source, files: { ...source.files, 'ui/app.js': encoded } }))
      await checkpoint.rejects(stagePlatformComponent(root, { componentId: 'client-ui', version: '2.0.0', sha256: sha256(bytes) }, bytes), /encoding/)
    }
    for (const files of [{ ...source.files, '../escape': 'Zg==' }, { 'core/index.js': 'Zg==' }]) {
      const bytes = Buffer.from(JSON.stringify({ ...source, files }))
      await checkpoint.rejects(stagePlatformComponent(root, { componentId: 'client-ui', version: '2.0.0', sha256: sha256(bytes) }, bytes), /ownership/)
    }
    const value = artifact('client-ui', '2.0.0')
    await checkpoint.rejects(stagePlatformComponent(root, { ...value.reference, sha256: '0'.repeat(64) }, value.bytes), /checksum/)
    const selected = await stagePlatformComponent(root, value.reference, value.bytes)
    const redirected = selected.directory + '-redirected'
    await rm(selected.directory, { recursive: true })
    await mkdir(redirected)
    await symlink(redirected, selected.directory, 'dir')
    await checkpoint.rejects(verifyPlatformComponent(root, value.reference), /redirected/)
    await checkpoint.rejects(platformComponentByDigest(root, 'client-ui', value.reference.sha256), /redirected/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('stored platform verification accepts escaped encodings and rejects malformed signed JSON', { category: 'unit', reason: 'Exercises stored-file parsing independently of the in-memory staging parser.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-stored-encoding-'))
  try {
    const source = artifact('client-ui', '2.0.0')
    const documents = [
      { document: source.bytes.toString().replaceAll('/', '\\u002f'), error: undefined },
      { document: source.bytes.toString().replace(/"files":\{/, '"files":true,"files":{'), error: undefined },
      ...['', 'Zh==', 'Zm9=', 'Zg==AAAA', 'A'.repeat(65534) + 'B=', 'AAAA'.repeat(16384) + '\\u0021AAA'].map(encoded => ({ document: JSON.stringify({ componentId: 'client-ui', version: '2.0.0', files: { 'ui/app.js': encoded, 'ui/style.css': 'Zg==' } }), error: /encoding/ })),
      { document: source.bytes.toString().slice(0, -1) + ',}', error: /JSON|Unexpected|Expected/ },
    ]
    for (const { document, error } of documents) {
      const bytes = Buffer.from(document)
      const reference = { ...source.reference, sha256: sha256(bytes) }
      const directory = join(root, 'platform-artifacts', 'client-ui', reference.sha256)
      await mkdir(join(directory, 'ui'), { recursive: true })
      await writeFile(join(directory, 'artifact.json'), bytes)
      for (const [name, encoded] of Object.entries(JSON.parse(source.bytes.toString()).files)) await writeFile(join(directory, name), Buffer.from(encoded as string, 'base64'))
      if (error) await checkpoint.rejects(verifyPlatformComponent(root, reference), error)
      else checkpoint.equal((await verifyPlatformComponent(root, reference)).version, '2.0.0')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('streamed verification rejects an artifact changed after its checksum pass', { category: 'unit', reason: 'Guards bounded passes against same-size rewrites within a single filesystem timestamp tick for legacy raw artifacts.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-artifact-race-'))
  try {
    const source = artifact('client-ui', '2.0.0', 'safe')
    const directory = join(root, 'platform-artifacts', 'client-ui', source.reference.sha256)
    await mkdir(join(directory, 'ui'), { recursive: true })
    await writeFile(join(directory, 'artifact.json'), source.bytes)
    for (const name of clientPlatformFiles['client-ui']) await writeFile(join(directory, name), 'safe')
    const changed = artifact('client-ui', '2.0.0', 'evil')
    checkpoint.equal(source.bytes.length, changed.bytes.length)
    const handle = await open(join(directory, 'artifact.json'), 'r')
    const prototype = Object.getPrototypeOf(handle)
    await handle.close()
    const original = prototype.read
    let mutated = false
    const originalStat = prototype.stat
    let firstStat: import('node:fs').BigIntStats | undefined
    t.mock.method(prototype, 'stat', async function(this: unknown, ...args: unknown[]) {
      const stats = await Reflect.apply(originalStat, this, args) as import('node:fs').BigIntStats
      firstStat ??= stats
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mtimeNs: firstStat!.mtimeNs, ctimeNs: firstStat!.ctimeNs })
    })
    t.mock.method(prototype, 'read', async function(this: unknown, ...args: unknown[]) {
      const result = await Reflect.apply(original, this, args)
      if (!mutated && args[2] === 1 && args[3] === source.bytes.length) {
        mutated = true
        await writeFile(join(directory, 'artifact.json'), changed.bytes)
        for (const name of clientPlatformFiles['client-ui']) await writeFile(join(directory, name), 'evil')
      }
      return result
    })
    await checkpoint.rejects(verifyPlatformComponent(root, source.reference), /checksum mismatch/)
    checkpoint.equal(mutated, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('stored verification preserves complete 64-bit filesystem identities', { category: 'unit', reason: 'Valid file identities above the Number precision limit must match without rounding away their low bits.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-artifact-file-id-'))
  let restoreLstat: (() => void) | undefined
  let restoreStat: (() => void) | undefined
  try {
    const source = artifact('client-ui', '2.0.0')
    const staged = await stagePlatformComponent(root, source.reference, source.bytes)
    const handle = await open(join(staged.directory, ARTIFACT_ENVELOPE_FILE), 'r')
    const prototype = Object.getPrototypeOf(handle)
    await handle.close()
    const largeInode = (1n << 55n) + 1n
    const identity = (stats: { ino: number | bigint }) => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
      ino: typeof stats.ino === 'bigint' ? largeInode : Number(largeInode),
    })
    const originalLstat = fsPromises.lstat
    const originalStat = prototype.stat
    const mockedLstat = t.mock.method(fsPromises, 'lstat', async function(this: unknown, ...args: unknown[]) {
      return identity(await Reflect.apply(originalLstat, this, args))
    })
    restoreLstat = () => mockedLstat.mock.restore()
    const mockedStat = t.mock.method(prototype, 'stat', async function(this: unknown, ...args: unknown[]) {
      return identity(await Reflect.apply(originalStat, this, args))
    })
    restoreStat = () => mockedStat.mock.restore()
    syncBuiltinESMExports()
    checkpoint.equal((await verifyPlatformComponent(root, source.reference)).sha256, source.reference.sha256)
  } finally {
    restoreLstat?.()
    restoreStat?.()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('platform inventories allow versioned file additions and removals without changing the reader', { category: 'unit', reason: 'Regression for installer file evolution across digest-addressed versions, selection and cold reads.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-evolution-'))
  try {
    await initialize(root)
    const original = await activePlatformComponent(root, 'client-installer')
    for (const [version, names] of [
      ['2.0.0', ['deploy/bootstrap-client.js', 'deploy/future/worker.js']],
      ['3.0.0', ['deploy/bootstrap-client.js', 'deploy/client-update.js', 'deploy/future/next.js']],
    ] as const) {
      const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version,
        files: Object.fromEntries(names.map(name => [name, Buffer.from(version + name).toString('base64')])) }))
      const reference = { componentId: 'client-installer' as const, version, sha256: sha256(bytes) }
      await stagePlatformComponent(root, reference, bytes)
      await selectPlatformComponent(root, reference)
      const active = await activePlatformComponent(root, 'client-installer')
      checkpoint.equal(active.version, version)
      for (const name of names) checkpoint.equal(await readFile(join(active.directory, name), 'utf8'), version + name)
      await checkpoint.rejects(readFile(join(active.directory, 'deploy/component-runner.js')), { code: 'ENOENT' })
      await verifyPlatformComponent(root, original)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('evolving platform inventories reject unsafe paths in both staging and stored reads', { category: 'unit', reason: 'Retains cross-component, traversal, Windows alias and reserved-state boundaries independently of the packing inventory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-paths-'))
  try {
    const badNames = ['../escape', '/deploy/escape', 'deploy/../escape', 'deploy/./escape', 'deploy//escape',
      'deploy/evil\\escape', 'deploy/file:stream', 'deploy/NUL.js', 'deploy/trailing.', 'deploy/trailing ',
      'deploy/zero\0.js', 'core/index.js', 'state/client.env', 'artifact.json']
    const inventories = badNames.map(name => ({ [name]: 'Zg==' }))
    inventories.push({ 'deploy/A.js': 'Zg==', 'deploy/a.js': 'Zg==' }, { 'deploy/a': 'Zg==', 'deploy/a/b': 'Zg==' }, {})
    for (const files of inventories) {
      const bytes = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '2.0.0', files }))
      const reference = { componentId: 'client-installer' as const, version: '2.0.0', sha256: sha256(bytes) }
      await checkpoint.rejects(stagePlatformComponent(root, reference, bytes), /ownership/)
      const directory = join(root, 'platform-artifacts', reference.componentId, reference.sha256)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), bytes)
      await checkpoint.rejects(verifyPlatformComponent(root, reference), /ownership/)
    }
    for (const [componentId, name] of [['client-ui', 'ui/server.js'], ['client-web-gateway', 'ui/app.js']] as const) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '2.0.0', files: { [name]: 'Zg==' } }))
      await checkpoint.rejects(stagePlatformComponent(root, { componentId, version: '2.0.0', sha256: sha256(bytes) }, bytes), /ownership/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('cached platform capability and component readers verify each digest once, refresh on inventory switch, and never cache failures', { category: 'unit', reason: 'Guards runtime hot-path digest caching, in-flight deduplication, bounded retention, and invalidation without weakening explicit errors.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-cache-'))
  let restoreOpen: (() => void) | undefined
  try {
    const refs = await initialize(root)
    const openedArtifacts: string[] = []
    const originalOpen = fsPromises.open
    const mockedOpen = t.mock.method(fsPromises, 'open', async function(this: unknown, path: unknown, ...args: unknown[]) {
      if (typeof path === 'string' && path.endsWith(ARTIFACT_ENVELOPE_FILE)) openedArtifacts.push(path)
      return Reflect.apply(originalOpen, this, [path, ...args])
    })
    restoreOpen = () => mockedOpen.mock.restore()
    syncBuiltinESMExports()

    const readCapabilities = createPlatformUiHostCapabilitiesReader(root)
    const [first, second] = await Promise.all([readCapabilities('8'), readCapabilities('8')])
    checkpoint.deepEqual(first, second)
    checkpoint.equal(openedArtifacts.length, 3, 'concurrent calls verify each required host artifact once')

    const third = await readCapabilities('8')
    checkpoint.deepEqual(third, first)
    checkpoint.equal(openedArtifacts.length, 3, 'repeated calls reuse digest-verified capabilities without re-reading artifacts')

    const nextUi = artifact('client-ui', '2.0.0')
    await stagePlatformComponent(root, nextUi.reference, nextUi.bytes)
    await writePlatformInventory(root, refs.map(item => item.componentId === 'client-ui' ? nextUi.reference : item))
    openedArtifacts.length = 0
    const upgraded = await readCapabilities('8')
    checkpoint.equal(upgraded.find(item => item.componentId === 'client-ui')!.version, '2.0.0')
    checkpoint.equal(openedArtifacts.length, 1, 'inventory switch verifies only the changed component digest')

    const uiAppPath = join(root, 'platform-artifacts', 'client-ui', nextUi.reference.sha256, 'ui/app.js')
    const originalUiApp = await readFile(uiAppPath)
    await writeFile(uiAppPath, 'tampered')
    openedArtifacts.length = 0
    await checkpoint.rejects(readCapabilities('8', { fresh: true }), /platform component file mismatch/)
    checkpoint.ok(openedArtifacts.some(path => path.includes(nextUi.reference.sha256)), 'fresh capability read re-verifies the tampered artifact on disk')
    await checkpoint.rejects(readCapabilities('8'), /platform component file mismatch/)
    await writeFile(uiAppPath, originalUiApp)
    openedArtifacts.length = 0
    const restored = await readCapabilities('8', { fresh: true })
    checkpoint.equal(restored.find(item => item.componentId === 'client-ui')!.version, '2.0.0')
    checkpoint.equal(openedArtifacts.length, 3, 'fresh capability read re-verifies all required hosts on disk')
    await readCapabilities('8')
    checkpoint.equal(openedArtifacts.length, 3, 'successful fresh read repopulates the hot-path cache')

    const cache = createPlatformComponentCache(root, 2)
    openedArtifacts.length = 0
    const activeUi = await cache.active('client-ui')
    checkpoint.equal(activeUi.version, '2.0.0')
    checkpoint.equal(openedArtifacts.length, 1)
    const byDigest = await cache.byDigest('client-ui', nextUi.reference.sha256)
    checkpoint.equal(byDigest.directory, activeUi.directory)
    checkpoint.equal(openedArtifacts.length, 1, 'byDigest reuses the verified digest populated by active()')

    cache.evict('client-ui', nextUi.reference.sha256)
    await cache.byDigest('client-ui', nextUi.reference.sha256)
    checkpoint.equal(openedArtifacts.length, 2, 'eviction forces a fresh verification')

    const ui3 = artifact('client-ui', '3.0.0')
    const ui4 = artifact('client-ui', '4.0.0')
    await stagePlatformComponent(root, ui3.reference, ui3.bytes)
    await stagePlatformComponent(root, ui4.reference, ui4.bytes)
    openedArtifacts.length = 0
    await cache.byDigest('client-ui', ui3.reference.sha256)
    await cache.byDigest('client-ui', ui4.reference.sha256)
    checkpoint.equal(openedArtifacts.length, 2)
    await cache.byDigest('client-ui', nextUi.reference.sha256)
    checkpoint.equal(openedArtifacts.length, 3, 'oldest digest is evicted once bounded capacity is exceeded')

    await writeFile(join(activeUi.directory, ARTIFACT_ENVELOPE_FILE), '{corrupted-json')
    cache.evict('client-ui', nextUi.reference.sha256)
    await checkpoint.rejects(cache.byDigest('client-ui', nextUi.reference.sha256), /checksum mismatch/)
    await checkpoint.rejects(cache.byDigest('client-ui', nextUi.reference.sha256), /checksum mismatch/)
  } finally {
    restoreOpen?.()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('platform envelope omits foreign-platform installer runners, rejects coordinated file+envelope or sidecar tampering, and preserves legacy artifact.json verification', {
  category: 'unit',
  reason: 'Verifies P1 deterministic envelope reconstruction, unpack-time cross-platform Go binary filtering, compressed omitted sidecar integrity, coordinated tamper rejection, and legacy upgrade compatibility.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-envelope-'))
  try {
    const installer = artifact('client-installer', '2.0.0')
    const staged = await stagePlatformComponent(root, installer.reference, installer.bytes)
    await checkpoint.rejects(readFile(join(staged.directory, 'artifact.json')), { code: 'ENOENT' })
    const envelopePath = join(staged.directory, ARTIFACT_ENVELOPE_FILE)
    const omittedPath = join(staged.directory, ARTIFACT_OMITTED_FILE)
    const originalEnvelope = await readFile(envelopePath)
    const originalOmitted = await readFile(omittedPath)
    checkpoint.ok(originalEnvelope.length < 10_000, 'envelope metadata stays compact without duplicating payloads')

    for (const name of clientPlatformFiles['client-installer']) {
      if (isCurrentPlatformInstallerFile(name)) {
        checkpoint.equal(await readFile(join(staged.directory, name), 'utf8'), `client-installer@2.0.0:${name}`)
      } else {
        await checkpoint.rejects(readFile(join(staged.directory, name)), { code: 'ENOENT' }, `foreign runner ${name} must not be unpacked on ${process.platform}-${process.arch}`)
      }
    }

    await writeFile(omittedPath, Buffer.concat([originalOmitted.subarray(0, -1), Buffer.from([originalOmitted.at(-1)! ^ 0xff])]))
    await checkpoint.rejects(verifyPlatformComponent(root, installer.reference), /checksum mismatch/)
    await rm(omittedPath)
    await checkpoint.rejects(verifyPlatformComponent(root, installer.reference), /checksum mismatch/)
    await writeFile(omittedPath, originalOmitted)
    await verifyPlatformComponent(root, installer.reference)

    const targetFile = 'deploy/client-update.js'
    const originalFile = await readFile(join(staged.directory, targetFile))
    const tamperedContent = Buffer.from('tampered-installer-payload')
    const envelopeJson = JSON.parse(originalEnvelope.toString('utf8')) as {
      parts: Array<{ kind: string; name?: string; size?: number; sha256?: string }>
    }
    const part = envelopeJson.parts.find(item => item.kind === 'file' && item.name === targetFile)!
    part.size = tamperedContent.length
    part.sha256 = sha256(tamperedContent)
    await writeFile(join(staged.directory, targetFile), tamperedContent)
    await writeFile(envelopePath, JSON.stringify(envelopeJson))
    await checkpoint.rejects(verifyPlatformComponent(root, installer.reference), /checksum mismatch/)
    await writeFile(join(staged.directory, targetFile), originalFile)
    await writeFile(envelopePath, originalEnvelope)
    await verifyPlatformComponent(root, installer.reference)

    const legacyUi = artifact('client-ui', '1.9.0')
    const legacyDir = join(root, 'platform-artifacts', 'client-ui', legacyUi.reference.sha256)
    await mkdir(join(legacyDir, 'ui'), { recursive: true })
    await writeFile(join(legacyDir, 'artifact.json'), legacyUi.bytes)
    for (const name of clientPlatformFiles['client-ui']) {
      await writeFile(join(legacyDir, name), `client-ui@1.9.0:${name}`)
    }
    const verifiedLegacy = await verifyPlatformComponent(root, legacyUi.reference)
    checkpoint.equal(verifiedLegacy.version, '1.9.0')
    checkpoint.equal(verifiedLegacy.size, legacyUi.bytes.length)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('legacyClientInstaller staging preserves raw artifact.json and all installer files for pre-envelope bootstrap dispatchers', {
  category: 'unit',
  reason: 'Regression guard for incremental upgrades on existing installations whose immutable <root>/app/dist/deploy/platform-command.js predates artifact.envelope.json and cross-platform runner omission.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-legacy-installer-'))
  try {
    const installer = artifact('client-installer', '2.1.0')
    const envelopeStaged = await stagePlatformComponent(root, installer.reference, installer.bytes)
    await checkpoint.rejects(readFile(join(envelopeStaged.directory, 'artifact.json')), { code: 'ENOENT' })

    const legacyStaged = await stagePlatformComponent(root, installer.reference, installer.bytes, { legacyClientInstaller: true })
    checkpoint.deepEqual(await readFile(join(legacyStaged.directory, 'artifact.json')), installer.bytes)
    await checkpoint.rejects(readFile(join(legacyStaged.directory, ARTIFACT_ENVELOPE_FILE)), { code: 'ENOENT' })
    for (const name of clientPlatformFiles['client-installer']) {
      checkpoint.equal(await readFile(join(legacyStaged.directory, name), 'utf8'), `client-installer@2.1.0:${name}`)
    }
    const verified = await verifyPlatformComponent(root, installer.reference)
    checkpoint.equal(verified.version, '2.1.0')
    checkpoint.equal(verified.size, installer.bytes.length)

    const ui = artifact('client-ui', '2.1.0')
    const uiStaged = await stagePlatformComponent(root, ui.reference, ui.bytes, { legacyClientInstaller: true })
    await checkpoint.rejects(readFile(join(uiStaged.directory, 'artifact.json')), { code: 'ENOENT' })
    checkpoint.ok((await readFile(join(uiStaged.directory, ARTIFACT_ENVELOPE_FILE))).length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('stagePlatformComponent and BundleArchive survive concurrent preparation and verify existing immutable directories', {
  category: 'unit',
  reason: 'Verifies concurrent staging of identical platform components and native plugin bundles succeeds cleanly while rejecting corrupted existing directories and propagating non-transient errors.',
}, async () => {
  const { BundleArchive } = await import('../../../../client/plugins/src/bundle-archive.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-concurrent-staging-')))
  try {
    const installer = artifact('client-installer', '2.2.0')
    const [a, b] = await Promise.all([
      stagePlatformComponent(root, installer.reference, installer.bytes),
      stagePlatformComponent(root, installer.reference, installer.bytes),
    ])
    checkpoint.equal(a.directory, b.directory)
    checkpoint.equal(a.sha256, installer.reference.sha256)
    checkpoint.equal(b.sha256, installer.reference.sha256)

    await writeFile(join(a.directory, 'deploy/client-update.js'), 'corrupted-bytes')
    await checkpoint.rejects(
      stagePlatformComponent(root, installer.reference, installer.bytes),
      /mismatch/,
    )

    const nativeRoot = join(root, 'native-artifacts')
    await mkdir(nativeRoot, { recursive: true })
    const archive = new BundleArchive(nativeRoot)
    const manifest = {
      id: 'concurrent-plugin',
      version: '1.0.0',
      hostApi: '4',
      sourceKind: 'teams' as const,
      business: 'index.js',
      contract: 'contract.js',
      contributions: [],
    }
    const rawFiles = new Map<string, Buffer>([
      ['index.js', Buffer.from('export default function() { return "ok" }')],
      ['contract.js', Buffer.from('export const contract = {}')],
    ])
    const [dirA, dirB] = await Promise.all([
      archive.archiveFiles(manifest, rawFiles),
      archive.archiveFiles(manifest, rawFiles),
    ])
    checkpoint.equal(dirA, dirB)

    await writeFile(join(dirA, 'index.js'), 'tampered-plugin')
    await checkpoint.rejects(
      archive.archiveFiles(manifest, rawFiles),
      /archived bundle file is corrupt/,
    )

    const partialPlatform = artifact('client-installer', '2.3.0')
    const partialPlatformDir = join(root, 'platform-artifacts', 'client-installer', partialPlatform.reference.sha256)
    await mkdir(join(partialPlatformDir, 'deploy'), { recursive: true })
    await writeFile(join(partialPlatformDir, 'deploy/client-update.js'), 'truncated-partial')
    const healedPlatform = await stagePlatformComponent(root, partialPlatform.reference, partialPlatform.bytes)
    checkpoint.equal(healedPlatform.sha256, partialPlatform.reference.sha256)
    checkpoint.equal(await readFile(join(partialPlatformDir, 'deploy/client-update.js'), 'utf8'), 'client-installer@2.3.0:deploy/client-update.js')

    const partialManifest = { ...manifest, id: 'partial-plugin', version: '2.0.0' }
    const partialFiles = new Map<string, Buffer>([
      ['index.js', Buffer.from('export default function() { return "healed" }')],
      ['contract.js', Buffer.from('export const contract = { healed: true }')],
    ])
    const expectedPartialDir = join(nativeRoot, sha256(Buffer.from(JSON.stringify({
      manifest: partialManifest,
      files: {
        'contract.js': partialFiles.get('contract.js')!.toString('base64'),
        'index.js': partialFiles.get('index.js')!.toString('base64'),
      },
    }))))
    await mkdir(expectedPartialDir, { recursive: true })
    await writeFile(join(expectedPartialDir, 'index.js'), 'truncated')
    const healedPluginDir = await archive.archiveFiles(partialManifest, partialFiles)
    checkpoint.equal(healedPluginDir, expectedPartialDir)
    checkpoint.equal(await readFile(join(healedPluginDir, 'index.js'), 'utf8'), 'export default function() { return "healed" }')
    checkpoint.deepEqual(JSON.parse(await readFile(join(healedPluginDir, 'manifest.json'), 'utf8')), partialManifest)

    const sourcePayload = Buffer.from(JSON.stringify({
      manifest: partialManifest,
      files: {
        'index.js': 'export default function() { return "healed" }',
        'contract.js': 'export const contract = { healed: true }',
      },
    }))
    const sourceDigest = sha256(sourcePayload)
    await Promise.all([
      archive.retainSourceArtifact(sourcePayload, sourceDigest, new Set(['index.js', 'contract.js'])),
      archive.retainSourceArtifact(sourcePayload, sourceDigest, new Set(['index.js', 'contract.js'])),
    ])
    checkpoint.ok((await readFile(archive.sourceArtifact(sourceDigest))).length > 0)

    const outsideDir = join(root, 'outside-symlink-target')
    await mkdir(outsideDir, { recursive: true })
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'

    const symlinkPlatform = artifact('client-ui', '2.4.0')
    const symlinkPlatformDir = join(root, 'platform-artifacts', 'client-ui', symlinkPlatform.reference.sha256)
    await mkdir(join(root, 'platform-artifacts', 'client-ui'), { recursive: true })
    await symlink(outsideDir, symlinkPlatformDir, linkType)
    await checkpoint.rejects(
      stagePlatformComponent(root, symlinkPlatform.reference, symlinkPlatform.bytes),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), [], 'platform staging must never write through a symlinked target')

    const symlinkManifest = { ...manifest, id: 'symlink-plugin', version: '3.0.0' }
    const symlinkFiles = new Map<string, Buffer>([
      ['index.js', Buffer.from('export default function() { return "blocked" }')],
      ['contract.js', Buffer.from('export const contract = {}')],
    ])
    const symlinkBundleDir = join(nativeRoot, sha256(Buffer.from(JSON.stringify({
      manifest: symlinkManifest,
      files: {
        'contract.js': symlinkFiles.get('contract.js')!.toString('base64'),
        'index.js': symlinkFiles.get('index.js')!.toString('base64'),
      },
    }))))
    await symlink(outsideDir, symlinkBundleDir, linkType)
    await checkpoint.rejects(
      archive.archiveFiles(symlinkManifest, symlinkFiles),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), [], 'bundle archive must never write through a symlinked target')

    const { BuiltinSkillStore } = await import('../../../../client/installation/src/builtin-skill-store.js')
    const skillMdBytes = Buffer.from('---\nname: symlink-guard\ndescription: Symlink guard test\n---\n# Symlink guard skill\n')
    const skillArtifact = {
      schemaVersion: 1 as const,
      componentId: 'skill-symlink-guard',
      version: '1.0.0',
      type: 'skill' as const,
      hostApi: 'skill-v1' as const,
      name: 'symlink-guard',
      dependencies: [],
      files: [{ path: 'SKILL.md', sha256: sha256(skillMdBytes), executable: false, content: skillMdBytes.toString('base64') }],
    }
    const skillBytes = Buffer.from(JSON.stringify(skillArtifact))
    const skillSha = sha256(skillBytes)
    const skillStore = new BuiltinSkillStore(root)
    const symlinkSkillDir = join(root, 'builtin-skills', skillSha)
    await mkdir(join(root, 'builtin-skills'), { recursive: true })
    await symlink(outsideDir, symlinkSkillDir, linkType)
    await checkpoint.rejects(
      skillStore.prepare({
        componentId: skillArtifact.componentId,
        version: skillArtifact.version,
        type: 'skill',
        hostApi: 'skill-v1',
        publisher: 'icode-teams-official',
        dependencies: skillArtifact.dependencies,
        sha256: skillSha,
        size: skillBytes.length,
        artifact: 'http://127.0.0.1:1/skill',
      }, skillBytes),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), [], 'builtin skill store must never write through a symlinked target')

    const { pinInstaller, verifyPinnedInstaller } = await import('../../../../client/installation/src/installer-executor.js')
    const { executorDirectory } = await import('../../../../client/installation/src/installer-material.js')
    const pinRoot = join(root, 'pin-recovery-root')
    const pinState = join(pinRoot, 'state')
    await mkdir(pinState, { recursive: true })
    const pinRefs = await initialize(pinState)
    const activeInstallerRef = pinRefs.find(item => item.componentId === 'client-installer')!
    const nodeSha256 = sha256(await readFile(process.execPath))
    const expectedExecutor = { sha256: activeInstallerRef.sha256, nodeSha256 }
    const execDir = executorDirectory(pinRoot, expectedExecutor)
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'

    await mkdir(join(execDir, 'deploy'), { recursive: true })
    await writeFile(join(execDir, 'deploy/client-update.js'), 'truncated-update-js')
    await writeFile(join(execDir, nodeName), 'truncated-node-binary')
    const pinned = await pinInstaller(pinRoot)
    checkpoint.equal(pinned.directory, execDir)
    checkpoint.equal(await readFile(join(execDir, 'deploy/client-update.js'), 'utf8'), 'client-installer@1.0.0:deploy/client-update.js')
    checkpoint.equal(sha256(await readFile(join(execDir, nodeName))), nodeSha256)
    await verifyPinnedInstaller(pinRoot, expectedExecutor)

    const symlinkPinRoot = join(root, 'pin-symlink-root')
    const symlinkPinState = join(symlinkPinRoot, 'state')
    await mkdir(symlinkPinState, { recursive: true })
    await initialize(symlinkPinState)
    const symlinkExecDir = executorDirectory(symlinkPinRoot, expectedExecutor)
    await mkdir(join(symlinkPinRoot, 'installation', 'executors'), { recursive: true })
    await symlink(outsideDir, symlinkExecDir, linkType)
    await checkpoint.rejects(pinInstaller(symlinkPinRoot), /must be a real directory/)
    checkpoint.deepEqual(await readdir(outsideDir), [], 'pinInstaller must never write through a symlinked target')

    const nestedArtifact = artifact('client-installer', '11.0.0')
    const nestedDest = join(root, 'platform-artifacts', 'client-installer', nestedArtifact.reference.sha256)
    await mkdir(nestedDest, { recursive: true })
    await symlink(outsideDir, join(nestedDest, 'deploy'), linkType)
    await checkpoint.rejects(
      stagePlatformComponent(root, nestedArtifact.reference, nestedArtifact.bytes),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), [], 'nested subdirectory symlink must not receive staged files')

    const parentSymlinkDataDir = join(root, 'parent-symlink-data')
    await mkdir(join(parentSymlinkDataDir, 'platform-artifacts'), { recursive: true })
    await symlink(outsideDir, join(parentSymlinkDataDir, 'platform-artifacts', 'client-installer'), linkType)
    await checkpoint.rejects(
      stagePlatformComponent(parentSymlinkDataDir, nestedArtifact.reference, nestedArtifact.bytes),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), [], 'ancestor symlink must block writes before creating destination')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
