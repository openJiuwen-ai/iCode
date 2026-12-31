// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, caseTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { observedOperation, bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ChrysReleaseCatalog } from '../../../../engineering/release/archive/chrys-release-catalog.js'
import { StaticChrysReleaseCatalog, checkedStaticCatalogUrl } from '../../../domain/agent-adapter-icode/src/service/chrys-release-catalog/static-catalog.js'
import { checkedChrysArchiveOrigin, checkedChrysArtifactUrl, checkedChrysCatalog } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import { chrysHttpArchiveFixtureOrigin } from '../../support/chrys-archive-transport.js'

caseTest('iCode Archive accepts arbitrary HTTP origins and binds downloads to the configured normalized origin', {
  category: 'unit', reason: 'Pure shared URL validation verifies protocol, host and effective port boundaries without real network access or deployment configuration.',
}, () => {
  const origin = checkedChrysArchiveOrigin('HTTP://Archive.Example:8082/')
  checkpoint.equal(origin, chrysHttpArchiveFixtureOrigin)
  checkpoint.equal(checkedChrysArchiveOrigin('HTTPS://Archive.Example:443/'), 'https://archive.example')
  checkpoint.equal(checkedChrysArtifactUrl(origin + '/releases/a?expires=1&md5=fixture', origin).searchParams.get('md5'), 'fixture')
  checkpoint.equal(checkedChrysArtifactUrl('https://other.example/package', origin).protocol, 'https:')
  for (const url of ['http://other.example/package', 'http://archive.example:81/package', 'http://archive.example.evil/package', 'http://archive.example@other.example/package', 'http://user:password@archive.example/package', 'http://archive.example/package#fragment', 'file:///package', 'data:text/plain,a', 'javascript:void(0)']) {
    checkpoint.throws(() => checkedChrysArtifactUrl(url, origin), /artifact URL/)
  }
  checkpoint.throws(() => checkedChrysArtifactUrl('http://archive.example/package'), /artifact URL/)
  checkpoint.throws(() => checkedChrysArtifactUrl('http://127.0.0.1/package', 'https://archive.example'), /artifact URL/)
  checkpoint.throws(() => checkedChrysArtifactUrl(chrysHttpArchiveFixtureOrigin + '/package'), /artifact URL/, 'HTTP still needs authenticated catalog context')
  for (const value of ['http://192.0.2.10:8082', 'http://archive.example:8083', 'http://archive.example', 'http://archive.example.evil:8082', 'http://localhost:8082', 'http://127.0.0.1:8082', 'http://[::1]:8082', 'http://[2001:db8::1]:8090']) {
    checkpoint.equal(checkedChrysArchiveOrigin(value), value)
    checkpoint.equal(checkedChrysCatalog({releases:[],archiveOrigin:value}).archiveOrigin, value)
    checkpoint.equal(checkedChrysArtifactUrl(value + '/package', value).origin, value)
    checkpoint.throws(() => checkedChrysArtifactUrl(value + '/package'), /artifact URL/, 'legacy responses cannot authorize HTTP')
    checkpoint.throws(() => checkedChrysArtifactUrl(value + '/package', origin), /artifact URL/)
  }
  checkpoint.equal(checkedChrysArchiveOrigin('HTTP://Archive.Example:80/'), 'http://archive.example')
  checkpoint.equal(checkedChrysArtifactUrl('http://archive.example:80/package', 'http://archive.example').origin, 'http://archive.example')
  checkpoint.equal(checkedChrysArtifactUrl('https://archive.example/package').protocol, 'https:')
  for (const value of [undefined, null, '', 42, {}, 'file:///archive', 'ftp://archive.example', 'http://user@archive.example', 'http://archive.example/path', 'http://archive.example/?query=1', 'http://archive.example/#fragment']) {
    checkpoint.throws(() => checkedChrysArchiveOrigin(value), /archive origin/)
    checkpoint.throws(() => checkedChrysCatalog({ releases: [], archiveOrigin: value }), /archive origin/, 'a present invalid field is never treated as legacy absence')
  }
})

