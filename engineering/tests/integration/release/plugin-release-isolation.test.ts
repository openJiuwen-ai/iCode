// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { builtinSkillNames } from '../../../release/build/builtin-skills.js'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { after } from 'node:test'
import { join, resolve } from 'node:path'
import { flowTest, type Assertions, type Flow } from '../../../testing/flow-test.js'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { observedOperation } from '../../../testing/observed-operation-flow.js'
import { publishNpmArtifact, fetchNpmArtifact } from '../../../release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog, eligibleCatalogReleases } from '../../../release/src/npm-release-catalog.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'
import { releaseComponentIds, parseReleaseRequest } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { createIncrementalPlan, sourceDependencyDeclarations, type IncrementalPlan } from '../../../release/incremental-plan.js'
import { resolveReleaseDependencies } from '../../../release/src/release-plan.js'
import { publishNpmRelease } from '../../../release/npm-publication.js'

const originalDirectory = process.cwd()
const sourceDirectory = mkdtempSync(join(tmpdir(), 'icode-isolation-checkout-'))
const checkout = join(sourceDirectory, 'checkout')
const objects = join(sourceDirectory, 'objects')
mkdirSync(objects, { recursive: true })
const commonObjects = resolve(originalDirectory, execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim(), 'objects')
const sourceEnvironment = { ...process.env, GIT_INDEX_FILE: join(sourceDirectory, 'index'),
  GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: commonObjects,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
try {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env: sourceEnvironment }).trim()
  const parent = git('rev-parse', 'HEAD')
  git('read-tree', parent)
  git('add', '-A', '--', '.')
  const snapshot = execFileSync('git', ['commit-tree', git('write-tree'), '-p', parent], { encoding: 'utf8', env: sourceEnvironment, input: 'isolated current release source fixture\n' }).trim()
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', originalDirectory, checkout])
  appendFileSync(join(checkout, '.git/objects/info/alternates'), `${objects}\n`)
  execFileSync('git', ['-C', checkout, 'checkout', '--quiet', '--detach', snapshot])
  execFileSync('git', ['-C', checkout, 'update-ref', 'refs/remotes/origin/main', snapshot])
  symlinkSync(join(originalDirectory, 'node_modules'), join(checkout, 'node_modules'), 'junction')
  process.chdir(checkout)
} catch (error) { rmSync(sourceDirectory, { recursive: true, force: true }); throw error }
after(() => { process.chdir(originalDirectory); rmSync(sourceDirectory, { recursive: true, force: true }) })


const previousBytecode = process.env.PYTHONDONTWRITEBYTECODE
process.env.PYTHONDONTWRITEBYTECODE = '1'
after(() => { if (previousBytecode === undefined) delete process.env.PYTHONDONTWRITEBYTECODE; else process.env.PYTHONDONTWRITEBYTECODE = previousBytecode })
const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const at = '2026-09-21T00:00:00.000Z'
const authoredDependencies = sourceDependencyDeclarations(source)
const A = 'data-access-server', B = 'data-platform-server'
const declarations = JSON.parse(execFileSync('git', ['show', `${source}:engineering/release/versions.json`], { encoding: 'utf8' })) as { deliveryVersion: string; components: Record<string, string> }
function changedSource(path: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'teams-isolation-source-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index'), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env }).trim()
  try {
    git('read-tree', source)
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { encoding: 'utf8', input: `${git('show', `${source}:${path}`)}\n// isolated source change\n` }).trim()
    git('update-index', '--cacheinfo', `100644,${blob},${path}`)
    return execFileSync('git', ['commit-tree', git('write-tree'), '-p', source], { encoding: 'utf8', env, input: 'isolated plugin source fixture\n' }).trim()
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
const aSource = changedSource('business/domain/data-access/src/service/pack.ts')
const bSource = changedSource('business/domain/data-platform/src/service/pack.ts')
const request = (id = A, ref = 'feature/a', scope = id) => parseReleaseRequest(['--ref', ref, '--channel', 'test', '--scope', scope])
const empty = (): ReleaseCatalogSnapshot => ({ schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })

