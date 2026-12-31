// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientBootstrapPlatforms } from '../../../release/contracts/client-install.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { sourceDependencyDeclarations, validatePlannedDependencies } from '../../../release/incremental-plan.js'
import { batchBytes, type PublicationBatch } from "../../../release/src/publication-batch.js"
import { commitPublicationBatch } from '../../../release/src/publication-commit.js'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { parseReleaseRequest } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { writeDockerImageArchive } from '../../support/release/docker-image-archive.js'
import { createIncrementalPlan, sourceDirectory } from '../../support/release/incremental-source.js'

caseTest('first full release prepares and commits its complete publication batch', {
  category: 'unit', reason: 'Runs selective packaging, bootstrap metadata, batch preparation and local commit without an Archive baseline.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-first-server-release-'))
  try {
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all'])
    const currentCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const plan = await createIncrementalPlan(root, request, currentCommit)
    checkpoint.ok(plan.new.some(item => item.componentId === 'platform'))
    checkpoint.ok(plan.new.some(item => item.componentId === 'auth-management'))
    checkpoint.ok(plan.new.some(item => item.componentId === 'auth-management-server'))
    const planFile = join(root, 'plan.json')
    await writeFile(planFile, JSON.stringify(plan))
    const env = { ...process.env, ICODE_RELEASE_PLAN_FILE: planFile, ICODE_RELEASE_DIR: join(root, 'releases'),
      ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256'), ICODE_GIT_COMMIT: currentCommit, ICODE_GIT_REF: request.ref,
      ICODE_RELEASE_PUBLISH: '1' }
    execFileSync('npm', ['run', 'package', '--', '--quiet'], { env })
    const authArtifact = JSON.parse(await readFile('dist/plugins/auth-management/artifact.json', 'utf8'))
    checkpoint.deepEqual(authArtifact.manifest.dependencies, JSON.parse(await readFile('business/foundation/auth-management/manifest.json', 'utf8')).client.dependencies)
    const consumerArtifact = JSON.parse(await readFile('dist/plugins/data-access/artifact.json', 'utf8'))
    const consumerContract = JSON.parse(await readFile('business/domain/data-access/manifest.json', 'utf8')).client
    checkpoint.equal(consumerArtifact.manifest.hostApi, consumerContract.hostApi)
    checkpoint.deepEqual(consumerArtifact.manifest.dependencies, consumerContract.dependencies)
    const sourceDependencies = sourceDependencyDeclarations(currentCommit)['data-access']!
    checkpoint.deepEqual(sourceDependencies, consumerArtifact.manifest.dependencies)
    checkpoint.ok(plan.new.some(item => item.componentId === 'data-access-server'))
    const providers = ['account-access', 'data-access-server'].map(componentId => ({
      componentId, version: plan.new.find(item => item.componentId === componentId)!.version,
    }))
    validatePlannedDependencies([{ componentId: 'data-access', version: consumerArtifact.manifest.version, dependencies: sourceDependencies }, ...providers])
    checkpoint.throws(() => validatePlannedDependencies([{ componentId: 'data-access', version: consumerArtifact.manifest.version, dependencies: sourceDependencies }, { ...providers[0]!, version: '2.0.0' }, providers[1]!]), /requires account-access@/)
    checkpoint.throws(() => validatePlannedDependencies([{ componentId: 'data-access', version: consumerArtifact.manifest.version, dependencies: sourceDependencies }, providers[0]!, { ...providers[1]!, version: '0.1.0' }]), /requires data-access-server@/)
    for (const id of ['sample-tool-management', 'sample-tool-management-server']) {
      checkpoint.ok(![...plan.new, ...plan.reuse].some(item => item.componentId === id), `${id} is not part of a complete release`)
    }

    const bom = JSON.parse(await readFile('dist/platform/bom.json', 'utf8'))
    checkpoint.equal(bom.version, plan.deliveryVersion)
    for (const entry of bom.components as Array<{ componentId: string; version: string }>) {
      checkpoint.equal(entry.version, plan.new.find(item => item.componentId === entry.componentId)?.version)
    }
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', plan.deliveryVersion,
      'dist/platform/bom.json', 'platform-bom'], { env })
    checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'releases/platform', plan.deliveryVersion, 'bom.json'), 'utf8')), bom)
    const imageArchive = join(root, 'image.tar')
    await writeDockerImageArchive(imageArchive)
    const arm64Archive = join(root, 'image-arm64.tar')
    await writeDockerImageArchive(arm64Archive, 'arm64')
    const serverPlan = { ...plan, request: { ...plan.request, scope: 'server-full' }, new: plan.new.filter(item =>
      ['server-runtime', 'server-install', 'control-host', 'business-host'].includes(item.componentId) || item.componentId.endsWith('-server')) }
    const serverPlanFile = join(root, 'server-plan.json')
    await writeFile(serverPlanFile, JSON.stringify(serverPlan))
    execFileSync('npm', ['run', 'publish:release', '--', '--assemble-only', '--plan', serverPlanFile], { env: { ...env,
      ICODE_SERVER_IMAGE: `registry.example/icode-teams@sha256:${'a'.repeat(64)}`, ICODE_SERVER_IMAGE_ARCHIVE: imageArchive,
      ICODE_SERVER_ARM64_IMAGE: `registry.example/icode-teams@sha256:${'b'.repeat(64)}`, ICODE_SERVER_ARM64_IMAGE_ARCHIVE: arm64Archive } })
    const serverBundle = join(root, 'releases/server-install', plan.new.find(item => item.componentId === 'server-install')!.version, 'server-install.zip')
    checkpoint.match(execFileSync('unzip', ['-Z1', serverBundle], { encoding: 'utf8' }), /bootstrap\/auth-management-server\.json/)
    const builtAt = '2026-09-14T00:00:00Z'
    await mkdir(join(root, 'sha256'), { recursive: true })
    for (const item of plan.new.filter(item => !['platform', 'bootstrap'].includes(item.componentId) && !serverPlan.new.some(server => server.componentId === item.componentId))) {
      const directory = join(root, 'releases', item.componentId, item.version)
      const artifact = Buffer.from(JSON.stringify({ componentId: item.componentId, version: item.version }))
      const digest = sha256(artifact)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), artifact)
      await writeFile(join(root, 'sha256', digest), artifact)
      if (clientPlatformIds.includes(item.componentId as typeof clientPlatformIds[number])) {
        await mkdir(join(root, 'client-sha256'), { recursive: true })
        await writeFile(join(root, 'client-sha256', digest), artifact)
      }
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId: item.componentId,
        version: item.version, source: { ref: request.ref, commit: currentCommit }, builtAt, hostApi: 'component-v1',
        artifact: 'artifact.json', sha256: digest, size: artifact.length, dependencies: [] }))
    }
    const bootstrapDirectory = join(root, 'releases/bootstrap', plan.deliveryVersion)
    for (const platform of clientBootstrapPlatforms) {
      const directory = join(bootstrapDirectory, platform)
      await mkdir(directory, { recursive: true })
      const runtime = join(directory, `node-v22.22.3-${platform.replace('win32', 'win')}`)
      await mkdir(join(runtime, 'bin'), { recursive: true })
      await writeFile(join(runtime, 'LICENSE'), 'Node.js license fixture')
      await writeFile(join(runtime, platform === 'win32-x64' ? 'node.exe' : 'bin/node'), `${platform}/node`)
      await writeFile(join(directory, platform.startsWith('linux-') ? 'app.tar.gz' : 'app.zip'), `${platform}/app`)
    }
    execFileSync('node', ['--import', 'tsx', 'engineering/release/bootstrap-manifest.ts', plan.deliveryVersion,
      bootstrapDirectory, 'dist/platform/bom.json'], { env: { ...env, ICODE_NODE_VERSION: '22.22.3' } })
    const bootstrapManifestFile = join(bootstrapDirectory, 'manifest.json')
    const bootstrapManifest = await readFile(bootstrapManifestFile)
    const prepare = () => spawnSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'prepare-plan', root, planFile], { env, encoding: 'utf8' })
    await writeFile(bootstrapManifestFile, JSON.stringify({ ...JSON.parse(bootstrapManifest.toString()), source: undefined }))
    checkpoint.match(prepare().stderr, /built release provenance is incomplete: bootstrap/)
    await writeFile(bootstrapManifestFile, bootstrapManifest)
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'prepare-plan', root, planFile], { env })
    const batch = JSON.parse(await readFile(join(root, 'publication-batch.json'), 'utf8')) as PublicationBatch
    checkpoint.ok(batch.combination?.members.find(item => item.componentId === 'bootstrap'))
    await mkdir(join(root, 'install'), { recursive: true })
    await writeFile(join(root, 'install/install.sh'), 'fixture installer')
    const upload = await mkdtemp(join(tmpdir(), 'icode-first-release-upload-'))
    try {
      execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'stage-upload', root, upload], { env })
      checkpoint.deepEqual(await readFile(join(upload, 'publication-batch.json')), batchBytes(batch))
      checkpoint.equal(await readFile(join(upload, 'install/install.sh'), 'utf8'), 'fixture installer')
    } finally { await rm(upload, { recursive: true, force: true }) }
    await commitPublicationBatch(root, batch)
    const catalog = await buildReleaseCatalog(join(root, 'releases'))
    checkpoint.ok(catalog.combinations[batch.combination!.id])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Control Host component owns both public client installer entrypoints', { category: 'harness', reason: 'Runs the real scoped package builder in the isolated source checkout and verifies deployable bytes.' }, async () => {
  const planFile = join(sourceDirectory, 'server-only-plan.json')
  await writeFile(planFile, JSON.stringify({ schemaVersion: 1, deliveryVersion: '1.0.0-test.1',
    new: [{ componentId: 'control-host', version: '1.0.0-test.1' }], reuse: [] }))
  execFileSync(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts'], { env: { ...process.env, ICODE_RELEASE_PLAN_FILE: planFile }, stdio: 'pipe' })
  for (const name of ['install.sh', 'install.ps1']) checkpoint.deepEqual(await readFile(join('dist/deploy', name)), await readFile(join('framework/client/installation/src', name)))
  await checkpoint.rejects(readFile('dist/core/index.js'), { code: 'ENOENT' })
})