caseTest('iCode catalog preserves legacy HTTPS responses and detaches the complete authorized snapshot', {
  category: 'unit', reason: 'Protocol fixtures ensure only the Service-supplied context permits remote HTTP and that nested artifact references cannot mutate an operation snapshot after validation.',
}, () => {
  const release = {version:'1.2.3',publishedAt:'2026-09-03T00:00:00Z',artifacts:[{id:'1.2.3:linux-x86_64',platform:'linux-x86_64',fileName:'icode.tar.gz',sha256:'a'.repeat(64),size:1,url:chrysHttpArchiveFixtureOrigin+'/package?expires=1&md5=fixture'}]}
  checkpoint.throws(() => checkedChrysCatalog({releases:[release]}), /artifact URL/)
  const input = {archiveOrigin:chrysHttpArchiveFixtureOrigin+'/',releases:[release]}
  const snapshot = checkedChrysCatalog(input)
  input.archiveOrigin = 'http://other.example:8082'
  release.artifacts[0].url = 'http://other.example:8082/package'
  release.artifacts[0].sha256 = 'b'.repeat(64)
  checkpoint.equal(snapshot.archiveOrigin, chrysHttpArchiveFixtureOrigin)
  checkpoint.equal(snapshot.releases[0].artifacts[0].sha256, 'a'.repeat(64))
  checkpoint.equal(new URL(snapshot.releases[0].artifacts[0].url!).origin, chrysHttpArchiveFixtureOrigin)
  const legacy = checkedChrysCatalog({releases:[{...release,artifacts:[{...release.artifacts[0],url:'https://archive.example/package'}]}]})
  checkpoint.equal(Object.hasOwn(legacy, 'archiveOrigin'), false)
  checkpoint.equal(legacy.releases.length, 1)
})

const platforms = ['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-aarch64', 'windows-x86_64'] as const
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid!
  await new Promise<void>(resolve => child.once('exit', () => resolve()))
  return pid
}

flowTest('iCode catalog reports the archived offline releases for the device', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-catalog-'))
  let metadataRequests = 0
  const fetchMetadata: typeof fetch = async (input, init) => {
    metadataRequests++
    return fetch(input, init)
  }
  try {
    const archive = join(root, 'archive')
    await mkdir(join(archive, '1.2.3'), { recursive: true })
    await writeFile(join(archive, '1.2.3', 'catalog.json'), JSON.stringify({ version: '1.2.3', publishedAt: '2026-09-03T00:00:00Z', artifacts: platforms.map(platform => ({
      id: `1.2.3:${platform}`, platform, fileName: `chrys-${platform}-v1.2.3-pip.${platform.startsWith('windows') ? 'zip' : 'tar.gz'}`, sha256: 'a'.repeat(64), size: 1,
    })) }))
    await mkdir(join(archive, '2.0.0'), { recursive: true })
    await writeFile(join(archive, '2.0.0', 'catalog.json'), JSON.stringify({ version: '2.0.0', publishedAt: '2026-10-20T12:00:00Z', artifacts: platforms.map(platform => ({
      id: `2.0.0:${platform}`, platform, fileName: `chrys-${platform}-v2.0.0-pip.${platform.startsWith('windows') ? 'zip' : 'tar.gz'}`, sha256: 'b'.repeat(64), size: 1,
    })) }))
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile: join(root, 'unused-token'), retention: 2, fetch: fetchMetadata })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 2 } }, async (assert: Assertions) => {
      const listed = await catalog.releases()
      assert.deepEqual(listed.map(release => [release.version, release.artifacts.length]), [['2.0.0', platforms.length], ['1.2.3', platforms.length]])
      assert.equal(listed[0].publishedAt, '2026-10-20T12:00:00Z')
      assert.equal(metadataRequests, 0, 'the catalog reads the archive alone and never queries a package index')
      return listed
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode catalog rejects corrupt or missing committed metadata without downloading a replacement', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-metadata-'))
  const github = await fakeGithub()
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await writeFile(tokenFile, 'test-token')
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 0 } }, async (assert: Assertions) => {
      assert.deepEqual(await catalog.releases(), [], 'first installation may have no versions')
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
    })
    const metadata = join(archive, '1.2.3', 'catalog.json')
    const complete = JSON.parse(await readFile(metadata, 'utf8'))
    const broken = structuredClone(complete)
    broken.artifacts[0].sha256 = 'not-a-digest'
    const assetRequests = github.requests.filter(value => value.startsWith('/assets/')).length
    for (const invalid of ['{broken', '{}', JSON.stringify(broken), undefined]) {
      if (invalid === undefined) await rm(metadata)
      else await writeFile(metadata, invalid)
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(catalog.releases())
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync())
      assert.equal(catalog.status().state, 'failed')
      assert.ok(catalog.status().error)
      assert.equal(github.requests.filter(value => value.startsWith('/assets/')).length, assetRequests)
      if (invalid !== undefined) assert.equal(await readFile(metadata, 'utf8'), invalid)
    })
    }
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog reports unreadable metadata instead of an empty catalog', { category: 'business',  skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-permissions-'))
  const github = await fakeGithub()
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  const metadata = join(archive, '1.2.3', 'catalog.json')
  try {
    await writeFile(tokenFile, 'test-token')
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
    })
    await chmod(metadata, 0)
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(catalog.releases(), { code: 'EACCES' })
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), { code: 'EACCES' })
      assert.equal(catalog.status().state, 'failed')
    })
    await chmod(metadata, 0o600)
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 1 } }, async (assert: Assertions) => {
      assert.equal((await catalog.releases()).length, 1)
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 0, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 0)
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

