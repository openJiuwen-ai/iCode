// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sha256 } from '../../../release/src/releases.js'
import { materializeNpmRelease, verifyHistoricalNpmEvidence } from '../../../release/npm-publication.js'
import { checkedReleaseCombination, combinationId, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import type { CombinationMember } from '../../../release/contracts/release-combination.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { randomBytes, createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTarArchive as create, extractTarSafely } from '../../../../framework/shared/archive/safe-tar.js'
import { tarHeader } from '../../../testing/tar-fixtures.js'
import { gzipSync } from 'node:zlib'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { publishNpmPackage } from '../../../../framework/shared/http/npm-publish.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../testing/flow-test.js'
import { downloadNpmTarball, readNpmArtifactReference, fetchNpmArtifact, readNpmInstallationArtifact, publishNpmArtifact, resumeNpmCandidate, type NpmArtifactRef, type NpmArtifactMetadata } from '../../../release/src/npm-artifacts.js'


async function freezeFixture<T extends NpmArtifactMetadata>(source: string, metadata: T, artifact: string) {
  const bytes = await readFile(join(source, artifact))
  const sourceIdentity = { ref: 'fixture', commit: 'a'.repeat(40) }
  const description = Buffer.from(JSON.stringify({ componentId: metadata.componentId, version: metadata.version,
    ...(metadata.kind === 'component' ? { hostApi: metadata.hostApi, dependencies: metadata.dependencies } : {}),
    artifact, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, source: sourceIdentity }))
  await writeFile(join(source, 'release.json'), description)
  return { ...metadata, publication: { source: sourceIdentity, metadataSha256: createHash('sha256').update(description).digest('hex') } }
}

flowTest('independent official Skill uses the component registry and frozen export without becoming a Core plugin', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const { packBuiltinSkill } = await import('../../../release/build/builtin-skills.js')
    const { skillDigest } = await import('../../../../framework/shared/plugin-validation/builtin-skills.js')
    const { BuiltinSkillStore } = await import('../../../../framework/client/installation/src/builtin-skill-store.js')
    const artifact = await packBuiltinSkill(process.cwd(), 'teams-collaboration', '1.0.0'), bytes = Buffer.from(JSON.stringify(artifact))
    const directory = join(test.root, 'skill-source')
    await mkdir(directory)
    await writeFile(join(directory, 'artifact.json'), bytes)
    const metadata = await freezeFixture(directory, { kind: 'component', componentId: artifact.componentId, version: artifact.version, hostApi: artifact.hostApi, dependencies: artifact.dependencies }, 'artifact.json')
    const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
      const result = await publishNpmArtifact(test.config, { metadata, source: directory })
      assert.equal(result.name, '@icode-teams/component-skill-teams-collaboration')
      assert.equal(result.version, '1.0.0'); assert.equal(result.releaseFormat, 2); assert.ok(result.description)
      return result
    })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const prepared = await fetchNpmArtifact(test.config, reference, join(test.root, 'download'))
      const downloaded = await readFile(join(prepared.payload, 'artifact.json'))
      assert.deepEqual(downloaded, bytes)
      const store = new BuiltinSkillStore(join(test.root, 'core'))
      const release: ReleaseManifest = { componentId: artifact.componentId, version: artifact.version, type: 'skill', hostApi: artifact.hostApi,
        dependencies: artifact.dependencies, publisher: 'icode-teams-official', artifact: 'artifact.json', size: downloaded.length, sha256: skillDigest(downloaded), npmArtifact: reference }
      await store.activate(await store.prepare(release, downloaded), release)
      assert.equal((await store.components())[0]!.type, 'skill')
      assert.equal((await store.skills())[0]!.artifact.name, 'teams-collaboration')
      assert.equal(Object.hasOwn((await store.skills())[0]!.artifact, 'business'), false)
    })
  } finally { await test.close() }
})

caseTest('frozen combinations validate same-host, cross-host and optional dependencies without a registry', {
  category: 'unit', reason: 'Exercises dependency range, host and graph constraints independently of network resolution.',
}, () => {
  const source = { ref: 'test', commit: 'a'.repeat(40) }, createdAt = new Date().toISOString()
  const member = (componentId: string, hostApi: string, dependencies: CombinationMember['dependencies'] = []): CombinationMember => ({
    componentId, version: '1.0.0', hostApi, dependencies, source, builtAt: createdAt, sha256: 'b'.repeat(64), metadataSha256: 'c'.repeat(64),
  })
  const check = (...members: CombinationMember[]) => {
    const content = { schemaVersion: 2 as const, source, scope: 'catalog', createdAt, operationKey: 'd'.repeat(64), projectDefault: false, members, runtimes: [] }
    return checkedReleaseCombination({ ...content, id: combinationId(content) })
  }
  const range = '>=1.0.0 <2.0.0-0'
  for (const [hostApi, other, host] of [['6', 'server-v2', 'service'], ['server-v2', '6', 'core']] as const) {
    const local = { componentId: 'local', range }, remote = { componentId: 'remote', range, host }
    const consumer = member('consumer', hostApi, [local, remote]), peer = member('local', hostApi), provider = member('remote', other)
    checkpoint.equal(check(consumer, peer, provider).members.length, 3)
    checkpoint.throws(() => check(consumer, provider), /missing or conflicting/)
    checkpoint.throws(() => check(consumer, peer), /missing or conflicting/)
    checkpoint.throws(() => check(consumer, member('local', other), provider), /host mismatch/)
    checkpoint.throws(() => check(consumer, peer, member('remote', hostApi)), /host mismatch/)
    checkpoint.throws(() => check(consumer, member('local', hostApi, [{ componentId: 'consumer', range }]), provider), /cycle/)
    const optional = member('consumer', hostApi, [{ ...local, optional: true }, { ...remote, optional: true }])
    checkpoint.equal(check(optional).members.length, 1)
    checkpoint.equal(check(optional, peer, provider).members.length, 3)
    checkpoint.throws(() => check(optional, { ...peer, version: '2.0.0' }), /missing or conflicting/)
    checkpoint.throws(() => check(optional, { ...provider, version: '2.0.0' }), /missing or conflicting/)
  }
})

flowTest('optional peer declarations survive publication and frozen Core and Service installation', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    for (const [host, hostApi] of [['core', '4'], ['service', 'server-v2']] as const) {
      const dependency = { componentId: `${host}-optional-provider`, range: '>=1.0.0 <2.0.0-0', optional: true as const, actions: ['template.read'] }
      const source = join(test.root, `${host}-consumer`)
      await mkdir(source)
      await writeFile(join(source, 'artifact.json'), '{}')
      const metadata = await freezeFixture(source, { kind: 'component', componentId: `${host}-consumer`, version: '1.0.0', hostApi, dependencies: [dependency] }, 'artifact.json')
      await test.operation('publish', 'error', async (assert: Assertions) => {
        await assert.rejects(publishNpmArtifact(test.config, { metadata: { ...metadata, dependencies: [{ ...dependency, actions: ['template.write'] }] }, source }), /release dependencies do not match/)
      })
      const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
        const result = await publishNpmArtifact(test.config, { metadata, source })
        assert.ok(result.description?.sha256)
        return result
      })
      await test.operation('fetch', 'ok', async (assert: Assertions) => {
        const result = await fetchNpmArtifact(test.config, reference, join(test.root, 'prepared'))
        const manifest = JSON.parse(await readFile(join(result.directory, 'package.json'), 'utf8'))
        assert.deepEqual(result.metadata, metadata)
        assert.deepEqual(JSON.parse(await readFile(join(result.payload, 'release.json'), 'utf8')).dependencies, [dependency])
        assert.deepEqual(manifest.peerDependenciesMeta, { [`@icode-teams/component-${dependency.componentId}`]: { optional: true } })
      })
    }
  } finally { await test.close() }
})

