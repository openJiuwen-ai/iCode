// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { batchBytes, batchRevision } from '../../../release/src/publication-batch.js'
import { mainVersionOrigins } from '../../../release/publish-main-versions.js'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { sourceScopeComponents, automaticTestVersion, explicitTestVersion, nextTestComponentVersion, nextTestDeliveryVersion, sourceDependencyDeclarations } from '../../../release/incremental-plan.js'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { combinationId } from '../../../release/src/release-combination.js'
import { nonDeploymentReleaseComponentIds, parseReleaseRequest, releaseComponentIds } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { baseline, checkout, createIncrementalPlan, currentDeclarations, initialDeclarationCommit, nextCommit, sourceDirectory, sourceFixture } from '../../support/release/incremental-source.js'

caseTest('publication matrix B1 B5 N3: selected components start independently without published providers', {
  category: 'unit', reason: 'Uses the real source input graph and an empty catalog to protect independent first publication planning.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'independent-first-publication-'))
  try {
    for (const ids of [['client-core'], ['account-access'], ['control-host'], ['client-ui', 'account-access']]) {
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/independent', '--channel', 'test', '--scope', ids.join(',')]), nextCommit)
      checkpoint.deepEqual(plan.new.map(item => item.componentId).sort(), [...ids].sort())
      checkpoint.deepEqual(plan.reuse, [])
      checkpoint.equal(plan.baselineId, undefined)
      checkpoint.equal(plan.projectDefault, false)
      for (const item of plan.new) checkpoint.equal(item.version, `${currentDeclarations.components[item.componentId]}-test.1`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('independent main publication preserves runtime declarations while complete assembly rejects an incompatible provider', {
  category: 'unit', reason: 'Runs the real production planner for the same source under component and full scopes; removing origin scheduling barriers must not relax the complete-package dependency gate.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-independent-closure-'))
  try {
    const path = 'business/domain/data-access/manifest.json'
    const manifest = JSON.parse(execFileSync('git', ['show', `${nextCommit}:${path}`], { encoding: 'utf8' }))
    const dependency = manifest.client.dependencies.find((item: { componentId: string }) => item.componentId === 'account-access')
    checkpoint.ok(dependency, 'the fixture must modify a real runtime dependency')
    dependency.range = '>=999.0.0-0 <1000.0.0-0'
    const source = sourceFixture(nextCommit, { [path]: JSON.stringify(manifest) }, true)
    const declarations = sourceDependencyDeclarations(source)
    checkpoint.equal(declarations['data-access']!.find(item => item.componentId === 'account-access')!.range, '>=999.0.0-0 <1000.0.0-0')
    const partial = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'data-access']), source)
    checkpoint.deepEqual(partial.new.map(item => item.componentId), ['data-access'])
    checkpoint.deepEqual(partial.reuse, [])
    for (const scope of ['all', 'catalog']) await checkpoint.rejects(createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', scope]), source), /data-access@.*requires account-access@>=999\.0\.0-0 <1000\.0\.0-0/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('P05 P06: simultaneous changed branches receive distinct test build versions', {
  category: 'unit', reason: 'Two branches planning against the same empty catalog must not claim the same component version.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-branch-version-race-'))
  try {
    const first = sourceFixture(nextCommit, { 'business/foundation/account-access/src/client/pack.ts': '// branch A input' })
    const second = sourceFixture(nextCommit, { 'business/foundation/account-access/src/client/pack.ts': '// branch B input' })
    const request = (ref: string) => parseReleaseRequest(['--ref', ref, '--channel', 'test', '--scope', 'account-access'])
    const options = (buildNumber: string): Parameters<typeof createIncrementalPlan>[3] & { buildNumber: string } => ({ buildNumber })
    const [a, b] = await Promise.all([
      createIncrementalPlan(root, request('feature/branch-a'), first, options('36000000001')),
      createIncrementalPlan(root, request('feature/branch-b'), second, options('36000000002')),
    ])
    checkpoint.notEqual(a.new[0]?.inputSha256, b.new[0]?.inputSha256)
    checkpoint.notEqual(a.new[0]?.version, b.new[0]?.version)
    checkpoint.equal((await createIncrementalPlan(root, request('feature/branch-a'), first, options('36000000001'))).new[0]?.version, a.new[0]?.version)
    await baseline(root, { version: b.new[0]!.version, channel: 'test', ref: 'feature/branch-b', sourceCommit: second })
    const late = await createIncrementalPlan(root, request('feature/branch-a'), first, options('36000000001'))
    checkpoint.equal(late.new[0]?.version, a.new[0]?.version)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('publication matrix B2: npm catalog proves derived members when retrying a full installation', {
  category: 'unit', reason: 'A committed full installation retry must find platform and bootstrap proofs in the npm catalog documents.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-derived-retry-'))
  try {
    const original = await baseline(root, { version: '1.0.0-test.2', channel: 'test', ref: 'feature/retry', sourceCommit: nextCommit })
    const request = parseReleaseRequest(['--ref', 'feature/retry', '--channel', 'test', '--scope', 'all'])
    const catalog = await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: true })
    catalog.releases = {}
    const { id: _id, ...content } = original
    const retry = { ...content, operationKey: sha256(Buffer.from(JSON.stringify({ request, sourceCommit: nextCommit }))),
      members: content.members.filter(member => ['platform', 'bootstrap'].includes(member.componentId)) }
    const combination = { ...retry, id: combinationId(retry) }
    catalog.combinations = { [combination.id]: combination }
    const plan = await createIncrementalPlan(root, request, nextCommit, { catalog })
    checkpoint.equal(plan.existingCombinationId, combination.id)
    checkpoint.deepEqual(plan.verificationMembers?.map(member => member.componentId).sort(), ['bootstrap', 'platform'])
    delete catalog.bootstrap['1.0.0-test.2']
    await checkpoint.rejects(createIncrementalPlan(root, request, nextCommit, { catalog }), /committed release proof missing: bootstrap@1\.0\.0-test\.2/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('component test versions follow the explicitly declared compatibility line', { category: 'unit', reason: 'Checks test iteration without automatically choosing a new major.' }, () => {
  checkpoint.equal(nextTestComponentVersion([], '1.0.0'), '1.0.0-test.1')
  const history = ['1.0.0-test.1']
  checkpoint.equal(nextTestComponentVersion(history, '1.0.0'), '1.0.0-test.2')
  checkpoint.equal(nextTestComponentVersion(['1.0.0'], '1.0.0'), '1.0.1-test.1')
  checkpoint.equal(nextTestComponentVersion(['1.9.0-test.1'], '2.0.0'), '2.0.0-test.1')
  checkpoint.throws(() => nextTestComponentVersion(['2.0.0-test.1'], '1.0.0'), /compatibility line explicitly/)
})

caseTest('delivery test versions follow the declared stable target and committed test sequence', { category: 'unit', reason: 'Checks release-series allocation without publishing.' }, () => {
  checkpoint.equal(nextTestDeliveryVersion('1.0.0', []), '1.0.0-test.1')
  checkpoint.equal(nextTestDeliveryVersion('1.0.0', ['1.0.0-test.1', '1.0.0-test.2']), '1.0.0-test.3')
  checkpoint.equal(nextTestDeliveryVersion('1.0.0', ['1.0.0']), '1.0.1-test.1')
  checkpoint.throws(() => nextTestDeliveryVersion('1.0.0', ['2.0.0']), /older than stable history/)
})

caseTest('business-scoped test iteration publishes only its targets', {
  category: 'unit', reason: 'The E2E test may request deterministic business artifacts without selecting Core or Hosts for rebuild and download.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-business-test-scope-'))
  try {
    await baseline(root, { version: '1.0.0-test.22', channel: 'test', ref: 'feature/reuse', sourceCommit: nextCommit })
    const business = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/reuse', '--channel', 'test', '--scope', 'account-access,account-access-server', '--test-iteration', '23']), nextCommit)
    checkpoint.deepEqual(business.new.map(item => item.componentId).sort(), ['account-access', 'account-access-server'])
    checkpoint.ok(business.new.every(item => item.version.endsWith('-test.23')))
    checkpoint.deepEqual(business.reuse, [])
    checkpoint.equal(business.projectDefault, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('first stable delivery uses each pinned repository version for the complete publication', { category: 'unit', reason: 'An empty Archive requires declared versions for the delivery and every component.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-declared-delivery-'))
  try {
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all'])
    const plan = await createIncrementalPlan(root, request, initialDeclarationCommit)
    checkpoint.equal(plan.deliveryVersion, currentDeclarations.deliveryVersion)
    checkpoint.equal(plan.new.find(item => item.componentId === 'server-install')?.version, '1.0.0')
    for (const id of ['platform', 'bootstrap']) checkpoint.equal(plan.new.find(item => item.componentId === id)?.version, currentDeclarations.deliveryVersion)
    for (const [id, version] of Object.entries(currentDeclarations.components)) checkpoint.equal(plan.new.find(item => item.componentId === id)?.version, version)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('explicit test versions stay on declared compatibility lines and reject published history rollback', {
  category: 'unit', reason: 'Direct version allocation boundary for explicit test targets; candidate packages are not catalog facts.',
}, () => {
  checkpoint.equal(explicitTestVersion('1.0.0', '2', []), '1.0.0-test.2')
  checkpoint.equal(explicitTestVersion('2.0.0', '2', ['1.9.0-test.7']), '2.0.0-test.2')
  checkpoint.equal(explicitTestVersion('1.0.0', '2', ['1.0.0-test.2']), '1.0.0-test.2')
  checkpoint.throws(() => explicitTestVersion('1.0.0', '2', ['1.0.0-test.3']), /older than published history/)
  checkpoint.throws(() => explicitTestVersion('1.0.0', '2', ['1.0.0']), /older than published history/)
  checkpoint.throws(() => explicitTestVersion('1.0.0', '2', ['2.0.0-test.1']), /older than published history/)
})

caseTest('automatic test versions stay on the declared version line without advancing past main declarations', {
  category: 'unit', reason: 'Prevents TEST publication from silently bumping patch versions ahead of versions.json and blocking later main TEST deliveries.',
}, () => {
  checkpoint.equal(automaticTestVersion('1.1.39', '46220000001', []), '1.1.39-test.46220000001')
  checkpoint.equal(automaticTestVersion('1.1.39', '46220000002', ['1.1.39']), '1.1.39-test.46220000002')
  checkpoint.equal(automaticTestVersion('1.1.39', '46220000003', ['1.1.39-test.46220000001']), '1.1.39-test.46220000003')
  checkpoint.throws(() => automaticTestVersion('1.1.38', '46220000004', ['1.1.39']), /older than stable history/)
  checkpoint.throws(() => automaticTestVersion('1.1.39', '46220000005', ['1.1.40-test.46187219743']), /does not advance published test history/)
})

caseTest('every registered release component declares a stable version and a source dependency declaration', {
  category: 'unit', reason: 'Guards the release registry against a component that cannot be planned or published.',
}, () => {
  const declared = JSON.parse(execFileSync('git', ['show', `${nextCommit}:engineering/release/versions.json`], { encoding: 'utf8' })) as { components: Record<string, string> }
  const declarations = sourceDependencyDeclarations(nextCommit)
  for (const id of releaseComponentIds) {
    checkpoint.match(String(declared.components[id]), /^\d+\.\d+\.\d+$/, id)
    if ((!clientPlatformIds.includes(id as typeof clientPlatformIds[number]) && !['control-host', 'business-host'].includes(id)
      && !nonDeploymentReleaseComponentIds.has(id))) {
      checkpoint.ok(Object.hasOwn(declarations, id), `source dependency declaration missing: ${id}`)
    }
  }
  for (const id of Object.keys(declared.components)) checkpoint.ok(releaseComponentIds.includes(id as typeof releaseComponentIds[number]), `unregistered release component: ${id}`)
})

caseTest('stable main plans reuse a declared version despite later unversioned source changes', { category: 'unit', reason: 'Runs the actual planner against an immutable archive and a later source commit; no artifacts are built or published.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-declared-reuse-'))
  try {
    const original = await baseline(root, { version: currentDeclarations.deliveryVersion, channel: 'prod', ref: 'main', sourceCommit: nextCommit, componentVersions: currentDeclarations.components, withDependencies: true })
    const changed = sourceFixture(nextCommit, { 'business/foundation/account-access/src/client/pack.ts': '// later unversioned edit' })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all']), changed)
    checkpoint.deepEqual(plan.new, [])
    checkpoint.equal(plan.existingCombinationId, original.id)
    checkpoint.equal(plan.reuse.find(item => item.componentId === 'account-access')!.reuse!.source.commit, nextCommit)
    checkpoint.equal(plan.reuse.find(item => item.componentId === 'account-access')!.version, currentDeclarations.components['account-access'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a stable main version bump builds that component even with identical source and allocates the complete package version', { category: 'unit', reason: 'Runs the real publication planner, including wrapper version allocation and dependency validation, without external publication.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-declared-bump-'))
  try {
    await baseline(root, { version: currentDeclarations.deliveryVersion, channel: 'prod', ref: 'main', sourceCommit: nextCommit, componentVersions: currentDeclarations.components, withDependencies: true })
    const next = structuredClone(currentDeclarations), version = next.components['account-access']!.split('.').map(Number)
    next.components['account-access'] = `${version[0]}.${version[1]}.${version[2]! + 1}`
    const changed = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(next), 'business/foundation/team-groups/src/client/pack.ts': '// unrelated, unversioned work on main' })
    checkpoint.equal(mainVersionOrigins(changed, { 'account-access': next.components['account-access']! }).get('account-access'), changed)
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all']), changed)
    checkpoint.deepEqual(plan.new.map(item => item.componentId).sort(), ['account-access', 'bootstrap', 'platform'])
    checkpoint.equal(plan.new.find(item => item.componentId === 'account-access')!.version, next.components['account-access'])
    checkpoint.equal(plan.reuse.find(item => item.componentId === 'team-groups')!.reuse!.source.commit, nextCommit)
    const delivery = currentDeclarations.deliveryVersion.split('.').map(Number)
    checkpoint.equal(plan.deliveryVersion, `${delivery[0]}.${delivery[1]}.${delivery[2]! + 1}`)
    checkpoint.ok(plan.new.filter(item => item.componentId !== 'account-access').every(item => item.version === plan.deliveryVersion))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('complete main assembly advances after independently published components without confusing their versions with delivery versions', { category: 'unit', reason: 'Adds a controlled immutable component publication to a real Archive and runs the complete production planner; no external publication occurs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-component-then-assembly-'))
  try {
    await baseline(root, { version: currentDeclarations.deliveryVersion, channel: 'prod', ref: 'main', sourceCommit: nextCommit, componentVersions: currentDeclarations.components, withDependencies: true })
    const id = 'account-access-server', next = structuredClone(currentDeclarations)
    const componentVersion = next.components[id]!.split('.').map(Number)
    next.components[id] = `${componentVersion[0]}.${componentVersion[1]}.${componentVersion[2]! + 1}`
    const origin = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(next) })
    const metadata = JSON.parse(await readFile(join(root, 'releases', id, currentDeclarations.components[id]!, 'manifest.json'), 'utf8'))
    const source = { ref: 'main', commit: origin }, bytes = Buffer.from(JSON.stringify({ componentId: id, version: next.components[id], files: {} }))
    Object.assign(metadata, { version: next.components[id], source, sha256: sha256(bytes), size: bytes.length })
    const raw = Buffer.from(JSON.stringify(metadata)), metadataSha256 = sha256(raw), directory = join(root, 'releases', id, next.components[id])
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, metadata.artifact), bytes); await writeFile(join(directory, 'manifest.json'), raw)
    await writeFile(join(root, 'sha256', metadata.sha256), bytes)
    const member = { componentId: id, version: metadata.version, sha256: metadata.sha256, metadataSha256, source, builtAt: metadata.builtAt, hostApi: metadata.hostApi, dependencies: metadata.dependencies }
    const content = { schemaVersion: 1 as const, channel: 'prod' as const, version: metadata.version, source, scope: id, operationKey: 'e'.repeat(64), projectDefault: false, createdAt: metadata.builtAt, members: [member], runtimes: [] }
    const combination = { ...content, id: combinationId(content) }
    const batch = { schemaVersion: 1 as const, scope: id, version: metadata.version, sourceCommit: origin, components: [id], combination,
      files: [{ path: `releases/${id}/${metadata.version}/${metadata.artifact}`, size: bytes.length, sha256: metadata.sha256 }, { path: `releases/${id}/${metadata.version}/manifest.json`, size: raw.length, sha256: metadataSha256 }].sort((a, b) => a.path.localeCompare(b.path)) }
    await writeFile(join(root, 'batches', `${batchRevision(batch)}.json`), batchBytes(batch))
    const later = sourceFixture(origin, { 'business/foundation/account-access/src/client/pack.ts': '// source after the fixed version was published' })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all']), later)
    checkpoint.deepEqual(plan.new.map(item => item.componentId).sort(), ['bootstrap', 'platform', 'server-install'])
    checkpoint.equal(plan.reuse.find(item => item.componentId === id)!.reuse!.source.commit, origin)
    const delivery = currentDeclarations.deliveryVersion.split('.').map(Number)
    checkpoint.equal(plan.deliveryVersion, `${delivery[0]}.${delivery[1]}.${delivery[2]! + 1}`, 'independent component versions are not complete delivery versions')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a historical main build cannot allocate a newer delivery after a later source completed', { category: 'unit', reason: 'Uses real Git ancestry and committed Archive metadata to prevent an old failed build retry from advancing latest over a later complete package.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-old-build-order-'))
  try {
    const later = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(currentDeclarations) })
    await baseline(root, { version: currentDeclarations.deliveryVersion, channel: 'prod', ref: 'main', sourceCommit: later, componentVersions: currentDeclarations.components, withDependencies: true })
    await checkpoint.rejects(createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all']), nextCommit), /newer main source already has a complete package/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('complete catalog plans reuse published components and never select offline installation products', {
  category: 'unit', reason: 'Exercises the real input graph and production planner across first publication, prior full release, and a changed component without publishing artifacts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-component-catalog-'))
  try {
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'catalog'])
    const first = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.deepEqual(first.new.map(item => item.componentId).sort(), [...releaseComponentIds].sort())
    checkpoint.equal(first.projectDefault, true)
    const original = await baseline(root, { version: currentDeclarations.deliveryVersion, channel: 'prod', ref: 'main', sourceCommit: nextCommit, componentVersions: currentDeclarations.components, withDependencies: true })
    const reused = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.deepEqual(reused.new, [])
    checkpoint.equal(reused.existingCombinationId, undefined, 'an installation combination cannot substitute for a catalog snapshot')
    checkpoint.deepEqual(reused.reuse.map(item => item.componentId).sort(), [...releaseComponentIds].sort())
    for (const item of reused.reuse) checkpoint.equal(item.reuse!.sha256, original.members.find(member => member.componentId === item.componentId)!.sha256)
    const next = structuredClone(currentDeclarations), version = next.components['account-access']!.split('.').map(Number)
    next.components['account-access'] = `${version[0]}.${version[1]}.${version[2]! + 1}`
    const changed = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(next), 'business/foundation/account-access/src/client/pack.ts': '// changed catalog component input' })
    const update = await createIncrementalPlan(root, request, changed)
    checkpoint.deepEqual(update.new.map(item => item.componentId), ['account-access'])
    checkpoint.equal(update.new[0]!.version, next.components['account-access'])
    checkpoint.equal(update.reuse.length, releaseComponentIds.length - 1)
    checkpoint.ok([...update.new, ...update.reuse].every(item => !['server-install', 'platform', 'bootstrap'].includes(item.componentId)))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST full plans reject matching artifacts below inherited MAIN version lines', {
  category: 'harness', reason: 'Byte-identical artifacts from an older core line cannot bypass the fixed MAIN declaration; fresh TEST builds must use the declared line without advancing its patch.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-stable-floor-'))
  try {
    checkpoint.equal(execFileSync('git', ['-C', checkout, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim(), nextCommit, 'the private MAIN fixture must reserve the current source declarations')
    for (const scope of ['all', 'client-full', 'server-full']) {
      const componentId = scope === 'server-full' ? 'control-host' : 'client-core', scopedRoot = join(root, scope)
      const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.22`]))
      componentVersions[componentId] = '0.0.1-test.22'
      checkpoint.ok(compareReleaseVersions('0.0.1', currentDeclarations.components[componentId]) < 0, 'the negative fixture must be on a genuinely older core line')
      await baseline(scopedRoot, { version: '1.1.38-test.22', componentVersions, channel: 'test', ref: 'feature/stable-floor', sourceCommit: nextCommit })
      const plan = await createIncrementalPlan(scopedRoot, parseReleaseRequest(['--ref', 'feature/stable-floor', '--channel', 'test', '--scope', scope]), nextCommit, { buildNumber: '46199999001' })
      const members = [...plan.new, ...plan.reuse].filter(member => Object.hasOwn(currentDeclarations.components, member.componentId))
      checkpoint.ok(members.length > 0, 'a complete scope must select actual components')
      checkpoint.equal(plan.testBasis?.baseCommit, execFileSync('git', ['merge-base', 'refs/remotes/origin/main', nextCommit], { encoding: 'utf8' }).trim())
      checkpoint.ok(Object.keys(plan.testStableVersionFloors ?? {}).length > 0)
      const selected = new Set(sourceScopeComponents(parseReleaseRequest(['--ref', 'feature/stable-floor', '--channel', 'test', '--scope', scope]), nextCommit).initial)
      checkpoint.ok(Object.keys(plan.testStableVersionFloors ?? {}).every(id => selected.has(id)), 'the other side baseline must not expand the requested roots or dependency closure')
      for (const member of members) checkpoint.ok(compareReleaseVersions(member.version.split('-')[0]!, currentDeclarations.components[member.componentId]) >= 0, `${scope}: ${member.componentId}@${member.version} is below inherited MAIN core line ${currentDeclarations.components[member.componentId]}`)
      const rebuilt = plan.new.find(member => member.componentId === componentId)
      checkpoint.equal(rebuilt?.version, `${currentDeclarations.components[componentId]}-test.46199999001`, 'matching older-line bytes must be rebuilt on the declared TEST line')
      checkpoint.deepEqual(rebuilt?.reason, [`inherited MAIN stable floor ${currentDeclarations.components[componentId]} at ${plan.testBasis!.baseCommit}`], 'the matching source inputs must be rebuilt because of the MAIN floor alone')
      checkpoint.equal(plan.reuse.some(member => member.componentId === componentId), false, 'the lower-line publication must not be reused')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST floor permits declared-line reuse without advancing an explicitly raised component line', {
  category: 'harness', reason: 'Stable and canonical TEST artifacts on the declared line remain reusable; other prereleases retain strict comparison and a branch-owned higher patch is not raised again.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-boundaries-'))
  try {
    await baseline(root, { version: currentDeclarations.deliveryVersion, componentVersions: currentDeclarations.components, channel: 'prod', sourceCommit: nextCommit })
    const request = parseReleaseRequest(['--ref', 'feature/floor-boundaries', '--channel', 'test', '--scope', 'client-full'])
    const reused = await createIncrementalPlan(root, request, nextCommit, { buildNumber: '46199999002' })
    checkpoint.equal(reused.reuse.find(item => item.componentId === 'client-core')?.version, currentDeclarations.components['client-core'])
    checkpoint.equal(reused.new.some(item => item.componentId === 'client-core'), false)
    for (const suffix of ['test.22', 'test.46199999002.2']) {
      const sameLineRoot = join(root, suffix)
      const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-${suffix}`]))
      await baseline(sameLineRoot, { version: '1.1.38-test.22', componentVersions, channel: 'test', ref: request.ref, sourceCommit: nextCommit })
      const sameLine = await createIncrementalPlan(sameLineRoot, request, nextCommit, { buildNumber: '46199999002' })
      checkpoint.equal(sameLine.reuse.find(item => item.componentId === 'client-core')?.version, componentVersions['client-core'])
      checkpoint.equal(sameLine.reuse.find(item => item.componentId === 'client-core')?.reuse?.source.commit, nextCommit)
      checkpoint.equal(sameLine.new.some(item => item.componentId === 'client-core'), false)
    }
    for (const suffix of ['alpha.22', 'test.22.untrusted']) {
      const prereleaseRoot = join(root, suffix)
      await baseline(prereleaseRoot, { version: '1.1.38-test.22', componentVersions: { ...currentDeclarations.components, 'client-core': `${currentDeclarations.components['client-core']}-${suffix}` }, channel: 'test', ref: request.ref, sourceCommit: nextCommit })
      const prerelease = await createIncrementalPlan(prereleaseRoot, request, nextCommit, { buildNumber: '46199999002' })
      checkpoint.equal(prerelease.reuse.some(item => item.componentId === 'client-core'), false)
      checkpoint.equal(prerelease.new.find(item => item.componentId === 'client-core')?.version, `${currentDeclarations.components['client-core']}-test.46199999002`)
    }
    const declarations = structuredClone(currentDeclarations), base = declarations.components['client-core']!
    const pieces = base.split('.'); pieces[2] = String(Number(pieces[2]) + 1)
    declarations.components['client-core'] = pieces.join('.')
    const coreEntry = 'framework/client/core/src/entry/client-core.ts'
    const changedCore = execFileSync('git', ['show', `${nextCommit}:${coreEntry}`], { encoding: 'utf8' }) + '\n// branch-owned changed Core input for raised compatibility line\n'
    const source = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify({ schemaVersion: 1, ...declarations }), [coreEntry]: changedCore }, true)
    const raised = await createIncrementalPlan(root, request, source, { buildNumber: '46199999003' })
    checkpoint.equal(raised.testStableVersionFloors?.['client-core'], undefined)
    const member = [...raised.new, ...raised.reuse].find(item => item.componentId === 'client-core')!
    checkpoint.equal(member.version, `${declarations.components['client-core']}-test.46199999003`)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST floor leaves a component absent from the fixed MAIN basis on its declared initial line', {
  category: 'harness', reason: 'Uses a real Git basis without the optional component registration, then a descendant introducing it; no stable reservation may be invented for a new component.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-new-component-'))
  checkpoint.equal(await realpath(checkout), join(await realpath(sourceDirectory), 'checkout'))
  checkpoint.notEqual(await realpath(checkout), await realpath(new URL('../../../..', import.meta.url)))
  const originalMain = execFileSync('git', ['-C', checkout, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim()
  try {
    const inventoryPath = 'engineering/release/release-components.json', versionsPath = 'engineering/release/versions.json'
    const inventoryText = execFileSync('git', ['show', `${nextCommit}:${inventoryPath}`], { encoding: 'utf8' })
    const versionText = execFileSync('git', ['show', `${nextCommit}:${versionsPath}`], { encoding: 'utf8' })
    const inventory = JSON.parse(inventoryText), declarations = JSON.parse(versionText)
    delete inventory.components['workflow-designer']; delete declarations.components['workflow-designer']
    const basis = sourceFixture(nextCommit, { [inventoryPath]: JSON.stringify(inventory), [versionsPath]: JSON.stringify(declarations) }, true)
    const source = sourceFixture(basis, { [inventoryPath]: inventoryText, [versionsPath]: versionText }, true)
    execFileSync('git', ['-C', checkout, 'update-ref', 'refs/remotes/origin/main', basis])
    const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.22`]))
    await baseline(root, { version: '1.1.38-test.22', componentVersions, exclude: ['workflow-designer'], channel: 'test', ref: 'feature/new-component-floor', sourceCommit: nextCommit })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/new-component-floor', '--channel', 'test', '--scope', 'all']), source, { buildNumber: '46199999004' })
    checkpoint.equal(plan.testBasis?.baseCommit, basis)
    checkpoint.equal(plan.testStableVersionFloors?.['workflow-designer'], undefined)
    checkpoint.equal(plan.new.find(item => item.componentId === 'workflow-designer')?.version, `${currentDeclarations.components['workflow-designer']}-test.46199999004`)
  } finally { execFileSync('git', ['-C', checkout, 'update-ref', 'refs/remotes/origin/main', originalMain]); await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST floor does not change catalog component-only or explicit iteration contracts', {
  category: 'harness', reason: 'The floor belongs only to automatic complete installation scopes; regrouping,explicit component publication and intentional test iteration keep their existing version decisions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-scope-'))
  try {
    const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.22`]))
    await baseline(root, { version: '1.1.38-test.22', componentVersions, channel: 'test', ref: 'feature/floor-scope', sourceCommit: nextCommit })
    for (const scope of ['catalog', 'client-core']) {
      const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/floor-scope', '--channel', 'test', '--scope', scope]), nextCommit, { buildNumber: '46199999005' })
      checkpoint.equal(plan.testBasis, undefined); checkpoint.equal(plan.testStableVersionFloors, undefined)
      checkpoint.equal(plan.reuse.find(item => item.componentId === 'client-core')?.version, componentVersions['client-core'])
    }
    const explicit = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/floor-scope', '--channel', 'test', '--scope', 'client-full', '--test-iteration', '99']), nextCommit)
    checkpoint.equal(explicit.testBasis, undefined); checkpoint.equal(explicit.testStableVersionFloors, undefined)
    checkpoint.equal(explicit.new.find(item => item.componentId === 'client-core')?.version, `${currentDeclarations.components['client-core']}-test.99`)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST floor never reallocates an already committed original publication operation', {
  category: 'harness', reason: 'An original frozen request remains a historical fact even if its members predate the new stable floor; retry verifies original bytes and does not silently create a new plan.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-retry-'))
  try {
    const request = parseReleaseRequest(['--ref', 'feature/original-floor-plan', '--channel', 'test', '--scope', 'all'])
    const operationKey = sha256(Buffer.from(JSON.stringify({ request, sourceCommit: nextCommit })))
    const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.22`]))
    const original = await baseline(root, { version: '1.1.38-test.22', componentVersions, channel: 'test', ref: request.ref, sourceCommit: nextCommit, operationKey })
    const retry = await createIncrementalPlan(root, request, nextCommit, { buildNumber: '46199999006' })
    checkpoint.equal(retry.operationKey, operationKey); checkpoint.equal(retry.existingCombinationId, original.id)
    checkpoint.deepEqual(retry.new, []); checkpoint.deepEqual(retry.reuse, [])
    checkpoint.deepEqual(retry.verificationMembers?.map(item => [item.componentId, item.version]), original.members.map(item => [item.componentId, item.version]))
    checkpoint.equal(retry.testStableVersionFloors, undefined, 'recovery cannot replace the original plan with current allocation evidence')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST floor leaves exact installation batch synchronization independent of current MAIN refs', {
  category: 'harness', reason: 'A supported second-stage sync consumes only the exact already-published component batch; it must not require a new main basis or replace its pinned versions with floor-selected targets.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-installation-batch-'))
  checkpoint.equal(await realpath(checkout), join(await realpath(sourceDirectory), 'checkout'))
  checkpoint.notEqual(await realpath(checkout), await realpath(new URL('../../../..', import.meta.url)))
  const originalMain = execFileSync('git', ['-C', checkout, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim()
  try {
    const componentVersions = Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.22`]))
    const original = await baseline(root, { version: '1.1.38-test.22', componentVersions, channel: 'test', ref: 'feature/frozen-component-batch', sourceCommit: nextCommit })
    execFileSync('git', ['-C', checkout, 'update-ref', '-d', 'refs/remotes/origin/main'])
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/frozen-component-batch', '--channel', 'test', '--scope', 'all']), nextCommit, { buildNumber: '46199999007', installationBatch: { operationKey: 'f'.repeat(64), versions: Object.fromEntries(original.members.map(item => [item.componentId, item.version])) } })
    checkpoint.equal(plan.testBasis, undefined); checkpoint.equal(plan.testStableVersionFloors, undefined)
    for (const member of plan.reuse.filter(member => Object.hasOwn(componentVersions, member.componentId))) checkpoint.equal(member.version, componentVersions[member.componentId])
    checkpoint.equal(plan.new.some(member => Object.hasOwn(componentVersions, member.componentId)), false)
    checkpoint.equal(plan.operationKey, sha256(Buffer.from(`installation:${'f'.repeat(64)}`)))
  } finally { execFileSync('git', ['-C', checkout, 'update-ref', 'refs/remotes/origin/main', originalMain]); await rm(root, { recursive: true, force: true }) }
})

