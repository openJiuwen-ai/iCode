// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions, resetPluginStores } from '../../../testing/service-pg.js'
import { createDeploymentPlan, hostPreparationId } from '../../../../operations/applications/deployment/src/runtime/deployment-plan.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { describePlugin } from '../../../release/plugin-release.js'
import { validateReleaseSet } from '../../../release/validation/release-set.js'
import { productPublicationMembers } from '../../support/release/product-publication-members.js'
import declaredVersions from '../../../release/versions.json' with { type: 'json' }
import { publicationPlatformComponentIds } from '../../support/release/publication-platform.js'
import { buildLegacyCoreArtifact } from '../../support/release/legacy-core.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { latestComponentReleases } from '../../../release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { CLIENT_CLI_UPDATE_VERSION, editingVersions } from '../../../../framework/tests/support/client/client-update-artifacts.js'

caseTest('historical Core refuses missing or inconsistent dependency locks before building', {
  category: 'harness', reason: 'Exercises real npm ci rejection so historical builds cannot silently use current dependencies or repair a lock.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-core-lock-'))
  try {
    await mkdir(join(root, 'dependency'))
    await writeFile(join(root, 'dependency/package.json'), JSON.stringify({ name: 'local-historical-dependency', version: '1.0.0' }))
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'invalid-historical-lock', version: '1.0.0', dependencies: { 'local-historical-dependency': 'file:dependency' } }))
    await assert.rejects(buildLegacyCoreArtifact(root), /npm error code EUSAGE/)
    const lock = JSON.stringify({ name: 'invalid-historical-lock', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'invalid-historical-lock', version: '1.0.0' } } })
    await writeFile(join(root, 'package-lock.json'), lock)
    await assert.rejects(buildLegacyCoreArtifact(root), /Missing: local-historical-dependency@1\.0\.0 from lock file/)
    assert.equal(await readFile(join(root, 'package-lock.json'), 'utf8'), lock)
    for (const file of ['build-legacy.mjs', 'legacy-core.json']) await assert.rejects(readFile(join(root, file)), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('historical Core propagates dependency installation failure without producing an artifact', {
  category: 'harness', reason: 'Executes a failing dependency lifecycle through real npm ci and proves the source build never starts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-core-install-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'failed-historical-install', version: '1.0.0',
      scripts: { preinstall: `node -e "require('node:fs').writeFileSync('install-started', 'yes');process.exit(29)"` } }))
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: 'failed-historical-install', version: '1.0.0', lockfileVersion: 3,
      packages: { '': { name: 'failed-historical-install', version: '1.0.0', hasInstallScript: true } } }))
    await assert.rejects(buildLegacyCoreArtifact(root), /npm error code 29/)
    assert.equal(await readFile(join(root, 'install-started'), 'utf8'), 'yes')
    for (const file of ['build-legacy.mjs', 'legacy-core.json']) await assert.rejects(readFile(join(root, file)), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('product publication fixture closes real plugin dependencies before artifact production', {
  category: 'harness', reason: 'Packs the exact plugin members consumed by the product publisher and uses production dependency validation without building platform artifacts or publishing npm packages.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-product-members-'))
  try {
    const members = await productPublicationMembers(root)
    const releases = members.map(member => {
      const release = describePlugin(member.bytes, { artifact: 'artifact.json', publisher: 'test' })
      assert.equal(release.componentId, member.componentId)
      assert.equal(release.version, member.version)
      assert.equal(member.version, (declaredVersions.components as Record<string, string>)[member.componentId], `product fixture member ${member.componentId} must match declared version`)
      return release
    })
    assert.deepEqual(releases.filter(release => !release.componentId.endsWith('-server')).map(release => release.componentId).sort(), [
      'account-access', 'agent-adapter-agy', 'agent-adapter-claude-code', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-icode', 'agent-adapter-opencode', 'agent-adapter-pi',
      'agent-execution', 'agent-management', 'hook-management', 'hook-writer-git', 'team-groups',
    ])
    const cli = { componentId: 'client-cli', version: CLIENT_CLI_UPDATE_VERSION, hostApi: 'component-v1', dependencies: [] }
    const core = { componentId: 'client-core', version: editingVersions('product').final, hostApi: 'component-v1', dependencies: [] }
    const complete = [...releases, cli, core]
    assert.throws(() => validateReleaseSet(complete.map(release => release.componentId === 'agent-execution'
      ? { ...release, version: '1.0.0' } : release)), /requires agent-execution@/)
    assert.throws(() => validateReleaseSet([...releases, cli]), /requires client-core@/)
    assert.throws(() => validateReleaseSet([...releases, cli, { ...core, version: '1.0.23' }]), /requires client-core@/)
    for (const version of Object.values(editingVersions('product'))) {
      assert.doesNotThrow(() => validateReleaseSet([...releases, cli, { ...core, version }]))
    }
    assert.throws(() => validateReleaseSet(complete.filter(release => release.componentId !== 'hook-management')), /requires hook-management@/)
    assert.doesNotThrow(() => validateReleaseSet(complete.filter(release => release.componentId !== 'hook-writer-git')))
    assert.throws(() => validateReleaseSet([...releases, core]), /requires client-cli@/)
    assert.throws(() => validateReleaseSet([...releases, core, { ...cli, version: '1.0.0' }]), /requires client-cli@/)
    assert.throws(() => validateReleaseSet([...releases, core, { ...cli, hostApi: 'server-v2' }]), /dependency host mismatch: hook-management\/client-cli/)
    const platform = clientPlatformIds.map(componentId => ({ componentId, version: '2.0.0', hostApi: 'component-v1', dependencies: [] }))
    const productPlatformIds = new Set(publicationPlatformComponentIds('product', clientPlatformIds))
    assert.equal(productPlatformIds.has('client-ui'), false)
    const product = [...platform.filter(release => productPlatformIds.has(release.componentId)), ...complete]
    const latest = latestComponentReleases(product, compareReleaseVersions)
    assert.equal(latest.find(release => release.componentId === 'client-cli')?.version, cli.version)
    assert.equal(latest.find(release => release.componentId === 'client-core')?.version, core.version)
    assert.doesNotThrow(() => validateReleaseSet(latest))
    for (const id of ['client-core', 'client-cli']) {
      const incompatible = platform.find(release => release.componentId === id)!
      const unfiltered = latestComponentReleases([...product, incompatible], compareReleaseVersions)
      assert.equal(unfiltered.find(release => release.componentId === id)?.version, incompatible.version)
      assert.throws(() => validateReleaseSet(unfiltered), new RegExp(`requires ${id}@`))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('product publication Service members fulfill their declared initialization contracts', {
  category: 'harness', reason: 'Packs the three product fixture providers and executes a real Service transaction with isolated PostgreSQL; it does not build platform artifacts, publish packages or install a client.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-product-service-members-'))
  let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    await resetPluginStores()
    const members = (await productPublicationMembers(root)).filter(item => item.componentId.endsWith('-server'))
    const releases = members.map(item => describePlugin(item.bytes, { artifact: 'artifact.json', publisher: 'test' }))
    service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'fixture-management', callToken: 'fixture-calls', pg: testPgOptions() })
    const plan = createDeploymentPlan({ releases, targets: releases, baselines: [{ nodeId: 'server', role: 'server', components: [] }],
      nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'fixture-test', prepareTimeoutMs: 1000 })
    const preparationId = hostPreparationId(plan, 'server')
    const post = async (path: string, input: unknown) => {
      const response = await fetch(service!.url + path, { method: 'POST',
        headers: { authorization: 'Bearer fixture-management', 'content-type': 'application/json' }, body: JSON.stringify(input) })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      return result
    }
    const prepared = await post('/components/deployments/prepare', { planId: plan.id, preparationId, host: plan.hosts[0], holdUntilReleased: false,
      artifacts: Object.fromEntries(members.map((member, index) => [releases[index]!.sha256, member.bytes.toString('base64')])) })
    assert.equal(prepared.phase, 'ready')
    const result = await post(`/components/deployments/${preparationId}/execute`, {})
    assert.equal(result.phase, 'completed', JSON.stringify(result))
    const response = await fetch(`${service.url}/components`, { headers: { authorization: 'Bearer fixture-management' } })
    assert.equal(response.status, 200)
    const installed = await response.json() as Array<{ id: string; version: string; health: string }>
    for (const member of members) assert.ok(installed.some(item => item.id === member.componentId && item.version === member.version && item.health === 'healthy'))
  } finally { await service?.close(); await rm(root, { recursive: true, force: true }) }
})