flowTest('fresh Core and Service releases install immediately with cold and warm caches while frozen references reject version changes', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    for (const [host, hostApi] of [['core', '4'], ['service', 'server-v2']] as const) {
      const source = join(test.root, `${host}-fresh`), componentId = `${host}-fresh`
      await mkdir(source)
      await writeFile(join(source, 'artifact.json'), '{}')
      const references: NpmArtifactRef[] = []
      for (const version of ['1.0.0-test.1', '1.0.0-test.2']) {
        const metadata = await freezeFixture(source, { kind: 'component', componentId, version, hostApi, dependencies: [] }, 'artifact.json')
        references.push(await publishNpmArtifact(test.config, { metadata, source }))
      }
      const [selected, unselected] = references as [NpmArtifactRef, NpmArtifactRef]
      const cold = { ...test.config, cache: join(test.root, host + '-cold-cache') }
      for (const config of [cold, cold, { ...cold, cache: join(test.root, host + '-another-cold-cache') }]) {
        await test.operation('fetch', 'ok', async (assert: Assertions) => {
          const prepared = await fetchNpmArtifact(config, selected, test.root)
          assert.equal(prepared.metadata.version, selected.version)
          assert.equal(prepared.metadata.componentId, componentId)
          assert.deepEqual(await readFile(join(prepared.payload, 'artifact.json')), Buffer.from('{}'))
          await rm(prepared.directory, { recursive: true })
        })
      }
      await test.operation('fetch', 'error', async (assert: Assertions) => {
        const staging = join(test.root, host + '-rejected')
        await assert.rejects(fetchNpmArtifact(cold, { ...selected, version: unselected.version }, staging), /identity mismatch/)
        assert.deepEqual(await readdir(staging), [])
      })
      await flow.precondition(host + ' retains immutable historical lock evidence offline', (assert: Assertions) => {
        const source = { ref: 'fixture', commit: 'a'.repeat(40) }
        const lockfile = JSON.stringify({ importers: { '.': { dependencies: { [selected.name]: { specifier: selected.version, version: selected.version } } } },
          packages: { [selected.name + '@' + selected.version]: { resolution: { integrity: selected.integrity } } } })
        const lock = { schemaVersion: 1, host, pnpmVersion: '11.19.0', roots: [selected], lockfile, sha256: sha256(Buffer.from(lockfile)) } as const
        const content = { schemaVersion: 2 as const, scope: 'catalog', operationKey: 'b'.repeat(64), projectDefault: false, createdAt: new Date().toISOString(), source,
          members: [{ componentId, version: selected.version, hostApi, dependencies: [], source, builtAt: new Date().toISOString(), npmArtifact: selected,
            sha256: sha256(Buffer.from('{}')), metadataSha256: 'c'.repeat(64) }], runtimes: [], npmLocks: [{ ...lock, roots: [selected] }] }
        const check = (value: typeof content) => checkedReleaseCombination({ ...value, id: combinationId(value) })
        assert.deepEqual(check(content).npmLocks, content.npmLocks)
        verifyHistoricalNpmEvidence(check(content))
        for (const changed of [lockfile.replace(selected.version, unselected.version), lockfile.replace(selected.integrity, unselected.integrity)]) {
          const forged = { ...lock, roots: [selected], lockfile: changed, sha256: sha256(Buffer.from(changed)) }
          assert.throws(() => verifyHistoricalNpmEvidence(check({ ...content, npmLocks: [forged] })), /historical npm resolution/)
        }
        assert.throws(() => check({ ...content, npmLocks: [{ ...lock, roots: [unselected] }] }), /historical host roots/)
        assert.throws(() => check({ ...content, npmLocks: [{ ...lock, roots: [selected], lockfile: lockfile + ' ' }] }), /historical host lock/)
      })
    }
  } finally { await test.close() }
})

