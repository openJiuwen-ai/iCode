// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../applications/deployment/service/src/installation-services.js'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { holdTimeout } from '../../../../../engineering/testing/async.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import { telemetryReceiver } from '../../../../../engineering/testing/telemetry-receiver.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { observedTestContext, observedOperation, bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { ServerBundleHost } from '../../../../../framework/service/business-host/src/host/host.js'
import { sha256, signRelease } from '../../../../../engineering/release/src/releases.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import type { ServiceDeploymentRequest } from '../../../../applications/deployment/contracts/service-deployment.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { ServerInstallationInventory } from '../../../../applications/deployment/service/src/server-inventory.js'
import { installToolBlob, toolBlobFile } from '../../../../applications/deployment/src/service-tools.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const revisionNames = ['business.mjs', 'contract.json', '.host/release.json', '.host/artifact.json']
const intent = (id: string, release: ReleaseManifest, action: ComponentOperationIntent['action'] = 'upgrade'): ComponentOperationIntent => ({ id, action, componentId: release.componentId, version: release.version, sha256: release.sha256 })
async function waitForFile(file: string) {
  for (let index = 0; index < 200; index++) {
    try { await readFile(file); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${file}`)
}
const lines = async (file: string): Promise<string[]> => readFile(file, 'utf8').then(value => value.trim().split('\n').filter(Boolean), error => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
  throw error
})
function artifact(componentId: string, version: string, call = 'async () => version', initialize = '', methods = '') {
  const bytes = Buffer.from(JSON.stringify({ componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files: {
    'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => { ${initialize}; return ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: ${call}${methods} }); };`,
    'contract.json': '{}',
  } }))
  const digest = sha256(bytes)
  const release: ReleaseManifest = { componentId, version, type: 'feature', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, version, digest), publisher: 'test', hostApi: 'server-v1' }
  return { release, bytes }
}

