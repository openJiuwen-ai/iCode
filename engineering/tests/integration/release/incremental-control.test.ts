// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { updateOnce } from '../../../../operations/applications/deployment/install/server/server-updater.js'
import type { CombinationMember } from '../../../release/contracts/release-combination.js'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { parseReleaseRequest } from '../../../release/src/release-request.js'
import { flowTest, type Assertions } from '../../../testing/flow-test.js'
import { createArtifactArchive } from '../../support/release/artifact-archive.js'
import { businessRuntimeIdentity } from '../../support/release/business-runtime-identity.js'
import { baseline, createIncrementalPlan } from '../../support/release/incremental-source.js'

flowTest('real incremental Control publication is consumed without coupling Business by Control and updater', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-real-host-incremental-'))
  const output = await mkdtemp(join(tmpdir(), 'icode-real-host-plan-'))
  const saved = Object.fromEntries(['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'].map(key => [key, process.env[key]]))
  let archive: Awaited<ReturnType<typeof createArtifactArchive>> | undefined
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  const journalDirectory = join(output, 'updater-operations')
  let records: TelemetryRecord[] = []
  const operation = flow.operation({ name: 'server.host.update', componentId: 'server-updater', terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'server.host.update' && record.status === 'ok')?.operationId,
    checkpoints: { result: { event: 'server.host.update.completed', attributes: { updated: true } } } })
  await operation.checkpoint('result', async (assert: Assertions) => { try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const original = await baseline(root)
    const request = parseReleaseRequest(['--ref', 'feature/control', '--channel', 'test', '--scope', 'control-host'])
    const plan = await createIncrementalPlan(root, request, commit)
    assert.deepEqual(plan.new.map(item => item.componentId), ['control-host'])
    const oldControl = original.members.find(item => item.componentId === 'control-host')!
    const oldBusiness = original.members.find(item => item.componentId === 'business-host')!
    assert.equal(plan.reuse.some(item => item.componentId === 'business-host'), false, 'a Control-only publication does not bind Business')
    const planFile = join(output, 'plan.json')
    await writeFile(planFile, JSON.stringify(plan))
    const env = { ...process.env, ICODE_RELEASE_PLAN_FILE: planFile, ICODE_RELEASE_DIR: join(root, 'releases'),
      ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256'), ICODE_GIT_COMMIT: commit, ICODE_GIT_REF: request.ref, ICODE_RELEASE_PUBLISH: '1' }
    execFileSync('npm', ['run', 'package', '--', '--quiet'], { env })
    execFileSync('npm', ['run', 'publish:release', '--', '--assemble-only', '--plan', planFile], { env })
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'prepare-plan', root, planFile], { env })
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'commit', root, join(root, 'publication-batch.json')], { env })
    const catalog = await buildReleaseCatalog(join(root, 'releases'))
    const target = Object.values(catalog.combinations).find(item => item.operationKey === plan.operationKey)!
    const publishedControl = catalog.releases['control-host'][plan.new[0].version]!
    assert.ok(target)
    assert.equal(target.members.some(item => item.componentId === 'business-host'), false, 'the publication audit snapshot contains only its selected Host')
    archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
    process.env.ICODE_COMPONENT_VERSION = oldControl.version
    process.env.ICODE_COMPONENT_SHA256 = oldControl.sha256
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(output, 'control.json'), releaseDir: join(root, 'releases'), hostToken: 'host-token', baselineComponents: [],
      businessRuntime: businessRuntimeIdentity(oldBusiness.version, oldBusiness.sha256), ...archive.options })
    const admin = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) }).then(response => response.json()) as { accessToken: string }
    await fetch(`${control.url}/api/host/deployment`, { headers: { authorization: 'Bearer host-token', 'x-icode-host-updater-contract': '4' } })
    const response = await fetch(`${control.url}/api/deployments/preview`, { method: 'POST', headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [{ componentId: 'control-host', version: plan.new[0].version }], nodeIds: [] }) })
    const preview = await response.json() as import('../../../../operations/applications/deployment/contracts/deployment-records.js').StoredDeploymentPreview
    assert.equal(response.status, 201, JSON.stringify(preview))
    assert.equal(preview.plan!.hosts.find(host => host.nodeId === 'server')!.components.some(item => item.release.componentId === 'business-host'), false, 'unrelated Business identity is outside the Control transaction')
    const started = await fetch(`${control.url}/api/deployments/${preview.id}/start`, { method: 'POST', headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(started.status, 200, await started.text())
    const operationId = `${preview.id}.host`
    const waitForHost = async (action: 'prepare' | 'execute') => {
      const deadline = Date.now() + 8000
      for (;;) {
        const current = await fetch(`${control!.url}/api/host/deployment`, { headers: { authorization: 'Bearer host-token', 'x-icode-host-updater-contract': '4' } }).then(response => response.json()) as import('../../../../operations/applications/deployment/contracts/host-state.js').HostDeploymentState | null
        if (current?.coordinated?.action === action) { assert.equal(current.id, operationId); return }
        if (Date.now() > deadline) throw new Error(`Host did not enter ${action}: ${JSON.stringify(current)}`)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    await waitForHost('prepare')
    const deploymentRoot = join(output, 'deployment')
    const installHost = async (id: 'control-host' | 'business-host', member: CombinationMember) => {
      const directory = join(deploymentRoot, 'components', id), release = join(directory, 'releases', member.sha256)
      await mkdir(release, { recursive: true }); await writeFile(join(release, 'sentinel'), `${id} unchanged`)
      await symlink(join('releases', member.sha256), join(directory, 'current'))
      await writeFile(join(directory, 'identity.env'), `ICODE_COMPONENT_VERSION=${member.version}\nICODE_COMPONENT_SHA256=${member.sha256}\n`)
    }
    await installHost('control-host', oldControl); await installHost('business-host', oldBusiness)
    const composeFile = join(deploymentRoot, 'compose.yaml'); await writeFile(composeFile, 'services: {}\n')
    const stackEnv = join(deploymentRoot, 'stack.env')
    await writeFile(stackEnv, 'ICODE_DEPLOYMENT_PROFILE=test\n')
    const businessPointer = await readlink(join(deploymentRoot, 'components/business-host/current'))
    const businessIdentity = await readFile(join(deploymentRoot, 'components/business-host/identity.env'), 'utf8')
    const commands: string[] = []
    const updaterEnvironment = { ICODE_CONTROL_URL: control.url, ICODE_HOST_TOKEN: 'host-token', ICODE_STACK_ENV: stackEnv,
      ICODE_COMPOSE_FILE: composeFile, ICODE_DEPLOYMENT_ROOT: deploymentRoot }
    const command = async (command: string, args: string[]) => { commands.push(`${command} ${args.join(' ')}`) }
    await updateOnce(updaterEnvironment, command, async () => {}, { journalDirectory })
    assert.equal(commands.length, 0, 'preparation cannot restart either host')
    await waitForHost('execute')
    await updateOnce(updaterEnvironment, command, async () => {}, { journalDirectory })
    assert.equal(await readlink(join(deploymentRoot, 'components/business-host/current')), businessPointer)
    assert.equal(await readFile(join(deploymentRoot, 'components/business-host/identity.env'), 'utf8'), businessIdentity)
    assert.ok(commands.some(command => command.includes('up -d --no-deps control')))
    assert.equal(commands.some(command => command.includes('up -d --no-deps business')), false)
    assert.equal((await readFile(join(deploymentRoot, 'components/control-host/identity.env'), 'utf8')).includes(`ICODE_COMPONENT_VERSION=${plan.new[0].version}`), true)
    assert.equal(await readlink(join(deploymentRoot, 'components/control-host/current')), join('releases', (publishedControl as { sha256: string }).sha256))
  } finally {
    records = (await Promise.all((await readdir(journalDirectory).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))).map(async file => (await readFile(join(journalDirectory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
    await control?.close(); await archive?.close()
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    await rm(root, { recursive: true, force: true }); await rm(output, { recursive: true, force: true })
  } })
})
