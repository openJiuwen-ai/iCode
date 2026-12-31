// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { checkedReleaseCombination, combinationId, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { sha256 } from '../../../release/src/releases.js'
import { parseReleaseRequest, releaseComponentIds } from '../../../release/src/release-request.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { baseline, createIncrementalPlan, currentDeclarations, nextCommit, oldCommit, sourceFixture } from '../../support/release/incremental-source.js'

caseTest('an older declared compatibility line refuses higher published test history', {
  category: 'unit', reason: 'Exercises real input graph and committed Archive metadata across the old-to-new test version boundary.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-test-version-baseline-'))
  try {
    const original = await baseline(root, { version: '2.9.0-test.20260913.2', channel: 'test', ref: 'feature/core' })
    const request = parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'client-core'])
    await checkpoint.rejects(createIncrementalPlan(root, request, nextCommit), /compatibility line explicitly/)
    checkpoint.equal(original.members.find(item => item.componentId === 'client-daemon')?.version, '2.9.0-test.20260913.2')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('full TEST planning compares only against the latest baseline without scanning historical candidates', {
  category: 'unit', reason: 'Changed components against the latest TEST baseline rebuild directly instead of traversing unbounded historical releases; resolveHistory is only invoked when the latest release is withdrawn.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-matching-test-history-'))
  try {
    const componentId = 'chrys-release-catalog-server'
    const branchCommit = sourceFixture(nextCommit, {
      'business/domain/agent-adapter-icode/src/service/chrys-release-catalog/server.ts': '// separate branch build input',
    })
    const declaredLine = currentDeclarations.components[componentId]!
    const olderMatch = `${declaredLine}-test.44260288339`
    const latestFromBranch = `${declaredLine}-test.44677910448`
    await baseline(root, { version: '1.0.0-test.1', channel: 'test', sourceCommit: nextCommit,
      componentVersions: { ...Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.44260288339`])), [componentId]: olderMatch } })
    await baseline(root, { version: '1.0.0-test.2', channel: 'test', ref: 'feature/chrys', sourceCommit: branchCommit,
      componentVersions: { ...Object.fromEntries(Object.entries(currentDeclarations.components).map(([id, version]) => [id, `${version}-test.44677910448`])), [componentId]: latestFromBranch }, operationKey: 'f'.repeat(64), projectDefault: false })

    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all'])
    let historyCalls: string[][] = []
    const plan = await createIncrementalPlan(root, request, nextCommit, {
      buildNumber: '48500000001',
      resolveHistory: async ids => { historyCalls.push(ids); throw new Error('unexpected historical scan') },
    })
    checkpoint.deepEqual(historyCalls, [], 'non-withdrawn changed components must not trigger historical catalog scans')
    const rebuilt = plan.new.find(item => item.componentId === componentId)
    checkpoint.equal(rebuilt?.version, `${declaredLine}-test.48500000001`)
    checkpoint.deepEqual(rebuilt?.reason, ['build inputs changed'])
    checkpoint.ok(!plan.reuse.some(item => item.componentId === componentId))
    checkpoint.ok(plan.reuse.some(item => item.componentId === 'account-access-server'), 'unchanged baseline components are still reused')

    const catalog = await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: true })
    const freeze = (raw: unknown): ReleaseManifest => {
      const manifest = raw as ReleaseManifest
      const description = releaseSnapshotBytes(manifest)
      return { ...manifest, npmArtifact: { registry: 'https://registry.example/npm-v2/', name: `@icode-teams/component-${manifest.componentId}`,
        version: manifest.version, integrity: `sha512-${'A'.repeat(86)}==`,
        tarball: `https://registry.example/npm-v2/@icode-teams/component-${manifest.componentId}/-/component-${manifest.componentId}-${manifest.version}.tgz`,
        releaseFormat: 2, description: { sha256: sha256(description), size: description.length } } }
    }
    const frozenReleases = Object.fromEntries(Object.entries(catalog.releases).map(([id, versions]) => [id,
      Object.fromEntries(Object.entries(versions).map(([version, raw]) => [version, freeze(raw)]))]))
    const latestOnly = { ...catalog, combinations: {}, releases: Object.fromEntries(Object.entries(frozenReleases).map(([id, versions]) => [id,
      id === componentId ? { [latestFromBranch]: versions[latestFromBranch]! } : versions])),
      withdrawn: [{ channel: 'test' as const, componentId, version: latestFromBranch, at: '2026-12-10T00:00:00.000Z', reason: 'test withdrawal' }] }
    historyCalls = []
    const recovered = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', componentId]), nextCommit, {
      buildNumber: '48500000002',
      catalog: latestOnly,
      resolveHistory: async ids => {
        historyCalls.push(ids)
        return { ...latestOnly, releases: { [componentId]: { [olderMatch]: frozenReleases[componentId]![olderMatch]! } } }
      },
    })
    checkpoint.deepEqual(historyCalls, [[componentId]], 'withdrawn latest release must still recover its prior baseline via resolveHistory')
    checkpoint.equal(recovered.reuse.find(item => item.componentId === componentId)?.version, olderMatch)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Core-only request selects no unrequested plugin releases', {
  category: 'unit', reason: 'Synthetic committed Archive and real Git input graph exercise read-only planning without publishing.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-incremental-plan-'))
  try {
    const original = await baseline(root)
    const request = parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'client-core'])
    const plan = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.deepEqual(plan.runtimes, [])
    checkpoint.equal(plan.baselineId, undefined)
    checkpoint.deepEqual(plan.new.map(item => item.componentId), ['client-core'])
    checkpoint.ok(plan.new[0].version.includes('-test.'))
    checkpoint.deepEqual(plan.reuse, [])
    checkpoint.equal((await createIncrementalPlan(root, request, oldCommit)).new.length, 0)
    const baselineCore = original.members.find(member => member.componentId === 'client-core')!
    const declarationsAt = (version: string) => sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify({
      ...currentDeclarations, components: { ...currentDeclarations.components, 'client-core': version },
    }) })
    const stableRequest = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'client-core'])
    const stableReuse = await createIncrementalPlan(root, stableRequest, declarationsAt(baselineCore.version))
    checkpoint.deepEqual(stableReuse.new, [])
    checkpoint.equal(stableReuse.reuse[0]!.reuse!.source.commit, baselineCore.source.commit)
    await checkpoint.rejects(createIncrementalPlan(root, stableRequest, declarationsAt('0.0.1')), /older than published history/)
    const [major, minor, patch] = baselineCore.version.split('.').map(Number)
    const advancedVersion = `${major}.${minor}.${patch! + 1}`
    const advanced = await createIncrementalPlan(root, stableRequest, declarationsAt(advancedVersion))
    checkpoint.deepEqual(advanced.new.map(item => [item.componentId, item.version]), [['client-core', advancedVersion]])
    checkpoint.deepEqual(advanced.reuse, [])
    const contaminated = { ...original, members: original.members.map(member => member.componentId === 'account-access'
      ? { ...member, version: '1.1.0-test.1' } : member) }
    const { id: ignoredId, ...contaminatedContent } = contaminated
    void ignoredId
    await checkpoint.rejects(Promise.resolve().then(() => checkedReleaseCombination({ ...contaminated,
      id: combinationId(contaminatedContent) })), /prod combination contains a test release/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a baseline missing declared components introduces them without rebuilding the rest', {
  category: 'unit', reason: 'Synthetic committed Archive and the real input graph exercise the registry-growth path read-only.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-incremental-introduced-'))
  const strict = await mkdtemp(join(tmpdir(), 'icode-incremental-incomplete-'))
  try {
    const introduced = ['team-collaboration', 'team-collaboration-server']
    const original = await baseline(root, { exclude: introduced, sourceCommit: nextCommit, componentVersions: currentDeclarations.components })
    const request = parseReleaseRequest(['--ref', 'feature/core', '--channel', 'test', '--scope', 'all'])
    const plan = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.equal(plan.baselineId, original.id)
    checkpoint.deepEqual(plan.new.map(item => item.componentId), [...introduced, 'platform', 'bootstrap', 'server-install'])
    checkpoint.deepEqual(plan.new.filter(item => introduced.includes(item.componentId)).map(item => item.reason),
      introduced.map(() => ['initial release or missing baseline component']))
    checkpoint.ok(plan.new.filter(item => introduced.includes(item.componentId)).every(item => item.version.includes('-test.')))
    const reusedIds = new Set(plan.reuse.map(item => item.componentId))
    for (const id of releaseComponentIds) {
      if (introduced.includes(id)) continue
      checkpoint.ok(reusedIds.has(id), `unchanged component must not be rebuilt: ${id}`)
    }
    for (const id of ['client-core', 'client-daemon', 'team-groups', 'auth-management']) {
      checkpoint.equal(plan.reuse.find(item => item.componentId === id)?.reuse?.sha256, original.members.find(item => item.componentId === id)?.sha256)
    }
    const incomplete = await baseline(strict, { exclude: ['team-groups'], sourceCommit: nextCommit, componentVersions: currentDeclarations.components })
    const recovered = await createIncrementalPlan(strict, request, nextCommit)
    checkpoint.equal(recovered.baselineId, incomplete.id)
    checkpoint.deepEqual(recovered.new.map(item => item.componentId), ['team-groups', 'platform', 'bootstrap'])
    checkpoint.equal(recovered.reuse.find(item => item.componentId === 'team-collaboration')?.reuse?.sha256, incomplete.members.find(item => item.componentId === 'team-collaboration')?.sha256)
  } finally { await rm(root, { recursive: true, force: true }); await rm(strict, { recursive: true, force: true }) }
})