flowTest('Service restart validates and reuses the complete immutable revision without rewriting installed files', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-readonly-'))
  const { context, records } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const value = artifact('readonly-service', '1.0.0')
  const directory = join(root, 'server-components', value.release.componentId, value.release.version)
  try {
    await observedOperation(flow, () => records, { name: 'service.plugin.apply', componentId: value.release.componentId, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
    })
    await host.close()
    for (const name of revisionNames) await chmod(join(directory, name), 0o400)
    const before = await Promise.all(revisionNames.map(async name => {
      const file = join(directory, name), info = await stat(file, { bigint: true })
      return { name, ino: info.ino, mtime: info.mtimeNs, bytes: await readFile(file) }
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => records, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.components()[0]!.health, 'healthy')
      for (const item of before) {
        const file = join(directory, item.name), info = await stat(file, { bigint: true })
        assert.equal(info.ino, item.ino)
        assert.equal(info.mtimeNs, item.mtime, 'startup must not rewrite an already verified archive or module')
        assert.deepEqual(await readFile(file), item.bytes)
      }
    })
    await observedOperation(flow, () => records, { name: 'service.plugin.call', componentId: value.release.componentId, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal(await host.call(value.release.componentId, {}), '1.0.0')
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service restore rejects damaged archived metadata artifacts and module files without repairing or activating them', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-damaged-'))
  const { context, records } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const value = artifact('damaged-service', '1.0.0')
  const directory = join(root, 'server-components', value.release.componentId, value.release.version)
  try {
    await observedOperation(flow, () => records, { name: 'service.plugin.apply', componentId: value.release.componentId, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
    })
    await host.close()
    const originals = await Promise.all(revisionNames.map(async name => ({ name, bytes: await readFile(join(directory, name)) })))
    const damage = [
      { name: 'business.mjs', bytes: 'tampered module', error: /stored server module differs/ },
      { name: 'contract.json', bytes: undefined, error: /ENOENT/ },
      { name: '.host/artifact.json', bytes: '{}', error: /server artifact sha256 mismatch/ },
      { name: '.host/release.json', bytes: '', error: /Unexpected end/ },
    ]
    for (const item of damage) {
      for (const original of originals) await writeFile(join(directory, original.name), original.bytes)
      const file = join(directory, item.name)
      if (item.bytes === undefined) await rm(file)
      else await writeFile(file, item.bytes)
      host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
      await observedOperation(flow, () => records, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(host.restore(), item.error)
        assert.equal(host.components().length, 0)
        if (item.bytes === undefined) await assert.rejects(readFile(file), { code: 'ENOENT' })
        else assert.equal(await readFile(file, 'utf8'), item.bytes, 'a damaged archive must not be silently reconstructed')
      })
      await host.close()
    }
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Server retained artifacts reject real symlink and FIFO inodes before reading their contents', { category: 'harness', reason: 'Exercises real Unix filesystem entries and the production retained archive reader; the FIFO read runs in a bounded child process so accepting a pipe cannot hang the suite.', skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-inodes-'))
  const inventory = new ServerInstallationInventory(root), value = artifact('archive-inode-service', '1.0.0')
  const directory = join(root, 'server-components', value.release.componentId, value.release.version), file = join(directory, '.host/artifact.json')
  try {
    await inventory.prepareFiles(directory, value.release, JSON.parse(value.bytes.toString('utf8')).files, value.bytes)
    const target = join(root, 'unrelated-artifact.json')
    await writeFile(target, value.bytes); await rm(file); await symlink(target, file)
    await checkpoint.rejects(inventory.retainedArtifact(value.release, value.bytes), /stored server revision must contain regular files/)
    checkpoint.deepEqual(await readFile(target), value.bytes)
    await rm(file); await promisify(execFile)('mkfifo', [file])
    const script = `import { ServerInstallationInventory } from ${JSON.stringify(new URL('../../../../applications/deployment/service/src/server-inventory.ts', import.meta.url).href)}; const input=JSON.parse(process.argv[1]); try { await new ServerInstallationInventory(input.root).retainedArtifact(input.release,Buffer.from(input.bytes,'base64')); throw Error('unexpected-success'); } catch(error) { if(error.message!=='stored server revision must contain regular files') throw error; process.stdout.write('FIFO rejected before read'); }`
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify({ root, release: value.release, bytes: value.bytes.toString('base64') })], { env: { ...process.env, TSX_DISABLE_CACHE: '1' }, timeout: 5_000 })
    checkpoint.equal(result.stdout, 'FIFO rejected before read')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service archive binds an embedded build to its reused npm release.json proof in both directions', {
  category: 'harness', reason: 'A new bootstrap release does not yet have its registry proof. Reuse and rollback must retain the original immutable files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-proof-'))
  const inventory = new ServerInstallationInventory(root)
  try {
    for (const rollback of [false, true]) {
      const { release, bytes } = artifact(rollback ? 'rollback-service' : 'upgrade-service', '1.0.0')
      const snapshot = releaseSnapshotBytes(release)
      const ref = {
        registry: 'https://registry.example/teams/', tarball: 'https://registry.example/teams/plugin.tgz',
        name: '@icode-teams/component-' + release.componentId, version: release.version, releaseFormat: 2 as const,
        integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), description: { sha256: sha256(snapshot), size: snapshot.length },
      }
      const published = { ...release, npmArtifact: ref }
      const [stored, selected] = rollback ? [published, release] : [release, published]
      const directory = join(root, 'server-components', release.componentId, release.version)
      const files = JSON.parse(bytes.toString('utf8')).files
      await inventory.prepareFiles(directory, stored, files, bytes)
      const file = join(directory, '.host/release.json')
      const before = await readFile(file)
      await inventory.prepareFiles(directory, selected, files, bytes)
      checkpoint.deepEqual(await inventory.retainedArtifact(selected, bytes), bytes)
      for (const invalid of [
        { ...selected, publisher: 'changed' }, { ...selected, artifact: 'renamed.json' },
        { ...selected, dependencies: [] }, { ...published, npmArtifact: { ...ref, version: '2.0.0' } },
        { ...published, npmArtifact: { ...ref, name: '@icode-teams/component-other' } },
        { ...published, npmArtifact: { ...ref, description: undefined } },
        { ...published, npmArtifact: { ...ref, description: { ...ref.description, size: snapshot.length + 1 } } },
        { ...published, npmArtifact: { ...ref, description: { ...ref.description, sha256: '0'.repeat(64) } } },
        { ...published, npmArtifact: { ...ref, tarball: 'https://other.example/teams/plugin.tgz' } },
      ]) {
        await checkpoint.rejects(inventory.prepareFiles(directory, invalid, files, bytes), /metadata differs|tarball must belong/)
        await checkpoint.rejects(inventory.retainedArtifact(invalid, bytes), /metadata differs|tarball must belong/)
      }
      checkpoint.deepEqual(await readFile(file), before)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Server revision reuse accepts omitted Service defaults while preserving every other stored metadata field', {
  category: 'harness', reason: 'Exercises both real immutable archive reuse paths with historical and catalog manifests, verifies their exact files remain unchanged, and rejects changed publication metadata and dependency declarations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-metadata-'))
  const inventory = new ServerInstallationInventory(root)
  try {
    for (const explicit of [false, true]) {
      const value = artifact(`metadata-${explicit ? 'explicit' : 'omitted'}-service`, '1.0.0')
      const original: ReleaseManifest & { publicationProof: { revision: number } } = { ...value.release, publicationProof: { revision: 1 } }
      if (explicit) original.dependencies = []
      else delete original.type
      const selected: ReleaseManifest = { ...original, type: 'feature', dependencies: [],
        artifact: `https://archive.example/artifacts/sha256/${original.sha256}?expires=renewed` }
      if (explicit) { delete selected.type; delete selected.dependencies }
      const directory = join(root, 'server-components', original.componentId, original.version)
      const files = JSON.parse(value.bytes.toString('utf8')).files as Record<string, string>
      await inventory.prepareFiles(directory, original, files, value.bytes)
      const before = await Promise.all(revisionNames.map(async name => {
        const file = join(directory, name), info = await stat(file, { bigint: true })
        return { name, ino: info.ino, mtime: info.mtimeNs, bytes: await readFile(file) }
      }))
      await inventory.prepareFiles(directory, selected, files, value.bytes)
      checkpoint.deepEqual(await inventory.retainedArtifact(selected, value.bytes), value.bytes)
      const changed: Array<Partial<ReleaseManifest> & { publicationProof?: { revision: number }; newPublicationProof?: true }> = [
        { publisher: 'changed' }, { signature: 'changed' }, { type: 'managed' }, { size: value.bytes.length },
        { source: { ref: 'main', commit: 'a'.repeat(40) } }, { builtAt: '2026-11-11T00:00:00.000Z' }, { maturity: 'stable' },
        { startup: 'required' }, { sourceKind: 'teams' }, { runtimePlatform: 'linux-x64' }, { uiApi: '5' }, { tools: [] },
        { publicationProof: { revision: 2 } }, { publicationProof: undefined }, { newPublicationProof: true },
      ]
      for (const change of changed) {
        const release = { ...selected, ...change }
        await checkpoint.rejects(inventory.prepareFiles(directory, release, files, value.bytes), /stored server release metadata differs/)
        await checkpoint.rejects(inventory.retainedArtifact(release, value.bytes), /stored server release metadata differs/)
      }
      for (const artifact of ['other.json', '../artifact.json', `https://archive.example/artifacts/sha256/${'0'.repeat(64)}`,
        `http://archive.example/artifacts/sha256/${original.sha256}`, `https://user:password@archive.example/artifacts/sha256/${original.sha256}`,
        `${selected.artifact}#fragment`]) {
        await checkpoint.rejects(inventory.prepareFiles(directory, { ...selected, artifact }, files, value.bytes), /stored server artifact identity differs/)
        await checkpoint.rejects(inventory.retainedArtifact({ ...selected, artifact }, value.bytes), /stored server artifact identity differs/)
      }
      for (const item of before) {
        const file = join(directory, item.name), info = await stat(file, { bigint: true })
        checkpoint.equal(info.ino, item.ino)
        checkpoint.equal(info.mtimeNs, item.mtime)
        checkpoint.deepEqual(await readFile(file), item.bytes)
      }
    }
    const value = artifact('metadata-dependency-service', '1.0.0')
    const dependencies = [{ componentId: 'provider-a', range: '^1.0.0' }, { componentId: 'provider-b', range: '^2.0.0' }]
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(value.bytes.toString('utf8')), dependencies }))
    const digest = sha256(bytes)
    const release: ReleaseManifest = { ...value.release, dependencies, sha256: digest,
      signature: signRelease(keys.privateKey, value.release.componentId, value.release.version, digest) }
    const directory = join(root, 'server-components', release.componentId, release.version)
    const files = JSON.parse(bytes.toString('utf8')).files as Record<string, string>
    await inventory.prepareFiles(directory, release, files, bytes)
    for (const changed of [undefined, [], [...dependencies].reverse(), [{ ...dependencies[0]!, range: '^3.0.0' }, dependencies[1]!],
      [{ ...dependencies[0]!, publicationProof: true }, dependencies[1]!]]) {
      await checkpoint.rejects(inventory.prepareFiles(directory, { ...release, dependencies: changed }, files, bytes), /stored server release metadata differs/)
      await checkpoint.rejects(inventory.retainedArtifact({ ...release, dependencies: changed }, bytes), /stored server release metadata differs/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Server revision staging preserves the installed archive after a real kernel write failure and rejects incomplete originals', { category: 'harness', reason: 'Uses Linux RLIMIT_FSIZE to fail real filesystem writes in a separate production inventory process, then verifies old revision bytes and cleanup; no service commands or injected success.', skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-write-failure-'))
  const inventory = new ServerInstallationInventory(root), value = artifact('write-failure-service', '1.0.0')
  const directory = join(root, 'server-components', value.release.componentId, value.release.version)
  const files = JSON.parse(value.bytes.toString('utf8')).files as Record<string, string>
  try {
    await inventory.prepareFiles(directory, value.release, files, value.bytes)
    const originals = await Promise.all(revisionNames.map(async name => ({ name, bytes: await readFile(join(directory, name)) })))
    const next = artifact(value.release.componentId, '2.0.0', `async () => ${JSON.stringify('x'.repeat(16_384))}`)
    const script = `import { ServerInstallationInventory } from ${JSON.stringify(new URL('../../../../applications/deployment/service/src/server-inventory.ts', import.meta.url).href)}; import { join } from 'node:path'; process.on('SIGXFSZ', () => {}); const input=JSON.parse(process.argv[1]); const inventory=new ServerInstallationInventory(input.root); const bytes=Buffer.from(input.bytes,'base64'); try { await inventory.prepareFiles(join(input.root,'server-components',input.release.componentId,input.release.version),input.release,JSON.parse(bytes).files,bytes); throw Error('unexpected-success'); } catch(error) { if(error.code!=='EFBIG') throw error; process.stdout.write(error.code); }`
    const result = await promisify(execFile)('prlimit', ['--fsize=4096:4096', process.execPath, '--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify({ root, release: next.release, bytes: next.bytes.toString('base64') })], { env: { ...process.env, TSX_DISABLE_CACHE: '1' }, maxBuffer: 1024 * 1024 })
    checkpoint.equal(result.stdout, 'EFBIG')
    for (const original of originals) checkpoint.deepEqual(await readFile(join(directory, original.name)), original.bytes)
    checkpoint.deepEqual(await readdir(join(root, 'server-components', value.release.componentId)), ['1.0.0'])
    const renewed = { ...value.release, artifact: `https://archive.example/artifacts/sha256/${value.release.sha256}?expires=renewed` }
    await inventory.prepareFiles(directory, renewed, files, value.bytes)
    checkpoint.deepEqual(await readFile(join(directory, '.host/release.json')), originals.find(item => item.name === '.host/release.json')!.bytes)
    await checkpoint.rejects(inventory.prepareFiles(directory, { ...renewed, publisher: 'changed' }, files, value.bytes), /stored server release metadata differs/)
    await mkdir(join(root, 'server-components', value.release.componentId, '3.0.0'))
    await checkpoint.rejects(inventory.prepareFiles(join(root, 'server-components', value.release.componentId, '3.0.0'), { ...value.release, version: '3.0.0' }, files, value.bytes), /ENOENT/)
    await mkdir(join(root, 'server-components', value.release.componentId, '.4.0.0.prepare-interrupted'))
    await checkpoint.rejects(inventory.prepareFiles(join(root, 'server-components', value.release.componentId, '4.0.0'), { ...value.release, version: '4.0.0' }, files, value.bytes), /incomplete server revision staging/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('Service applies runtime config and a rejected revision retains the last applied values', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-config-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const value = artifact('config-service', '1.0.0', 'async () => config', 'let config = {}', ', configure: async values => { if (values.reject) throw new Error("rejected config"); config = values }')
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: 'config-service', terminal, attributes: { version: '1.0.0' } }, body)
  try {
    await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
    })
    await observe('service.plugin.configure', 'ok', async (assert: Assertions) => {
      assert.equal(await host.configure('config-service', { intervalMs: 500 }), undefined)
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.deepEqual(await host.call('config-service', {}), { intervalMs: 500 })
    })
    await observe('service.plugin.configure', 'error', async (assert: Assertions) => {
      await assert.rejects(host.configure('config-service', { reject: true }), /rejected config/)
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.deepEqual(await host.call('config-service', {}), { intervalMs: 500 })
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service separates business calls from management authority at the formal HTTP entry', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-authority-'))
  const receiver = await telemetryReceiver()
  const remoteRecords: import('../../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const read = () => [...receiver.records, ...remoteRecords]
  const options = { dataDir: root, publicKey: keys.publicKey, token: 'management-secret', callToken: 'call-secret', pg: testPgOptions(), controlUrl: receiver.url }
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let client: RemoteBusinessHost | undefined
  const httpParent = { name: 'service.http.request', componentId: 'teams-business-host' }
  const remoteParent = { name: 'service.remote.request', componentId: 'teams-server' }
  const invoke = (path: string, token: string, method = 'POST', body: unknown = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-icode-node-id': 'admin', 'x-icode-role': 'admin' }
    traceHeaders(headers)
    return fetch(`${app!.url}${path}`, { method, headers, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) })
  }
  const remote = (name: string, body: (assert: Assertions) => Promise<void>) => observedOperation(flow, read, {
    name, componentId: name === 'service.plugin.revision' ? 'teams-business-host' : 'authority-test', terminal: 'ok', parentOperations: [remoteParent, httpParent],
  }, body)
  const businessCall = (expected: number | string, message?: string) => observedOperation(flow, read, {
    name: 'service.plugin.call', componentId: 'authority-test', terminal: 'ok', parentOperations: [httpParent],
  }, async (assert: Assertions) => {
    const response = await invoke('/components/authority-test/call', options.callToken, 'POST', { input: {} })
    assert.equal(response.status, 200)
    assert.equal(await response.json(), expected, message)
  })
  try {
    for (const callToken of [options.token, '']) await observedOperation(flow, read, { name: 'service.host.start', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(createBusinessHost({ ...options, callToken }), /distinct/)
    })
    await observedOperation(flow, read, { name: 'service.host.start', componentId: 'teams-business-host', terminal: 'ok', event: 'service.host.listening' }, async (assert: Assertions) => {
      app = await createBusinessHost(options)
      assert.equal(app.server.listening, true)
    })
    client = new RemoteBusinessHost(app!.url, options.token, undefined, remoteRecords)
    const value = artifact('authority-test', '1.0.0', 'async () => ++calls', 'let calls = 0')
    await remote('service.plugin.apply', async (assert: Assertions) => {
      assert.equal('call' in client!, false, 'Control management adapter has no business execution method')
      assert.equal('feature' in client!, false)
      assert.equal((await client!.apply(value.release, value.bytes)).version, '1.0.0')
    })
    await businessCall(1)
    await remote('service.plugin.revision', async (assert: Assertions) => {
      assert.deepEqual(await client!.revision('authority-test', '1.0.0'), { componentId: 'authority-test', version: '1.0.0', sha256: value.release.sha256 })
    })
    const inventory = join(root, 'server-components', 'active.json')
    const before = await readFile(inventory, 'utf8')
    for (const [method, path] of [
      ['GET', '/components'], ['GET', '/components/authority-test/revisions/1.0.0'], ['GET', '/features/authority-test'], ['GET', '/diagnostics/logging'],
      ['POST', '/components/apply'], ['POST', '/components/authority-test/rollback'], ['POST', '/components/authority-test/disable'],
    ]) await observedOperation(flow, read, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error', event: 'http.request.result', attributes: { 'http.response.status_code': 401 } }, async (assert: Assertions) => {
      assert.equal((await invoke(path, options.callToken, method, { release: value.release, artifact: value.bytes.toString('base64') })).status, 401, path)
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    for (const credential of [options.token, 'wrong']) await observedOperation(flow, read, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error', event: 'http.request.result', attributes: { 'http.response.status_code': 401 } }, async (assert: Assertions) => {
      assert.equal((await invoke('/components/authority-test/call', credential)).status, 401)
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    await businessCall(2, 'rejected callers must not execute business code')
    const newer = artifact('authority-test', '2.0.0')
    await remote('service.plugin.apply', async (assert: Assertions) => { assert.equal((await client!.apply(newer.release, newer.bytes)).version, '2.0.0') })
    await businessCall('2.0.0')
    await remote('service.plugin.rollback', async (assert: Assertions) => { assert.equal((await client!.rollback('authority-test')).version, '1.0.0') })
    await remote('service.plugin.disable', async (assert: Assertions) => {
      await client!.disable('authority-test')
      assert.deepEqual(JSON.parse(await readFile(inventory, 'utf8')), [])
    })
    await observedOperation(flow, read, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', parentOperations: [remoteParent], event: 'service.components.listed', attributes: { count: 0 } }, async (assert: Assertions) => {
      assert.equal((await client!.components()).length, 0)
    })
  } finally {
    await client?.close(); await client?.flushObservation(); await app?.close(); await receiver.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service failed rollback and disable keep the current instance and durable inventory', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-commit-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const observe = (name: string, terminal: 'ok' | 'error', version: string, body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: 'test-service', terminal, attributes: name === 'service.plugin.disable' ? { requestedVersion: version } : { version } }, body)
  try {
    for (const version of ['1.0.0', '2.0.0']) {
      const value = artifact('test-service', version)
      await observe('service.plugin.apply', 'ok', version, async (assert: Assertions) => {
        assert.equal((await host.apply(value.release, value.bytes)).version, version)
      })
    }
    const file = join(root, 'server-components', 'active.json')
    const before = await readFile(file, 'utf8')
    await mkdir(`${file}.tmp`)
    await observe('service.plugin.rollback', 'error', '2.0.0', async (assert: Assertions) => {
      await assert.rejects(host.rollback('test-service'), /EISDIR/)
    })
    await observe('service.plugin.call', 'ok', '2.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '2.0.0')
    })
    await observe('service.plugin.disable', 'error', '2.0.0', async (assert: Assertions) => {
      await assert.rejects(host.disable('test-service'), /EISDIR/)
      assert.equal(await readFile(file, 'utf8'), before)
    })
    await observe('service.plugin.call', 'ok', '2.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '2.0.0')
    })
    await rm(`${file}.tmp`, { recursive: true })
    await observe('service.plugin.rollback', 'ok', '2.0.0', async (assert: Assertions) => {
      assert.equal((await host.rollback('test-service')).version, '1.0.0')
    })
    await observe('service.plugin.call', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '1.0.0')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service interrupted restore never overwrites the complete durable inventory', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-restore-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  try {
    const first = artifact('first-service', '1.0.0')
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'first-service', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal((await host.apply(first.release, first.bytes)).version, '1.0.0')
    })
    await host.close()
    const file = join(root, 'server-components', 'active.json')
    const state = JSON.stringify([{ componentId: 'first-service', version: '1.0.0' }, { componentId: 'missing-service', version: '1.0.0' }])
    await writeFile(file, state)
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.restore(), /ENOENT/)
      assert.equal(await readFile(file, 'utf8'), state)
      assert.equal(host.components().length, 0, 'failed startup must not leave partially restored plugins active')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service releases the plugin lifecycle queue when initialization never completes', { category: 'business',  timeout: 5_000 }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-init-timeout-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 30, 30_000, 30)
  const entered = join(root, 'entered')
  const released = join(root, 'released')
  const value = artifact('timeout-service', '1.0.0', undefined, `
    return import('node:fs').then(async ({ existsSync, writeFileSync }) => {
      writeFileSync(${JSON.stringify(entered)}, '1');
      while (!existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 5));
      return ctx.provide('timeout-service', { version, health: () => true, call: async () => version });
    });
  `)
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: 'timeout-service', terminal, attributes: { version: '1.0.0' } }, body)
  const initializationDeadline = holdTimeout(t, 30)
  try {
    await observe('service.plugin.apply', 'error', async (assert: Assertions) => {
      const applying = host.apply(value.release, value.bytes)
      const rejected = assert.rejects(applying, /initialization timed out after 30ms/)
      await initializationDeadline.armed()
      await waitForFile(entered)
      assert.equal(initializationDeadline.pending(), 1, 'initialization must enter before its held deadline expires')
      await initializationDeadline()
      await rejected
      assert.equal(host.components().length, 0)
    })
    await writeFile(released, '1')
    const deadlinesBeforeRecovery = initializationDeadline.scheduled()
    await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
      assert.ok(initializationDeadline.scheduled() > deadlinesBeforeRecovery, 'recovery must arm its own initialization deadline')
      assert.equal(initializationDeadline.pending(), 0, 'the real Worker ready message must clear the recovery deadline')
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('timeout-service', {}), '1.0.0')
    })
  } finally {
    await writeFile(released, '1')
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service drains per plugin and serializes shared inventory commits without losing siblings', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-drain-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 50)
  const started = join(root, 'started')
  const released = join(root, 'released')
  const first = artifact('first-service', '1.0.0', `async () => { const { existsSync, writeFileSync } = await import('node:fs'); writeFileSync(${JSON.stringify(started)}, '1'); while (!existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 5)); return version }`)
  const next = artifact('first-service', '2.0.0')
  const sibling = artifact('sibling-service', '1.0.0')
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId, terminal }, body)
  const bind = (name: string, componentId: string) => bindObservedOperation(flow, () => traces, { name, componentId, terminal: 'ok',
    checkpoints: { result: { event: 'operation.completed', attributes: { name } } } })
  try {
    await observe('service.plugin.apply', 'first-service', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(first.release, first.bytes)).version, '1.0.0')
    })
    const inFlight = observe('service.plugin.call', 'first-service', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('first-service', {}), '1.0.0')
    })
    await waitForFile(started)
    const rejected = observe('service.plugin.apply', 'first-service', 'error', async (assert: Assertions) => {
      await assert.rejects(host.apply(next.release, next.bytes), /drain timed out/)
    })
    await observe('service.plugin.apply', 'sibling-service', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(sibling.release, sibling.bytes)).version, '1.0.0')
    })
    await observe('service.plugin.call', 'sibling-service', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('sibling-service', {}), '1.0.0')
    })
    await rejected
    await writeFile(released, '1')
    await inFlight
    await observe('service.plugin.call', 'first-service', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('first-service', {}), '1.0.0')
    })
    const siblingNext = artifact('sibling-service', '2.0.0')
    const firstCommit = bind('service.plugin.apply', 'first-service')
    const siblingCommit = bind('service.plugin.apply', 'sibling-service')
    const [firstResult, siblingResult] = await Promise.all([
      firstCommit.run(() => host.apply(next.release, next.bytes)),
      siblingCommit.run(() => host.apply(siblingNext.release, siblingNext.bytes)),
    ])
    await firstCommit.checkpoint('result', async (assert: Assertions) => {
      assert.equal(firstResult.version, '2.0.0')
      const disk = JSON.parse(await readFile(join(root, 'server-components', 'active.json'), 'utf8')) as Array<{ componentId: string; version: string }>
      assert.deepEqual(disk.map(item => `${item.componentId}@${item.version}`).sort(), ['first-service@2.0.0', 'sibling-service@2.0.0'])
    })
    await siblingCommit.checkpoint('result', async (assert: Assertions) => { assert.equal(siblingResult.version, '2.0.0') })
    const rollback = bind('service.plugin.rollback', 'first-service')
    const disable = bindObservedOperation(flow, () => traces, { name: 'service.plugin.disable', componentId: 'first-service', terminal: 'ok',
      checkpoints: { result: { event: 'service.plugin.disabled', attributes: { version: '1.0.0', existed: true } } } })
    const [rolledBack] = await Promise.all([rollback.run(() => host.rollback('first-service')), disable.run(() => host.disable('first-service'))])
    await rollback.checkpoint('result', async (assert: Assertions) => { assert.equal(rolledBack.version, '1.0.0') })
    await disable.checkpoint('result', async (assert: Assertions) => { assert.equal(host.components().some(item => item.id === 'first-service'), false) })
    await observe('service.plugin.call', 'sibling-service', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('sibling-service', {}), '2.0.0')
    })
  } finally {
    await writeFile(released, '1')
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service old-instance cleanup failure preserves the committed candidate and remains visible', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-cleanup-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 30)
  try {
    const first = artifact('test-service', '1.0.0')
    const next = artifact('test-service', '2.0.0')
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal((await host.apply(first.release, first.bytes)).version, '1.0.0')
    })
    const old = host['loaded'].get('test-service')!
    const oldFiber = old.fiber
    old.fiber = new Proxy(old.fiber, { get(target, key) {
      if (key === 'dispose') return () => new Promise<void>(() => {})
      return Reflect.get(target, key)
    } })
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok', event: 'service.plugin.cleanup.failed', attributes: { version: '2.0.0', previousVersion: '1.0.0', committed: true } }, async (assert: Assertions) => {
      const result = await host.apply(next.release, next.bytes)
      assert.equal(result.version, '2.0.0')
      assert.deepEqual(host.components()[0].cleanupError, { version: '1.0.0', message: 'plugin test-service dispose timed out after 30ms' })
      const disk = JSON.parse(await readFile(join(root, 'server-components', 'active.json'), 'utf8'))
      assert.deepEqual(disk, [{ componentId: 'test-service', version: '2.0.0', previousVersion: '1.0.0' }])
    })
    await observedOperation(flow, () => traces, { name: 'service.plugin.call', componentId: 'test-service', terminal: 'ok', attributes: { version: '2.0.0' } }, async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '2.0.0')
    })
    await oldFiber.dispose()
    await observedOperation(flow, () => traces, { name: 'service.plugin.rollback', componentId: 'test-service', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.rollback('test-service')).version, '1.0.0')
    })
    await observedOperation(flow, () => traces, { name: 'service.plugin.call', componentId: 'test-service', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '1.0.0')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service restore starts only the active revision and keeps verified rollback bytes', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-revisions-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const starts = join(root, 'starts')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: name === 'service.plugins.restore' ? 'teams-business-host' : 'test-service', terminal }, body)
  try {
    for (const version of ['1.0.0', '2.0.0']) {
      const value = artifact('test-service', version, undefined, `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n')`)
      await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
        assert.equal((await host.apply(value.release, value.bytes)).version, version)
      })
    }
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await writeFile(starts, '')
    const inventory = join(root, 'server-components', 'active.json')
    const before = await readFile(inventory, 'utf8')
    await observe('service.plugins.restore', 'ok', async (assert: Assertions) => {
      await host.restore()
      assert.deepEqual(await lines(starts), ['2.0.0'], 'rollback code must not execute during startup')
      assert.equal(host.components()[0].previousVersion, '1.0.0')
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '2.0.0')
    })
    await observe('service.plugin.rollback', 'ok', async (assert: Assertions) => {
      await host.rollback('test-service')
      assert.deepEqual(await lines(starts), ['2.0.0', '1.0.0'])
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '1.0.0')
    })
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await writeFile(starts, '')
    const valid = await readFile(inventory, 'utf8')
    await writeFile(inventory, JSON.stringify([...JSON.parse(valid), ...JSON.parse(valid)]))
    await observe('service.plugins.restore', 'error', async (assert: Assertions) => {
      await assert.rejects(host.restore(), /duplicate server component/)
      assert.deepEqual(await lines(starts), [])
    })
    await writeFile(inventory, valid)
    const releaseFile = join(root, 'server-components', 'test-service', '2.0.0', '.host', 'release.json')
    const releaseBefore = await readFile(releaseFile, 'utf8')
    await writeFile(releaseFile, JSON.stringify({ ...JSON.parse(releaseBefore), componentId: 'different-service' }))
    await observe('service.plugins.restore', 'error', async (assert: Assertions) => {
      await assert.rejects(host.restore(), /inventory release mismatch/)
      assert.deepEqual(await lines(starts), [])
    })
    await writeFile(releaseFile, releaseBefore)
    await writeFile(join(root, 'server-components', 'test-service', '2.0.0', '.host', 'artifact.json'), 'corrupt')
    await observe('service.plugins.restore', 'error', async (assert: Assertions) => {
      await assert.rejects(host.restore(), /sha256 mismatch/)
      assert.deepEqual(await lines(starts), [], 'all revision bytes must validate before any initialization')
      assert.equal(await readFile(inventory, 'utf8'), valid)
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service retries preserve rollback history and reject different bytes under an existing version', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-immutable-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const starts = join(root, 'starts')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: name === 'service.plugins.restore' ? 'teams-business-host' : 'test-service', terminal }, body)
  try {
    const first = artifact('test-service', '1.0.0', undefined, `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n')`)
    const next = artifact('test-service', '2.0.0', undefined, `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n')`)
    for (const value of [first, next]) await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, value.release.version)
    })
    const inventory = join(root, 'server-components', 'active.json')
    const before = await readFile(inventory, 'utf8')
    await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
      await host.apply(next.release, next.bytes)
      assert.deepEqual(await lines(starts), ['1.0.0', '2.0.0'], 'retry must not reinitialize the active revision')
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    for (const version of ['1.0.0', '2.0.0']) {
      const file = join(root, 'server-components', 'test-service', version, 'business.mjs')
      const original = await readFile(file, 'utf8')
      const conflicting = artifact('test-service', version, 'async () => "changed"')
      await observe('service.plugin.apply', 'error', async (assert: Assertions) => {
        await assert.rejects(host.apply(conflicting.release, conflicting.bytes), /different bytes/)
        assert.equal(await readFile(file, 'utf8'), original)
        assert.equal(await readFile(inventory, 'utf8'), before)
      })
      await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
        assert.equal(await host.call('test-service', {}), '2.0.0')
      })
    }
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observe('service.plugins.restore', 'ok', async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.components()[0].version, '2.0.0')
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '2.0.0')
    })
    await observe('service.plugin.rollback', 'ok', async (assert: Assertions) => {
      assert.equal((await host.rollback('test-service')).version, '1.0.0')
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '1.0.0')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const operation of ['apply', 'restore'] as const) {
  flowTest(`Service shutdown waits for ${operation} and preserves its durable inventory`, { category: 'business',  timeout: 5_000 }, async flow => {
    const root = await mkdtemp(join(tmpdir(), 'icode-service-shutdown-'))
    const { context, records: traces } = observedTestContext('service-persistence')
    let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    const entered = join(root, 'entered')
    const released = join(root, 'released')
    const blocked = join(root, 'blocked')
    const disposed = join(root, 'disposed')
    const value = artifact('slow-service', '1.0.0', 'async () => version', `
      const fs = process.getBuiltinModule('fs');
      ctx.effect(() => () => fs.writeFileSync(${JSON.stringify(disposed)}, '1'));
      if (fs.existsSync(${JSON.stringify(blocked)})) {
        fs.writeFileSync(${JSON.stringify(entered)}, '1');
        return new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) { clearInterval(timer); resolve(ctx.provide('slow-service', { version, health: () => true, call: async () => version })); } }, 5) });
      }
    `)
    let pending: Promise<unknown> | undefined
    let closing: Promise<void> | undefined
    const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
      observedOperation(flow, () => traces, { name, componentId: name === 'service.plugins.restore' ? 'teams-business-host' : 'slow-service', terminal }, body)
    const shutdown = bindObservedOperation(flow, () => traces, { name: 'service.plugins.close', componentId: 'teams-business-host', terminal: 'ok', checkpoints: {
      waiting: { event: 'service.shutdown.waiting', attributes: { restoring: operation === 'restore' } },
      disposed: { event: 'service.shutdown.disposed', attributes: { remaining: 0 } },
    } })
    try {
      if (operation === 'restore') {
        await observe('service.plugin.apply', 'ok', async (assert: Assertions) => {
          assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
        })
        await host.close()
        host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
      }
      await writeFile(blocked, '1')
      await rm(disposed, { force: true })
      pending = observe(operation === 'restore' ? 'service.plugins.restore' : 'service.plugin.apply', 'ok', async (assert: Assertions) => {
        if (operation === 'restore') assert.equal(await host.restore(), undefined)
        else assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
      })
      await waitForFile(entered)
      if (operation === 'restore') {
        await observe('service.plugin.apply', 'error', async (assert: Assertions) => {
          await assert.rejects(host.apply(value.release, value.bytes), /host is restoring/)
        })
        await observe('service.plugin.call', 'error', async (assert: Assertions) => {
          await assert.rejects(host.call('slow-service', {}), /host is restoring/)
        })
      }
      closing = shutdown.run(() => host.close())
      await shutdown.checkpoint('waiting', async (assert: Assertions) => {
        assert.equal(host.close(), closing)
      })
      await observe('service.plugin.apply', 'error', async (assert: Assertions) => {
        await assert.rejects(host.apply(value.release, value.bytes), /host is closing/)
      })
      await observe('service.plugin.call', 'error', async (assert: Assertions) => {
        await assert.rejects(host.call('slow-service', {}), /host is closing/)
      })
      await observe('service.plugins.restore', 'error', async (assert: Assertions) => {
        await assert.rejects(host.restore(), /host is closing/)
      })
      await writeFile(released, '1')
      await pending
      await closing
      const inventory = await shutdown.checkpoint('disposed', async (assert: Assertions) => {
        await waitForFile(disposed)
        assert.equal(host.components().length, 0)
        const inventory = await readFile(join(root, 'server-components', 'active.json'), 'utf8')
        assert.deepEqual(JSON.parse(inventory), [{ componentId: 'slow-service', version: '1.0.0' }])
        return inventory
      })
      await rm(blocked)
      host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
      await observe('service.plugins.restore', 'ok', async (assert: Assertions) => {
        await host.restore()
        assert.equal(await readFile(join(root, 'server-components', 'active.json'), 'utf8'), inventory)
      })
      await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
        assert.equal(await host.call('slow-service', {}), '1.0.0')
      })
    } finally {
      await writeFile(released, '1')
      await Promise.allSettled([pending, closing])
      await host.close()
      await context.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}

flowTest('Service shutdown drains accepted calls before disposing their resources', { category: 'business',  timeout: 5_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-exit-drain-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 1_000)
  const entered = join(root, 'entered')
  const released = join(root, 'released')
  const done = join(root, 'done')
  const disposed = join(root, 'disposed')
  const value = artifact('busy-service', '1.0.0', `async () => {
    const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(entered)}, '1');
    while (!fs.existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 5));
    fs.writeFileSync(${JSON.stringify(done)}, '1'); return version;
  }`, `
    const fs = process.getBuiltinModule('fs');
    ctx.effect(() => () => { if (!fs.existsSync(${JSON.stringify(done)})) throw new Error('disposed before accepted call completed'); fs.writeFileSync(${JSON.stringify(disposed)}, '1'); });
  `)
  let call: Promise<unknown> | undefined
  let closing: Promise<void> | undefined
  const shutdown = bindObservedOperation(flow, () => traces, { name: 'service.plugins.close', componentId: 'teams-business-host', terminal: 'ok', checkpoints: {
    waiting: { event: 'service.shutdown.waiting', attributes: { activeCalls: 1 } },
    disposed: { event: 'service.shutdown.disposed', attributes: { remaining: 0 } },
  } })
  try {
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'busy-service', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
    })
    call = observedOperation(flow, () => traces, { name: 'service.plugin.call', componentId: 'busy-service', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal(await host.call('busy-service', {}), '1.0.0')
    })
    await waitForFile(entered)
    closing = shutdown.run(() => host.close())
    await observedOperation(flow, () => traces, { name: 'service.plugin.call', componentId: 'busy-service', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.call('busy-service', {}), /host is closing/)
    })
    await shutdown.checkpoint('waiting', async (assert: Assertions) => {
      await assert.rejects(readFile(disposed), { code: 'ENOENT' })
    })
    await writeFile(released, '1')
    await call
    await closing
    await shutdown.checkpoint('disposed', async (assert: Assertions) => {
      await waitForFile(disposed)
      assert.equal(host.components().length, 0)
    })
  } finally {
    await writeFile(released, '1')
    await Promise.allSettled([call, closing])
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service operation IDs survive restart and never reinterpret or replay a rollback', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const starts = join(root, 'starts')
  const versions = ['1.0.0', '2.0.0', '3.0.0'].map(version => artifact('test-service', version, undefined,
    `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n')`))
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId: ['service.plugins.restore', 'service.plugin.revision'].includes(name) ? 'teams-business-host' : 'test-service', terminal,
      ...(terminal === 'ok' && name.startsWith('service.operation.') ? { event: 'service.operation.receipt', attributes: { status: 'completed' } } : {}) }, body)
  try {
    const first = versions[0]
    const request = intent('install-first', first.release)
    const firstAttempt = bindObservedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', checkpoints: {
      receipt: { event: 'service.operation.receipt', attributes: { 'component.operation.id': request.id, status: 'completed' } },
    } })
    const duplicateAttempt = bindObservedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', checkpoints: {
      receipt: { event: 'service.operation.receipt', attributes: { 'component.operation.id': request.id, status: 'completed' } },
    } })
    const results = await Promise.all([
      firstAttempt.run(() => host.executeOperation(request, first.release, first.bytes)),
      duplicateAttempt.run(() => host.executeOperation(request, first.release, first.bytes)),
    ])
    await firstAttempt.checkpoint('receipt', async (assert: Assertions) => {
      assert.equal(results[0].status, 'completed')
      assert.deepEqual(await lines(starts), ['1.0.0'])
    })
    await duplicateAttempt.checkpoint('receipt', async (assert: Assertions) => { assert.deepEqual(results[0], results[1]) })
    await observe('service.operation.request', 'error', async (assert: Assertions) => {
      await assert.rejects(host.executeOperation({ ...request, action: 'rollback' }, first.release, first.bytes), /different target/)
    })
    const second = versions[1]
    await observe('service.operation.request', 'error', async (assert: Assertions) => {
      await assert.rejects(host.executeOperation(intent(request.id, second.release), second.release, second.bytes), /different target/)
    })
    await observe('service.operation.request', 'ok', async (assert: Assertions) => {
      assert.equal((await host.executeOperation(intent('install-second', second.release), second.release, second.bytes)).status, 'completed')
    })
    const rollback = intent('rollback-first', first.release, 'rollback')
    await observe('service.operation.request', 'ok', async (assert: Assertions) => {
      assert.equal((await host.executeOperation(rollback, first.release, first.bytes)).result?.version, '1.0.0')
    })
    const third = versions[2]
    await observe('service.operation.request', 'ok', async (assert: Assertions) => {
      assert.equal((await host.executeOperation(intent('install-third', third.release), third.release, third.bytes)).status, 'completed')
    })
    const before = await lines(starts)
    await observe('service.operation.request', 'ok', async (assert: Assertions) => {
      assert.equal((await host.executeOperation(rollback, first.release, first.bytes)).result?.version, '1.0.0')
      assert.deepEqual(await lines(starts), before)
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '3.0.0', 'old result cannot overwrite a newer deployment')
    })
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observe('service.plugins.restore', 'ok', async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.components()[0].previousVersion, '1.0.0')
    })
    const afterRestore = await lines(starts)
    await observe('service.operation.request', 'ok', async (assert: Assertions) => {
      assert.equal((await host.executeOperation(rollback, first.release, first.bytes)).status, 'completed')
      assert.deepEqual(await lines(starts), afterRestore, 'duplicate operation after restart cannot execute plugin code')
    })
    await observe('service.plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal(await host.call('test-service', {}), '3.0.0')
    })
    const historic = intent('explicit-historic-rollback', second.release, 'rollback')
    await observe('service.operation.rollback', 'ok', async (assert: Assertions) => {
      assert.equal((await host.rollbackOperation(historic)).result?.version, '2.0.0', 'a new explicit rollback may target an older retained revision')
    })
    const historicStarts = await lines(starts)
    await observe('service.operation.rollback', 'ok', async (assert: Assertions) => {
      assert.equal((await host.rollbackOperation(historic)).status, 'completed')
      assert.deepEqual(await lines(starts), historicStarts)
    })
    await observe('service.operation.rollback', 'error', async (assert: Assertions) => {
      await assert.rejects(host.rollbackOperation({ ...historic, sha256: 'f'.repeat(64) }), /does not match release|different target/)
    })
    await observe('service.plugin.revision', 'error', async (assert: Assertions) => {
      await assert.rejects(host.revision('../escape', '1.0.0'), /invalid server revision/)
    })
    await observe('service.plugin.revision', 'error', async (assert: Assertions) => {
      await assert.rejects(host.revision('test-service', '9.0.0'), /ENOENT/)
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service saves operation intent before code and recovers a result from the inventory commit', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-write-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const starts = join(root, 'starts')
  const value = artifact('test-service', '1.0.0', undefined, `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n')`)
  const request = intent('write-test', value.release)
  const file = join(root, 'server-components', 'operations', `${request.id}.json`)
  try {
    await mkdir(`${file}.tmp`, { recursive: true })
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'error', attributes: { 'component.operation.id': request.id } }, async (assert: Assertions) => {
      await assert.rejects(host.executeOperation(request, value.release, value.bytes), /EISDIR/)
      assert.deepEqual(await lines(starts), [], 'failed intent write must not initialize the candidate')
    })
    await observedOperation(flow, () => traces, { name: 'service.operation.read', componentId: 'teams-business-host', terminal: 'ok', event: 'service.operation.read.result', attributes: { found: false, 'component.operation.id': request.id } }, async (assert: Assertions) => {
      assert.equal(await host.operation(request.id), undefined)
    })
    await rm(`${file}.tmp`, { recursive: true })
    const originalSave = host['saveOperation'].bind(host)
    host['saveOperation'] = async operation => {
      if (operation.status === 'completed') await mkdir(`${file}.tmp`, { recursive: true })
      return originalSave(operation)
    }
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'error', attributes: { 'component.operation.id': request.id } }, async (assert: Assertions) => {
      await assert.rejects(host.executeOperation(request, value.release, value.bytes), /EISDIR/)
      assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'pending-confirmation')
      assert.deepEqual(await lines(starts), ['1.0.0'])
    })
    await observedOperation(flow, () => traces, { name: 'service.operation.read', componentId: 'teams-business-host', terminal: 'ok', event: 'service.operation.read.result', attributes: { status: 'completed', 'component.operation.id': request.id } }, async (assert: Assertions) => {
      assert.equal((await host.operation(request.id))?.status, 'completed', 'inventory and operation identity prove the committed result')
    })
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.components()[0].version, '1.0.0')
    })
    const before = await lines(starts)
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', event: 'service.operation.receipt', attributes: { status: 'completed', 'component.operation.id': request.id } }, async (assert: Assertions) => {
      assert.equal((await host.executeOperation(request, value.release, value.bytes)).status, 'completed')
      assert.deepEqual(await lines(starts), before)
    })
    await rm(`${file}.tmp`, { recursive: true })
    const newer = artifact('test-service', '2.0.0')
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', event: 'service.operation.receipt', attributes: { status: 'completed', 'component.operation.id': 'next' } }, async (assert: Assertions) => {
      await host.executeOperation(intent('next', newer.release), newer.release, newer.bytes)
      assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'completed', 'repair the old result before its inventory proof can be superseded')
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service keeps interrupted operations pending without guessing from an equal version', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-unknown-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const value = artifact('test-service', '1.0.0')
  const request = intent('interrupted', value.release)
  try {
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(value.release, value.bytes)).version, '1.0.0')
    })
    await host.close()
    const directory = join(root, 'server-components', 'operations')
    await mkdir(directory)
    const record: ComponentOperationRecord = { ...request, status: 'pending-confirmation', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    await writeFile(join(directory, `${request.id}.json`), JSON.stringify(record))
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.components()[0].version, request.version)
    })
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', event: 'service.operation.receipt', attributes: { 'component.operation.id': request.id, status: 'pending-confirmation' } }, async (assert: Assertions) => {
      assert.equal((await host.executeOperation(request, value.release, value.bytes)).status, 'pending-confirmation')
    })
    const next = artifact('test-service', '2.0.0')
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'error', attributes: { 'component.operation.id': 'conflicting' } }, async (assert: Assertions) => {
      await assert.rejects(host.executeOperation(intent('conflicting', next.release), next.release, next.bytes), /awaiting confirmation/)
    })
    await observedOperation(flow, () => traces, { name: 'service.plugin.disable', componentId: 'test-service', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.disable('test-service'), /awaiting confirmation/)
    })
    const sibling = artifact('sibling-service', '1.0.0')
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'sibling-service', terminal: 'ok', event: 'service.operation.receipt', attributes: { 'component.operation.id': 'sibling', status: 'completed' } }, async (assert: Assertions) => {
      assert.equal((await host.executeOperation(intent('sibling', sibling.release), sibling.release, sibling.bytes)).status, 'completed')
    })
    await observedOperation(flow, () => traces, { name: 'service.operation.read', componentId: 'teams-business-host', terminal: 'ok', event: 'service.operation.read.result', attributes: { 'component.operation.id': request.id, status: 'pending-confirmation', found: true } }, async (assert: Assertions) => {
      assert.deepEqual(await host.operation(request.id), record)
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service operation failure is durable and the formal API enforces management authority', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-http-'))
  const receiver = await telemetryReceiver()
  const remoteRecords: import('../../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const options = { dataDir: root, token: 'management', callToken: 'business', pg: testPgOptions(), controlUrl: receiver.url }
  let app = await createBusinessHost(options)
  let client = new RemoteBusinessHost(app.url, options.token, undefined, remoteRecords)
  const starts = join(root, 'starts')
  const value = artifact('failed-service', '1.0.0', undefined, `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(starts)}, version + '\\n'); throw new Error('candidate failed')`)
  const request = intent('failed-candidate', value.release)
  const failedRequest = (body: (assert: Assertions) => Promise<void>) => observedOperation(flow, () => [...receiver.records, ...remoteRecords], {
    name: 'service.operation.request', componentId: 'failed-service', terminal: 'error',
    parentOperations: [{ name: 'service.remote.request', componentId: 'teams-server' }, { name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'service.component-operation.request', componentId: 'failed-service' }],
    event: 'service.operation.receipt', attributes: { status: 'failed' },
  }, body)
  try {
    for (const [path, method] of [['/components/operations', 'POST'], [`/components/operations/${request.id}`, 'GET']]) {
      await observedOperation(flow, () => [...receiver.records, ...remoteRecords], { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error', event: 'http.request.result', attributes: { 'http.response.status_code': 401 } }, async (assert: Assertions) => {
        const headers: Record<string, string> = { authorization: `Bearer ${options.callToken}` }
        traceHeaders(headers)
        const response = await fetch(`${app.url}${path}`, { method, headers })
        assert.equal(response.status, 401)
      })
    }
    let failed!: ComponentOperationRecord
    await failedRequest(async (assert: Assertions) => {
      failed = await client.executeOperation(request, value.release, value.bytes)
      assert.equal(failed.status, 'failed')
      assert.match(failed.error!, /candidate failed/)
    })
    await failedRequest(async (assert: Assertions) => {
      assert.deepEqual(await client.executeOperation(request, value.release, value.bytes), failed)
      assert.deepEqual(await lines(starts), ['1.0.0'])
    })
    await client.close()
    await client.flushObservation()
    await app.close()
    app = await createBusinessHost(options)
    client = new RemoteBusinessHost(app.url, options.token, undefined, remoteRecords)
    await observedOperation(flow, () => [...receiver.records, ...remoteRecords], { name: 'service.operation.read', componentId: 'teams-business-host', terminal: 'ok', parentOperations: [{ name: 'service.remote.request', componentId: 'teams-server' }, { name: 'service.http.request', componentId: 'teams-business-host' }], event: 'service.operation.read.result', attributes: { status: 'failed', 'component.operation.id': request.id } }, async (assert: Assertions) => {
      assert.deepEqual(await client.operation(request.id), failed)
    })
    await failedRequest(async (assert: Assertions) => {
      assert.deepEqual(await client.executeOperation(request, value.release, value.bytes), failed)
      assert.deepEqual(await lines(starts), ['1.0.0'])
    })
  } finally { await app.close(); await client.close(); await client.flushObservation(); await receiver.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Remote Service management waits are bounded and close aborts pending queries', { category: 'business' }, async flow => {
  const { createServer } = await import('node:http')
  const server = createServer(() => {})
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const url = `http://127.0.0.1:${address.port}`
  const client = new RemoteBusinessHost(url, 'management', { queryMs: 30, changeMs: 40 })
  try {
    const value = artifact('test-service', '1.0.0')
    const calls = [() => client.components(), () => client.operation('test'), () => client.executeOperation(intent('test', value.release), value.release, value.bytes),
      () => client.apply(value.release, value.bytes), () => client.rollback('test-service'), () => client.disable('test-service')]
    await Promise.all(calls.map(call => observedOperation(flow, () => client.records, {
      name: 'service.remote.request', componentId: 'teams-server', terminal: 'error', event: 'service.remote.result', attributes: { outcome: 'timeout' },
    }, async (assert: Assertions) => { await assert.rejects(call(), { name: 'TimeoutError' }) })))
    const other = new RemoteBusinessHost(url, 'management')
    const pending = observedOperation(flow, () => other.records, { name: 'service.remote.request', componentId: 'teams-server', terminal: 'error', event: 'service.remote.result', attributes: { outcome: 'cancelled' } }, async (assert: Assertions) => {
      await assert.rejects(other.components(), /client closed/)
    })
    await observedOperation(flow, () => other.records, { name: 'service.remote.close', componentId: 'teams-server', terminal: 'ok', event: 'service.remote.closed', attributes: { remaining: 0 } }, async (assert: Assertions) => {
      assert.equal(await other.close(), undefined)
    })
    await pending
    await observedOperation(flow, () => other.records, { name: 'service.remote.request', componentId: 'teams-server', terminal: 'error', event: 'service.remote.result', attributes: { outcome: 'cancelled' } }, async (assert: Assertions) => {
      await assert.rejects(other.components(), /client closed/)
    })
    await other.flushObservation()
  } finally {
    await client.close()
    await client.flushObservation()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

flowTest('Service rejects damaged operation evidence instead of treating it as a fresh request', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-corrupt-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const value = artifact('test-service', '1.0.0')
  const request = intent('proof', value.release)
  try {
    await observedOperation(flow, () => traces, { name: 'service.operation.request', componentId: 'test-service', terminal: 'ok', event: 'service.operation.receipt', attributes: { status: 'completed', 'component.operation.id': request.id } }, async (assert: Assertions) => {
      assert.equal((await host.executeOperation(request, value.release, value.bytes)).status, 'completed')
    })
    await host.close()
    const file = join(root, 'server-components', 'operations', 'proof.json')
    const original = await readFile(file, 'utf8')
    await writeFile(file, JSON.stringify({ ...JSON.parse(original), result: undefined }))
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.restore(), /invalid component operation record/)
      assert.deepEqual(host.components(), [])
    })
    await host.close()
    await writeFile(file, original)
    const inventory = join(root, 'server-components', 'active.json')
    const state = JSON.parse(await readFile(inventory, 'utf8'))
    state[0].operation.sha256 = '0'.repeat(64)
    await writeFile(inventory, JSON.stringify(state))
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.restore(), /invalid component operation commit proof/)
      assert.deepEqual(host.components(), [], 'a component without matching operation proof is not activated')
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service restores a held completed deployment and preserves valid operation evidence across restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-held-restore-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
  const first = artifact('held-restore-service', '1.0.0'), next = artifact('held-restore-service', '2.0.0')
  try {
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: first.release.componentId, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(first.release, first.bytes)).version, first.release.version)
    })
    const baseline = host.components()[0]!.installation!
    const planId = 'd'.repeat(64)
    const plan: ServiceDeploymentRequest['host'] = { nodeId: 'server', role: 'server', requiresConfirmation: false, components: [
      { release: next.release, baseline, change: true, enabled: true },
    ] }
    const preparationId = sha256(Buffer.from(JSON.stringify({ planId, host: plan })))
    await observedOperation(flow, () => traces, { name: 'service.deployment.prepare', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.prepared' }, async (assert: Assertions) => {
      assert.equal((await host.prepareDeployment({ planId, preparationId, host: plan, holdUntilReleased: true,
        artifacts: { [next.release.sha256]: next.bytes.toString('base64') } })).phase, 'ready')
    })
    await observedOperation(flow, () => traces, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'completed' } }, async (assert: Assertions) => {
      const completed = await host.executeDeployment(preparationId)
      assert.equal(completed.phase, 'completed')
      assert.equal(completed.admitted, false)
      assert.equal(completed.installations[first.release.componentId]!.version, next.release.version)
    })
    await observedOperation(flow, () => traces, { name: 'service.deployment.restore', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'rolled-back' } }, async (assert: Assertions) => {
      const restored = await host.restoreDeployment(preparationId)
      assert.equal(restored.phase, 'rolled-back')
      assert.equal(restored.admitted, false)
      const upgrade = restored.operations.find(operation => operation.action === 'upgrade')!
      const recovery = restored.operations.find(operation => operation.action === 'restore')!
      assert.equal(recovery.status, 'completed')
      assert.equal(recovery.guard!.restoreOf, upgrade.id)
      assert.equal(recovery.installation!.version, first.release.version)
      assert.equal(recovery.installation!.operationId, recovery.id)
      assert.equal(recovery.result!.version, first.release.version)
      assert.deepEqual(JSON.parse(await readFile(join(root, 'server-components', 'operations', `${recovery.id}.json`), 'utf8')), recovery)
    })
    await observedOperation(flow, () => traces, { name: 'service.deployment.admit', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.admitted' }, async (assert: Assertions) => {
      assert.equal((await host.admitDeployment(preparationId)).admitted, true)
      assert.equal(await host.call(first.release.componentId, {}), first.release.version)
    })
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal((await host.deployment(preparationId)).phase, 'rolled-back')
      assert.equal(await host.call(first.release.componentId, {}), first.release.version)
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service quarantines a failed deployment after verifying it settled at baseline', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-quarantine-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let installing: ServerBundleHost | undefined
  let recovered: ServerBundleHost | undefined
  try {
    const current = artifact('test-service', '1.0.0')
    installing = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal((await installing!.apply(current.release, current.bytes)).version, '1.0.0')
    })
    const baseline = installing.components()[0].installation
    await installing.close()
    installing = undefined

    const planId = 'a'.repeat(64)
    const plan = { nodeId: 'server', role: 'server', requiresConfirmation: false, isolated: [], components: [
      { release: current.release, baseline, change: true, enabled: true },
    ] }
    const preparationId = sha256(Buffer.from(JSON.stringify({ planId, host: plan })))
    const directory = join(root, 'server-components', 'deployments')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, `${preparationId}.json`), JSON.stringify({
      request: { planId, preparationId, holdUntilReleased: true, host: plan }, phase: 'failed',
      installations: { 'test-service': baseline }, operations: [], admitted: false, error: 'plugin test-service failed before committing the candidate',
    }))
    recovered = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.quarantined' }, async (assert: Assertions) => {
      await recovered!.restore()
      await assert.rejects(recovered!.deployment(preparationId), /Service deployment not found/, 'the verified terminal failure is removed from active deployment state')
      assert.equal(recovered!.components()[0].version, '1.0.0', 'the baseline remains the active revision')
      assert.equal(await recovered!.call('test-service', {}), '1.0.0', 'the baseline remains available for business calls')
      assert.equal((await readdir(directory)).includes(`${preparationId}.json`), false)
      const archived = JSON.parse(await readFile(join(directory, 'quarantine', `${preparationId}.json`), 'utf8')) as { error: string }
      assert.equal(archived.error, 'plugin test-service failed before committing the candidate')
    })

    const next = artifact('test-service', '2.0.0')
    const nextPlanId = 'c'.repeat(64)
    const nextPlan: ServiceDeploymentRequest['host'] = { nodeId: 'server', role: 'server', requiresConfirmation: false, isolated: [], components: [
      { release: next.release, baseline: baseline ?? null, change: true, enabled: true },
    ] }
    const nextRequest = { planId: nextPlanId, holdUntilReleased: false, host: nextPlan,
      preparationId: sha256(Buffer.from(JSON.stringify({ planId: nextPlanId, host: nextPlan }))),
      artifacts: { [next.release.sha256]: next.bytes.toString('base64') } }
    await observedOperation(flow, () => traces, { name: 'service.deployment.prepare', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.prepared' }, async (assert: Assertions) => {
      assert.equal((await recovered!.prepareDeployment(nextRequest)).phase, 'ready')
    })
    await observedOperation(flow, () => traces, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'completed' } }, async (assert: Assertions) => {
      const settled = await recovered!.executeDeployment(nextRequest.preparationId)
      assert.equal(settled.phase, 'completed')
      assert.equal(settled.admitted, true, 'a deployment without a hold admits business when it settles')
      assert.equal(await recovered!.call('test-service', {}), '2.0.0')
    })
    await recovered.close()
    recovered = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await recovered!.restore()
      assert.equal(recovered!.components()[0].version, '2.0.0', 'the committed revision survives the restart')
      assert.equal(await recovered!.call('test-service', {}), '2.0.0', 'a quarantined failure cannot close the business gate again')
    })
  } finally {
    if (recovered) await recovered.close()
    if (installing) await installing.close()
    await context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service keeps an unrecovered failed deployment blocking business after restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-unrecovered-'))
  const { context, records: traces } = observedTestContext('service-persistence')
  let installing: ServerBundleHost | undefined
  let recovered: ServerBundleHost | undefined
  try {
    const first = artifact('test-service', '1.0.0')
    const next = artifact('test-service', '2.0.0')
    installing = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal((await installing!.apply(first.release, first.bytes)).version, '1.0.0')
    })
    const baseline = installing.components()[0].installation
    await observedOperation(flow, () => traces, { name: 'service.plugin.apply', componentId: 'test-service', terminal: 'ok', attributes: { version: '2.0.0' } }, async (assert: Assertions) => {
      assert.equal((await installing!.apply(next.release, next.bytes)).version, '2.0.0')
      assert.equal(installing!.components()[0].version, '2.0.0', 'the candidate is the committed revision')
    })
    const committed = installing.components()[0].installation
    await installing.close()
    installing = undefined

    const planId = 'b'.repeat(64)
    const plan = { nodeId: 'server', role: 'server', requiresConfirmation: false, isolated: [], components: [
      { release: next.release, baseline, change: true, enabled: true },
    ] }
    const preparationId = sha256(Buffer.from(JSON.stringify({ planId, host: plan })))
    const directory = join(root, 'server-components', 'deployments')
    await mkdir(directory, { recursive: true })
    const upgradeId = sha256(Buffer.from(`${planId}/test-service`))
    await writeFile(join(directory, `${preparationId}.json`), JSON.stringify({
      request: { planId, preparationId, holdUntilReleased: true, host: plan }, phase: 'failed', admitted: false,
      installations: { 'test-service': committed },
      operations: [{ id: upgradeId, componentId: 'test-service', action: 'upgrade', version: '2.0.0', sha256: next.release.sha256,
        guard: { changeSetId: planId, baseline }, status: 'completed', installation: committed, updatedAt: new Date().toISOString() }],
      error: 'restore failed: plugin test-service could not reinitialize the baseline revision',
    }))
    recovered = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey)
    await observedOperation(flow, () => traces, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.unrecovered' }, async (assert: Assertions) => {
      await recovered!.restore()
      assert.equal((await recovered!.deployment(preparationId)).phase, 'failed', 'the failed record stays queryable')
      await assert.rejects(recovered!.call('test-service', {}), /Service deployment is switching/, 'unrecovered components keep rejecting business')
      assert.equal(recovered!.components()[0].version, '2.0.0', 'the committed candidate is still the running revision')
    })
  } finally {
    if (recovered) await recovered.close()
    if (installing) await installing.close()
    await context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})