async function fixture(flow: Flow) {
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  const commit = <T>(terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<T>) => observedOperation(flow, () => registry.records,
    { name: 'publication.catalog.commit', componentId: 'npm-artifacts', terminal, ...(terminal === 'ok' ? { event: 'publication.catalog.committed' } : {}) }, body)
  const candidate = async (componentId: string, version: string, options: { commit?: string; ref?: string; dependencies?: ReleaseManifest['dependencies'] } = {}): Promise<ReleaseManifest> => {
    const directory = join(registry.root, `${componentId}-${version}`)
    const installation = ['server-runtime', 'server-deployment'].includes(componentId)
    await mkdir(directory)
    const bytes = Buffer.from(JSON.stringify({ componentId, version }))
    const release: ReleaseManifest = { componentId, version, artifact: 'artifact.json', size: bytes.length, sha256: sha256(bytes),
      hostApi: builtinSkillNames.some(name => componentId === `skill-${name}`) ? 'skill-v1' : componentId.endsWith('-server') ? 'server-v2' : '4', dependencies: options.dependencies ?? [], publisher: 'icode-teams-official',
      source: { ref: options.ref ?? 'main', commit: options.commit ?? source }, builtAt: at }
    await writeFile(join(directory, 'artifact.json'), bytes)
    const description = releaseSnapshotBytes(release)
    await writeFile(join(directory, 'release.json'), description)
    const npmArtifact = await registry.operation('publish', 'ok', async (assert: Assertions) => {
      const result = await publishNpmArtifact(registry.config, { source: installation ? join(directory, release.artifact) : directory, metadata: { componentId, version,
        ...(installation
          ? { kind: 'installation', platform: 'linux', filename: release.artifact }
          : { kind: 'component', hostApi: release.hostApi!, dependencies: release.dependencies! }),
        publication: { source: release.source!, metadataSha256: sha256(description) } } })
      assert.equal(result.name, `@icode-teams/${installation ? 'installation' : 'component'}-${componentId}`)
      assert.equal(result.version, version)
      return result
    })
    return { ...release, npmArtifact }
  }
  const combination = (releases: ReleaseManifest[], options: { version?: string; ref?: string; projectDefault?: boolean; plan?: IncrementalPlan } = {}): ReleaseCombination => {
    const plan = options.plan
    const content: Omit<ReleaseCombination, 'id'> = { schemaVersion: 1, channel: 'test', source: { ref: plan?.request.ref ?? options.ref ?? 'main', commit: plan?.sourceCommit ?? source },
      version: plan?.deliveryVersion ?? options.version ?? `${declarations.deliveryVersion}-test.1`, scope: plan?.request.scope ?? 'components',
      operationKey: plan?.operationKey ?? sha256(Buffer.from(JSON.stringify(releases))), projectDefault: plan?.projectDefault ?? options.projectDefault ?? true,
      createdAt: plan?.createdAt ?? at, ...(plan?.baselineId ? { baselineId: plan.baselineId } : {}), runtimes: [],
      members: releases.map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256: releaseMetadataSha256(release), source: release.source!, builtAt: release.builtAt!, hostApi: release.hostApi!, dependencies: release.dependencies!, npmArtifact: release.npmArtifact })).sort((a, b) => a.componentId.localeCompare(b.componentId)) }
    return { ...content, id: combinationId(content) }
  }
  const add = (catalog: ReleaseCatalogSnapshot, releases: ReleaseManifest[], combinationValue?: ReleaseCombination) => {
    const next = structuredClone(catalog)
    for (const release of releases) (next.releases[release.componentId] ??= {})[release.version] = release
    if (combinationValue) next.combinations[combinationValue.id] = combinationValue
    return next
  }
  const seed = async (excluded: string[] = []) => {
    const omitted = new Set(excluded)
    let changed = true
    while (changed) {
      changed = false
      for (const id of releaseComponentIds) {
        if (!omitted.has(id) && authoredDependencies[id]?.some(dependency => !dependency.optional && omitted.has(dependency.componentId))) {
          omitted.add(id)
          changed = true
        }
      }
    }
    const releases: ReleaseManifest[] = []
    for (const id of releaseComponentIds.filter(id => !omitted.has(id))) releases.push(await candidate(id, `${declarations.components[id]}-test.1`, { dependencies: authoredDependencies[id] ?? [] }))
    const baseline = combination(releases, { ref: 'feature/a' })
    const state = await commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(registry.config, { catalog: add(empty(), releases, baseline) })
      assert.equal(result.generation, 1)
      return result
    })
    return { releases, baseline, state }
  }
  return { ...registry, commit, candidate, combination, add, seed,
    plan: (catalog: ReleaseCatalogSnapshot, input = request(), commit = aSource) => createIncrementalPlan(registry.root, input, commit,
      { catalog, buildNumber: Object.keys(catalog.releases).length ? '2' : '1' }) }
}