flowTest('npm component publication preserves payload bytes and modes, frozen versions and immutable identities', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const source = join(test.root, 'source')
    await mkdir(join(source, 'nested'), { recursive: true })
    await writeFile(join(source, 'nested', 'worker.js'), 'export const version = 1\n')
    await writeFile(join(source, '.payload-config'), 'included, not silently filtered by npm packlist\n')
    await chmod(join(source, 'nested', 'worker.js'), 0o751)
    await writeFile(join(source, 'artifact.json'), 'fixture component content')
    const metadata = await freezeFixture(source, { kind: 'component' as const, componentId: 'test-worker', version: '0.0.3-test.2', hostApi: '4', dependencies: [{ componentId: 'account-access', range: '>=0.0.3-test.2 <1.0.0-0' }] }, 'artifact.json')
    const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
      const result = await publishNpmArtifact(test.config, { metadata, source })
      assert.equal(result.name, '@icode-teams/component-test-worker')
      assert.equal(result.version, metadata.version)
      assert.match(result.integrity, /^sha512-/)
      return result
    })
    await writeFile(join(source, 'nested', 'worker.js'), 'attempted same-version overwrite\n')
    await test.operation('publish', 'error', async (assert: Assertions) => {
      await assert.rejects(publishNpmArtifact(test.config, { metadata, source }), { statusCode: 409 })
    })
    await writeFile(join(source, 'nested', 'worker.js'), 'export const version = 2\n')
    await test.operation('publish', 'ok', async (assert: Assertions) => {
      const newer = await publishNpmArtifact(test.config, { metadata: await freezeFixture(source, { ...metadata, version: '0.0.3-test.3' }, 'artifact.json'), source })
      assert.notEqual(newer.integrity, reference.integrity)
    })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const result = await fetchNpmArtifact(test.config, reference, join(test.root, 'prepared'))
      const measured = test.records.flatMap(record => record.kind === 'event' ? [{ name: record.name, attributes: record.attributes }] : (record.events ?? []).map(event => ({ name: event.name, attributes: event.attributes }))).filter(event => event.name === 'artifact.npm.prepared').at(-1)?.attributes
      assert.equal(measured?.contentReads, 5, 'each of four payload files and the manifest is read once during verification')
      const manifest = await readFile(join(result.directory, 'package.json'))
      const payloadBytes = await Promise.all(['.payload-config', 'artifact.json', 'release.json', 'nested/worker.js'].map(path => readFile(join(result.payload, path))))
      const expectedBytes = manifest.length + payloadBytes.reduce((sum, bytes) => sum + bytes.length, 0)
      assert.equal(measured?.contentBytes, expectedBytes, 'frozen proof and boundary checks use the same private index')
      console.log(`Artifact verification: 5 content reads / ${expectedBytes} bytes; previous passes required 12 reads`)
      assert.equal(await readFile(join(result.payload, 'nested', 'worker.js'), 'utf8'), 'export const version = 1\n')
      assert.equal(await readFile(join(result.payload, '.payload-config'), 'utf8'), 'included, not silently filtered by npm packlist\n')
      if (process.platform !== 'win32') assert.equal((await stat(join(result.payload, 'nested', 'worker.js'))).mode & 0o777, 0o751)
      assert.deepEqual(result.metadata, metadata)
    })
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      const invalid = { ...reference, integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}` }
      const destination = join(test.root, 'rejected')
      await assert.rejects(fetchNpmArtifact(test.config, invalid, destination), /integrity|checksum|EINTEGRITY/i)
      assert.deepEqual(await readdir(destination), [])
    })
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(fetchNpmArtifact(test.config, { ...reference, tarball: 'https://registry.npmjs.org/other.tgz' }, join(test.root, 'wrong-source')), /explicit registry/)
    })
  } finally { await test.close() }
})

flowTest('concurrent same-version publications keep the winning bytes', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const version = '0.0.3-test.71'
    const sources = await Promise.all(['branch-a', 'branch-b'].map(async (branch) => {
      const source = join(test.root, branch)
      await mkdir(source)
      await writeFile(join(source, 'artifact.json'), JSON.stringify({ branch }))
      const metadata = await freezeFixture(source, { kind: 'component', componentId: 'concurrent-worker', version, hostApi: '4', dependencies: [] }, 'artifact.json')
      return { branch, source, metadata }
    }))
    const prechecks = await Promise.all(sources.map(() => fetch(new URL('@icode-teams%2fcomponent-concurrent-worker', test.config.registry))))
    for (const response of prechecks) if (response.status !== 404) throw new Error(`same-version precheck expected empty registry: ${response.status}`)
    const results = await Promise.allSettled(sources.map(({ source, metadata }) => publishNpmArtifact(test.config, { source, metadata })))
    const winners = results.filter((result): result is PromiseFulfilledResult<NpmArtifactRef> => result.status === 'fulfilled')
    const losers = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      assert.equal(winners.length, 1)
      assert.equal(losers.length, 1)
      assert.equal((losers[0]!.reason as { statusCode?: number }).statusCode, 409)
      const winningIndex = results.findIndex(result => result.status === 'fulfilled')
      const downloaded = await fetchNpmArtifact(test.config, winners[0]!.value, join(test.root, 'concurrent-downloaded'))
      assert.equal(await readFile(join(downloaded.payload, 'artifact.json'), 'utf8'), JSON.stringify({ branch: sources[winningIndex]!.branch }))
    })
  } finally { await test.close() }
})

flowTest('npm installation publication returns the original opaque archive for the existing installer', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const source = join(test.root, 'server-install.zip'), bytes = randomBytes(1024 * 1024)
    await writeFile(source, bytes)
    const metadata = { kind: 'installation' as const, componentId: 'server-linux-x64', version: '2.0.0-test.1', platform: 'linux-x64', filename: 'server-install.zip' }
    const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
      const result = await publishNpmArtifact(test.config, { metadata, source })
      assert.equal(result.name, '@icode-teams/installation-server-linux-x64')
      return result
    })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const result = await fetchNpmArtifact(test.config, reference, join(test.root, 'prepared'))
      assert.deepEqual(await readFile(join(result.payload, metadata.filename)), bytes)
      assert.deepEqual(result.metadata, metadata)
    })
  } finally { await test.close() }
})

flowTest('operator CLI component publication exposes the icode-teams-control npm binary', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow, { githubOidc: true })
  try {
    const source = join(test.root, 'control-cli')
    await mkdir(source)
    await writeFile(join(source, 'icode-teams-control.js'), '#!/usr/bin/env node\nconsole.log("control-ready")\n', { mode: 0o755 })
    const metadata = await freezeFixture(source, { kind: 'component', componentId: 'control-cli', version: '1.0.0-test.1', hostApi: 'operator-cli-v1', dependencies: [] }, 'icode-teams-control.js')
    const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
      const value = await publishNpmArtifact(test.config, { metadata, source })
      assert.equal(value.name, '@icode-teams/component-control-cli')
      return value
    })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const result = await fetchNpmArtifact(test.config, reference, join(test.root, 'prepared-cli'))
      const output = await import('node:child_process').then(({ execFile }) => new Promise<string>((resolve, reject) => execFile(process.execPath,
        [join(result.payload, 'icode-teams-control.js')], (error, stdout) => error ? reject(error) : resolve(stdout))))
      assert.equal(output, 'control-ready\n')
      const packageRoot = join(test.root, 'package-check')
      const file = join(test.root, 'package-check.tgz')
      await downloadNpmTarball(test.config, reference, file)
      await mkdir(packageRoot)
      await extractTarSafely({ file, cwd: packageRoot, label: 'operator CLI', allowedPrefixes: ['package'] })
      assert.deepEqual(JSON.parse(await readFile(join(packageRoot, 'package/package.json'), 'utf8')).bin, { 'icode-teams-control': 'payload/icode-teams-control.js' })
    })
  } finally { await test.close() }
})

flowTest('candidate recovery publishes a missing version when the package already has history', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow, { githubOidc: true })
  try {
    const source = join(test.root, 'server-install.zip')
    await writeFile(source, randomBytes(1024))
    const publication = { source: { ref: 'main', commit: 'a'.repeat(40) }, metadataSha256: 'b'.repeat(64) }
    const metadata = { kind: 'installation' as const, componentId: 'server-install', version: '2.0.0-test.1', platform: 'linux-x64', filename: 'server-install.zip', publication }
    await publishNpmArtifact(test.config, { metadata, source })
    await test.operation('publish', 'ok', async (assert: Assertions) => {
      const resumed = await resumeNpmCandidate(test.config, { metadata: { ...metadata, version: '2.0.0-test.2' }, source })
      assert.equal(resumed.version, '2.0.0-test.2')
      assert.equal((await fetchNpmArtifact(test.config, resumed, join(test.root, 'resumed'))).metadata.version, '2.0.0-test.2')
    })
  } finally { await test.close() }
})

for (const defect of ['identity', 'payload', 'inventory'] as const) flowTest(`npm extraction rejects ${defect} mismatch even with valid outer integrity and removes staging`, { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const packageRoot = join(test.root, 'package'), payload = join(packageRoot, 'payload'), bytes = Buffer.from('fixture payload')
    await mkdir(payload, { recursive: true })
    await writeFile(join(payload, 'worker.js'), bytes)
    if (defect === 'inventory') await writeFile(join(payload, 'undeclared.js'), 'not in inventory')
    const name = '@icode-teams/component-invalid', version = '1.0.0'
    const frozen = await freezeFixture(payload, { kind: 'component', componentId: 'invalid', version, hostApi: '4', dependencies: [] }, 'worker.js')
    const manifest = { name, version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2,
      metadata: { ...frozen, componentId: defect === 'identity' ? 'different' : 'invalid' },
      files: [{ path: 'worker.js', sha256: createHash('sha256').update(defect === 'payload' ? 'different' : bytes).digest('hex'), mode: 0o644 }, { path: 'release.json', sha256: frozen.publication.metadataSha256, mode: 0o644 }],
    } }
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify(manifest))
    const archive = join(test.root, 'invalid.tgz')
    await create({ cwd: test.root, file: archive, gzip: true, portable: true }, ['package'])
    const packed = await readFile(archive), options = { registry: test.config.registry, noProxy: '127.0.0.1', timeout: 10_000 }
    await publishNpmPackage(manifest, packed, options)
    const published = await readNpmArtifactReference(test.config, name, version)
    const reference: NpmArtifactRef = { registry: test.config.registry, name, version,
      integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}`, tarball: published.tarball }
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      const destination = join(test.root, 'rejected')
      await assert.rejects(fetchNpmArtifact(test.config, reference, destination), /identity mismatch|digest or inventory mismatch/)
      assert.deepEqual(await readdir(destination), [])
    })
  } finally { await test.close() }
})