flowTest('Service operation evidence reaches Control under its durable identity without changing failed results', { category: 'business' }, async flow => {
  const { createTeamsServer } = await import('../../../../../console/src/server.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-service-operation-evidence-'))
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), businessToken: 'management-test' })
  const app = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management-test', callToken: 'business-test', pg: testPgOptions(), controlUrl: control.url })
  const client = new RemoteBusinessHost(app.url, 'management-test')
  let closed = false
  let records: import('../../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const binding = (name: string, terminal: 'ok' | 'error', status: 'completed' | 'failed') => bindObservedOperation(flow, () => [...records, ...client.records], {
    name, componentId: 'sample-server', terminal,
    parentOperations: [{ name: 'service.remote.request', componentId: 'teams-server' }, { name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'service.component-operation.request', componentId: 'sample-server' }],
    checkpoints: {
      receipt: { event: 'service.operation.receipt', attributes: { status } },
      stored: { event: 'service.operation.receipt', attributes: { status } },
    },
  })
  try {
    const session = await (await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })).json()
    const good = artifact('sample-server', '1.0.0')
    const change = intent('observed-upgrade', good.release)
    const upgrade = binding('service.operation.request', 'ok', 'completed')
    const installed = await upgrade.run(() => client.executeOperation(change, good.release, good.bytes))
    await upgrade.checkpoint('receipt', (assert: Assertions) => { assert.equal(installed.status, 'completed') })
    const bad = artifact('sample-server', '2.0.0', 'async () => version', 'throw new Error("candidate rejected")')
    const failure = intent('observed-failure', bad.release)
    const rejected = binding('service.operation.request', 'error', 'failed')
    const result = await rejected.run(() => client.executeOperation(failure, bad.release, bad.bytes))
    await rejected.checkpoint('receipt', (assert: Assertions) => { assert.equal(result.status, 'failed') })
    const retried = binding('service.operation.request', 'error', 'failed')
    const retriedResult = await retried.run(() => client.executeOperation(failure, bad.release, bad.bytes))
    await retried.checkpoint('receipt', (assert: Assertions) => { assert.deepEqual(retriedResult, result, 'observed retries preserve the original durable result') })
    const rollback = intent('observed-rollback', good.release, 'rollback')
    const restored = binding('service.operation.rollback', 'ok', 'completed')
    const restoredResult = await restored.run(() => client.executeOperation(rollback))
    await restored.checkpoint('receipt', (assert: Assertions) => { assert.equal(restoredResult.status, 'completed') })
    await app.close()
    closed = true
    records = await (await fetch(`${control.url}/api/telemetry`, { headers: { authorization: `Bearer ${session.accessToken}` } })).json()
    for (const [observed, id] of [[upgrade, change.id], [rejected, failure.id], [retried, failure.id], [restored, rollback.id]] as const) {
      await observed.checkpoint('stored', (assert: Assertions) => {
        const persisted = observed.records().filter(record => record.operationId === id && record.name === 'service.component-operation.result')
        assert.equal(persisted.length, 1, 'Control retains the durable result from this exact request')
        if (id === failure.id) {
          assert.equal(persisted[0].status, 'error')
          assert.equal(persisted[0].attributes?.status, 'failed')
          assert.equal(persisted[0].version, '2.0.0')
        }
        assert.ok(records.every(record => !JSON.stringify(record).includes('management-test')))
      })
    }
  } finally { await client.close(); await client.flushObservation(); if (!closed) await app.close(); await control.close(); await rm(root, { recursive: true, force: true }) }
})