flowTest('isolation S1 S2 S5 S10: cross-ref B preserves A members while catalog CAS still rejects stale A', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const { releases, state, baseline } = await f.seed()
    let before!: IncrementalPlan, bPlan!: IncrementalPlan
    await flow.precondition('A and B independently plan from the same committed revision', async (assert: Assertions) => {
      before = await f.plan(state.catalog)
      bPlan = await f.plan(state.catalog, request(B, 'feature/b'), bSource)
      assert.deepEqual(before.new.map(item => item.componentId), [A])
      assert.deepEqual(bPlan.new.map(item => item.componentId), [B])
      assert.equal(before.npmCatalogRevision, bPlan.npmCatalogRevision)
      assert.equal(before.deliveryVersion, `${declarations.components[A]}-test.2`)
      assert.equal(bPlan.deliveryVersion, `${declarations.components[B]}-test.2`, 'independent scopes use their own component compatibility line')
      assert.equal(before.projectDefault, false)
      assert.equal(before.baselineId, undefined)
    })
    const a2 = await f.candidate(A, before.new[0]!.version, { ref: 'feature/a', commit: aSource })
    const aCombination = f.combination(releases.map(item => item.componentId === A ? a2 : item), { plan: before })
    const aProposal = f.add(state.catalog, [a2], aCombination)
    const b2 = await f.candidate(B, bPlan.new[0]!.version, { ref: 'feature/b', commit: bSource })
    const bCombination = f.combination(releases.map(item => item.componentId === B ? b2 : item), { plan: bPlan })
    const bState = await f.commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(f.config, { previous: state, catalog: f.add(state.catalog, [b2], bCombination) })
      assert.equal(result.generation, 2)
      return result
    })
    await observedOperation(flow, () => f.records, { name: 'release.npm.publish', componentId: 'npm-artifacts', terminal: 'error' }, async (assert: Assertions) => {
      const file = join(f.root, 'a-plan.json')
      await writeFile(file, JSON.stringify(before))
      await assert.rejects(publishNpmRelease(f.config, ['--plan', file]), /source commit differs from checkout/)
    })
    await f.commit('error', async (assert: Assertions) => {
      await assert.rejects(commitNpmReleaseCatalog(f.config, { previous: state, catalog: aProposal }), /catalog changed/)
      assert.deepEqual((await fetchNpmReleaseCatalog(f.config))?.catalog, bState.catalog)
      assert.equal(bState.catalog.releases[A]?.[a2.version], undefined, 'rejected A has no committed visibility')
    })
    await flow.precondition('Refresh preserves A membership and its component-owned version while the catalog revision advances', async (assert: Assertions) => {
      const after = await f.plan(bState.catalog)
      assert.deepEqual(after.new, before.new)
      assert.equal(after.reuse.some(item => item.componentId === B), false)
      assert.deepEqual(after.reuse, before.reuse)
      assert.equal(after.baselineId, before.baselineId)
      assert.equal(after.deliveryVersion, before.deliveryVersion)
      assert.deepEqual(after.reuse.filter(item => item.componentId !== B), before.reuse.filter(item => item.componentId !== B))
    })
    for (const release of [releases.find(item => item.componentId === B)!, b2, a2]) {
      await f.operation('fetch', 'ok', async (assert: Assertions) => {
        const prepared = await fetchNpmArtifact(f.config, release.npmArtifact!, f.config.cache)
        try { assert.equal(sha256(await readFile(join(prepared.payload, 'artifact.json'))), release.sha256) }
        finally { await rm(prepared.directory, { recursive: true, force: true }) }
      })
    }
    const withdrawn = structuredClone(bState.catalog)
    withdrawn.withdrawn = [{ componentId: B, version: b2.version, channel: 'test', reason: 'isolated experiment withdrawal', at }]
    const withdrawal = await f.commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(f.config, { previous: bState, catalog: withdrawn })
      assert.equal(result.generation, 3)
      return result
    })
    await flow.precondition('Withdrawn unrelated B2 leaves A eligible for a narrow reuse-only publication', async (assert: Assertions) => {
      const reusable = await f.plan(withdrawal.catalog, request(A, 'feature/reuse'), source)
      assert.equal(reusable.existingCombinationId, undefined)
      assert.deepEqual(reusable.reuse.map(item => item.componentId), [A])
      assert.equal(reusable.projectDefault, false)
      assert.deepEqual(reusable.new, [])
    })
    const unknown = await f.candidate('historical-unregistered-b', '1.0.0-test.1', { ref: 'feature/unmerged-b' })
    const foreign = f.combination([...releases, unknown], { ref: 'feature/unmerged-b', version: `${declarations.deliveryVersion}-test.9`, projectDefault: true })
    foreign.createdAt = '2026-09-21T01:00:00.000Z'
    const { id: _id, ...content } = foreign
    foreign.id = combinationId(content)
    const changed = await f.commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(f.config, { previous: withdrawal, catalog: f.add(withdrawal.catalog, [unknown], foreign) })
      assert.ok(result.catalog.combinations[foreign.id])
      return result
    })
    await flow.precondition('A local request excludes undeclared historical B while retaining its published evidence', async (assert: Assertions) => {
      const mainRequest = request(A, 'main')
      assert.deepEqual((await f.plan(withdrawal.catalog, mainRequest)).new.map(item => item.componentId), [A])
      const isolated = await f.plan(changed.catalog, mainRequest)
      assert.deepEqual(isolated.new.map(item => item.componentId), [A])
      assert.deepEqual(isolated.reuse, [])
      assert.equal(isolated.projectDefault, false)
      assert.ok(changed.catalog.combinations[foreign.id], 'historical evidence is retained')
    })
  } finally { await f.close() }
})