caseTest('automatic TEST full reuse retains the new request fixed basis without replacing original operation history', {
  category: 'harness', reason: 'A different publication operation can reuse an unchanged complete combination; its newly computed fixed MAIN audit evidence must survive that return while exact-operation recovery remains historical.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-main-floor-noop-combination-'))
  try {
    const request = parseReleaseRequest(['--ref', 'feature/noop-floor-plan', '--channel', 'test', '--scope', 'all'])
    const original = await baseline(root, { version: '1.1.38-test.22', componentVersions: currentDeclarations.components, channel: 'test', ref: request.ref, sourceCommit: nextCommit, operationKey: 'e'.repeat(64), projectDefault: false })
    const source = sourceFixture(nextCommit, {})
    checkpoint.notEqual(source, nextCommit, 'the new request must have a distinct source identity with identical inputs')
    const reused = await createIncrementalPlan(root, request, source, { buildNumber: '46199999008' })
    checkpoint.notEqual(reused.operationKey, original.operationKey)
    checkpoint.equal(reused.existingCombinationId, original.id)
    checkpoint.deepEqual(reused.new, [])
    checkpoint.deepEqual(reused.reuse.map(item => [item.componentId, item.version]).sort(), original.members.map(item => [item.componentId, item.version]).sort())
    checkpoint.equal(reused.verificationMembers, undefined, 'this must be the later combination reuse branch, not exact-operation recovery')
    checkpoint.deepEqual(reused.testBasis, { mainCommit: nextCommit, baseCommit: nextCommit })
    checkpoint.equal(reused.testStableVersionFloors?.['client-core'], currentDeclarations.components['client-core'])
  } finally { await rm(root, { recursive: true, force: true }) }
})
