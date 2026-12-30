// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { inc } from 'semver'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { type PublicationBatch } from "../../../release/src/publication-batch.js"
import { commitPublicationBatch } from '../../../release/src/publication-commit.js'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { parseReleaseRequest } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { baseline, createIncrementalPlan, currentDeclarations, nextCommit, oldCommit, sourceDirectory, sourceFixture } from '../../support/release/incremental-source.js'

caseTest('Core-only assembly commits only its selected member and preserves unrelated historical bytes', {
  category: 'unit', reason: 'Runs selective package, planned publisher and real batch CLI against a temporary committed Archive.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-incremental-publish-'))
  const output = await mkdtemp(join(tmpdir(), 'icode-incremental-plan-file-'))
  const privateCheckout = join(sourceDirectory, 'checkout')
  checkpoint.equal(process.cwd(), privateCheckout, 'the feature source checkout must be isolated from the user repository')
  const originalHead = execFileSync('git', ['-C', privateCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  try {
    const coreSourceVersion = inc(currentDeclarations.components['client-core']!, 'patch')!
    const currentCommit = sourceFixture(originalHead, { 'engineering/release/versions.json': JSON.stringify({ ...currentDeclarations,
      components: { ...currentDeclarations.components, 'client-core': coreSourceVersion },
    }) })
    checkpoint.equal(process.cwd(), privateCheckout, 'only the private source fixture may move HEAD')
    execFileSync('git', ['-C', privateCheckout, 'checkout', '--quiet', '--detach', currentCommit])
    const businessVersions = Object.fromEntries(Object.entries(currentDeclarations.components).filter(([id]) => !clientPlatformIds.includes(id as typeof clientPlatformIds[number])))
    await baseline(root, { componentVersions: businessVersions })
    const request = parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'client-core'])
    const plan = await createIncrementalPlan(root, request, currentCommit)
    checkpoint.ok(plan.new[0]!.version.startsWith(`${coreSourceVersion}-test.`), 'the partial build must use the explicit feature Core compatibility line')
    const planFile = join(output, 'plan.json')
    await writeFile(planFile, JSON.stringify(plan))
    const originalDaemon = await readFile(join(root, 'releases/client-daemon/1.0.0/artifact.json'))
    const originalCoreMetadata = await readFile(join(root, 'releases/client-core/1.0.0/manifest.json'))
    const originalCoreArtifact = await readFile(join(root, 'releases/client-core/1.0.0/artifact.json'))
    const env = { ...process.env, ICODE_RELEASE_PLAN_FILE: planFile, ICODE_RELEASE_DIR: join(root, 'releases'),
      ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256'), ICODE_GIT_COMMIT: currentCommit, ICODE_GIT_REF: request.ref,
      ICODE_RELEASE_PUBLISH: '1' }
    execFileSync('npm', ['run', 'package', '--', '--quiet'], { env })
    checkpoint.equal(JSON.parse(await readFile('dist/components/client-core/artifact.json', 'utf8')).clientUpdateProtocol, 1, 'the real current Core producer declares its restart-target capability')
    execFileSync('node', ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, planFile, '--assemble-only'], { env })
    execFileSync('npm', ['run', 'publish:release', '--', '--assemble-only', '--plan', planFile], { env })
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'prepare-plan', root, planFile], { env })
    execFileSync('node', ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'commit', root, join(root, 'publication-batch.json')], { env })
    const committed = JSON.parse(await readFile(join(root, 'publication-batch.json'), 'utf8')) as PublicationBatch
    const staleContent = { ...committed.combination!, operationKey: sha256(Buffer.from('second concurrent request')) }
    const { id: _previousId, ...staleIdentity } = staleContent
    void _previousId
    await checkpoint.rejects(commitPublicationBatch(root, { ...committed, combination: { ...staleContent, id: combinationId(staleIdentity) } }), /component version is not newer than committed history/)
    const catalog = await buildReleaseCatalog(join(root, 'releases'))
    const delivered = Object.values(catalog.combinations).find(item => item.source.ref === request.ref)!
    checkpoint.ok(delivered)
    const retry = await createIncrementalPlan(root, request, currentCommit)
    checkpoint.equal(retry.existingCombinationId, undefined)
    checkpoint.deepEqual(retry.new, [])
    checkpoint.deepEqual(retry.reuse.map(item => item.componentId), ['client-core'])
    checkpoint.equal(delivered.projectDefault, false)
    checkpoint.equal(delivered.baselineId, undefined, 'a component publication audit must not retain a global release baseline')
    checkpoint.deepEqual(delivered.runtimes, [])
    checkpoint.deepEqual(await readFile(join(root, 'releases/client-daemon/1.0.0/artifact.json')), originalDaemon)
    checkpoint.deepEqual(delivered.members.map(item => item.componentId), ['client-core'])
    checkpoint.equal(delivered.members.find(item => item.componentId === 'client-core')!.source.commit, currentCommit)
    const currentCoreBytes = await readFile(join(root, 'releases/client-core', plan.new[0].version, 'manifest.json'))
    const currentCore = JSON.parse(currentCoreBytes.toString()) as ReleaseManifest
    checkpoint.equal(currentCore.clientUpdateProtocol, 1, 'assembler retains the built Core declaration')
    checkpoint.equal(JSON.parse(releaseSnapshotBytes(currentCore).toString()).clientUpdateProtocol, 1, 'the npm frozen description preserves the capability')
    checkpoint.equal(delivered.members[0].metadataSha256, sha256(currentCoreBytes))
    checkpoint.equal(releaseMetadataSha256(currentCore), delivered.members[0].metadataSha256)
    const { clientUpdateProtocol: _capability, ...withoutCapability } = currentCore
    void _capability
    checkpoint.notEqual(releaseMetadataSha256(withoutCapability), delivered.members[0].metadataSha256, 'removing capability changes immutable metadata identity')
    checkpoint.equal(Object.hasOwn(JSON.parse(originalCoreMetadata.toString()), 'clientUpdateProtocol'), false)
    checkpoint.deepEqual(await readFile(join(root, 'releases/client-core/1.0.0/manifest.json')), originalCoreMetadata)
    checkpoint.deepEqual(await readFile(join(root, 'releases/client-core/1.0.0/artifact.json')), originalCoreArtifact)
    checkpoint.deepEqual(Object.keys(catalog.releases['client-core']).sort(), ['1.0.0', plan.new[0].version].sort())
    const full = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'client-full']), currentCommit)
    checkpoint.deepEqual(full.runtimes, [])
    checkpoint.equal(full.testStableVersionFloors?.['client-core'], undefined, 'the feature-owned raised Core line must not inherit the MAIN floor')
    checkpoint.deepEqual(full.new.map(item => item.componentId), [...clientPlatformIds.filter(id => id !== 'client-core'), 'platform', 'bootstrap'])
    const fullFile = join(output, 'full-plan.json')
    await writeFile(fullFile, JSON.stringify(full))
    execFileSync('npm', ['run', 'package', '--', '--quiet'], { env: { ...env, ICODE_RELEASE_PLAN_FILE: fullFile } })
    execFileSync('node', ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, fullFile, '--assemble-only'], { env })
    const reusedArtifact = 'dist/components/client-core/artifact.json'
    const expectedArtifact = await readFile(reusedArtifact)
    checkpoint.equal(JSON.parse(expectedArtifact.toString()).clientUpdateProtocol, 1, 'a reused capable Core retains its original artifact declaration')
    execFileSync('node', ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, fullFile, '--assemble-only'], { env })
    checkpoint.deepEqual(await readFile(reusedArtifact), expectedArtifact)
    await writeFile(reusedArtifact, 'conflicting previous output')
    checkpoint.throws(() => execFileSync('node', ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, fullFile, '--assemble-only'], { env, stdio: 'pipe' }), /reused output content mismatch/)
    checkpoint.equal(await readFile(reusedArtifact, 'utf8'), 'conflicting previous output')
    await writeFile(reusedArtifact, expectedArtifact)
    const expandedFile = join('dist', Object.keys(JSON.parse(expectedArtifact.toString()).files)[0]!)
    const expectedFile = await readFile(expandedFile)
    await writeFile(expandedFile, 'conflicting expanded file')
    checkpoint.throws(() => execFileSync('node', ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, fullFile, '--assemble-only'], { env, stdio: 'pipe' }), /reused output content mismatch/)
    checkpoint.equal(await readFile(expandedFile, 'utf8'), 'conflicting expanded file')
    await writeFile(expandedFile, expectedFile)
    const bom = JSON.parse(await readFile('dist/platform/bom.json', 'utf8'))
    for (const entry of bom.components as Array<{ componentId: string; version: string }>) {
      checkpoint.equal(entry.version, full.reuse.find(item => item.componentId === entry.componentId)?.version
        ?? full.new.find(item => item.componentId === entry.componentId)?.version)
    }
    checkpoint.equal(bom.components.find((item: { componentId: string }) => item.componentId === 'client-core').version, plan.new[0].version)
    const metadataFile = join(root, 'releases/client-core', plan.new[0].version, 'manifest.json')
    const metadata = JSON.parse(await readFile(metadataFile, 'utf8'))
    delete metadata.builtAt
    await writeFile(metadataFile, JSON.stringify(metadata))
    await checkpoint.rejects(Promise.resolve().then(() => execFileSync('node', ['--import', 'tsx',
      'engineering/release/publication-batch-cli.ts', 'prepare-plan', root, planFile], { env, stdio: 'pipe' })), /built release provenance is incomplete/)
  } finally {
    try {
      checkpoint.equal(process.cwd(), privateCheckout, 'restore only the isolated source fixture HEAD')
      execFileSync('git', ['-C', privateCheckout, 'checkout', '--quiet', '--detach', originalHead])
    } finally { await rm(root, { recursive: true, force: true }); await rm(output, { recursive: true, force: true }) }
  }
})