flowTest('new-format publication rejects missing frozen descriptions and mismatched content before any candidate upload', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const source = join(test.root, 'unqualified')
    await mkdir(source)
    await writeFile(join(source, 'artifact.json'), '{}')
    const metadata = { kind: 'component' as const, componentId: 'legacy-component', version: '1.0.0-test.1', hostApi: '4', dependencies: [],
      publication: { source: { ref: 'fixture', commit: 'a'.repeat(40) }, metadataSha256: 'b'.repeat(64) } }
    await test.operation('publish', 'error', async (assert: Assertions) => {
      await assert.rejects(publishNpmArtifact(test.config, { source, metadata }), /requires frozen release.json: legacy-component@1\.0\.0-test\.1/)
      assert.equal((await fetch(new URL('@icode-teams%2fcomponent-legacy-component', test.config.registry))).status, 404)
    })
    const qualified = await freezeFixture(source, metadata, 'artifact.json')
    await writeFile(join(source, 'artifact.json'), 'corrupt content')
    await test.operation('publish', 'error', async (assert: Assertions) => {
      await assert.rejects(publishNpmArtifact(test.config, { source, metadata: qualified }), /content digest mismatch: legacy-component@1\.0\.0-test\.1/)
      assert.equal((await fetch(new URL('@icode-teams%2fcomponent-legacy-component', test.config.registry))).status, 404)
    })
  } finally { await test.close() }
})

flowTest('offline assembly materializes the unchanged component and all frozen tool archives from its original npm identity', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const source = join(test.root, 'with-tools'), target = join(test.root, 'offline/component/artifact.json')
    await mkdir(join(source, 'tools'), { recursive: true })
    const bytes = Buffer.from('{"componentId":"tool-provider"}'), tool = Buffer.from('pinned tool archive bytes')
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const release: ReleaseManifest = { componentId: 'tool-provider', version: '1.0.0-test.1', hostApi: 'server-v2', type: 'feature',
      artifact: 'artifact.json', sha256: digest(bytes), size: bytes.length, publisher: 'icode-teams-official', source: { ref: 'fixture', commit: 'a'.repeat(40) },
      tools: [{ name: 'fixture-tool', version: '1.0.0', entry: 'bin.js', platforms: { 'linux-x64': { tarball: 'fixture-tool.tgz', sha256: digest(tool) } } }] }
    await writeFile(join(source, 'artifact.json'), bytes)
    await writeFile(join(source, 'tools/fixture-tool.tgz'), tool)
    const description = releaseSnapshotBytes(release)
    await writeFile(join(source, 'release.json'), description)
    const reference = await test.operation('publish', 'ok', async (assert: Assertions) => {
      const reference = await publishNpmArtifact(test.config, { source, metadata: { kind: 'component', componentId: release.componentId, version: release.version,
        hostApi: release.hostApi, dependencies: [], publication: { source: release.source!, metadataSha256: digest(description) } } })
      assert.equal(reference.version, release.version)
      return reference
    })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      await materializeNpmRelease(test.config, { ...release, npmArtifact: reference }, target)
      assert.deepEqual(await readFile(target), bytes)
      assert.deepEqual(await readFile(join(test.root, 'offline/component/tools/fixture-tool.tgz')), tool)
      assert.equal(reference.version, '1.0.0-test.1')
    })
  } finally { await test.close() }
})

function installationTar(entries: Array<{ path: string; bytes?: Buffer; type?: 'File' | 'Directory' | 'SymbolicLink' | 'Link' | 'FIFO'; size?: number; linkpath?: string }>, truncated = false, padding: Buffer = Buffer.alloc(0), gzip = true) {
  const blocks: Buffer[] = []
  for (const [index, entry] of entries.entries()) {
    const bytes = entry.bytes ?? Buffer.alloc(0)
    const header = tarHeader({ path: entry.path, type: entry.type ?? 'File', mode: 0o644, size: entry.size ?? bytes.length, linkpath: entry.linkpath })
    blocks.push(header, bytes)
    if (!truncated || index < entries.length - 1) blocks.push(Buffer.alloc((512 - bytes.length % 512) % 512))
  }
  if (!truncated) blocks.push(Buffer.alloc(1024))
  const tar = Buffer.concat([...blocks, padding])
  return gzip ? gzipSync(tar) : tar
}

