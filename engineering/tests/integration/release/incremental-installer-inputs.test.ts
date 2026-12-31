// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { batchBytes, batchRevision, type PublicationBatch } from '../../../release/src/publication-batch.js'
import { sha256 } from '../../../release/src/releases.js'
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseReleaseRequest, releaseComponentIds } from '../../../release/src/release-request.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { baseline, createIncrementalPlan, currentDeclarations, nextCommit, sourceFixture } from '../../support/release/incremental-source.js'

const nextStablePatch = (version: string): string => {
  const match = /^(\d+\.\d+\.)(\d+)$/.exec(version)
  if (!match) throw new Error(`invalid stable fixture version: ${version}`)
  return `${match[1]}${Number(match[2]) + 1}`
}

caseTest('publication matrix B2: server installer input changes require a new full installation package', {
  category: 'unit', reason: 'Uses actual server-install build inputs with unchanged Host source to detect installer-only changes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-installer-inputs-'))
  try {
    await baseline(root, { version: '1.0.0-test.1', componentVersions: currentDeclarations.components, withDependencies: true, channel: 'test', ref: 'main', sourceCommit: nextCommit })
    for (const path of ['operations/applications/deployment/install/server/install-server.ts']) {
      const changed = sourceFixture(nextCommit, { [path]: '// installer-only product input change' })
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), changed)
      checkpoint.ok(plan.new.some(item => item.componentId === 'server-install'))
      checkpoint.ok(!plan.new.some(item => ['control-host', 'business-host'].includes(item.componentId)))
      checkpoint.equal(plan.existingCombinationId, undefined)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('publication matrix B2: client bootstrap assembly changes rebuild the installation package only', {
  category: 'unit', reason: 'Real assembly source inputs distinguish a new installation package from unchanged component bytes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'client-assembly-inputs-'))
  try {
    await baseline(root, { version: '1.0.0-test.1', componentVersions: currentDeclarations.components, withDependencies: true, channel: 'test', ref: 'main', sourceCommit: nextCommit })
    const changed = sourceFixture(nextCommit, { 'engineering/release/publish-bootstrap.sh': '# bootstrap assembly input changed' })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), changed)
    checkpoint.ok(plan.new.some(item => item.componentId === 'bootstrap'))
    checkpoint.ok(!plan.new.some(item => releaseComponentIds.includes(item.componentId)))
    checkpoint.equal(plan.existingCombinationId, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('server runtime identity survives client, plugin and Host updates while offline assemblies follow server membership', {
  category: 'unit', reason: 'Exercises the actual source graph and planner across independent runtime, installer and application version series.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-runtime-plan-'))
  try {
    const previous = await baseline(root, { version: '1.0.0-test.1', componentVersions: currentDeclarations.components, withDependencies: true, channel: 'test', ref: 'main', sourceCommit: nextCommit })
    const runtime = previous.members.find(item => item.componentId === 'server-runtime')!
    for (const [path, componentId] of [
      ['framework/client/daemon/src/entry/client-daemon.ts', 'client-daemon'],
      ['business/foundation/team-groups/src/service/pack.ts', 'team-groups-server'],
      ['console/src/index.ts', 'control-host'],
      ['framework/service/business-host/src/runtime/index.ts', 'business-host'],
    ]) {
      const changed = sourceFixture(nextCommit, { [path]: '// changed application input' })
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), changed)
      checkpoint.ok(plan.new.some(item => item.componentId === componentId))
      checkpoint.ok(!plan.new.some(item => item.componentId === 'server-runtime'))
      const { publicationBatch: _batch, ...reused } = plan.reuse.find(item => item.componentId === 'server-runtime')!.reuse!
      checkpoint.deepEqual(reused, runtime)
      checkpoint.equal(plan.new.some(item => item.componentId === 'server-install'), componentId !== 'client-daemon')
      if (componentId === 'client-daemon') checkpoint.equal(plan.reuse.find(item => item.componentId === 'server-install')?.version, '1.0.0-test.1')
    }
    for (const path of ['operations/applications/deployment/install/server/Dockerfile.prebuilt', 'engineering/release/build/server-runtime-image.sh']) {
      const changed = sourceFixture(nextCommit, { [path]: '# runtime build input changed' })
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), changed)
      checkpoint.ok(plan.new.some(item => item.componentId === 'server-runtime'))
      checkpoint.ok(plan.new.some(item => item.componentId === 'server-install'))
      checkpoint.ok(!plan.new.some(item => ['control-host', 'business-host'].includes(item.componentId)))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('formal runtime input changes require their own reviewed version and preserve application versions', {
  category: 'unit', reason: 'Protects stable runtime immutability independently of declared application reuse.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'stable-server-runtime-'))
  try {
    await baseline(root, { version: currentDeclarations.deliveryVersion, componentVersions: currentDeclarations.components, channel: 'prod', ref: 'main', sourceCommit: nextCommit, withDependencies: true })
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all'])
    const changed = sourceFixture(nextCommit, { 'operations/applications/deployment/install/server/Dockerfile.prebuilt': '# reviewed system change' })
    await checkpoint.rejects(createIncrementalPlan(root, request, changed), /declare a new independent runtime version/)
    const declared = structuredClone(currentDeclarations)
    const runtimeVersion = nextStablePatch(currentDeclarations.components['server-runtime']!)
    declared.components['server-runtime'] = runtimeVersion
    const versioned = sourceFixture(changed, { 'engineering/release/versions.json': JSON.stringify(declared) })
    const plan = await createIncrementalPlan(root, request, versioned)
    checkpoint.equal(plan.new.find(item => item.componentId === 'server-runtime')?.version, runtimeVersion)
    checkpoint.ok(plan.reuse.some(item => item.componentId === 'control-host' && item.version === currentDeclarations.components['control-host']))
    checkpoint.ok(plan.reuse.some(item => item.componentId === 'business-host' && item.version === currentDeclarations.components['business-host']))
    const unnecessary = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(declared) })
    await checkpoint.rejects(createIncrementalPlan(root, request, unnecessary), /version advance requires changed runtime build inputs/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('catalog deployment materials change independently and formal reuse requires identical source inputs', {
  category: 'unit', reason: 'Runs the actual source graph and catalog planner against material-only and application-only commits.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-deployment-plan-'))
  try {
    await baseline(root, { version: currentDeclarations.deliveryVersion, componentVersions: currentDeclarations.components, channel: 'prod', ref: 'main', sourceCommit: nextCommit, withDependencies: true })
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'catalog'])
    const changed = sourceFixture(nextCommit, { 'operations/applications/deployment/install/server/compose.yaml': '# reviewed deployment change' })
    await checkpoint.rejects(createIncrementalPlan(root, request, changed), /declare a new independent deployment materials version/)
    const declared = structuredClone(currentDeclarations)
    const deploymentVersion = nextStablePatch(currentDeclarations.components['server-deployment']!)
    declared.components['server-deployment'] = deploymentVersion
    const versioned = sourceFixture(changed, { 'engineering/release/versions.json': JSON.stringify(declared) })
    const plan = await createIncrementalPlan(root, request, versioned)
    checkpoint.deepEqual(plan.new.map(item => [item.componentId, item.version]), [['server-deployment', deploymentVersion]])
    checkpoint.ok(plan.reuse.some(item => item.componentId === 'server-runtime'))
    checkpoint.ok(![...plan.new, ...plan.reuse].some(item => ['bootstrap', 'platform', 'server-install'].includes(item.componentId)))
    await checkpoint.rejects(createIncrementalPlan(root, request, sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(declared) })), /version advance requires changed deployment materials build inputs/)
    const application = sourceFixture(nextCommit, { 'framework/service/business-host/src/runtime/index.ts': '// changed Host implementation' })
    const unchanged = await createIncrementalPlan(root, request, application)
    const materials = unchanged.reuse.find(item => item.componentId === 'server-deployment')!
    checkpoint.equal(materials.version, currentDeclarations.components['server-deployment'])
    checkpoint.equal(materials.reuse!.source.commit, nextCommit)
    checkpoint.deepEqual(unchanged.new, [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('TEST and MAIN installation synchronization reuses archived components despite unrelated source changes', {
  category: 'unit', reason: 'Runs the real material planner with pinned published members; proves scoped source changes cannot rebuild runtime or application components.',
}, async () => {
  for (const channel of ['test', 'prod'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'installation-sync-'))
    try {
      const original = await baseline(root, { version: '1.0.0', channel: 'prod', sourceCommit: nextCommit, componentVersions: currentDeclarations.components })
      const versions = Object.fromEntries(original.members.filter(item => releaseComponentIds.includes(item.componentId)).map(item => [item.componentId, item.version]))
      const hostVersion = nextStablePatch(versions['control-host']!)
      const previous = JSON.parse(await readFile(join(root, 'releases/control-host', versions['control-host']!, 'manifest.json'), 'utf8'))
      const artifact = Buffer.from(JSON.stringify({ componentId: 'control-host', version: hostVersion, files: {} }))
      const manifest = Buffer.from(JSON.stringify({ ...previous, version: hostVersion, sha256: sha256(artifact), size: artifact.length }))
      const directory = join(root, 'releases/control-host', hostVersion)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, previous.artifact), artifact)
      await writeFile(join(root, 'sha256', sha256(artifact)), artifact)
      await writeFile(join(directory, 'manifest.json'), manifest)
      const batch: PublicationBatch = { schemaVersion: 1, scope: 'control-host', version: hostVersion, sourceCommit: nextCommit,
        components: ['control-host'], files: [[previous.artifact, artifact], ['manifest.json', manifest]].map(([name, bytes]) => ({
          path: `releases/control-host/${hostVersion}/${name}`, size: (bytes as Buffer).length, sha256: sha256(bytes as Buffer),
        })) }
      await writeFile(join(root, 'batches', `${batchRevision(batch)}.json`), batchBytes(batch))
      versions['control-host'] = hostVersion
      const changed = sourceFixture(nextCommit, {
        'console/src/index.ts': '// unrequested application source change',
      })
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', channel, '--scope', 'all']), changed, {
        buildNumber: '123456', installationBatch: { operationKey: 'a'.repeat(64), versions },
      })
      checkpoint.ok(plan.new.some(item => item.componentId === 'server-install'))
      checkpoint.ok(plan.new.every(item => ['bootstrap', 'platform', 'server-install'].includes(item.componentId)))
      for (const [id, version] of Object.entries(versions)) checkpoint.equal(plan.reuse.find(item => item.componentId === id)?.version, version)
      await checkpoint.rejects(createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', channel, '--scope', 'all']), changed, {
        buildNumber: '123456', installationBatch: { operationKey: 'b'.repeat(64), versions: { ...versions, 'client-core': '99.0.0' } },
      }), /no published component: client-core/)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})
