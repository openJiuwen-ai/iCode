// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { assembleServerDeploymentArchive, readServerDeployment, unpackServerDeployment } from '../../../release/src/server-deployment.js'
import { nextCommit } from '../../support/release/incremental-source.js'

caseTest('server deployment archive fixes material bytes independently and rejects incomplete or corrupt layouts', {
  category: 'unit', reason: 'Exercises the production producer and consumer over real ZIP bytes without deploying a server.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-deployment-contract-'))
  const names = ['compose.yaml', 'icode-teams-updater@.service', 'install-server.js', 'install-updater.js', 'server-updater.js'] as const
  try {
    const inputs = Object.fromEntries(await Promise.all(names.map(async name => {
      const path = join(root, name)
      await writeFile(path, `fixed material: ${name}`)
      return [name, path]
    }))) as Record<typeof names[number], string>
    const archive = join(root, 'materials.zip')
    const metadata = await assembleServerDeploymentArchive(join(root, 'assembled'), archive, '1.0.0', inputs)
    await assembleServerDeploymentArchive(join(root, 'again'), join(root, 'again.zip'), '1.0.0', inputs)
    checkpoint.deepEqual(await readFile(archive), await readFile(join(root, 'again.zip')), 'same inputs reproduce the exact immutable archive')
    const extracted = join(root, 'extracted')
    unpackServerDeployment(archive, extracted)
    checkpoint.deepEqual(await readServerDeployment(extracted, '1.0.0'), metadata)
    await checkpoint.rejects(readServerDeployment(extracted, '1.0.1'), /invalid server deployment contract/)
    const metadataPath = join(extracted, 'server-deployment.json')
    await writeFile(metadataPath, JSON.stringify({ ...metadata, serverRuntime: 'server-runtime-v2' }))
    await checkpoint.rejects(readServerDeployment(extracted, '1.0.0'), /invalid server deployment contract/)
    await writeFile(metadataPath, JSON.stringify(metadata))
    await writeFile(join(extracted, 'install-server.js'), 'corrupt script')
    await checkpoint.rejects(readServerDeployment(extracted, '1.0.0'), /integrity mismatch/)
    await rm(join(extracted, 'install-server.js'))
    await symlink(inputs['install-server.js'], join(extracted, 'install-server.js'))
    await checkpoint.rejects(readServerDeployment(extracted, '1.0.0'), /regular files/)
    await rm(join(extracted, 'install-server.js'))
    await checkpoint.rejects(readServerDeployment(extracted, '1.0.0'), /inventory/)
    for (const entry of ['unexpected.txt', 'runtime.json']) {
      await writeFile(join(root, entry), 'not deployment materials')
      execFileSync('zip', ['-q', archive, entry], { cwd: root })
      checkpoint.throws(() => unpackServerDeployment(archive, join(root, 'rejected')), /archive inventory/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the planned producer builds and archives deployment materials without images or installation products', {
  category: 'unit', reason: 'Runs the actual build and assembler in the isolated source checkout, retaining the source commit and artifact manifest.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-deployment-producer-'))
  try {
    const plan = join(root, 'plan.json')
    await writeFile(plan, JSON.stringify({ schemaVersion: 1, sourceCommit: nextCommit, deliveryVersion: '9.0.0',
      request: { ref: 'main', channel: 'prod', scope: 'catalog', components: [] }, reuse: [],
      new: [{ componentId: 'server-deployment', version: '1.0.0' }] }))
    const env = { ...process.env, ICODE_RELEASE_PLAN_FILE: plan, ICODE_RELEASE_ASSEMBLY_ONLY: '1',
      ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256') }
    execFileSync(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts'], { env, timeout: 120_000, stdio: 'pipe' })
    const args = ['--import', 'tsx', 'engineering/release/assemble-release.ts', '--plan', plan]
    execFileSync(process.execPath, args, { env, timeout: 30_000, stdio: 'pipe' })
    const directory = join(root, 'releases/server-deployment/1.0.0')
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    checkpoint.equal(manifest.serverRuntime, 'server-runtime-v1')
    checkpoint.equal(manifest.source.commit, nextCommit)
    checkpoint.equal(manifest.hostApi, 'server-deployment-v1')
    const bytes = await readFile(join(directory, manifest.artifact))
    checkpoint.deepEqual(await readFile(join(root, 'sha256', manifest.sha256)), bytes)
    execFileSync(process.execPath, args, { env, timeout: 30_000, stdio: 'pipe' })
    checkpoint.deepEqual(await readFile(join(directory, manifest.artifact)), bytes, 'assembly retry preserves exact bytes')
    const extracted = join(root, 'verified')
    unpackServerDeployment(join(directory, manifest.artifact), extracted)
    checkpoint.equal((await readServerDeployment(extracted, '1.0.0')).version, '1.0.0')
    checkpoint.deepEqual(JSON.parse(execFileSync(process.execPath, [join(extracted, 'install-server.js'), '--capabilities'], { encoding: 'utf8' })), { serverHostInstallation: 1 }, 'published installer explicitly supports server Host installation before plugin preparation')
    const reusePlan = join(root, 'reuse.json')
    await writeFile(reusePlan, JSON.stringify({ schemaVersion: 1, request: { scope: 'all' }, new: [],
      reuse: [{ componentId: 'server-deployment', version: '1.0.0', reuse: manifest }] }))
    execFileSync(process.execPath, ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, reusePlan, '--assemble-only'], { env, timeout: 30_000, stdio: 'pipe' })
    checkpoint.deepEqual(await readFile(join(directory, manifest.artifact)), bytes, 'full assembly reuses the infrastructure ZIP without parsing it as an application bundle')

  } finally { await rm(root, { recursive: true, force: true }) }
})