flowTest('bounded installation reads preserve published bytes and metadata without creating staging directories', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    for (const filename of ['records.json', 'catalog.json']) {
      const bytes = Buffer.from(JSON.stringify({ fixture: filename })), source = join(test.root, filename)
      await writeFile(source, bytes)
      const metadata = { kind: 'installation' as const, componentId: `read-${filename.replace('.', '-')}`, version: '1.0.0', platform: 'universal', filename }
      const reference = await publishNpmArtifact(test.config, { source, metadata })
      await test.operation('fetch', 'ok', async (assert: Assertions) => {
        const result = await readNpmInstallationArtifact(test.config, reference, bytes.length)
        assert.deepEqual(result.bytes, bytes)
        assert.deepEqual(result.metadata, metadata)
        assert.equal((await readdir(test.config.cache)).some(name => name.startsWith('npm-artifact-')), false)
      })
      await test.operation('fetch', 'error', async (assert: Assertions) => {
        await assert.rejects(readNpmInstallationArtifact(test.config, reference, bytes.length - 1), /byte budget/)
      })
      await test.operation('fetch', 'error', async (assert: Assertions) => {
        await assert.rejects(readNpmInstallationArtifact(test.config, { ...reference, integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}` }, 1024), /integrity|checksum|EINTEGRITY/i)
      })
      await test.operation('fetch', 'error', async (assert: Assertions) => {
        await assert.rejects(readNpmInstallationArtifact(test.config, { ...reference, tarball: 'https://registry.npmjs.org/foreign.tgz' }, 1024), /explicit registry/)
      })
    }
  } finally { await test.close() }
})

const installationDefects = ['identity', 'metadata', 'digest', 'inventory', 'mode', 'format', 'extra-file', 'missing-file', 'missing-manifest', 'duplicate',
  'absolute-path', 'parent-path', 'backslash-path', 'symlink', 'hardlink', 'unsupported-member', 'truncated', 'oversized-payload', 'oversized-manifest', 'gzip-padding-budget', 'packed-budget', 'gzip-tail', 'tail-member', 'nested-gzip'] as const
for (const defect of installationDefects) flowTest(`bounded installation read rejects ${defect} with valid outer npm integrity`, { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const bytes = Buffer.from('bounded catalog fixture'), name = '@icode-teams/installation-read-invalid', version = '1.0.0'
    const manifest = { name, version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2,
      metadata: { kind: 'installation', componentId: 'read-invalid', version, platform: 'universal', filename: 'records.json' },
      files: [{ path: 'records.json', sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o644 }],
    } }
    if (defect === 'identity') manifest.name = '@icode-teams/installation-different'
    if (defect === 'metadata') manifest.teamsArtifact.metadata.componentId = 'different'
    if (defect === 'digest') manifest.teamsArtifact.files[0]!.sha256 = '0'.repeat(64)
    if (defect === 'inventory') manifest.teamsArtifact.files[0]!.path = 'other.json'
    if (defect === 'mode') manifest.teamsArtifact.files[0]!.mode = 0o1000
    if (defect === 'format') manifest.teamsArtifact.releaseFormat = 1
    const entries: Parameters<typeof installationTar>[0] = [
      { path: 'package/package.json', bytes: Buffer.from(JSON.stringify(manifest) + (defect === 'oversized-manifest' ? ' '.repeat(64 * 1024) : '')) },
      { path: 'package/payload/records.json', bytes },
    ]
    if (defect === 'extra-file') entries.push({ path: 'package/payload/extra.json', bytes })
    if (defect === 'missing-file') entries.pop()
    if (defect === 'missing-manifest') entries.shift()
    if (defect === 'duplicate') entries.push(entries[1]!)
    if (defect === 'absolute-path') entries[1]!.path = '/package/payload/records.json'
    if (defect === 'parent-path') entries[1]!.path = 'package/payload/../records.json'
    if (defect === 'backslash-path') entries[1]!.path = 'package\\payload\\records.json'
    if (defect === 'symlink' || defect === 'hardlink') entries[1] = { path: 'package/payload/records.json', type: defect === 'symlink' ? 'SymbolicLink' : 'Link', linkpath: 'package/package.json' }
    if (defect === 'unsupported-member') entries.push({ path: 'package/pipe', type: 'FIFO' })
    if (defect === 'truncated') entries[1]!.size = bytes.length + 1024
    if (defect === 'oversized-payload') entries[1]!.bytes = Buffer.alloc(1025)
    let packed = installationTar(entries, defect === 'truncated', defect === 'gzip-padding-budget' ? Buffer.alloc(128 * 1024) : defect === 'packed-budget' ? randomBytes(128 * 1024) : Buffer.alloc(0))
    if (defect === 'gzip-tail') packed[packed.length - 8] ^= 1
    if (defect === 'tail-member') packed = installationTar(entries, false, installationTar([{ path: 'package/payload/hidden.json', bytes }], false, Buffer.alloc(0), false))
    if (defect === 'nested-gzip') packed = gzipSync(installationTar(entries, false, Buffer.alloc(128 * 1024)))
    const opts = { registry: test.config.registry, noProxy: '127.0.0.1' }
    const transportManifest = { ...manifest, name, teamsArtifact: { ...manifest.teamsArtifact, releaseFormat: 2 } }
    await publishNpmPackage(transportManifest, packed, opts)
    const published = await readNpmArtifactReference(test.config, name, version)
    const reference: NpmArtifactRef = { registry: test.config.registry, name, version, releaseFormat: 2,
      integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}`, tarball: published.tarball }
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact(test.config, reference, 1024), /identity mismatch|digest or inventory mismatch|inventory|format differs|metadata|archive|member|TAR_|byte budget|package.json|incorrect data check|Z_DATA_ERROR/)
      assert.equal((await readdir(test.config.cache)).some(name => name.startsWith('npm-artifact-')), false)
    })
    if (['identity', 'metadata', 'digest', 'inventory', 'extra-file', 'duplicate', 'absolute-path', 'parent-path', 'backslash-path', 'symlink', 'hardlink', 'unsupported-member'].includes(defect)) {
      await test.operation('fetch', 'error', async (assert: Assertions) => {
        const destination = join(test.root, 'private-staging')
        await assert.rejects(fetchNpmArtifact(test.config, reference, destination), /identity|metadata|digest|inventory|payload|TAR_/)
        assert.deepEqual(await readdir(destination), [], 'invalid private staging is removed')
      })
    }

  } finally { await test.close() }
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

for (const outcome of ['complete', 'wrong-integrity', 'broken-tail'] as const) flowTest(`bounded installation read waits for the complete authenticated transport: ${outcome}`, { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  const firstChunk = deferred(), tail = deferred()
  const bytes = Buffer.from('transport completion fixture'), metadata = { kind: 'installation' as const, componentId: 'read-transport', version: '1.0.0', platform: 'universal', filename: 'records.json' }
  const manifest = { name: '@icode-teams/installation-read-transport', version: metadata.version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata,
    files: [{ path: metadata.filename, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o644 }] } }
  const packed = installationTar([{ path: 'package/package.json', bytes: Buffer.from(JSON.stringify(manifest)) }, { path: 'package/payload/records.json', bytes }])
  const server = createServer(async (_request, response) => {
    response.writeHead(200, { 'content-length': packed.length, 'cache-control': 'public, max-age=600' })
    response.write(packed.subarray(0, -8))
    firstChunk.resolve()
    await tail.promise
    if (outcome === 'broken-tail') response.destroy()
    else response.end(packed.subarray(-8))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture transport did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/`
  const reference: NpmArtifactRef = { registry, name: manifest.name, version: manifest.version, releaseFormat: 2, tarball: `${registry}fixture.tgz`,
    integrity: `sha512-${createHash('sha512').update(outcome === 'wrong-integrity' ? Buffer.from('different frozen bytes') : packed).digest('base64')}` }
  let pending: Promise<unknown> | undefined
  try {
    await test.operation('fetch', outcome === 'complete' ? 'ok' : 'error', async (assert: Assertions) => {
      let settled = false
      const read = readNpmInstallationArtifact({ ...test.config, registry }, reference, 1024)
      pending = read.then(() => { settled = true }, () => { settled = true })
      await firstChunk.promise
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(settled, false, 'a complete tar member set cannot authorize return before the HTTP tail and SRI check')
      assert.equal(test.records.some(record => record.name === 'artifact.npm.prepared'), false)
      tail.resolve()
      if (outcome === 'complete') {
        const actual = await read
        assert.deepEqual(actual.bytes, bytes)
        assert.deepEqual(actual.metadata, metadata)
      } else await assert.rejects(read, outcome === 'wrong-integrity' ? /integrity|checksum|EINTEGRITY/i : /aborted|premature|reset|closed/i)
    })
  } finally {
    tail.resolve()
    await pending
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await test.close()
  }
})

flowTest('bounded installation read cancels an oversized HTTP body before its withheld tail without cache work', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow), closed = deferred()
  const packed = randomBytes(256 * 1024)
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-length': packed.length, 'cache-control': 'public, max-age=600' })
    response.on('close', () => closed.resolve())
    response.write(packed.subarray(0, 128 * 1024))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture transport did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/`
  const reference: NpmArtifactRef = { registry, name: '@icode-teams/installation-read-transport', version: '1.0.0', releaseFormat: 2, tarball: `${registry}large.tgz`,
    integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}` }
  try {
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact({ ...test.config, registry }, reference, 1024), /byte budget/)
      await closed.promise
      assert.equal(test.records.some(record => record.name === 'artifact.npm.prepared'), false)
      await assert.rejects(lstat(test.config.cache), { code: 'ENOENT' })
    })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await test.close()
  }
})

for (const cacheState of ['absent', 'existing-file'] as const) flowTest(`online installation reads remain fresh and concurrent with ${cacheState} cache`, { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow), batch = deferred()
  const bytes = Buffer.from('online bounded fixture'), metadata = { kind: 'installation' as const, componentId: 'read-online', version: '1.0.0', platform: 'universal', filename: 'records.json' }
  const manifest = { name: '@icode-teams/installation-read-online', version: metadata.version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata,
    files: [{ path: metadata.filename, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o644 }] } }
  const packed = installationTar([{ path: 'package/package.json', bytes: Buffer.from(JSON.stringify(manifest)) }, { path: 'package/payload/records.json', bytes }])
  const cache = join(test.root, 'unusable-cache'), originalCache = randomBytes(256)
  if (cacheState === 'existing-file') await writeFile(cache, originalCache)
  let requests = 0, status = 200
  const authorizations: Array<string | undefined> = []
  const rejectedResponses = new Map<number, ReturnType<typeof deferred>>()
  const server = createServer(async (request, response) => {
    const current = ++requests
    authorizations.push(request.headers.authorization)
    if (current === 4) batch.resolve()
    if (current <= 4) await batch.promise
    const code = request.headers.authorization === `Bearer ${token}` ? status : 403
    response.writeHead(code, { 'cache-control': 'public, max-age=600' })
    if (code === 200) response.end(packed)
    else {
      const closed = deferred()
      rejectedResponses.set(current, closed)
      response.on('close', () => closed.resolve())
      response.write('private registry diagnostic must not enter the error')
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture transport did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/scoped/`, token = 'isolated-online-fixture-token'
  const config = { ...test.config, registry, cache, token }
  const reference: NpmArtifactRef = { registry, name: manifest.name, version: manifest.version, releaseFormat: 2,
    tarball: `${registry}fixture.tgz`, integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}` }
  try {
    const concurrent = await Promise.allSettled(Array.from({ length: 4 }, () => test.operation('fetch', 'ok', async (assert: Assertions) => {
      const result = await readNpmInstallationArtifact(config, reference, 1024)
      assert.deepEqual(result.bytes, bytes)
      assert.deepEqual(result.metadata, metadata)
      assert.equal(requests, 4)
      assert.deepEqual(authorizations, Array(4).fill(`Bearer ${token}`))
    })))
    for (const result of concurrent) if (result.status === 'rejected') throw result.reason
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact(config, { ...reference, integrity: `sha512-${Buffer.alloc(64, 9).toString('base64')}` }, 1024), /integrity|checksum|EINTEGRITY/i)
      assert.equal(requests, 5, 'an integrity failure is not retried or served from the existing cache')
    })
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact({ ...config, token: undefined }, reference, 1024), { message: 'npm installation download failed (403)' })
      assert.equal(requests, 6)
      assert.equal(authorizations.at(-1), undefined)
      await rejectedResponses.get(6)!.promise
    })
    for (const code of [401, 404, 503]) await test.operation('fetch', 'error', async (assert: Assertions) => {
      status = code
      const before = requests
      await assert.rejects(readNpmInstallationArtifact(config, reference, 1024), { message: `npm installation download failed (${code})` })
      assert.equal(requests, before + 1, 'each read observes the current HTTP outcome without retries')
      await rejectedResponses.get(before + 1)!.promise
    })
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      const before = requests
      await assert.rejects(readNpmInstallationArtifact(config, { ...reference, tarball: `http://127.0.0.1:${address.port}/outside.tgz` }, 1024), /explicit registry/)
      assert.equal(requests, before, 'credentials are never sent outside the checked registry path')
      if (cacheState === 'existing-file') assert.deepEqual(await readFile(cache), originalCache)
      else await assert.rejects(lstat(cache), { code: 'ENOENT' })
    })
  } finally {
    batch.resolve()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await test.close()
  }
})