flowTest('isolation S3 S10: absent B and absent baseline do not expand independent A or change installation defaults', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const { state, releases } = await f.seed([B, 'collaboration-workflow'])
    await flow.precondition('No B history and no baseline both preserve independent A scope', async (assert: Assertions) => {
      assert.equal(state.catalog.releases[B], undefined)
      assert.equal(state.catalog.releases['team-collaboration'], undefined, 'an absent collaboration-workflow provider cannot leave its required consumer in the baseline')
      assert.ok(state.catalog.releases[A], 'independent A remains in the partial baseline')
      const expanded = await f.plan(state.catalog)
      assert.deepEqual(expanded.new.map(item => item.componentId), [A])
      assert.deepEqual(expanded.reuse, [])
      const first = await f.plan(empty())
      assert.deepEqual(first.new.map(item => item.componentId), [A])
      assert.equal(first.projectDefault, false)
      assert.equal(first.request.ref, 'feature/a')
      assert.equal(first.baselineId, undefined)
      for (const scope of ['client-full', 'all', 'server-full', A]) {
        const plan = await f.plan(state.catalog, request(A, 'feature/default-check', scope))
        assert.equal(plan.projectDefault, false)
      }
    })
    const b1 = await f.candidate(B, `${declarations.components[B]}-test.1`)
    const complete = f.combination([...releases, b1], { ref: 'feature/b', projectDefault: false, version: `${declarations.deliveryVersion}-test.2` })
    const next = await f.commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(f.config, { previous: state, catalog: f.add(state.catalog, [b1], complete) })
      assert.equal(result.generation, 2)
      return result
    })
    await flow.precondition('B history exists but unchanged A only reuses A', async (assert: Assertions) => {
      const plan = await f.plan(next.catalog, request(), source)
      assert.equal(plan.existingCombinationId, undefined)
      assert.deepEqual(plan.reuse.map(item => item.componentId), [A])
      assert.deepEqual(plan.new, [])
    })
    const b2 = await f.candidate(B, `${declarations.components[B]}-test.2`, { commit: bSource, ref: 'feature/b' })
    const a2 = await f.candidate(A, `${declarations.components[A]}-test.2`, { commit: aSource, ref: 'feature/a' })
    let current = next
    let members = [...releases, b1]
    for (const [index, release] of [b2, a2].entries()) {
      members = members.map(item => item.componentId === release.componentId ? release : item)
      const combination = f.combination(members, { ref: release.source!.ref, projectDefault: false, version: `${declarations.deliveryVersion}-test.${index + 3}` })
      current = await f.commit('ok', async (assert: Assertions) => {
        const result = await commitNpmReleaseCatalog(f.config, { previous: current, catalog: f.add(current.catalog, [release], combination) })
        assert.ok(result.catalog.combinations[combination.id])
        return result
      })
    }
    const withdrawn = structuredClone(current.catalog)
    withdrawn.withdrawn = [{ componentId: B, version: b2.version, channel: 'test', reason: 'isolated withdrawal of unrelated B2', at }]
    const final = await f.commit('ok', async (assert: Assertions) => {
      const result = await commitNpmReleaseCatalog(f.config, { previous: current, catalog: withdrawn })
      assert.equal(result.generation, 5)
      return result
    })
    await flow.precondition('B2 withdrawal does not require a complete A2/B1 combination for local A', async (assert: Assertions) => {
      const before = await f.plan(current.catalog, request(A, 'feature/unchanged-a'), aSource)
      assert.deepEqual(before.new, [])
      const after = await f.plan(final.catalog, request(A, 'feature/unchanged-a'), aSource)
      assert.deepEqual(after.new, [])
      assert.deepEqual(after.reuse, before.reuse)
      assert.deepEqual(after.reuse.map(item => [item.componentId, item.version, item.reuse!.sha256]), [[A, a2.version, a2.sha256]])
      assert.equal(after.projectDefault, false)
    })
  } finally { await f.close() }
})