caseTest('full client materialization preserves a historical Core without assigning the current restart capability', {
  category: 'unit', reason: 'Runs the real legacy full-package reuse entry and proves original artifact, manifest and metadata hash remain unchanged without protocol 1 defaults.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-core-reuse-'))
  const output = await mkdtemp(join(tmpdir(), 'icode-legacy-core-output-'))
  try {
    const original = await baseline(root, { withDependencies: true })
    const coreVersion = original.members.find(member => member.componentId === 'client-core')!.version
    const metadataFile = join(root, 'releases/client-core', coreVersion, 'manifest.json')
    const artifactFile = join(root, 'releases/client-core', coreVersion, 'artifact.json')
    const metadata = await readFile(metadataFile), artifact = await readFile(artifactFile)
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/legacy-core', '--channel', 'test', '--scope', 'client-full']), oldCommit)
    const member = plan.reuse.find(item => item.componentId === 'client-core')!
    checkpoint.ok(member?.reuse)
    checkpoint.equal(member.reuse!.metadataSha256, sha256(metadata))
    const planFile = join(output, 'plan.json'); await writeFile(planFile, JSON.stringify(plan))
    const prior = process.cwd()
    try {
      process.chdir(output)
      execFileSync('node', ['--import', join(prior, 'node_modules/tsx/dist/loader.mjs'), join(prior, 'engineering/release/materialize-reused.ts'), root, planFile, '--assemble-only'])
      checkpoint.deepEqual(await readFile('dist/components/client-core/artifact.json'), artifact)
      checkpoint.equal(Object.hasOwn(JSON.parse(artifact.toString()), 'clientUpdateProtocol'), false)
      checkpoint.deepEqual(await readFile(metadataFile), metadata)
      checkpoint.equal(Object.hasOwn(JSON.parse(metadata.toString()), 'clientUpdateProtocol'), false)
      checkpoint.equal(sha256(await readFile(metadataFile)), member.reuse!.metadataSha256)
    } finally { process.chdir(prior) }
  } finally { await rm(root, { recursive: true, force: true }); await rm(output, { recursive: true, force: true }) }
})