const historicPlatforms = ['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-x86_64'] as const

async function seedHistoricRelease(archive: string, version: string) {
  const artifacts = historicPlatforms.map(platform => ({
    id: `${version}:${platform}`, platform, fileName: `chrys-${platform}-v${version}-offline.${platform.startsWith('windows') ? 'zip' : 'tar.gz'}`, sha256: 'b'.repeat(64), size: 1,
  }))
  await mkdir(join(archive, version), { recursive: true })
  for (const artifact of artifacts) await writeFile(join(archive, version, artifact.fileName), 'x')
  await writeFile(join(archive, version, 'catalog.json'), JSON.stringify({ version, publishedAt: '2026-09-03T00:00:00Z', artifacts }))
  return artifacts
}

async function fakeGithub(version: string | string[] = '1.2.3', corrupt = false, interrupt: false | 'once' | 'always' = false, archiving: readonly string[] = platforms): Promise<{ server: Server; url: string; assets: Map<string, Buffer>; requests: string[]; notes: { body: string; updatedAt: string; fail: boolean } }> {
  const versions = Array.isArray(version) ? version : [version]
  const assets = new Map<string, Buffer>()
  for (const releaseVersion of versions) {
    const releaseAssets = archiving.map(platform => {
      const suffix = platform.startsWith('windows') ? '.zip' : '.tar.gz'
      const name = `icode-${platform}-v${releaseVersion}-offline${suffix}`
      return [name, Buffer.from(`fake-${platform}-${releaseVersion}`)] as const
    })
    for (const [name, bytes] of releaseAssets) assets.set(name, bytes)
    const sums = releaseAssets.map(([name, bytes]) => `${digest(corrupt && name.includes('linux-aarch64') ? Buffer.from('different') : bytes)}  ${name}`).join('\n') + '\n'
    assets.set(`SHA256SUMS-${releaseVersion}.txt`, Buffer.from(sums))
  }
  const requests: string[] = []
  const notes = { body: 'Initial release notes', updatedAt: '2026-09-04T00:00:00Z', fail: false }
  let interrupted = false
  const server = createServer((request, response) => {
    requests.push(request.url ?? '')
    if (request.headers.authorization !== 'Bearer test-token') { response.writeHead(401); return response.end() }
    if (request.url === '/releases') {
      if (notes.fail) { response.writeHead(503); return response.end() }
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const release = (tag: string, draft = false, prerelease = false) => {
        const releaseVersion = tag.startsWith('v') ? tag.slice(1) : tag
        const names = [...assets.keys()].filter(name => name.includes(`-v${releaseVersion}-`) || name === `SHA256SUMS-${releaseVersion}.txt`)
        return {
        id: Number(releaseVersion.replaceAll('.', '')), name: `iCode ${tag}`, body: notes.body,
        html_url: `https://github.com/openJiuwen-ai/iCode/releases/tag/${tag}`, updated_at: notes.updatedAt,
        tag_name: tag, draft, prerelease, published_at: draft ? null : '2026-09-03T00:00:00Z',
        assets: names.map(name => ({ name: name === `SHA256SUMS-${releaseVersion}.txt` ? 'SHA256SUMS.txt' : name, size: assets.get(name)!.length, url: `${origin}/assets/${name}` })),
      }}
      response.setHeader('content-type', 'application/json')
      return response.end(JSON.stringify([release('v9.9.8', true), release('v9.9.9', false, true), ...versions.map(value => release(`v${value}`))]))
    }
    const name = request.url?.match(/^\/assets\/(.+)$/)?.[1]
    const bytes = name && assets.get(name)
    if (!bytes) { response.writeHead(404); return response.end() }
    response.setHeader('content-length', bytes.length)
    if (interrupt && name.includes('linux-aarch64') && (interrupt === 'always' || !interrupted)) {
      interrupted = true
      response.write(bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2))))
      return response.destroy()
    }
    return response.end(bytes)
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, assets, requests, notes }
}