flowTest('isolation S4: P2 publishes independently while historical B1 retains a compatible P1 closure', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const { state, releases } = await f.seed()
    const consumer = await f.candidate('team-groups', `${declarations.components['team-groups']}-test.2`, { dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }] })
    const valid = await f.commit('ok', async (assert: Assertions) => {
      const combination = f.combination(releases.map(item => item.componentId === consumer.componentId ? consumer : item), { version: `${declarations.deliveryVersion}-test.2`, ref: 'feature/consumer', projectDefault: false })
      const result = await commitNpmReleaseCatalog(f.config, { previous: state, catalog: f.add(state.catalog, [consumer], combination) })
      assert.equal(result.generation, 2)
      return result
    })
    let before!: IncrementalPlan
    await flow.precondition('Unrelated A initially plans successfully beside B1/P1', async (assert: Assertions) => {
      before = await f.plan(valid.catalog)
      assert.deepEqual(before.new.map(item => item.componentId), [A])
    })
    const artifact = join(f.root, 'p2-publication.json')
    await writeFile(artifact, JSON.stringify({ manifest: { id: 'account-access', version: '2.0.0-test.1', hostApi: '4', dependencies: [] }, files: { 'business.js': 'export const value = 2' } }))
    await observedOperation(flow, () => f.records, { name: 'release.npm.publish', componentId: 'npm-artifacts', terminal: 'ok', event: 'release.npm.published' }, async (assert: Assertions) => {
      const published = await publishNpmRelease(f.config, ['2.0.0-test.1', artifact, 'account-access'])
      const current = (await fetchNpmReleaseCatalog(f.config))!
      assert.equal(current.catalog.revision, published.revision)
      assert.deepEqual(published.components, [{ componentId: 'account-access', version: '2.0.0-test.1' }])
      assert.deepEqual(current.catalog.combinations, valid.catalog.combinations)
      assert.ok(eligibleCatalogReleases(current.catalog, 'test').some(item => item.version === '2.0.0-test.1' && item.componentId === 'account-access'))
      assert.deepEqual(current.catalog.releases['team-groups']![consumer.version], consumer)
      const after = await f.plan(current.catalog)
      assert.deepEqual(after.new, before.new)
      assert.deepEqual(after.reuse, before.reuse)
      assert.ok(Object.values(current.catalog.combinations).some(item => item.members.some(member => member.componentId === consumer.componentId && member.version === consumer.version)))
    })
  } finally { await f.close() }
})

