// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compatibleDependencyRange } from '../../../../framework/shared/dependencies/dependencies.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import { flowTest, caseTest, type Assertions } from '../../../testing/flow-test.js'
import { checkpoint } from '../../../testing/flow-test.js'

import { isCoreBundleFile, sha256 } from '../../../release/src/releases.js'

caseTest('release checksum detects changed artifact bytes without signing keys', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.equal(sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  checkpoint.notEqual(sha256(Buffer.from('abc')), sha256(Buffer.from('abd')))
})


caseTest('Core packaged bundle files stay inside a flat plugin directory', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  for (const file of ['core/bundles/unknown-plugin/manifest.json', 'core/bundles/unknown-plugin/worker.js']) checkpoint.equal(isCoreBundleFile(file), true)
  for (const file of ['core/bundles/../worker.js', 'core/bundles/plugin/../../index.js', 'core/bundles/plugin/nested/worker.js', '/core/bundles/plugin/worker.js', 'core/bundles/plugin/..', 'core\\bundles\\plugin\\worker.js', 'daemon/bundles/plugin/worker.js']) checkpoint.equal(isCoreBundleFile(file), false, file)
})

import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { releasePlanner } from '../../../../framework/shared/dependencies/release-planner.js'
import { type DependencyRelease } from '../../../release/contracts/release-dependencies.js'

caseTest('release precedence follows SemVer across stable and prerelease candidates', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const versions = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1-test.1', '1.0.10', '2.0.0']
  checkpoint.deepEqual([...versions].reverse().sort(compareReleaseVersions), versions)
  for (const version of versions) checkpoint.equal(compareReleaseVersions(version, version), 0)
  checkpoint.ok(compareReleaseVersions('1.0.0-9', '1.0.0-a') < 0)
  checkpoint.ok(compareReleaseVersions('1.0.0-B', '1.0.0-a') < 0)
  for (const invalid of ['1.0', '01.0.0', '1.0.0-01', '1.0.0-a..b', '1.0.0+build']) checkpoint.throws(() => compareReleaseVersions(invalid, '1.0.0'), /invalid release version/)
})

caseTest('frozen planning shares compatible dependencies, rejects conflicts and cycles, and propagates missing releases', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const ref = (componentId: string, version = '1.0.0') => ({ componentId, version })
  const dependency = (componentId: string, minimum = '1.0.0') => ({ componentId, range: compatibleDependencyRange(minimum) })
  const catalog: DependencyRelease[] = [
    { ...ref('a'), dependencies: [dependency('shared')] },
    { ...ref('b'), dependencies: [dependency('shared')] },
    ref('shared'),
    { ...ref('conflicting'), dependencies: [dependency('shared', '2.0.0')] },
    { ...ref('cycle-a'), dependencies: [dependency('cycle-b')] },
    { ...ref('cycle-b'), dependencies: [dependency('cycle-a')] },
  ]
  const loaded: string[] = []
  const create = () => releasePlanner(async item => {
    loaded.push(item.componentId)
    const release = catalog.find(candidate => candidate.componentId === item.componentId && candidate.version === item.version)
    if (!release) throw new Error(`release missing: ${item.componentId}`)
    return release
  }, message => new Error(message), { targets: [], latest: async componentId => {
    const release = catalog.filter(item => item.componentId === componentId).sort((left, right) => compareReleaseVersions(right.version, left.version))[0]
    if (!release) throw new Error(`release missing: ${componentId}`)
    return release
  } })
  const plan = create()
  await plan.add(ref('a'))
  await plan.add(ref('b'))
  checkpoint.deepEqual([...plan.releases.keys()], ['a', 'shared', 'b'])
  checkpoint.equal(loaded.filter(id => id === 'shared').length, 1)
  await checkpoint.rejects(plan.add(ref('conflicting')), /requires shared@>=2.0.0.*selected 1.0.0/)
  await checkpoint.rejects(create().add(ref('cycle-a')), /dependency cycle for cycle-a/)
  await checkpoint.rejects(create().add(ref('absent')), /release missing: absent/)
  const mismatched = releasePlanner(async () => ref('other'), message => new Error(message), { targets: [], latest: async id => ref(id) })
  await checkpoint.rejects(mismatched.add(ref('a')), /identity mismatch/)
})


caseTest('release plans check declared dependency hosts even when the target was already expanded', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const provider = { componentId: 'provider', version: '1.0.0', hostApi: '4' }
  const make = (hostApi: string) => releasePlanner(async () => ({ ...provider, hostApi }), message => new Error(message), { targets: [], latest: async () => provider })
  await checkpoint.rejects(make('4').add({ ...provider, host: 'service' }), /dependency host mismatch/)
  await make('server-v2').add({ ...provider, host: 'service' })
  await make('5').add({ ...provider, host: 'core' })
  await checkpoint.rejects(make('server-unknown').add({ ...provider, host: 'service' }), /dependency host mismatch/)
  await checkpoint.rejects(make('server-v2').add({ ...provider, host: 'core' }), /dependency host mismatch/)
  const existing = make('4')
  await existing.add(provider)
  await checkpoint.rejects(existing.add({ ...provider, host: 'service' }), /dependency host mismatch/)
})


