// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { updateOnce } from '../../../../applications/deployment/install/server/server-updater.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { fixtureMainCandidate, fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { mainEnvironmentTargets, assertMainTargetInstallations } from '../../../../applications/deployment/src/main-targets.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

type HostId = 'control-host' | 'business-host'
const source = { ref: 'main', commit: 'a'.repeat(40) }
const artifact = (id: HostId, version: string) => Buffer.from(JSON.stringify({ componentId: id, version,
  files: { 'index.js': Buffer.from(`${id}@${version}`).toString('base64') } }))
const manifest = (id: HostId, version: string, origin = ''): ReleaseManifest => ({ componentId: id, version,
  sha256: sha256(artifact(id, version)), artifact: `${origin}/artifact/${id}/${version}`, publisher: 'test', hostApi: 'server-host-v1', source })
const identityText = (release: ReleaseManifest) => `ICODE_COMPONENT_VERSION=${release.version}\nICODE_COMPONENT_SHA256=${release.sha256}\n`

flowTest('component updater switches and recovers only participating Hosts', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-v3-'))
  const stackEnv = join(root, 'stack.env'), composeFile = join(root, 'compose.yaml')
  const persistentData = join(root, 'state', 'business', 'data.json')
  await mkdir(join(root, 'state', 'business'), { recursive: true })
  await writeFile(persistentData, '{"customer":"retained"}')
  await writeFile(stackEnv, 'ICODE_DEPLOYMENT_PROFILE=test\n')
  await writeFile(composeFile, 'services: {}\n')
  let desired: HostDeploymentState
  let controlUnavailable = false, failCompletedOnce = true
  const downloads: string[] = [], reports: string[] = [], services: string[] = []
  const serviceProcesses = {
    control: spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }),
    business: spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }),
  }
  const restart = async (service: 'control' | 'business') => {
    const previous = serviceProcesses[service], exited = once(previous, 'exit')
    previous.kill(); await exited
    serviceProcesses[service] = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  }
  const http = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    const match = request.url?.match(/^\/artifact\/(control-host|business-host)\/([^/]+)$/)
    if (request.method === 'GET' && match) {
      downloads.push(match[1]!)
      return response.end(artifact(match[1] as HostId, decodeURIComponent(match[2]!)))
    }
    if (controlUnavailable) return response.writeHead(503).end('{}')
    if (request.method === 'GET') return response.end(JSON.stringify(desired))
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const status = JSON.parse(Buffer.concat(chunks).toString('utf8')).status as string
    reports.push(status)
    if (status === 'completed' && failCompletedOnce) { failCompletedOnce = false; return response.writeHead(503).end('{}') }
    response.end('{}')
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  const oldControl = manifest('control-host', '2.0.0', origin), oldBusiness = manifest('business-host', '1.7.0', origin)
  const newControl = manifest('control-host', '2.1.0-test.20', origin), newBusiness = manifest('business-host', '1.8.0-test.3', origin)
  const install = async (release: ReleaseManifest) => {
    const directory = join(root, 'components', release.componentId), target = join(directory, 'releases', release.sha256)
    await mkdir(target, { recursive: true }); await writeFile(join(target, 'index.js'), `${release.componentId}@${release.version}`)
    await symlink(join('releases', release.sha256), join(directory, 'current'))
    await writeFile(join(directory, 'identity.env'), identityText(release))
  }
  await install(oldControl); await install(oldBusiness)
  const make = (id: string, componentId: HostId, from: ReleaseManifest, to: ReleaseManifest): HostDeploymentState => ({
    id, contractVersion: 3, components: [{ componentId, from, to }], status: 'pending', createdAt: new Date().toISOString(),
    coordinated: { planId: sha256(Buffer.from(id)), preparationId: sha256(Buffer.from(`${id}:prepared`)), action: 'prepare' },
  })
  const env = { ICODE_CONTROL_URL: origin, ICODE_HOST_TOKEN: 'host-token', ICODE_STACK_ENV: stackEnv,
    ICODE_COMPOSE_FILE: composeFile, ICODE_DEPLOYMENT_ROOT: root, ICODE_BUSINESS_HEALTH_URL: `${origin}/business-health` }
  let identityFailure: HostId | undefined
  const execute = async (_command: string, args: string[]) => {
    const service = args.at(-1)
    if (args.includes('up') && (service === 'control' || service === 'business')) { services.push(service); await restart(service) }
    if (args.includes('exec') && ((args.includes('control') && identityFailure === 'control-host') || (args.includes('business') && identityFailure === 'business-host'))) throw new Error('running identity mismatch')
  }
  const journalDirectory = join(root, 'updater-operations')
  let records: TelemetryRecord[] = []
  const operation = flow.operation({ name: 'server.host.update', componentId: 'server-updater', terminal: 'ok', read: () => records,
    operationId: () => records.findLast(record => record.kind === 'event' && record.name === 'server.host.update.completed' && record.attributes?.updated === true)?.operationId,
    checkpoints: { result: { event: 'server.host.update.completed', attributes: { updated: true } } } })
  await operation.checkpoint('result', async (assert: Assertions) => { try {
    const reader = fixtureMainCandidate([newControl, oldBusiness].map(release => fixtureRelease(release.componentId, release.version, [], {
      type: 'platform', hostApi: release.hostApi, sha256: release.sha256,
    })))
    const target = await mainEnvironmentTargets(reader, { defaults: [], disabled: [], config: {} }, 'server', [])
    const installedHosts = async () => Promise.all(['control-host', 'business-host'].map(async id => {
      const text = await readFile(join(root, 'components', id, 'identity.env'), 'utf8')
      const values = Object.fromEntries(text.trim().split('\n').map(line => line.split('=')))
      return { id, type: 'platform' as const, version: values.ICODE_COMPONENT_VERSION!, health: 'healthy' as const,
        installation: { version: values.ICODE_COMPONENT_VERSION!, digest: values.ICODE_COMPONENT_SHA256!, artifactSha256: values.ICODE_COMPONENT_SHA256!, enabled: true } }
    }))
    const retained = await installedHosts()
    assert.throws(() => assertMainTargetInstallations(reader, target, retained), /control-host/)
    desired = make('control-only', 'control-host', oldControl, newControl)
    const businessPid = serviceProcesses.business.pid, businessPointer = await readlink(join(root, 'components/business-host/current'))
    const businessIdentity = await readFile(join(root, 'components/business-host/identity.env'), 'utf8')
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    assert.deepEqual(services, [], 'prepare does not touch a running service')
    desired.coordinated!.action = 'execute'
    await assert.rejects(updateOnce(env, execute, async () => {}, { journalDirectory }), /503/)
    assert.deepEqual(downloads, ['control-host'])
    assert.deepEqual(services, ['control'])
    assert.equal(serviceProcesses.business.pid, businessPid, 'Control-only update keeps the actual Business process')
    assert.equal(await readlink(join(root, 'components/business-host/current')), businessPointer)
    assert.equal(await readFile(join(root, 'components/business-host/identity.env'), 'utf8'), businessIdentity)
    assert.equal(await readFile(persistentData, 'utf8'), '{"customer":"retained"}')
    const serviceCount = services.length
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    assert.equal(services.length, serviceCount, 'lost completion receipt is retried without replay')
    assert.equal(await readFile(join(root, 'components/control-host/identity.env'), 'utf8'), identityText(newControl))
    assert.equal(await readFile(join(root, 'components/control-host/current/index.js'), 'utf8'), `control-host@${newControl.version}`)
    assertMainTargetInstallations(reader, target, await installedHosts())

    desired = make('business-only', 'business-host', oldBusiness, newBusiness)
    const controlPid = serviceProcesses.control.pid, controlPointer = await readlink(join(root, 'components/control-host/current'))
    const controlIdentity = await readFile(join(root, 'components/control-host/identity.env'), 'utf8')
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    desired.coordinated!.action = 'execute'
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    assert.deepEqual(downloads, ['control-host', 'business-host'])
    assert.deepEqual(services.slice(-1), ['business'])
    assert.equal(serviceProcesses.control.pid, controlPid, 'Business-only update keeps the actual Control process')
    assert.equal(await readlink(join(root, 'components/control-host/current')), controlPointer)
    assert.equal(await readFile(join(root, 'components/control-host/identity.env'), 'utf8'), controlIdentity)
    assert.equal(await readFile(persistentData, 'utf8'), '{"customer":"retained"}')

    desired = make('interrupted-business', 'business-host', newBusiness, oldBusiness)
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    desired.coordinated!.action = 'execute'
    const marker = join(root, 'interrupted-after-switch')
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs'
      import { updateOnce } from './operations/applications/deployment/install/server/server-updater.ts'
      await updateOnce(process.env, async () => { writeFileSync(process.env.ICODE_INTERRUPT_MARKER, 'switched'); await new Promise(() => {}) }, async () => {})
    `], { cwd: process.cwd(), env: { ...process.env, ...env, ICODE_INTERRUPT_MARKER: marker }, stdio: 'ignore' })
    const childExit = once(child, 'exit')
    let switched = false
    for (let attempt = 0; attempt < 100 && !switched; attempt++) {
      switched = await readFile(marker).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error })
      if (!switched) await new Promise(resolve => setTimeout(resolve, 50))
    }
    child.kill('SIGKILL'); await childExit
    assert.equal(switched, true)
    assert.equal(JSON.parse(await readFile(join(root, 'host-update-operations/interrupted-business.json'), 'utf8')).phase, 'applying')
    const controlBeforeRecovery = { pid: serviceProcesses.control.pid, pointer: await readlink(join(root, 'components/control-host/current')), identity: await readFile(join(root, 'components/control-host/identity.env'), 'utf8') }
    controlUnavailable = true
    await assert.rejects(updateOnce(env, execute, async () => {}, { journalDirectory }), /503/)
    assert.equal(await readlink(join(root, 'components/business-host/current')), join('releases', newBusiness.sha256))
    assert.equal(await readFile(join(root, 'components/business-host/identity.env'), 'utf8'), identityText(newBusiness))
    assert.deepEqual({ pid: serviceProcesses.control.pid, pointer: await readlink(join(root, 'components/control-host/current')), identity: await readFile(join(root, 'components/control-host/identity.env'), 'utf8') }, controlBeforeRecovery)
    assert.equal(JSON.parse(await readFile(join(root, 'host-update-operations/interrupted-business.json'), 'utf8')).phase, 'rolled-back')

    controlUnavailable = false
    desired = make('bad-rollback', 'business-host', newBusiness, oldBusiness)
    await updateOnce(env, execute, async () => {}, { journalDirectory })
    desired.coordinated!.action = 'execute'
    identityFailure = 'business-host'
    await assert.rejects(updateOnce(env, execute, async () => {}, { journalDirectory }), /rollback did not recover/)
    assert.equal(JSON.parse(await readFile(join(root, 'host-update-operations/bad-rollback.json'), 'utf8')).phase, 'applying')
    identityFailure = undefined
  } finally {
    records = (await Promise.all((await readdir(journalDirectory).catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : Promise.reject(error))).map(async file => (await readFile(join(journalDirectory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
    for (const service of Object.values(serviceProcesses)) if (service.exitCode === null) service.kill()
    await closeTestServer(http); await rm(root, { recursive: true, force: true })
  } })
})