caseTest('Service request Trace separates retry attempts while preserving the durable failed receipt', { category: 'trace-contract', reason: 'Verifies failure-result preservation and per-attempt versus durable operation identity.' }, async () => {
  const { assertTraceOperation } = await import('../../../../../engineering/testing/trace.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-service-failed-receipt-'))
  const { context, records } = observedTestContext('failed-receipt-contract')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const bad = artifact('failed-service', '1.0.0', undefined, 'throw new Error("candidate rejected")')
  const request = intent('durable-failure', bad.release)
  try {
    const first = await host.executeOperation(request, bad.release, bad.bytes)
    checkpoint.equal(first.status, 'failed')
    checkpoint.match(first.error!, /candidate rejected/)
    checkpoint.deepEqual(await host.executeOperation(request, bad.release, bad.bytes), first)
    checkpoint.deepEqual(await host.operation(request.id), first)
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
  const spans = records.filter(record => record.kind === 'span' && record.name === 'service.operation.request')
  checkpoint.equal(spans.length, 2)
  checkpoint.notEqual(spans[0].operationId, spans[1].operationId)
  for (const span of spans) {
    checkpoint.equal(span.attributes?.['component.operation.id'], request.id)
    assertTraceOperation(records.filter(record => record.operationId === span.operationId), { name: 'service.operation.request', componentId: 'failed-service', status: 'error' })
    const receipt = records.filter(record => record.operationId === span.operationId && record.name === 'service.operation.receipt')
    checkpoint.equal(receipt.length, 1)
    checkpoint.equal(receipt[0].attributes?.status, 'failed')
    checkpoint.equal(receipt[0].attributes?.['component.operation.id'], request.id)
  }
})