flowTest('Control rejects false dependency hosts and freezes unready Service prerequisites before client delivery', { category: 'business' }, async flow => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createTeamsServer } = await import('../../../../console/src/server.js')
  const { createArtifactArchive } = await import('../../support/release/artifact-archive.js')
  const root = await mkdtemp(join(tmpdir(), 'dependency-host-delivery-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    const releaseDir = join(root, 'releases')
    for (const version of ['1.0.0', '2.0.0']) for (const componentId of ['consumer', 'provider', 'false-provider']) {
      if (componentId === 'false-provider' && version !== '1.0.0') continue
      const directory = join(releaseDir, componentId, version)
      await mkdir(directory, { recursive: true })
      const bytes = Buffer.from(`${componentId}@${version}`)
      await writeFile(join(directory, 'artifact.json'), bytes)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId, version,
        hostApi: componentId === 'provider' && version === '2.0.0' ? 'server-v2' : '4',
        artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'owner',
        dependencies: componentId === 'consumer' ? [{ componentId: version === '1.0.0' ? 'false-provider' : 'provider', range: compatibleDependencyRange(version), host: 'service' }] : [] }))
    }
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), releaseDir, baselineComponents: [], ...archive.options })
    const http = controlFlow(flow, () => control!)
    const request = (path: string, body: unknown, credential?: string) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) })
    const session = await http.request('/api/admin/bootstrap', request('/api/admin/bootstrap', { username: 'review', password: 'correct-horse' }), { status: 201, event: 'control.identity.committed', attributes: { bootstrap: true, users: 1 } }, async (assert: Assertions, response) => {
      const value = await response.json() as { accessToken: string }; assert.ok(value.accessToken); return value
    })
    const node = await http.request('/api/nodes/register', request('/api/nodes/register', { hostname: 'review', platform: 'linux' }, session.accessToken), { status: 201, event: 'control.node.registered', attributes: { platform: 'linux', nodes: 1 } }, async (assert: Assertions, response) => {
      const value = await response.json() as { nodeId: string; credential: string }; assert.ok(value.nodeId); return value
    })
    await http.request('/api/deployments/preview', request('/api/deployments/preview', { targets: [{ componentId: 'consumer', version: '1.0.0' }], nodeIds: [node.nodeId] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, rejected) => {
      const preview = await rejected.json() as import('../../../../operations/applications/deployment/contracts/deployment-records.js').StoredDeploymentPreview
      assert.equal(preview.plan, undefined)
      assert.match(preview.blockingReasons?.join('\n') ?? '', /deployment host mismatch/)
    })
    await http.request('/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { previews: unknown[]; executions: unknown[] }
      assert.equal(value.previews.length, 1, 'the rejected preview remains visible to the owner')
      assert.deepEqual(value.executions, [])
    })
    await http.request('/api/deployments/preview', request('/api/deployments/preview', { targets: [{ componentId: 'consumer', version: '2.0.0' }, { componentId: 'provider', version: '2.0.0' }], nodeIds: [node.nodeId] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, accepted) => {
      const preview = await accepted.json() as import('../../../../operations/applications/deployment/contracts/deployment-records.js').StoredDeploymentPreview
      assert.equal(preview.authorizedAt, undefined)
      assert.deepEqual(preview.plan!.hosts.find(host => host.nodeId === 'server')!.components.map(item => [item.release.componentId, item.release.version, item.baseline]), [['provider', '2.0.0', null]])
      assert.deepEqual(preview.plan!.hosts.find(host => host.nodeId === node.nodeId)!.components.map(item => [item.release.componentId, item.release.version]), [['consumer', '2.0.0']])
    })
    for (const version of ['uninstalled', '2.0.0'] as const) {
      await http.request('/api/node/heartbeat', request('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'review', platform: 'linux',
        components: [{ id: 'consumer', type: 'feature', version, health: 'critical', lastError: 'first candidate validation failed' }] }, node.credential), { status: 200 }, async (assert: Assertions, response) => { assert.equal(response.status, 200) })
      await http.request('/api/deployments/preview', request('/api/deployments/preview', { targets: [{ componentId: 'consumer', version: '2.0.0' }, { componentId: 'provider', version: '2.0.0' }], nodeIds: [node.nodeId] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => {
        const preview = await response.json() as import('../../../../operations/applications/deployment/contracts/deployment-records.js').StoredDeploymentPreview
        if (version === 'uninstalled') {
          assert.equal(preview.plan!.hosts.find(host => host.nodeId === node.nodeId)!.components[0]!.baseline, null)
        } else {
          assert.ok(preview.plan)
          assert.equal(preview.plan.hosts.some(host => host.nodeId === node.nodeId), false, 'an installed version missing its digest must be skipped, not treated as absent')
          assert.deepEqual(preview.plan.hosts.find(host => host.nodeId === 'server')!.components.map(item => item.release.componentId), ['provider'])
          assert.match(preview.impact!.clients.devices.find(device => device.nodeId === node.nodeId)!.reasons.join('\n'), /已跳过升级.*缺少可核验的安装制品摘要/)
        }
      })
    }
    await http.request('/api/node/heartbeat', request('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'review', platform: 'linux', components: [] }, node.credential), { status: 200, event: 'control.heartbeat.selection', attributes: { desired: 0 } }, async (assert: Assertions, response) => {
      assert.equal(response.status, 200)
      const heartbeat = await response.json() as import('../../../../operations/devices/contracts/device.js').HeartbeatResponse
      assert.deepEqual(heartbeat.desired, [])
      assert.equal(heartbeat.deploymentInstructions, undefined, 'preview cannot start Service or client execution before authorization')
    })
  } finally { await control?.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})