flowTest('iCode release notes refresh without rewriting artifacts and survive upstream failure', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-notes-'))
  const github = await fakeGithub()
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.published', attributes: { releaseVersion: '1.2.3' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
    })
    const original = (await catalog.releases())[0]
    await flow.precondition('initial notes were archived', (assert: Assertions) => { assert.equal(original.notes?.body, 'Initial release notes') })
    const catalogFile = join(archive, '1.2.3', 'catalog.json')
    const { notes: _legacyNotes, ...legacy } = original
    await writeFile(catalogFile, JSON.stringify(legacy))
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.notes.refreshed', attributes: { releaseVersion: '1.2.3' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 0)
      assert.deepEqual((await catalog.releases())[0].artifacts, original.artifacts)
      assert.equal((await catalog.releases())[0].notes?.body, original.notes?.body)
    })
    github.notes.body = ''
    github.notes.updatedAt = '2026-09-05T00:00:00Z'
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.notes.refreshed', attributes: { releaseVersion: '1.2.3' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 0)
    })
    const refreshed = (await catalog.releases())[0]
    await flow.precondition('refreshed notes retain archived artifacts', (assert: Assertions) => {
      assert.equal(refreshed.notes?.body, '')
      assert.equal(refreshed.notes?.updatedAt, github.notes.updatedAt)
      assert.deepEqual(refreshed.artifacts, original.artifacts)
    })
    github.notes.fail = true
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync())
      assert.equal(catalog.status().state, 'failed')
      assert.deepEqual((await catalog.releases())[0], refreshed)
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog archives only complete stable releases atomically and idempotently', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-catalog-'))
  const github = await fakeGithub()
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token\n', { mode: 0o600 })
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: join(root, 'archive'), tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.published', attributes: { releaseVersion: '1.2.3', artifacts: platforms.length } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
      assert.equal((await readdir(join(root, 'archive'))).some(value => value.includes('.part-')), false)
    })
    const releases = await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 1 } }, async (assert: Assertions) => {
      const releases = await catalog.releases()
      assert.equal(releases.length, 1)
      assert.equal(releases[0].version, '1.2.3')
      assert.deepEqual(releases[0].artifacts.map(value => value.platform), platforms)
      return releases
    })
    for (const artifact of releases[0].artifacts) {
      await observedOperation(flow, () => records, { name: 'chrys.catalog.artifact', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.artifact.resolved', attributes: { artifactId: artifact.id, releaseVersion: '1.2.3', platform: artifact.platform } }, async (assert: Assertions) => {
        assert.deepEqual(await readFile((await catalog.artifact(artifact.id)).path), github.assets.get(artifact.fileName))
      })
    }

    const unrelated = join(root, 'archive', 'user.part-not-owned')
    const interrupted = join(root, 'archive', '0.0.1.part-00000000-0000-4000-8000-000000000000')
    await mkdir(unrelated); await writeFile(join(unrelated, 'keep'), 'user data')
    await mkdir(interrupted)

    const assetRequests = github.requests.filter(value => value.startsWith('/assets/')).length
    const operation = bindObservedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', checkpoints: {
      result: { event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 0, state: 'idle' } },
      cleanup: { event: 'chrys.catalog.parts.cleaned', attributes: { removed: 1 } },
    } })
    await operation.checkpoint('result', async (assert: Assertions) => {
      assert.equal(await operation.run(() => catalog.sync()), 0)
      assert.equal(github.requests.filter(value => value.startsWith('/assets/')).length, assetRequests)
    })
    await operation.checkpoint('cleanup', async (assert: Assertions) => {
      assert.equal(await readFile(join(unrelated, 'keep'), 'utf8'), 'user data')
      assert.ok(!(await readdir(join(root, 'archive'))).includes('0.0.1.part-00000000-0000-4000-8000-000000000000'))
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.artifact', componentId: 'chrys-archive', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(catalog.artifact('../secret'), /invalid iCode artifact id/)
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog lists a historic archive that predates the Windows ARM64 platform', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-historic-'))
  const archive = join(root, 'archive')
  const artifacts = await seedHistoricRelease(archive, '1.5.0')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile: join(root, 'unused-token'), retention: 2 })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 1 } }, async (assert: Assertions) => {
      const releases = await catalog.releases()
      assert.deepEqual(releases.map(release => release.version), ['1.5.0'])
      assert.deepEqual(releases[0].artifacts.map(artifact => artifact.platform), artifacts.map(artifact => artifact.platform))
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.artifact', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.artifact.resolved', attributes: { artifactId: artifacts[0].id, releaseVersion: '1.5.0', platform: artifacts[0].platform } }, async (assert: Assertions) => {
      assert.equal(await readFile((await catalog.artifact(artifacts[0].id)).path, 'utf8'), 'x')
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode catalog refuses to archive a new release that lacks a platform', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-incomplete-'))
  const github = await fakeGithub('2.3.0', false, false, platforms.filter(platform => platform !== 'windows-x86_64'))
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), /missing platforms: windows-x86_64/)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)), [])
      assert.equal(catalog.status().state, 'failed')
      assert.match(catalog.status().error ?? '', /missing platforms/)
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog removes partial releases after checksum failure', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-corrupt-'))
  const github = await fakeGithub('2.0.0', true)
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.staging.removed', attributes: { releaseVersion: '2.0.0' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), /checksum mismatch/)
      assert.equal((await readdir(archive)).some(value => value.includes('.part-') || value === '2.0.0'), false)
      assert.equal(catalog.status().state, 'failed')
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 0 } }, async (assert: Assertions) => {
      assert.deepEqual(await catalog.releases(), [])
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog never exposes an interrupted release or partial file', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-interrupted-'))
  const github = await fakeGithub('2.1.0', false, 'always')
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.staging.removed', attributes: { releaseVersion: '2.1.0' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync())
      assert.equal((await readdir(archive)).some(value => value.includes('.part-') || value === '2.1.0'), false)
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 0 } }, async (assert: Assertions) => {
      assert.deepEqual(await catalog.releases(), [])
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog retries a transient interrupted artifact download', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-retry-'))
  const github = await fakeGithub('2.2.0', false, 'once')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: join(root, 'archive'), tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    const operation = bindObservedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', checkpoints: {
      result: { event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } },
      retry: { event: 'chrys.catalog.download.failed', attributes: { asset: 'icode-linux-aarch64-v2.2.0-offline.tar.gz', attempt: 1, retry: true } },
      downloaded: { event: 'chrys.catalog.download.completed', attributes: { asset: 'icode-linux-aarch64-v2.2.0-offline.tar.gz', attempt: 2 } },
    } })
    await operation.checkpoint('result', async (assert: Assertions) => { assert.equal(await operation.run(() => catalog.sync()), 1) })
    await operation.checkpoint('retry', (assert: Assertions) => { assert.equal(github.requests.filter(path => path.includes('icode-linux-aarch64-v2.2.0-')).length, 2) })
    await operation.checkpoint('downloaded', async (assert: Assertions) => {
      assert.deepEqual(await readFile(join(root, 'archive/2.2.0/icode-linux-aarch64-v2.2.0-offline.tar.gz')), github.assets.get('icode-linux-aarch64-v2.2.0-offline.tar.gz'))
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 1 } }, async (assert: Assertions) => {
      assert.equal((await catalog.releases())[0].version, '2.2.0')
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog retains the newest two semantic versions only after both are complete', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-retention-'))
  const github = await fakeGithub(['1.9.0', '1.10.0', '2.0.0'])
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 2, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 2)
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 2 } }, async (assert: Assertions) => {
      assert.deepEqual((await catalog.releases()).map(release => release.version), ['2.0.0', '1.10.0'])
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 0, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 0)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)).sort(), ['1.10.0', '2.0.0'])
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog keeps the archive when the upstream list carries no published release', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-empty-upstream-'))
  const archive = join(root, 'archive')
  const github = await fakeGithub([])
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 0, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 0)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)), [])
    })
    const artifacts = await seedHistoricRelease(archive, '2.0.0')
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), /lists no published iCode release/)
      assert.equal(catalog.status().state, 'failed')
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)), ['2.0.0'], 'the sync must not prune the archive it cannot repopulate')
      assert.deepEqual((JSON.parse(await readFile(join(archive, '2.0.0', 'catalog.json'), 'utf8')) as { artifacts: Array<{ id: string }> }).artifacts.map(artifact => artifact.id), artifacts.map(artifact => artifact.id))
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 1 } }, async (assert: Assertions) => {
      assert.deepEqual((await catalog.releases()).map(release => release.version), ['2.0.0'], 'the archived release stays installable')
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode retention only prunes versions the upstream list still offers', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-retention-offered-'))
  const archive = join(root, 'archive')
  const withdrawn = await seedHistoricRelease(archive, '1.0.0')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const first = await fakeGithub(['1.5.0', '2.0.0'])
  try {
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${first.url}/releases` })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 2, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 2)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)).sort(), ['1.0.0', '1.5.0', '2.0.0'], 'a version upstream no longer offers survives the window')
    })
  } finally {
    await new Promise<void>(resolve => first.server.close(() => resolve()))
  }
  const second = await fakeGithub(['1.5.0', '2.0.0', '3.0.0'])
  try {
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${second.url}/releases` })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)).sort(), ['1.0.0', '2.0.0', '3.0.0'], 'a version still offered outside the window is pruned, the withdrawn one is not')
      assert.equal(existsSync(join(archive, '1.0.0', 'catalog.json')), true)
      assert.equal((await readFile(join(archive, '1.0.0', withdrawn[0].fileName), 'utf8')), 'x')
    })
  } finally {
    await new Promise<void>(resolve => second.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog keeps a historic archive retained by a new sync without demanding its missing platform', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-historic-retained-'))
  const archive = join(root, 'archive')
  const historic = await seedHistoricRelease(archive, '1.0.0')
  const github = await fakeGithub(['1.0.0', '2.0.0'])
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1)
    })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.releases', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.releases.read', attributes: { count: 2 } }, async (assert: Assertions) => {
      const releases = await catalog.releases()
      assert.deepEqual(releases.map(release => [release.version, release.artifacts.length]), [['2.0.0', platforms.length], ['1.0.0', historic.length]])
      assert.deepEqual(releases[1].artifacts.map(artifact => artifact.platform), historic.map(artifact => artifact.platform))
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog preserves the last known-good release when a retained target fails', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-retention-failure-'))
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const initial = await fakeGithub('1.0.0')
  try {
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${initial.url}/releases` }).sync(), 1)
    })
  } finally {
    await new Promise<void>(resolve => initial.server.close(() => resolve()))
  }
  const broken = await fakeGithub(['2.0.0', '3.0.0'], true)
  try {
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${broken.url}/releases` })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.staging.removed', attributes: { releaseVersion: '3.0.0' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), /checksum mismatch/)
      assert.deepEqual((await readdir(archive)).filter(value => /^\d/.test(value)), ['1.0.0'])
    })
  } finally {
    await new Promise<void>(resolve => broken.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog reclaims a sync lock left behind by a killed sync', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-lock-reclaim-'))
  const github = await fakeGithub()
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'test-token')
  const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  try {
    await mkdir(join(archive, '.sync.lock'), { recursive: true })
    await writeFile(join(archive, '.sync.lock', 'owner.json'), JSON.stringify({ pid: await exitedPid() }))
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'ok', event: 'chrys.catalog.sync.result', attributes: { releasesAdded: 1, state: 'idle' } }, async (assert: Assertions) => {
      assert.equal(await catalog.sync(), 1, 'a lock whose holder is gone must not block the sync')
      assert.equal(existsSync(join(archive, '.sync.lock')), false, 'the reclaimed lock is released with the sync')
      assert.ok(records.some(record => record.kind === 'event' && record.name === 'chrys.catalog.lock.reclaimed'), 'the reclaim is reported')
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode catalog rejects invalid retention and concurrent writers', { category: 'business' }, async (flow, t) => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => records.push(record) })
  t.after(() => telemetry.shutdown())
  await observedOperation(flow, () => records, { name: 'chrys.catalog.configure', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.configure.rejected', attributes: { reason: 'invalid-retention' } }, async (assert: Assertions) => {
    assert.throws(() => new ChrysReleaseCatalog({ observe: telemetry.observe, root: '/tmp/unused', tokenFile: '/tmp/unused', retention: 0 }), /positive integer/)
  })
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-lock-'))
  const github = await fakeGithub()
  const archive = join(root, 'archive')
  const tokenFile = join(root, 'token')
  try {
    await mkdir(join(archive, '.sync.lock'), { recursive: true })
    await writeFile(tokenFile, 'test-token')
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: archive, tokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
    await observedOperation(flow, () => records, { name: 'chrys.catalog.sync', componentId: 'chrys-archive', terminal: 'error', event: 'chrys.catalog.sync.rejected', attributes: { state: 'failed' } }, async (assert: Assertions) => {
      await assert.rejects(catalog.sync(), { code: 'EEXIST' })
    })
  } finally {
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode static catalog validates endpoints, resolves relative URLs, and rejects cross-origin or malformed responses', {
  category: 'unit',
  reason: 'Verifies static catalog.json URL normalization, same-origin artifact resolution, numeric version ordering, and explicit failure reporting without an Archive Worker.',
}, async () => {
  checkpoint.deepEqual(checkedStaticCatalogUrl('http://release.internal:8082/icode/releases'), {
    catalogUrl: 'http://release.internal:8082/icode/releases/catalog.json',
    baseUrl: 'http://release.internal:8082/icode/releases/',
    origin: 'http://release.internal:8082',
  })
  checkpoint.deepEqual(checkedStaticCatalogUrl('https://release.internal/icode/releases/'), {
    catalogUrl: 'https://release.internal/icode/releases/catalog.json',
    baseUrl: 'https://release.internal/icode/releases/',
    origin: 'https://release.internal',
  })
  checkpoint.deepEqual(checkedStaticCatalogUrl('http://release.internal:8082/icode/releases/catalog.json'), {
    catalogUrl: 'http://release.internal:8082/icode/releases/catalog.json',
    baseUrl: 'http://release.internal:8082/icode/releases/',
    origin: 'http://release.internal:8082',
  })
  for (const invalid of ['', '   ', 'ftp://release.internal/catalog.json', 'http://user:pass@release.internal/catalog.json', 'http://release.internal/catalog.json?x=1', 'http://release.internal/catalog.json#top']) {
    checkpoint.throws(() => checkedStaticCatalogUrl(invalid), /ICODE_CHRYS_CATALOG_URL/)
  }

  let body: string = JSON.stringify({
    releases: [
      {
        version: '1.2.0',
        publishedAt: '2026-10-01T00:00:00Z',
        artifacts: [{ id: '1.2.0:linux-x86_64', platform: 'linux-x86_64', fileName: 'icode-linux-x86_64-v1.2.0-offline.tar.gz', sha256: 'a'.repeat(64), size: 100, url: '1.2.0/icode-linux-x86_64-v1.2.0-offline.tar.gz' }],
      },
      {
        version: '1.10.0',
        publishedAt: '2026-11-01T00:00:00Z',
        artifacts: [{ id: '1.10.0:linux-x86_64', platform: 'linux-x86_64', fileName: 'icode-linux-x86_64-v1.10.0-offline.tgz', sha256: 'b'.repeat(64), size: 200, url: '1.10.0/icode-linux-x86_64-v1.10.0-offline.tgz' }],
      },
    ],
  })
  let status = 200
  let requestedUrl = ''
  let redirectMode: RequestRedirect | undefined
  const stubFetch: typeof fetch = async (input, init) => {
    requestedUrl = String(input)
    redirectMode = init?.redirect
    return new Response(body, { status, headers: { 'content-type': 'application/json' } })
  }

  const catalog = new StaticChrysReleaseCatalog('http://release.internal:8082/icode/releases', stubFetch)
  checkpoint.equal(catalog.status().state, 'idle')
  const releases = await catalog.releases()
  checkpoint.equal(requestedUrl, 'http://release.internal:8082/icode/releases/catalog.json')
  checkpoint.equal(redirectMode, 'error')
  checkpoint.deepEqual(releases.map(item => item.version), ['1.10.0', '1.2.0'], 'versions sort numerically descending')
  checkpoint.equal(releases[0].artifacts[0].url, 'http://release.internal:8082/icode/releases/1.10.0/icode-linux-x86_64-v1.10.0-offline.tgz')
  checkpoint.equal(checkedChrysCatalog({ archiveOrigin: catalog.origin, releases }).releases.length, 2)
  checkpoint.equal(catalog.status().state, 'idle')

  for (const [label, badUrl, pattern] of [
    ['missing url', undefined, /requires a non-empty url/],
    ['protocol-relative', '//evil.example/pkg.tar.gz', /protocol-relative/],
    ['parent traversal', '../secret/pkg.tar.gz', /parent-traversal/],
    ['cross-origin', 'http://other.internal:8082/pkg.tar.gz', /must stay on/],
    ['scheme change', 'https://release.internal:8082/pkg.tar.gz', /must stay on/],
  ] as const) {
    body = JSON.stringify({
      releases: [{ version: '1.2.0', publishedAt: '2026-10-01T00:00:00Z', artifacts: [{ id: '1.2.0:linux-x86_64', platform: 'linux-x86_64', fileName: 'pkg.tar.gz', sha256: 'a'.repeat(64), size: 1, ...(badUrl !== undefined ? { url: badUrl } : {}) }] }],
    })
    await checkpoint.rejects(catalog.releases(), pattern, `rejects ${label}`)
    checkpoint.equal(catalog.status().state, 'failed')
  }

  body = 'not-json'
  await checkpoint.rejects(catalog.releases(), /invalid iCode static catalog JSON/)
  status = 503
  body = 'unavailable'
  await checkpoint.rejects(catalog.releases(), /request failed \(503\) at http:\/\/release\.internal:8082\/icode\/releases\/catalog\.json/)
  checkpoint.equal(catalog.status().state, 'failed')
})