caseTest('Service requests without incoming context do not inherit completed startup Trace', { category: 'trace-contract', reason: 'Verifies that long-lived listeners detach from startup context.' }, async () => {
  const { assertTraceOperation } = await import('../../../../../engineering/testing/trace.js')
  const receiver = await telemetryReceiver()
  const root = await mkdtemp(join(tmpdir(), 'icode-service-start-context-'))
  const app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'business', pg: testPgOptions(), controlUrl: receiver.url })
  try {
    checkpoint.equal((await fetch(`${app.url}/components`, { headers: { authorization: 'Bearer management' } })).status, 200)
  } finally { await app.close(); await receiver.close(); await rm(root, { recursive: true, force: true }) }
  const startup = assertTraceOperation(receiver.records, { name: 'service.host.start', componentId: 'teams-business-host', status: 'ok' })
  const request = assertTraceOperation(receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', status: 'ok' })
  checkpoint.notEqual(startup.traceId, request.traceId)
  checkpoint.equal(request.parentSpanId, undefined)
})

caseTest('Service restore rejects a cyclic dependency instead of starting an arbitrary order', { category: 'unit', reason: 'Restore ordering is a repository-level invariant: a cyclic pair must fail explicitly rather than produce an order that depends on the persisted inventory.' }, async () => {
  const cyclic = (componentId: string, needs: string) => {
    const dependency = { componentId: needs, range: '>=1.0.0 <2.0.0-0' }
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', dependencies: [dependency], files: {
      'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: async () => version });`,
      'contract.json': '{}',
    } }))
    const digest = sha256(bytes)
    const release: ReleaseManifest = { componentId, version: '1.0.0', type: 'feature', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, '1.0.0', digest), publisher: 'test', hostApi: 'server-v1', dependencies: [dependency] }
    return { release, bytes }
  }
  const root = await mkdtemp(join(tmpdir(), 'icode-service-cycle-'))
  const firstContext = observedTestContext('service-persistence').context
  const first = new ServerBundleHost(firstContext, createServerInstallationServices(root), createPluginIsolationObservation)
  let second: ServerBundleHost | undefined
  let secondContext: ReturnType<typeof observedTestContext>['context'] | undefined
  try {
    const a = cyclic('cycle-a', 'cycle-b'), b = cyclic('cycle-b', 'cycle-a')
    await first.apply(a.release, a.bytes)
    await first.apply(b.release, b.bytes)
    await first.close()
    secondContext = observedTestContext('service-persistence').context
    second = new ServerBundleHost(secondContext, createServerInstallationServices(root), createPluginIsolationObservation)
    await checkpoint.rejects(second.restore(), /cycle: cycle-a -> cycle-b -> cycle-a|cycle: cycle-b -> cycle-a -> cycle-b/)
  } finally {
    const failures: unknown[] = []
    try { await second?.close() } catch (error) { failures.push(error) }
    try { await secondContext?.fiber.dispose() } catch (error) { failures.push(error) }
    try { await firstContext.fiber.dispose() } catch (error) { failures.push(error) }
    try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
    if (failures.length) throw new AggregateError(failures, 'cycle restore test cleanup failed')
  }
})