caseTest('component release CLI omits runtime identities and never materializes unselected historical bytes', {
  category: 'unit', reason: 'Exercises the standalone release CLI boundaries with a committed Archive fixture.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-incremental-cli-'))
  const output = await mkdtemp(join(tmpdir(), 'icode-incremental-output-'))
  try {
    await baseline(root)
    const request = parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'client-core'])
    const planFile = join(output, 'plan.json')
    execFileSync('node', ['--import', 'tsx', 'engineering/release/incremental-plan-cli.ts', 'plan', root, planFile, '--assemble-only',
      '--ref', request.ref, '--channel', request.channel, '--scope', request.scope], {
      env: { ...process.env, ICODE_GIT_COMMIT: nextCommit, ICODE_RELEASE_BUILD_NUMBER: '2' },
    })
    const plan = JSON.parse(await readFile(planFile, 'utf8'))
    checkpoint.deepEqual(plan.runtimes, [])
    checkpoint.deepEqual(plan.new.map((item: { componentId: string }) => item.componentId), ['client-core'])
    const packed = await readFile(join(root, 'releases/client-daemon/1.0.0/artifact.json'))
    const controlCli = await readFile(join(root, 'releases/control-cli/1.0.0/icode-teams-control.js'))
    const prior = process.cwd()
    try {
      process.chdir(output)
      execFileSync('node', ['--import', join(prior, 'node_modules/tsx/dist/loader.mjs'), join(prior, 'engineering/release/materialize-reused.ts'), root, planFile, '--assemble-only'])
      await checkpoint.rejects(readFile(join(output, 'dist/components/client-daemon/artifact.json')), { code: 'ENOENT' })
      await checkpoint.rejects(readFile(join(output, 'dist/components/business-host/artifact.json')), { code: 'ENOENT' })
      await checkpoint.rejects(readFile(join(output, 'dist/control-cli/index.js')), { code: 'ENOENT' })
      checkpoint.deepEqual(await readFile(join(root, 'releases/client-daemon/1.0.0/artifact.json')), packed)
      checkpoint.deepEqual(await readFile(join(root, 'releases/control-cli/1.0.0/icode-teams-control.js')), controlCli)
      checkpoint.ok(!(await readFile(join(root, 'releases/client-daemon/1.0.0/manifest.json'), 'utf8')).includes(nextCommit))
    } finally { process.chdir(prior) }
  } finally { await rm(root, { recursive: true, force: true }); await rm(output, { recursive: true, force: true }) }
})