flowTest('local reuse-only publication retains the original component without creating a combination', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const { state, releases, baseline } = await f.seed()
    const plan = await f.plan(state.catalog, request(A, 'feature/reuse-only'), source)
    await flow.precondition('Only A is reused with its original immutable identity', async (assert: Assertions) => {
      assert.deepEqual(plan.new, [])
      assert.equal(plan.existingCombinationId, undefined)
      assert.deepEqual(plan.reuse.map(item => item.componentId), [A])
      assert.equal(plan.reuse[0]!.reuse!.sha256, releases.find(item => item.componentId === A)!.sha256)
      assert.equal(plan.projectDefault, false)
    })
    const file = join(f.root, 'reuse-plan.json')
    const damaged = structuredClone(plan)
    damaged.reuse[0]!.reuse!.metadataSha256 = 'f'.repeat(64)
    await writeFile(file, JSON.stringify(damaged))
    await observedOperation(flow, () => f.records, { name: 'release.npm.publish', componentId: 'npm-artifacts', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(publishNpmRelease(f.config, ['--plan', file]), /reused component differs from frozen plan/)
      assert.equal((await fetchNpmReleaseCatalog(f.config))!.catalog.revision, state.catalog.revision)
    })
    await writeFile(file, JSON.stringify(plan))
    await observedOperation(flow, () => f.records, { name: 'release.npm.publish', componentId: 'npm-artifacts', terminal: 'ok', event: 'release.npm.published' }, async (assert: Assertions) => {
      const published = await publishNpmRelease(f.config, ['--plan', file])
      assert.deepEqual(published.components, [{ componentId: A, version: plan.reuse[0]!.version }])
      const current = (await fetchNpmReleaseCatalog(f.config))!
      assert.equal(current.catalog.revision, state.catalog.revision)
      assert.deepEqual(current.catalog.combinations, state.catalog.combinations)
      assert.deepEqual(current.catalog.releases, state.catalog.releases)
      assert.deepEqual(current.catalog.combinations[baseline.id], baseline)
    })
  } finally { await f.close() }
})

flowTest('historical consumer constraints do not prevent withdrawing a superseded provider or publishing unrelated A', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const p1 = await f.candidate('retired-provider', '1.0.0-test.1')
    const b1 = await f.candidate('retained-consumer', '1.0.0-test.1', { dependencies: [{ componentId: p1.componentId, range: '>=1.0.0-0 <2.0.0-0' }] })
    const first = await f.commit('ok', async (assert: Assertions) => {
      const current = await commitNpmReleaseCatalog(f.config, { catalog: f.add(empty(), [p1, b1], f.combination([p1, b1], { projectDefault: false })) })
      assert.equal(current.generation, 1)
      return current
    })
    const p2 = await f.candidate('retired-provider', '2.0.0-test.1')
    const b2 = await f.candidate('retained-consumer', '2.0.0-test.1', { dependencies: [{ componentId: p2.componentId, range: '>=2.0.0-0 <3.0.0-0' }] })
    const second = await f.commit('ok', async (assert: Assertions) => {
      const current = await commitNpmReleaseCatalog(f.config, { previous: first, catalog: f.add(first.catalog, [p2, b2], f.combination([p2, b2], { projectDefault: false })) })
      assert.equal(current.generation, 2)
      return current
    })
    const catalog = structuredClone(second.catalog)
    catalog.withdrawn = [{ componentId: p1.componentId, version: p1.version, channel: 'test', reason: 'superseded provider', at }]
    await f.commit('ok', async (assert: Assertions) => {
      const current = await commitNpmReleaseCatalog(f.config, { previous: second, catalog })
      assert.deepEqual(current.catalog.releases['retained-consumer']![b1.version], b1)
      const eligible = eligibleCatalogReleases(current.catalog, 'test')
      assert.throws(() => resolveReleaseDependencies([b1], eligible), /requires retired-provider/)
      const plan = await f.plan(current.catalog)
      assert.deepEqual(plan.new.map(item => item.componentId), [A])
      assert.deepEqual(plan.reuse, [])
    })
  } finally { await f.close() }
})