caseTest('Service program retention keeps the disk baseline and proposed revisions within three archives without pruning another in-flight component', {
  category: 'harness', reason: 'Calls the real inventory archive and serialized snapshot writers; the old baseline, next selection and a different uncommitted component retain their physical files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-program-retention-')), inventory = new ServerInstallationInventory(root)
  const revisions = ['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map(version => artifact('retained-service', version))
  const peers = ['1.0.0', '2.0.0'].map(version => artifact('concurrent-service', version))
  const prepare = async (value: ReturnType<typeof artifact>) => inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
  const commit = (current: ReturnType<typeof artifact>, previous: ReturnType<typeof artifact>) => inventory.serializeCommit(() => inventory.persistSnapshot(
    new Map([[current.release.componentId, current], [peers[0]!.release.componentId, peers[0]!]]), new Map([[previous.release.componentId, previous]]), new Map()))
  try {
    for (const value of [...revisions.slice(0, 3), peers[0]!]) await prepare(value)
    await commit(revisions[2]!, revisions[1]!)
    await prepare(revisions[3]!); await prepare(peers[1]!)
    const data = join(root, 'plugins', 'retained-service', 'data', 'private')
    await mkdir(join(data, '..'), { recursive: true }); await writeFile(data, 'preserved business bytes')
    const original = await stat(data, { bigint: true })
    await commit(revisions[3]!, revisions[2]!)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'retained-service'))).sort(), ['1.0.1', '1.0.2', '1.0.3'])
    checkpoint.deepEqual(inventory.programRetention?.deferred, [])
    checkpoint.equal(await readFile(join(root, 'server-components', 'concurrent-service', '2.0.0', 'business.mjs'), 'utf8'), JSON.parse(peers[1]!.bytes.toString()).files['business.mjs'])
    checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'server-components', 'active.json'), 'utf8')).find((item: { componentId: string }) => item.componentId === 'retained-service'),
      { componentId: 'retained-service', version: '1.0.3', previousVersion: '1.0.2' })
    checkpoint.equal((await stat(data, { bigint: true })).ino, original.ino)
    checkpoint.equal(await readFile(data, 'utf8'), 'preserved business bytes')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service program retention defers pending operation and unadmitted deployment archives above three then converges after settlement', {
  category: 'harness', reason: 'Uses real operation records and a frozen Service preparation to protect all unknown-result rollback references; terminal admitted records no longer pin unused history.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-pending-programs-')), inventory = new ServerInstallationInventory(root)
  const revisions = ['1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4'].map(version => artifact('pending-service', version))
  const installed = (value: ReturnType<typeof artifact>) => ({ version: value.release.version, digest: value.release.sha256, artifactSha256: value.release.sha256, enabled: true })
  const commit = (current: ReturnType<typeof artifact>, previous: ReturnType<typeof artifact>) => inventory.serializeCommit(() => inventory.persistSnapshot(
    new Map([[current.release.componentId, current]]), new Map([[previous.release.componentId, previous]]), new Map()))
  try {
    for (const value of revisions.slice(0, 3)) await inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
    await commit(revisions[2]!, revisions[1]!)
    for (const value of revisions.slice(3)) await inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
    const now = '2026-11-10T00:00:00Z'
    const pending: ComponentOperationRecord = { ...intent('original-pending', revisions[3]!.release), guard: { changeSetId: 'original-change', baseline: installed(revisions[0]!) }, status: 'pending-confirmation', createdAt: now, updatedAt: now }
    await inventory.saveOperation(pending)
    const host: ServiceDeploymentRequest['host'] = { nodeId: 'server', role: 'server', requiresConfirmation: false,
      components: [{ release: revisions[4]!.release, baseline: installed(revisions[2]!), enabled: true, change: true }] }
    const planId = sha256(Buffer.from('original-server-plan')), preparationId = sha256(Buffer.from(JSON.stringify({ planId, host })))
    const deployment = { request: { planId, preparationId, holdUntilReleased: true, host }, phase: 'ready', installations: {}, operations: [], admitted: false }
    const directory = join(root, 'server-components', 'deployments'), file = join(directory, preparationId + '.json')
    await mkdir(directory); await writeFile(file, JSON.stringify(deployment))
    await commit(revisions[3]!, revisions[2]!)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'pending-service'))).sort(), revisions.map(value => value.release.version))
    checkpoint.deepEqual(inventory.programRetention?.deferred, [{ componentId: 'pending-service', protectedVersions: 5, limit: 3 }])
    const completed = { ...inventory.installationProof('pending-service', revisions[3]!, () => true, pending), status: 'completed' as const }
    await inventory.saveOperation(completed)
    await writeFile(file, JSON.stringify({ ...deployment, phase: 'completed', admitted: true }))
    await commit(revisions[4]!, revisions[3]!)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'pending-service'))).sort(), ['1.0.2', '1.0.3', '1.0.4'])
    checkpoint.deepEqual(inventory.programRetention?.deferred, [])
    checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).request.preparationId, preparationId, 'retention does not remove or reinterpret deployment history')
    checkpoint.equal(JSON.parse(await readFile(join(root, 'server-components', 'operations', pending.id + '.json'), 'utf8')).status, 'completed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service program retention rejects corrupt archives and proposed digest drift before deleting history or publishing active proofs', {
  category: 'harness', reason: 'Corrupts real stored metadata, artifact and module bytes across two components; complete validation must precede every deletion and preserve the old active inventory and proof map.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-invalid-programs-')), inventory = new ServerInstallationInventory(root)
  const groups = ['a-retained-service', 'z-retained-service'].map(id => ['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map(version => artifact(id, version)))
  const commit = (index: number, overrides?: Map<string, ReturnType<typeof artifact>>, proofs = new Map<string, ComponentOperationRecord>()) => inventory.serializeCommit(() => inventory.persistSnapshot(
    overrides ?? new Map(groups.map(values => [values[index]!.release.componentId, values[index]!])), new Map(groups.map(values => [values[index - 1]!.release.componentId, values[index - 1]!])), proofs))
  try {
    for (const values of groups) for (const value of values.slice(0, 3)) await inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
    const current = groups[0]![2]!, now = '2026-11-10T00:00:00Z'
    const operation: ComponentOperationRecord = { ...intent('original-installed', current.release), status: 'pending-confirmation', createdAt: now, updatedAt: now }
    const proof = inventory.installationProof(current.release.componentId, current, () => true, operation), proofs = new Map([[current.release.componentId, proof]])
    await inventory.saveOperation(proof); await commit(2, undefined, proofs); inventory.adoptProofs(proofs)
    for (const values of groups) { const value = values[3]!; await inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes) }
    const active = await readFile(join(root, 'server-components', 'active.json')), originalProofs = [...inventory.proofs]
    const directory = join(root, 'server-components', groups[1]![0]!.release.componentId, '1.0.0')
    for (const [name, bytes] of [
      ['.host/release.json', JSON.stringify({ ...groups[1]![0]!.release, version: '9.0.0' })],
      ['.host/artifact.json', '{}'], ['business.mjs', 'corrupted module'],
    ]) {
      const file = join(directory, name!), original = await readFile(file)
      await writeFile(file, bytes!)
      await checkpoint.rejects(commit(3))
      checkpoint.deepEqual(await readFile(join(root, 'server-components', 'active.json')), active)
      checkpoint.deepEqual([...inventory.proofs], originalProofs)
      for (const values of groups) checkpoint.deepEqual((await readdir(join(root, 'server-components', values[0]!.release.componentId))).sort(), ['1.0.0', '1.0.1', '1.0.2', '1.0.3'], 'a later invalid component prevents the earlier valid deletion plan from running')
      await writeFile(file, original)
    }
    const wrong = new Map(groups.map(values => [values[3]!.release.componentId, values[3]!]))
    wrong.set(groups[0]![3]!.release.componentId, { ...groups[0]![3]!, release: { ...groups[0]![3]!.release, sha256: '0'.repeat(64) } })
    await checkpoint.rejects(commit(3, wrong), /server artifact sha256 mismatch/)
    checkpoint.deepEqual(await readFile(join(root, 'server-components', 'active.json')), active)
    checkpoint.deepEqual([...inventory.proofs], originalProofs)
    wrong.set(groups[0]![3]!.release.componentId, artifact(groups[0]![3]!.release.componentId, groups[0]![3]!.release.version, 'async () => "different proposed artifact"'))
    await checkpoint.rejects(commit(3, wrong), /proposed Service program artifact differs/)
    checkpoint.deepEqual(await readFile(join(root, 'server-components', 'active.json')), active)
    checkpoint.deepEqual([...inventory.proofs], originalProofs)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service startup sweeps unchanged and inactive program history while preserving the actual previous revision and inventory bytes', {
  category: 'harness', reason: 'Runs the real inventory restore against previously committed membership and subsequently accumulated immutable archives; startup must converge without manufacturing a new installation commit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-startup-programs-')), inventory = new ServerInstallationInventory(root)
  const groups = ['installed-service', 'inactive-service'].map(id => ['1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4'].map(version => artifact(id, version)))
  const prepare = async (value: ReturnType<typeof artifact>) => inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
  try {
    for (const value of groups[0]!.slice(0, 3)) await prepare(value)
    await inventory.serializeCommit(() => inventory.persistSnapshot(new Map([['installed-service', groups[0]![2]!]]), new Map([['installed-service', groups[0]![0]!]]), new Map()))
    for (const value of [...groups[0]!.slice(3), ...groups[1]!]) await prepare(value)
    const active = join(root, 'server-components', 'active.json'), before = await readFile(active), inode = (await stat(active, { bigint: true })).ino
    const data = join(root, 'plugins', 'installed-service', 'data', 'private')
    await mkdir(join(data, '..'), { recursive: true }); await writeFile(data, 'original business data')
    const dataInode = (await stat(data, { bigint: true })).ino
    const toolBytes = Buffer.from('original digest-addressed tool payload'), toolDigest = sha256(toolBytes)
    await installToolBlob(root, { name: 'preserved-tool', version: '1.0.0', platform: `${process.platform}-${process.arch}`, sha256: toolDigest }, toolBytes)
    const toolFile = toolBlobFile(root, toolDigest), toolInode = (await stat(toolFile, { bigint: true })).ino
    const restored = new ServerInstallationInventory(root)
    const revisions = await restored.restore(createServerInstallationServices(root).validateRelease)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'installed-service'))).sort(), ['1.0.0', '1.0.2', '1.0.4'], 'actual previous survives even when it is older than every other archive')
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'inactive-service'))).sort(), ['1.0.2', '1.0.3', '1.0.4'], 'startup includes valid archived components absent from current membership')
    checkpoint.deepEqual(revisions.map(item => [item.current.release.version, item.previous?.release.version]), [['1.0.2', '1.0.0']])
    checkpoint.deepEqual(restored.programRetention?.deferred, [])
    checkpoint.equal(restored.programRetention?.removed.length, 4)
    checkpoint.deepEqual(await readFile(active), before)
    checkpoint.equal((await stat(active, { bigint: true })).ino, inode)
    checkpoint.equal(restored.operations.size, 0)
    checkpoint.equal(restored.proofs.size, 0)
    checkpoint.equal((await stat(data, { bigint: true })).ino, dataInode)
    checkpoint.equal(await readFile(data, 'utf8'), 'original business data')
    checkpoint.deepEqual(await readFile(toolFile), toolBytes)
    checkpoint.equal((await stat(toolFile, { bigint: true })).ino, toolInode, 'the official tools cache is a reserved root entry, not a program component')
    const second = new ServerInstallationInventory(root)
    await second.restore(createServerInstallationServices(root).validateRelease)
    checkpoint.deepEqual(second.programRetention?.removed, [], 'a repeated startup is idempotent without a synthetic commit')
    checkpoint.deepEqual(await readFile(active), before)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service program retention preserves historical declarations while active and previous revisions require the current contract', {
  category: 'harness', reason: 'Materializes complete legacy-dependency archives beside valid installed revisions, exercises startup and commit pruning above three, then selects the same retained archive as current and previous to verify strict activation admission.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-archived-declarations-')), inventory = new ServerInstallationInventory(root)
  const id = 'historical-service', previous = artifact(id, '0.9.0'), current = artifact(id, '1.0.0'), next = artifact(id, '1.1.0')
  const history = Array.from({ length: 5 }, (_, index) => {
    const original = artifact(id, `0.0.${index + 1}`), dependencies = [{ componentId: 'historical-provider', version: '0.0.1' }]
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(original.bytes.toString()), dependencies })), digest = sha256(bytes)
    const release: ReleaseManifest = JSON.parse(JSON.stringify({ ...original.release, dependencies, sha256: digest, signature: signRelease(keys.privateKey, id, original.release.version, digest) }))
    return { release, bytes }
  })
  const prepare = (value: ReturnType<typeof artifact>) => inventory.prepareFiles(join(root, 'server-components', id, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
  const commit = (value: ReturnType<typeof artifact>, baseline: ReturnType<typeof artifact>) => inventory.serializeCommit(() => inventory.persistSnapshot(new Map([[id, value]]), new Map([[id, baseline]]), new Map()))
  const validate = createServerInstallationServices(root).validateRelease
  try {
    await prepare(previous); await prepare(current); await commit(current, previous)
    for (const value of history) await prepare(value)
    const active = join(root, 'server-components', 'active.json'), selected = await readFile(active)
    const restored = new ServerInstallationInventory(root)
    await restored.restore(validate)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', id))).sort(), ['0.0.5', '0.9.0', '1.0.0'])
    checkpoint.equal(restored.programRetention?.removed.length, 4)
    checkpoint.deepEqual(await readFile(active), selected)
    const legacy = history.at(-1)!
    checkpoint.throws(() => validate(legacy.release, legacy.bytes), /invalid, duplicate or self dependency/)
    await checkpoint.rejects(inventory.readRevision(id, legacy.release.version, validate), /invalid, duplicate or self dependency/)
    for (const selection of [
      [{ componentId: id, version: legacy.release.version }],
      [{ componentId: id, version: current.release.version, previousVersion: legacy.release.version }],
    ]) {
      const rejected = Buffer.from(JSON.stringify(selection)); await writeFile(active, rejected)
      await checkpoint.rejects(new ServerInstallationInventory(root).restore(validate), /invalid, duplicate or self dependency/)
      checkpoint.deepEqual(await readFile(active), rejected)
      checkpoint.deepEqual((await readdir(join(root, 'server-components', id))).sort(), ['0.0.5', '0.9.0', '1.0.0'], 'failed activation admission must not prune any archive')
      await writeFile(active, selected)
    }
    for (const value of history) await prepare(value)
    for (const [value, baseline] of [[legacy, current], [current, legacy]] as const) {
      await checkpoint.rejects(commit(value, baseline), /invalid, duplicate or self dependency/)
      checkpoint.deepEqual(await readFile(active), selected)
      checkpoint.deepEqual((await readdir(join(root, 'server-components', id))).sort(), [...history.map(item => item.release.version), '0.9.0', '1.0.0'], 'rejected current or previous declarations must preserve every history archive')
    }
    await prepare(next); await commit(next, current)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', id))).sort(), ['0.9.0', '1.0.0', '1.1.0'])
    checkpoint.equal(inventory.programRetention?.removed.length, 5)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service startup retains pending unadmitted and failed recovery references above three without rewriting their records', {
  category: 'harness', reason: 'Restores an unchanged real inventory with a pending guarded operation and independently frozen unadmitted and failed deployments; protected archives may exceed the steady-state limit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-startup-pending-')), inventory = new ServerInstallationInventory(root)
  const revisions = Array.from({ length: 7 }, (_, index) => artifact('startup-pending-service', `1.0.${index}`))
  const installed = (value: ReturnType<typeof artifact>) => ({ version: value.release.version, digest: value.release.sha256, artifactSha256: value.release.sha256, enabled: true })
  const prepare = async (value: ReturnType<typeof artifact>) => inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
  try {
    for (const value of revisions.slice(0, 3)) await prepare(value)
    await inventory.serializeCommit(() => inventory.persistSnapshot(new Map([['startup-pending-service', revisions[2]!]]), new Map([['startup-pending-service', revisions[1]!]]), new Map()))
    for (const value of revisions.slice(3)) await prepare(value)
    const now = '2026-11-10T00:00:00Z'
    const operation: ComponentOperationRecord = { ...intent('startup-pending', revisions[3]!.release), guard: { changeSetId: 'startup-original-change', baseline: installed(revisions[0]!) }, status: 'pending-confirmation', createdAt: now, updatedAt: now }
    await inventory.saveOperation(operation)
    const files = [join(root, 'server-components', 'active.json'), join(root, 'server-components', 'operations', operation.id + '.json')]
    const directory = join(root, 'server-components', 'deployments'); await mkdir(directory)
    for (const [index, phase, admitted] of [[4, 'completed', false], [5, 'failed', true]] as const) {
      const host: ServiceDeploymentRequest['host'] = { nodeId: 'server', role: 'server', requiresConfirmation: false,
        components: [{ release: revisions[index]!.release, baseline: installed(revisions[2]!), enabled: true, change: true }] }
      const planId = sha256(Buffer.from('startup-original-' + phase)), preparationId = sha256(Buffer.from(JSON.stringify({ planId, host })))
      const file = join(directory, preparationId + '.json')
      await writeFile(file, JSON.stringify({ request: { planId, preparationId, holdUntilReleased: true, host }, phase, admitted, installations: {}, operations: [] }))
      files.push(file)
    }
    const before = await Promise.all(files.map(async file => ({ file, bytes: await readFile(file), ino: (await stat(file, { bigint: true })).ino })))
    const restored = new ServerInstallationInventory(root)
    await restored.restore(createServerInstallationServices(root).validateRelease)
    checkpoint.deepEqual((await readdir(join(root, 'server-components', 'startup-pending-service'))).sort(), revisions.slice(0, 6).map(value => value.release.version))
    checkpoint.deepEqual(restored.programRetention?.deferred, [{ componentId: 'startup-pending-service', protectedVersions: 6, limit: 3 }])
    checkpoint.deepEqual(restored.operations.get(operation.id), operation)
    for (const item of before) {
      checkpoint.deepEqual(await readFile(item.file), item.bytes)
      checkpoint.equal((await stat(item.file, { bigint: true })).ino, item.ino)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Service startup validates all archived components before deleting any history and rejects damaged or redirected old revisions', {
  category: 'harness', reason: 'Damages a later inactive archive after an earlier component has a valid deletion plan, then redirects that component; every failed startup must preserve the complete program history and original active bytes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-startup-invalid-')), inventory = new ServerInstallationInventory(root)
  const groups = ['a-startup-service', 'z-startup-service'].map(id => ['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map(version => artifact(id, version)))
  const prepare = async (value: ReturnType<typeof artifact>) => inventory.prepareFiles(join(root, 'server-components', value.release.componentId, value.release.version), value.release, JSON.parse(value.bytes.toString()).files, value.bytes)
  try {
    for (const value of groups[0]!.slice(0, 3)) await prepare(value)
    await inventory.serializeCommit(() => inventory.persistSnapshot(new Map([['a-startup-service', groups[0]![2]!]]), new Map([['a-startup-service', groups[0]![1]!]]), new Map()))
    await prepare(groups[0]![3]!); for (const value of groups[1]!) await prepare(value)
    const active = join(root, 'server-components', 'active.json'), originalActive = await readFile(active)
    const unchanged = async () => {
      checkpoint.deepEqual(await readFile(active), originalActive)
      for (const values of groups) checkpoint.deepEqual((await readdir(join(root, 'server-components', values[0]!.release.componentId))).sort(), ['1.0.0', '1.0.1', '1.0.2', '1.0.3'])
    }
    const restore = () => new ServerInstallationInventory(root).restore(createServerInstallationServices(root).validateRelease)
    const revision = join(root, 'server-components', 'z-startup-service', '1.0.0')
    for (const [name, damaged] of [['.host/release.json', JSON.stringify({ ...groups[1]![0]!.release, version: '9.0.0' })],
      ['.host/release.json', JSON.stringify({ ...groups[1]![0]!.release, dependencies: [{ componentId: 'different-provider', version: '1.0.0' }] })],
      ['.host/artifact.json', '{}'], ['business.mjs', 'damaged archived module']]) {
      const file = join(revision, name!), bytes = await readFile(file)
      await writeFile(file, damaged!)
      await checkpoint.rejects(restore())
      await unchanged()
      await writeFile(file, bytes)
    }
    const directory = join(root, 'server-components', 'z-startup-service'), original = join(root, 'original-z-startup-service')
    await rename(directory, original); await symlink(original, directory, 'junction')
    await checkpoint.rejects(restore(), /redirected or not a directory/)
    await unchanged()
    await rm(directory); await rename(original, directory)
    await writeFile(active, JSON.stringify([{ componentId: 'a-startup-service', version: '9.0.0' }]))
    await checkpoint.rejects(restore(), /ENOENT/)
    for (const values of groups) checkpoint.deepEqual((await readdir(join(root, 'server-components', values[0]!.release.componentId))).sort(), ['1.0.0', '1.0.1', '1.0.2', '1.0.3'], 'invalid current inventory is rejected before the sweep starts')
  } finally { await rm(root, { recursive: true, force: true }) }
})