caseTest('registry metadata binds the explicit package and version and revalidates cached results', {
  category: 'harness', reason: 'Checks npm HTTP and cache behavior before any artifact enters staging.',
}, async () => {
  let status = 200, body: unknown, path: string | undefined, conditional: string | undefined
  const server = createServer((request, response) => {
    path = request.url
    conditional = request.headers['if-none-match']
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'public, max-age=600', etag: '"current"' })
    response.end(JSON.stringify(body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('registry fixture did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/registry/`, cache = await mkdtemp(join(tmpdir(), 'teams-npm-index-'))
  const config = { registry, cache, noProxy: '127.0.0.1' }, name = '@icode-teams/component-example', version = '1.0.0'
  const dist = { tarball: `${registry}package.tgz`, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` }
  const read = () => readNpmArtifactReference(config, name, version)
  try {
    await checkpoint.rejects(readNpmArtifactReference(config, name, 'latest'), /invalid frozen/)
    await checkpoint.rejects(readNpmArtifactReference(config, '../other', version), /invalid frozen/)
    checkpoint.equal(path, undefined)
    status = 404
    await checkpoint.rejects(read(), { code: 'E404' })
    status = 200
    body = { name, versions: {} }
    await checkpoint.rejects(read(), { code: 'ETARGET' })
    body = { name, versions: { [version]: { name, version: '2.0.0', dist } } }
    await checkpoint.rejects(read(), /identity/)
    body = { name, versions: { [version]: { name, version, dist: { ...dist, tarball: new URL('/other.tgz', registry).href } } } }
    await checkpoint.rejects(read(), /explicit registry/)
    body = { name, versions: { [version]: { name, version, dist } } }
    checkpoint.deepEqual(await read(), { registry, name, version, ...dist })
    checkpoint.equal(path, '/registry/@icode-teams%2fcomponent-example')
    status = 304
    checkpoint.deepEqual(await read(), { registry, name, version, ...dist })
    checkpoint.equal(conditional, '"current"')
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await checkpoint.rejects(read(), /stale|ECONNREFUSED|reset/i)
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(cache, { recursive: true, force: true })
  }
})

flowTest('online installation reads reject redirects before credentials reach another endpoint and close the response', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow), closed = deferred()
  let redirectedRequests = 0, initialRequests = 0, authorization: string | undefined
  const destination = createServer((_request, response) => { redirectedRequests++; response.end('must not be requested') })
  await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve))
  const target = destination.address()
  if (!target || typeof target === 'string') throw new Error('redirect destination did not bind TCP')
  const server = createServer((request, response) => {
    initialRequests++; authorization = request.headers.authorization
    response.on('close', () => closed.resolve())
    response.writeHead(302, { location: `http://127.0.0.1:${target.port}/foreign.tgz` })
    response.write('private redirect body is not an installation')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('redirect source did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/`, token = 'isolated-redirect-fixture-token'
  const reference: NpmArtifactRef = { registry, name: '@icode-teams/installation-read-redirect', version: '1.0.0', releaseFormat: 2,
    tarball: `${registry}fixture.tgz`, integrity: `sha512-${Buffer.alloc(64, 3).toString('base64')}` }
  try {
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact({ ...test.config, registry, token }, reference, 1024), /redirect/)
      await closed.promise
      assert.equal(initialRequests, 1)
      assert.equal(authorization, `Bearer ${token}`)
      assert.equal(redirectedRequests, 0)
      await assert.rejects(lstat(test.config.cache), { code: 'ENOENT' })
    })
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      const config = { ...test.config, registry, token }, staging = join(test.root, 'redirect-staging')
      await assert.rejects(fetchNpmArtifact(config, reference, staging), /redirect/)
      await assert.rejects(readNpmArtifactReference(config, reference.name, reference.version), /redirect/)
      assert.equal(initialRequests, 3)
      assert.equal(authorization, `Bearer ${token}`)
      assert.equal(redirectedRequests, 0)
      assert.deepEqual(await readdir(staging), [])
    })
  } finally {
    for (const transport of [server, destination]) {
      transport.closeAllConnections()
      await new Promise<void>((resolve, reject) => transport.close(error => error ? reject(error) : resolve()))
    }
    await test.close()
  }
})