caseTest('compatible provider-only source changes publish the provider and retain consumer artifacts', {
  category: 'unit', reason: 'Uses real pack inputs and authored consumer declarations to prove compatible upgrades do not force republishing.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-compatible-provider-'))
  try {
    const previous = sourceFixture(nextCommit, { 'business/foundation/account-access/src/client/index.ts': '// previous compatible provider implementation' })
    const original = await baseline(root, { sourceCommit: previous, withDependencies: true })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/provider', '--channel', 'test', '--scope', 'account-access']), nextCommit)
    checkpoint.deepEqual(plan.new.map(item => item.componentId), ['account-access'])
    checkpoint.deepEqual(plan.reuse, [])
    const declarations = JSON.parse(execFileSync('git', ['show', `${nextCommit}:engineering/release/versions.json`], { encoding: 'utf8' }))
    declarations.components['account-access'] = '2.0.0'
    const breaking = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify(declarations) })
    const independent = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/provider-breaking', '--channel', 'test', '--scope', 'account-access']), breaking)
    checkpoint.deepEqual(independent.new.map(item => [item.componentId, item.version]), [['account-access', '2.0.0-test.1']])
    checkpoint.deepEqual(independent.reuse, [])
    checkpoint.equal(independent.projectDefault, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an empty Archive keeps independent scope narrow and requires explicit full installation publication', {
  category: 'unit', reason: 'Verifies first-release planning selects every required component without inventing a historical baseline.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-first-release-'))
  try {
    const request = parseReleaseRequest(['--ref', 'feature/first', '--channel', 'test', '--scope', 'account-access'])
    const consumer = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.deepEqual(consumer.new.map(item => item.componentId), ['account-access'])
    checkpoint.deepEqual(consumer.reuse, [])
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/first', '--channel', 'test', '--scope', 'control-cli']), nextCommit)
    checkpoint.deepEqual(plan.runtimes, [])
    checkpoint.equal(plan.baselineId, undefined)
    checkpoint.equal(plan.projectDefault, false)
    const explicitRequest = parseReleaseRequest(['--ref', 'feature/first', '--channel', 'test', '--scope', 'all', '--test-iteration', '2'])
    const explicit = await createIncrementalPlan(root, explicitRequest, nextCommit)
    checkpoint.equal(explicit.new.length, releaseComponentIds.length + 3)
    checkpoint.ok(explicit.new.every(item => item.version === (currentDeclarations.components[item.componentId]
      ? `${currentDeclarations.components[item.componentId]}-test.2`
      : item.componentId === 'server-install' ? '1.0.0-test.2' : `${currentDeclarations.deliveryVersion}-test.2`)))
    checkpoint.equal(explicit.deliveryVersion, `${currentDeclarations.deliveryVersion}-test.2`)
    checkpoint.equal(explicit.sourceCommit, nextCommit)
    checkpoint.deepEqual(explicit.reuse, [])
    checkpoint.ok(explicit.operationKey !== plan.operationKey)
    const otherIteration = await createIncrementalPlan(root, { ...explicitRequest, testIteration: '3' }, nextCommit)
    checkpoint.ok(explicit.operationKey !== otherIteration.operationKey)
    const lowerHistoryVersions = (line: string, iteration: string) => Object.fromEntries(Object.entries(currentDeclarations.components)
      .filter(([, declared]) => compareReleaseVersions(declared, line) < 0)
      .map(([id, declared]) => [id, `${declared}-test.${iteration}`]))
    await baseline(root, { version: '1.0.0-test.1', channel: 'test', ref: 'feature/first', exclude: ['data-access', 'data-access-server'], componentVersions: lowerHistoryVersions('1.0.0', '1') })
    const advanced = await createIncrementalPlan(root, explicitRequest, oldCommit)
    checkpoint.equal(advanced.new.length, releaseComponentIds.length + 1)
    checkpoint.ok(advanced.new.every(item => item.version === (currentDeclarations.components[item.componentId]
      ? `${currentDeclarations.components[item.componentId]}-test.2`
      : item.componentId === 'server-install' ? '1.0.0-test.2' : `${currentDeclarations.deliveryVersion}-test.2`)))
    checkpoint.deepEqual(advanced.reuse.map(item => item.componentId).sort(), ['server-deployment', 'server-runtime'])
    checkpoint.equal(advanced.reuse[0]!.version, '1.0.0-test.1', 'explicit application iterations preserve unchanged runtime identity')
    const historyRoot = join(root, 'higher-history')
    const historyLine = currentDeclarations.components['account-access']!
    const historyDeliveryLine = compareReleaseVersions(currentDeclarations.deliveryVersion, historyLine) < 0 ? currentDeclarations.deliveryVersion : historyLine
    await baseline(historyRoot, { version: `${historyDeliveryLine}-test.3`, channel: 'test', ref: 'feature/first', exclude: ['data-access', 'data-access-server'], componentVersions: { ...lowerHistoryVersions(historyLine, '3'), 'account-access': `${historyLine}-test.3` } })
    await checkpoint.rejects(createIncrementalPlan(historyRoot, explicitRequest, nextCommit), /older than published history/)
    const forward = await createIncrementalPlan(historyRoot, { ...explicitRequest, testIteration: '4' }, nextCommit)
    checkpoint.equal(forward.new.find(item => item.componentId === 'account-access')?.version, `${historyLine}-test.4`)
    checkpoint.equal(forward.new.length, releaseComponentIds.length + 1)
    checkpoint.ok(forward.new.every(item => item.version === `${currentDeclarations.components[item.componentId] ?? currentDeclarations.deliveryVersion}-test.4`))
    const retryCatalog = await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: true })
    const { id: oldId, ...retryContent } = Object.values(retryCatalog.combinations).find(item => item.version === '1.0.0-test.1')!
    const sameOperation = { ...retryContent, operationKey: explicit.operationKey }
    const retryCombination = { ...sameOperation, id: combinationId(sameOperation) }
    delete retryCatalog.combinations[oldId]
    retryCatalog.combinations[retryCombination.id] = retryCombination
    const unqualified = Object.values(Object.values(retryCatalog.releases)[0]!)[0] as { componentId: string; version: string }
    await checkpoint.rejects(createIncrementalPlan(root, explicitRequest, nextCommit, { catalog: retryCatalog }), (error: Error) =>
      error.message.includes(`${unqualified.componentId}@${unqualified.version} is not frozen release format 2`))


    checkpoint.deepEqual(plan.reuse, [])
    checkpoint.deepEqual(plan.new.map(item => item.componentId), ['control-cli'])
    checkpoint.ok(plan.new.filter(item => releaseComponentIds.includes(item.componentId as typeof releaseComponentIds[number]))
      .every(item => item.version.includes('-test.')))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('unselected new components do not enter a local publication', {
  category: 'unit', reason: 'Proves a baseline that predates Data Access is extended explicitly instead of being rejected as corrupt or silently omitted.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-introduced-components-'))
  try {
    await baseline(root, { version: '1.0.0-test.12', channel: 'test', ref: 'main', exclude: ['data-access', 'data-access-server'] })
    const request = parseReleaseRequest(['--ref', 'feature/data-access', '--channel', 'test', '--scope', 'account-access'])
    const plan = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.equal(plan.new.length, 0)
    checkpoint.deepEqual(plan.reuse.map(item => item.componentId), ['account-access'])
    checkpoint.ok(!plan.new.some(item => item.componentId === 'server-install'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a component introduced by another test ref stays outside an unrelated local publication', {
  category: 'unit', reason: 'A committed nondefault introduction remains reusable by later refs instead of permanently blocking test publication.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cross-ref-introduction-'))
  try {
    await baseline(root, { version: '1.0.0-test.1', channel: 'test', ref: 'main', exclude: ['control-cli', 'data-access', 'data-access-server'] })
    await baseline(root, { version: '1.0.0-test.2', channel: 'test', ref: 'feature/data-access', exclude: ['control-cli'], projectDefault: false })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/control-cli', '--channel', 'test', '--scope', 'control-cli']), nextCommit)
    checkpoint.equal(plan.baselineId, undefined)
    checkpoint.deepEqual(plan.reuse, [])
    checkpoint.equal(plan.projectDefault, false)
    checkpoint.deepEqual(plan.new.map(item => item.componentId), ['control-cli'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('H01 H02 H03: a feature full test release keeps the public default while a main full test release advances it', {
  category: 'unit', reason: 'The same committed baseline and source inputs isolate the ref-specific default promotion decision.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-default-ref-isolation-'))
  try {
    const original = await baseline(root, { version: '1.0.0-test.1', channel: 'test', ref: 'main', componentVersions: currentDeclarations.components, withDependencies: true })
    const feature = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'feature/isolation', '--channel', 'test', '--scope', 'all']), nextCommit)
    const main = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), nextCommit)
    checkpoint.equal(feature.baselineId, original.id)
    checkpoint.equal(main.baselineId, original.id)
    checkpoint.equal(feature.projectDefault, false, 'feature full publication must not promote the public test default')
    checkpoint.equal(main.projectDefault, true, 'main full publication must promote the public test default')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('H04 H05: main full membership follows current source after a historical feature default introduced another component', {
    category: 'unit', reason: 'A committed historical feature member remains in Archive history without becoming a required main source declaration.',
}, async () => {
    const root = await mkdtemp(join(tmpdir(), 'icode-historical-feature-member-'));
    try {
        const historicalOnlyId: string = 'historical-feature-only-server';
        checkpoint.equal(new Set<string>(releaseComponentIds).has(historicalOnlyId), false, 'fixture member must remain absent from current source');
        const historical = await baseline(root, { version: '1.0.0-test.1', channel: 'test', ref: 'feature/data-platform',
            projectDefault: true, extraIds: [historicalOnlyId], componentVersions: currentDeclarations.components, withDependencies: true });
        checkpoint.ok(historical.members.some(item => item.componentId === historicalOnlyId));
        const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), nextCommit);
        checkpoint.equal(plan.baselineId, historical.id);
        checkpoint.equal([...plan.new, ...plan.reuse].some(item => item.componentId === historicalOnlyId), false);
        checkpoint.equal(plan.projectDefault, true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

caseTest('K01 K02: client-full keeps real cross-host dependencies but excludes unrelated server components', {
  category: 'unit', reason: 'A committed client baseline and real source declarations distinguish required server providers from unrelated servers.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-full-isolation-'))
  const fresh = await mkdtemp(join(tmpdir(), 'icode-client-full-first-provider-'))
  try {
    const unrelated = ['control-host', 'business-host']
    const required = ['account-access-server', 'chrys-release-catalog-server', 'data-platform-server']
    await baseline(root, { exclude: unrelated, withDependencies: true })
    const plan = await createIncrementalPlan(root, parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'client-full']), nextCommit)
    checkpoint.ok(plan.new.some(item => item.componentId === 'client-cli'), 'the source-changed CLI must satisfy Hook dependencies as a newly planned Core component')
    const selected = [...plan.new, ...plan.reuse].map(item => item.componentId)
    checkpoint.ok(selected.includes('platform'))
    checkpoint.ok(selected.includes('bootstrap'))
    for (const id of unrelated) checkpoint.equal(selected.includes(id), false, `unrelated server component entered client-full: ${id}`)
    for (const id of required) checkpoint.equal(selected.includes(id), true, `declared cross-host dependency was omitted: ${id}`)
    checkpoint.equal(selected.includes('server-install'), false)
    const first = await createIncrementalPlan(fresh,
      parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'client-full']), nextCommit)
    checkpoint.ok(first.new.some(item => item.componentId === 'client-cli'), 'first client-full must include its CLI provider')
    for (const id of required) checkpoint.equal(first.new.some(item => item.componentId === id), true, `first client-full omitted a required provider: ${id}`)
    const manifestPath = 'business/foundation/account-access/manifest.json'
    const impossibleManifest = JSON.parse(execFileSync('git', ['show', `${nextCommit}:${manifestPath}`], { encoding: 'utf8' }))
    impossibleManifest.client.dependencies[0].range = '>=999.0.0-0 <1000.0.0-0'
    const incompatible = sourceFixture(nextCommit, { [manifestPath]: JSON.stringify(impossibleManifest) }, true)
    await checkpoint.rejects(createIncrementalPlan(fresh,
      parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'client-full']), incompatible), /requires account-access-server/)
  } finally { await rm(root, { recursive: true, force: true }); await rm(fresh, { recursive: true, force: true }) }
})

caseTest('client-full rejects a newly planned CLI outside Hook compatibility', {
  category: 'unit', reason: 'Real source planning must retain the Hook version constraint after assigning platform components their Core host identity.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-full-incompatible-cli-'))
  try {
    const incompatible = sourceFixture(nextCommit, { 'engineering/release/versions.json': JSON.stringify({
      ...currentDeclarations, components: { ...currentDeclarations.components, 'client-cli': '2.0.0' },
    }) })
    await checkpoint.rejects(createIncrementalPlan(root,
      parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', 'client-full']), incompatible), /requires client-cli@/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
