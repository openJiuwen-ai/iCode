// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { writeCommittedCatalogFixture } from '../../../../../engineering/tests/support/release/committed-catalog.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { updateOnce } from '../../../../applications/deployment/install/server/server-updater.js'
import { composeEnvironment } from '../../../../applications/deployment/install/server/env-file.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { combinationId } from '../../../../../engineering/release/src/release-combination.js'
import type { ReleaseCombination } from '../../../../../engineering/release/contracts/release-combination.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

const hostArtifact = (componentId: string, version: string, text: string) => Buffer.from(JSON.stringify({ componentId, version, files: { [`${componentId === 'control-host' ? 'server' : 'business'}/index.js`]: Buffer.from(text).toString('base64') } }))

flowTest('Control resolves bootstrap from an explicit catalog source and never switches sources after a read failure', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-release-catalog-'))
  const releaseRoot = join(root, 'remote-releases')
  const archiveRoot = join(root, 'archive')
  const version = '3.0.0-test.1'
  const platforms = {
    'darwin-arm64': ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt'],
    'darwin-x64': ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt'],
    'linux-arm64': ['app.tar.gz', 'runtime.tar.gz', 'SHA256SUMS.txt'],
    'linux-x64': ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt'],
    'win32-x64': ['app.zip', 'runtime.zip', 'SHA256SUMS.txt'],
  }
  const manifestPlatforms: Record<string, { files: Record<string, { sha256: string }> }> = {}
  await mkdir(join(releaseRoot, 'bootstrap', version), { recursive: true })
  await mkdir(archiveRoot, { recursive: true })
  for (const [platform, names] of Object.entries(platforms)) {
    const files: Record<string, { sha256: string }> = {}
    for (const name of names) {
      const bytes = Buffer.from(`${platform}:${name}`)
      const digest = createHash('sha256').update(bytes).digest('hex')
      await writeFile(join(archiveRoot, digest), bytes)
      files[name] = { sha256: digest }
    }
    manifestPlatforms[platform] = { files }
  }
  const bootstrapBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, version, maturity: 'prerelease', source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-09-09T00:00:00Z', platforms: manifestPlatforms,
  }))
  await writeFile(join(releaseRoot, 'bootstrap', version, 'manifest.json'), bootstrapBytes)
  const content: Omit<ReleaseCombination, 'id'> = { schemaVersion: 1, channel: 'test', source: { ref: 'main', commit: 'a'.repeat(40) },
    version, scope: 'client-full', operationKey: 'b'.repeat(64), projectDefault: true, createdAt: '2026-09-09T00:00:00Z',
    members: [{ componentId: 'bootstrap', version, sha256: createHash('sha256').update(bootstrapBytes).digest('hex'),
      metadataSha256: createHash('sha256').update(bootstrapBytes).digest('hex'), source: { ref: 'main', commit: 'a'.repeat(40) },
      builtAt: '2026-09-09T00:00:00Z', hostApi: 'package-v1', dependencies: [] }],
    runtimes: Object.keys(platforms).map(platform => ({ componentId: 'chrys-engine' as const, platform: platform as keyof typeof platforms,
      version: '1.0.0', fileName: 'runtime.tar.gz', size: 1, sha256: 'c'.repeat(64) })) }
  await writeCommittedCatalogFixture(releaseRoot, version, ['bootstrap'], { ...content, id: combinationId(content) })
  const archive = await createArtifactArchive(archiveRoot, releaseRoot)
  const localReleaseRoot = join(root, 'local-releases')
  await mkdir(join(localReleaseRoot, 'bootstrap', version), { recursive: true })
  await writeFile(join(localReleaseRoot, 'bootstrap', version, 'manifest.json'), await readFile(join(releaseRoot, 'bootstrap', version, 'manifest.json')))
  let catalogAvailable = true
  const source = archive.options.localReleaseSource!
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir: localReleaseRoot, baselineComponents: [], deploymentEnvironment: 'test', ...archive.options,
    localReleaseSource: { ...source, catalog: async () => { if (!catalogAvailable) throw new Error('catalog unavailable'); return source.catalog() } } })
  const http = controlFlow(flow, () => control)
  let archiveOpen = true
  try {
    for (const platform of ['darwin-arm64', 'darwin-x64']) await http.request(`/api/bootstrap/release.json?platform=${platform}`, {}, { status: 200 }, async (assert: Assertions, response) => {
      const release = await response.json() as any
      assert.equal(release.version, version)
      assert.equal(new URL(release.platform.files['app.zip'].url).origin, archive.options.artifactArchiveOrigin)
      assert.equal(release.platform.id, platform)
      for (const name of ['app.zip', 'runtime.tar.gz']) {
        assert.equal(await (await fetch(release.platform.files[name].url)).text(), `${platform}:${name}`)
      }
    })
    await archive.close()
    archiveOpen = false
    catalogAvailable = false
    await http.request('/api/bootstrap/release.json', {}, { status: 500 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 500, 'configured catalog failure must not select the separate local release tree')
    })
  } finally {
    await control.close()
    if (archiveOpen) await archive.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('legacy Host updater and version-only upgrade requests cannot enter the coordinated queue', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-contract-gate-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const server = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir: join(root, 'releases'), hostToken: 'host-test-token', baselineComponents: [], ...archive.options })
  const http = controlFlow(flow, () => server)
  try {
    const session = await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) }, { status: 201 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 201)
      return response.json() as Promise<Session>
    })
    await http.request('/api/host/deployment', { headers: { authorization: 'Bearer host-test-token' } }, { status: 426 }, async (assert: Assertions, response) => assert.equal(response.status, 426))
    await http.request('/api/server-components/server-hosts/upgrade', { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ version: '2.5.0' }) }, { status: 410 }, async (assert: Assertions, response) => assert.equal(response.status, 410))
  } finally { await server.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('host updater switches participating component identities and rolls both back after failed health', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-host-updater-'))
  const deploymentRoot = join(root, 'deploy')
  const stackEnv = join(deploymentRoot, 'stack.env')
  const oldControl = { componentId: 'control-host', version: '2.0.0', artifact: '', sha256: createHash('sha256').update(hostArtifact('control-host', '2.0.0', 'old-control')).digest('hex'), publisher: 'test', hostApi: 'server-host-v1', source: { ref: 'main', commit: 'a'.repeat(40) } } satisfies ReleaseManifest
  const oldBusiness = { componentId: 'business-host', version: '2.0.0', artifact: '', sha256: createHash('sha256').update(hostArtifact('business-host', '2.0.0', 'old-business')).digest('hex'), publisher: 'test', hostApi: 'server-host-v1', source: { ref: 'main', commit: 'a'.repeat(40) } } satisfies ReleaseManifest
  const install = async (release: ReleaseManifest, text: string) => {
    const directory = join(deploymentRoot, 'components', release.componentId), target = join(directory, 'releases', release.sha256)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'index.js'), text)
    await symlink(join('releases', release.sha256), join(directory, 'current'))
    await writeFile(join(directory, 'identity.env'), `ICODE_COMPONENT_VERSION=${release.version}\nICODE_COMPONENT_SHA256=${release.sha256}\n`)
  }
  await install(oldControl, 'old-control'); await install(oldBusiness, 'old-business')
  await writeFile(stackEnv, 'ICODE_TEAMS_IMAGE=test\nICODE_CONTROL_MEMORY_LIMIT=1g\n')
  await writeFile(join(deploymentRoot, 'compose.yaml'), 'services: {}\n')
  const artifacts = new Map<string, Buffer>()
  const version = '2.1.0'
  const release = (componentId: 'control-host' | 'business-host') => {
    const bytes = hostArtifact(componentId, version, `new-${componentId}`)
    artifacts.set(`/${componentId}`, bytes)
    return { componentId, version, type: 'platform', artifact: '', sha256: createHash('sha256').update(bytes).digest('hex'), publisher: 'test', hostApi: 'server-host-v1', source: { ref: 'main', commit: 'a'.repeat(40) } } satisfies ReleaseManifest
  }
  const controlRelease = release('control-host')
  const businessRelease = release('business-host')
  const reports: string[] = []
  let desired: HostDeploymentState | null
  const http = createServer(async (request, response) => {
    if (request.method === 'GET' && artifacts.has(request.url!)) return response.end(artifacts.get(request.url!))
    if (request.method === 'GET') return response.end(JSON.stringify(desired))
    const body: Buffer[] = []; for await (const chunk of request) body.push(Buffer.from(chunk))
    reports.push(JSON.parse(Buffer.concat(body).toString()).status)
    response.setHeader('content-type', 'application/json').end('{}')
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  controlRelease.artifact = `${origin}/control-host`
  businessRelease.artifact = `${origin}/business-host`
  const makeDesired = (id: string, priorControl = oldControl, priorBusiness = oldBusiness): HostDeploymentState => ({ id, coordinated: { planId: createHash('sha256').update(id).digest('hex'), preparationId: createHash('sha256').update(`prepare-${id}`).digest('hex'), action: 'prepare' }, contractVersion: 3,
    components: [{ componentId: 'control-host', from: priorControl, to: controlRelease }, { componentId: 'business-host', from: priorBusiness, to: businessRelease }], status: 'pending', createdAt: new Date().toISOString() })
  const env = { ICODE_CONTROL_URL: origin, ICODE_HOST_TOKEN: 'host-token', ICODE_STACK_ENV: stackEnv, ICODE_COMPOSE_FILE: join(deploymentRoot, 'compose.yaml'), ICODE_DEPLOYMENT_ROOT: deploymentRoot, ICODE_BUSINESS_HEALTH_URL: `${origin}/business-health`, ICODE_CONTROL_MEMORY_LIMIT: '512m', ICODE_UPDATER_ONLY: 'retained' }
  const commands: string[] = []
  const composeEnvironments: NodeJS.ProcessEnv[] = []
  const journalDirectory = join(root, 'updater-operations')
  const readJournal = async () => (await Promise.all((await readdir(journalDirectory)).map(async file => (await readFile(join(journalDirectory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
  try {
    desired = makeDesired('success')
    let successRecords: TelemetryRecord[] = []
    const success = flow.operation({ name: 'server.host.update', componentId: 'server-updater', terminal: 'ok', read: () => successRecords,
      operationId: () => successRecords.findLast(record => record.kind === 'span' && record.name === 'server.host.update' && record.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'server.host.update.completed', attributes: { updated: true } } } })
    await success.checkpoint('result', async (assert: Assertions) => {
      try {
        await updateOnce(env, async () => { throw new Error('preparation must not execute Docker') }, async () => {}, { journalDirectory })
        assert.equal(await readlink(join(deploymentRoot, 'components/control-host/current')), join('releases', oldControl.sha256))
        assert.deepEqual(reports, ['ready'])
        const downloads = (await readJournal()).filter(record => record.name === 'resource.window')
        assert.equal(downloads.length, 2)
        assert.ok(downloads.every(record => record.componentId === 'server-updater' && record.attributes?.site === 'downloadHost'
          && record.attributes.phase === 'host' && record.attributes.errors === 0 && Number(record.attributes.peakRssBytes) > 0))
        assert.equal(downloads.reduce((sum, record) => sum + Number(record.attributes?.inputBytes), 0),
          artifacts.get('/control-host')!.length + artifacts.get('/business-host')!.length)
        assert.equal(downloads.reduce((sum, record) => sum + Number(record.attributes?.outputBytes), 0), Buffer.byteLength('new-control-hostnew-business-host'))
        assert.ok(!/host-token|127\.0\.0\.1|index\.js|new-control/.test(JSON.stringify(downloads)))
        desired!.coordinated!.action = 'execute'
        await updateOnce(env, async (command, args, childEnv) => {
          commands.push(`${command} ${args.join(' ')}`)
          if (command === 'docker' && args[0] === 'compose' && childEnv) composeEnvironments.push(childEnv)
        }, async () => {}, { journalDirectory })
        assert.equal(await readlink(join(deploymentRoot, 'components/control-host/current')), join('releases', controlRelease.sha256))
        assert.equal(await readlink(join(deploymentRoot, 'components/business-host/current')), join('releases', businessRelease.sha256))
        assert.equal(await readFile(join(deploymentRoot, 'components/business-host/current', 'business', 'index.js'), 'utf8'), 'new-business-host')
        assert.ok(commands.findIndex(value => value.endsWith('control')) < commands.findIndex(value => value.endsWith('business')))
        assert.equal(commands.filter(value => value.includes('exec -T')).length, 2)
        assert.ok(composeEnvironments.length > 0)
        assert.ok(composeEnvironments.every(child => child.ICODE_CONTROL_MEMORY_LIMIT === undefined && child.ICODE_UPDATER_ONLY === 'retained'), 'compose commands drop stack.env keys from the inherited environment')
        assert.deepEqual(reports, ['ready', 'applying', 'completed'])
      } finally { successRecords = await readJournal() }
    })

    const succeededControl = { ...controlRelease }
    const succeededBusiness = { ...businessRelease }
    const failedVersion = '2.2.0'
    for (const item of [controlRelease, businessRelease]) {
      const bytes = hostArtifact(item.componentId, failedVersion, `failed-${item.componentId}`)
      artifacts.set(`/${item.componentId}`, bytes)
      item.version = failedVersion
      item.sha256 = createHash('sha256').update(bytes).digest('hex')
    }
    desired = makeDesired('failed', succeededControl, succeededBusiness)
    let probes = 0
    let failureRecords: TelemetryRecord[] = []
    const failure = flow.operation({ name: 'server.host.update', componentId: 'server-updater', terminal: 'error', read: () => failureRecords,
      operationId: () => failureRecords.find(record => record.kind === 'span' && record.name === 'server.host.update' && record.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'server.host.update' } } } })
    await failure.checkpoint('result', async (assert: Assertions) => {
      try {
        await updateOnce(env, async () => { throw new Error('preparation must not execute Docker') }, async () => {}, { journalDirectory })
        desired!.coordinated!.action = 'execute'
        await assert.rejects(updateOnce(env, async () => {}, async () => { if (++probes === 1) throw new Error('Business unhealthy') }, { journalDirectory }), /Business unhealthy/)
        assert.equal(await readlink(join(deploymentRoot, 'components/control-host/current')), join('releases', succeededControl.sha256))
        assert.equal(await readlink(join(deploymentRoot, 'components/business-host/current')), join('releases', succeededBusiness.sha256))
        assert.equal(reports.at(-1), 'failed')
      } finally { failureRecords = await readJournal() }
    })
  } finally {
    await closeTestServer(http)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('compose environment drops variables declared by stack.env so the file stays authoritative', { category: 'unit', reason: 'Docker Compose interpolates inherited process variables before --env-file, so long-running hosts must not forward names already declared by stack.env.' }, () => {
  const source = '# comment\r\nICODE_CONTROL_MEMORY_LIMIT=1g\r\nICODE_BUSINESS_MEMORY_LIMIT=768m\nNOT_AN_ASSIGNMENT\n'
  const inherited = { ICODE_CONTROL_MEMORY_LIMIT: '512m', ICODE_BUSINESS_MEMORY_LIMIT: '320m', ICODE_HOST_TOKEN: 'host-token', PATH: '/usr/bin' }
  checkpoint.deepEqual(composeEnvironment(source, inherited), { ICODE_HOST_TOKEN: 'host-token', PATH: '/usr/bin' })
  checkpoint.deepEqual(composeEnvironment('icode_lower=ignored\n', { icode_lower: 'kept' }), { icode_lower: 'kept' })
})

caseTest('Control entry requires npm and rejects implicit legacy environment or mixed local production sources', { category: 'unit', reason: 'Exercises the actual process configuration boundary before any server or artifact client is started.' }, async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const root = await mkdtemp(join(tmpdir(), 'control-entry-source-'))
  const env: NodeJS.ProcessEnv = { ...process.env, ICODE_DEPLOYMENT_ENVIRONMENT: 'test', ICODE_ARTIFACT_ARCHIVE_SERVICE_TOKEN_FILE: join(root, 'obsolete-token'), ICODE_RELEASE_DIR: root }
  delete env.ICODE_NPM_REGISTRY
  try {
    await checkpoint.rejects(run(process.execPath, ['--import', 'tsx', 'console/src/index.ts'], { env }), /Control requires ICODE_NPM_REGISTRY/)
    await checkpoint.rejects(run(process.execPath, ['--import', 'tsx', 'console/src/index.ts'], { env: { ...env, ICODE_DEPLOYMENT_ENVIRONMENT: 'prod' } }), /invalid instance purpose or candidate policy/)
    await checkpoint.rejects(run(process.execPath, ['--import', 'tsx', 'console/src/index.ts', '--local-releases', root], { env: { ...env, ICODE_DEPLOYMENT_ENVIRONMENT: 'prod', ICODE_INSTANCE_PURPOSE: 'prod', ICODE_MAIN_CANDIDATE_FILE: join(root, 'candidate.json') } }), /local releases require an explicit test development instance/)
    await checkpoint.rejects(run(process.execPath, ['--import', 'tsx', 'console/src/index.ts', '--local-releases', root], { env: { ...env, ICODE_NPM_REGISTRY: 'http://127.0.0.1:1/' } }), /local releases require an explicit test development instance/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