flowTest('bounded installation reads retain the original eight MiB payload boundary and ordinary tar input', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const bytes = randomBytes(8 * 1024 * 1024), source = join(test.root, 'boundary.json')
    const metadata = { kind: 'installation' as const, componentId: 'read-boundary', version: '1.0.0', platform: 'universal', filename: 'boundary.json' }
    await writeFile(source, bytes)
    const reference = await publishNpmArtifact(test.config, { source, metadata })
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const actual = await readNpmInstallationArtifact(test.config, reference, bytes.length)
      assert.deepEqual(actual.bytes, bytes)
      assert.deepEqual(actual.metadata, metadata)
    })
    const rawBytes = Buffer.from('ordinary tar input'), rawMetadata = { ...metadata, componentId: 'read-tar', filename: 'records.json' }
    const manifest = { name: '@icode-teams/installation-read-tar', version: rawMetadata.version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata: rawMetadata,
      files: [{ path: rawMetadata.filename, sha256: createHash('sha256').update(rawBytes).digest('hex'), mode: 0o751 }] } }
    const packed = installationTar([{ path: 'package/package.json', bytes: Buffer.from(JSON.stringify(manifest)) }, { path: 'package/payload/records.json', bytes: rawBytes }], false, Buffer.alloc(0), false)
    const opts = { registry: test.config.registry, noProxy: '127.0.0.1' }
    await publishNpmPackage(manifest, packed, opts)
    const published = await readNpmArtifactReference(test.config, manifest.name, manifest.version)
    await test.operation('fetch', 'ok', async (assert: Assertions) => {
      const actual = await readNpmInstallationArtifact(test.config, { registry: test.config.registry, name: manifest.name, version: manifest.version, releaseFormat: 2,
        integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}`, tarball: published.tarball }, rawBytes.length)
      assert.deepEqual(actual.bytes, rawBytes)
      assert.deepEqual(actual.metadata, rawMetadata)
    })
  } finally { await test.close() }
})

flowTest('online installation reads retain strict TLS verification even when the ambient environment disables it', { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgp0HHQOEOehABbGUs
RA00VxPblqQWg2j1wcyYQA9kfcKhRANCAATGiK79Okcd4ZGd2Ggn7/U2CI6g8SWi
rQ+FZfxH3Q/DbavoKyJBPlN0aYAUYs4T/AfluOJMFJlHO7J/b4JcZHSz
-----END PRIVATE KEY-----
`
  const cert = `-----BEGIN CERTIFICATE-----
MIIBmjCCAUGgAwIBAgIUO7qq7zP1gXfltKPmKtHKoFgsd3cwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTAyNDA2MTQxMFoYDzIxMjYwOTMw
MDYxNDEwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATGiK79Okcd4ZGd2Ggn7/U2CI6g8SWirQ+FZfxH3Q/DbavoKyJBPlN0
aYAUYs4T/AfluOJMFJlHO7J/b4JcZHSzo28wbTAdBgNVHQ4EFgQUlXxoy+xzY9Xl
vemC4GzfYacP8pIwHwYDVR0jBBgwFoAUlXxoy+xzY9XlvemC4GzfYacP8pIwDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI
zj0EAwIDRwAwRAIgVro3Mm4q/6yVSArXJjbTQl2OoV33CnEN35RpswOPQnICIHVM
1bAKSvvto6wpHIdj9qWY9pDM7Jwy8OZcTsRJy0ej
-----END CERTIFICATE-----
`
  let requests = 0
  const server = createHttpsServer({ key, cert }, (_request, response) => { requests++; response.end('must not be requested') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture TLS transport did not bind TCP')
  const registry = `https://127.0.0.1:${address.port}/`
  const reference: NpmArtifactRef = { registry, name: '@icode-teams/installation-read-tls', version: '1.0.0', releaseFormat: 2,
    tarball: `${registry}fixture.tgz`, integrity: `sha512-${Buffer.alloc(64, 4).toString('base64')}` }
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      await assert.rejects(readNpmInstallationArtifact({ ...test.config, registry }, reference, 1024), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
      assert.equal(requests, 0, 'TLS rejection precedes any authenticated HTTP request')
      await assert.rejects(lstat(test.config.cache), { code: 'ENOENT' })
    })
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await test.close()
  }
})

for (const defect of ['source', 'dependencies', 'size', 'digest', 'extra-root', 'extra-payload', 'peers', 'peer-optionality', 'transitive'] as const) flowTest(`private artifact index rejects frozen component ${defect}`, { category: 'business' }, async flow => {
  const test = await npmRegistryFixture(flow)
  try {
    const name = '@icode-teams/component-private-index', version = '1.0.0'
    const bytes = Buffer.from('private staging main artifact')
    const source = { ref: 'fixture/private-index', commit: 'a'.repeat(40) }
    const release = { componentId: 'private-index', version, hostApi: '4', dependencies: [], source,
      artifact: 'artifact.json', sha256: defect === 'digest' ? '0'.repeat(64) : sha256(bytes), size: bytes.length + (defect === 'size' ? 1 : 0) }
    const description = Buffer.from(JSON.stringify(release))
    const manifest = { name, version,
      ...(defect === 'peers' ? { peerDependencies: { provider: '*' } } : {}),
      ...(defect === 'peer-optionality' ? { peerDependenciesMeta: { provider: { optional: true } } } : {}),
      ...(defect === 'transitive' ? { dependencies: { provider: '*' } } : {}),
      teamsArtifact: { schemaVersion: 1, releaseFormat: 2,
      metadata: { kind: 'component', componentId: release.componentId, version, hostApi: '4',
        dependencies: defect === 'dependencies' ? [{ componentId: 'provider', range: '>=1.0.0-0 <2.0.0-0' }] : [],
        publication: { source: defect === 'source' ? { ...source, commit: 'b'.repeat(40) } : source, metadataSha256: sha256(description) } },
      files: [{ path: 'artifact.json', sha256: sha256(bytes), mode: 0o644 }, { path: 'release.json', sha256: sha256(description), mode: 0o644 }] } }
    const entries: Parameters<typeof installationTar>[0] = [
      { path: 'package/package.json', bytes: Buffer.from(JSON.stringify(manifest)) },
      { path: 'package/payload/artifact.json', bytes }, { path: 'package/payload/release.json', bytes: description },
    ]
    if (defect === 'extra-root') entries.push({ path: 'package/extra.json', bytes })
    if (defect === 'extra-payload') entries.push({ path: 'package/payload/extra.json', bytes })
    const packed = installationTar(entries)
    const options = { registry: test.config.registry, noProxy: '127.0.0.1' }
    await publishNpmPackage(manifest, packed, options)
    const published = await readNpmArtifactReference(test.config, name, version)
    const reference: NpmArtifactRef = { registry: test.config.registry, name, version, releaseFormat: 2,
      description: { size: description.length, sha256: sha256(description) },
      integrity: `sha512-${createHash('sha512').update(packed).digest('base64')}`, tarball: published.tarball }
    await test.operation('fetch', 'error', async (assert: Assertions) => {
      const staging = join(test.root, 'rejected')
      await assert.rejects(fetchNpmArtifact(test.config, reference, staging), /frozen release|dependencies do not match|unexpected file|digest or inventory/)
      assert.deepEqual(await readdir(staging), [])
    })
  } finally { await test.close() }
})

caseTest('npm PUT preserves scoped metadata and streams a length-delimited attachment through the selected proxy', {
  category: 'harness', reason: 'Checks the wire format, proxy routing and terminal errors without publishing to an external registry.',
}, async () => {
  const requests: Array<{ path?: string; auth?: string; oidc?: string | string[]; length?: string; bytes: Buffer }> = []
  let status = 201
  const proxy = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({ path: request.url, auth: request.headers.authorization, oidc: request.headers['x-teams-github-oidc'],
      length: request.headers['content-length'], bytes: Buffer.concat(chunks) })
    response.writeHead(status, { 'content-type': 'application/json', location: '/elsewhere' })
    response.end(JSON.stringify({ error: 'private-token private-oidc' }))
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('proxy did not bind')
  const previous = process.env.https_proxy
  const bytes = randomBytes(2 * 1024 * 1024 + 1)
  const registry = 'http://registry.invalid/npm/'
  const target = { registry, noProxy: 'localhost', token: 'private-token', githubOidcToken: async () => 'private-oidc', defaultTag: 'candidate' }
  const name = '@icode-teams/component-transport', version = '1.0.1-test.2'
  const manifest = { name, version, description: '示例', teamsArtifact: { schemaVersion: 1, releaseFormat: 2 } }
  try {
    process.env.https_proxy = 'http://127.0.0.1:' + address.port
    const integrity = await publishNpmPackage(manifest, bytes, target)
    const [request] = requests
    checkpoint.equal(request.path, registry + '@icode-teams%2fcomponent-transport')
    checkpoint.equal(request.auth, 'Bearer private-token')
    checkpoint.equal(request.oidc, 'private-oidc')
    checkpoint.equal(Number(request.length), request.bytes.length)
    const document = JSON.parse(request.bytes.toString())
    checkpoint.deepEqual(document['dist-tags'], { candidate: version })
    checkpoint.equal(document.access, 'public')
    const filename = name + '-' + version + '.tgz'
    const entry = document.versions[version]
    checkpoint.equal(entry._id, name + '@' + version)
    checkpoint.deepEqual(entry.teamsArtifact, manifest.teamsArtifact)
    checkpoint.equal(integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'))
    checkpoint.deepEqual(entry.dist, { integrity, shasum: createHash('sha1').update(bytes).digest('hex'), tarball: registry + name + '/-/' + filename })
    checkpoint.deepEqual(Object.keys(document._attachments), [filename])
    const attachment = document._attachments[filename]
    checkpoint.equal(attachment.length, bytes.length)
    checkpoint.equal(attachment.content_type, 'application/octet-stream')
    checkpoint.deepEqual(Buffer.from(attachment.data, 'base64'), bytes)
    for (const code of [401, 403, 409, 503]) {
      status = code
      await checkpoint.rejects(publishNpmPackage(manifest, bytes, target), { code: 'E' + code, statusCode: code, message: 'npm publish failed (' + code + ')' })
    }
    status = 307
    await checkpoint.rejects(publishNpmPackage(manifest, bytes, target), /redirect/)
    await checkpoint.rejects(publishNpmPackage(manifest, bytes, { ...target, githubOidcToken: async () => '' }), /empty/)
    checkpoint.equal(requests.length, 6)
  } finally {
    if (previous === undefined) delete process.env.https_proxy
    else process.env.https_proxy = previous
    proxy.closeAllConnections()
    await new Promise<void>(resolve => proxy.close(() => resolve()))
  }
})

caseTest('frozen npm downloads revalidate per credential and reject damaged cache bytes without exposing a partial destination', {
  category: 'harness', reason: 'Exercises HTTP 304, no-store, explicit archive origin and exclusive file creation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-transfer-'))
  const bytes = randomBytes(256 * 1024)
  const requests: Array<[string | undefined, string | undefined]> = []
  let status = 200, cacheControl = 'public'
  const server = createServer((request, response) => {
    requests.push([request.headers.authorization, request.headers['if-none-match']])
    response.writeHead(status, { etag: '"frozen"', 'cache-control': cacheControl })
    response.end(bytes)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('archive server did not bind')
  const registry = 'http://127.0.0.1:' + address.port + '/registry/'
  const config = { registry, cache: join(root, 'cache'), noProxy: '127.0.0.1', token: 'one' }
  const ref = { registry, name: '@icode-teams/installation-example', version: '1.0.0', tarball: registry + 'file.tgz',
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') }
  const file = join(root, 'destination')
  const previous = process.env.https_proxy
  try {
    process.env.https_proxy = 'http://127.0.0.1:1/'
    await downloadNpmTarball(config, ref, file)
    status = 304
    await checkpoint.rejects(downloadNpmTarball(config, ref, file), { code: 'EEXIST' })
    checkpoint.deepEqual(await readFile(file), bytes)
    await rm(file)
    await downloadNpmTarball(config, ref, file)
    checkpoint.deepEqual(await readFile(file), bytes)
    await rm(file)
    await checkpoint.rejects(downloadNpmTarball({ ...config, token: 'two' }, ref, file), { code: 'E304' })
    checkpoint.deepEqual(requests, [['Bearer one', undefined], ['Bearer one', '"frozen"'], ['Bearer one', '"frozen"'], ['Bearer two', undefined]])
    const cache = join(config.cache, 'registry-http')
    const entry = (await readdir(cache)).find(name => name.endsWith('.tgz'))!
    const index = join(cache, entry.slice(0, -4))
    const validators = await readFile(index)
    await writeFile(index, Buffer.alloc(64 * 1024 + 1))
    await checkpoint.rejects(downloadNpmTarball(config, ref, file), /invalid npm registry cache size/)
    checkpoint.equal(requests.length, 4)
    await writeFile(index, validators)
    await writeFile(join(cache, entry), 'corrupt')
    await checkpoint.rejects(downloadNpmTarball(config, ref, file), { code: 'EINTEGRITY' })
    checkpoint.deepEqual(await readdir(root), ['cache'])
    status = 200
    cacheControl = 'no-store'
    const productionArchive = registry + 'a'.repeat(64) + '/confirmation.json'
    await downloadNpmTarball({ ...config, productionArchive }, ref, file)
    checkpoint.deepEqual(requests.at(-1), [undefined, undefined])
    checkpoint.equal((await readdir(cache)).length, 2)
    await rm(file)
    await downloadNpmTarball(config, ref, file)
    checkpoint.deepEqual(await readdir(cache), [])
    checkpoint.deepEqual(await readFile(file), bytes)
  } finally {
    if (previous === undefined) delete process.env.https_proxy
    else process.env.https_proxy = previous
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
