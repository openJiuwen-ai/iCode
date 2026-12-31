// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import fs, { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { holdTimeout, waitFor as waitForCondition } from '../../../../engineering/testing/async.js'
import { builtinSkillNames, packBuiltinSkill } from '../../../../engineering/release/build/builtin-skills.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkedBuiltinSkill, skillDigest } from '../../../../framework/shared/plugin-validation/builtin-skills.js'
import { BuiltinSkillStore, RemoteComponentsBuiltinSkillStore } from '../../../../framework/client/installation/src/builtin-skill-store.js'
import { selectBuiltinSkills } from '../../../../framework/client/plugins/src/builtin-skill-selection.js'
import { obtainBuiltinSkill, obtainFrozenBuiltinSkill } from '../../../domain/agent-resources/src/client/builtin-skills.js'
import { archiveSupersededSkills, installBuiltinSkill, inspectBuiltinSkill, retireLegacyChrysBuiltinSkills, userSharedAgentsRoot, verifyBuiltinSkillPin } from '../../../domain/agent-adapter-icode/src/client/builtin-skill-install.js'
import { verifyBuiltinGuidanceDirectory, verifyBuiltinSkillDiscovery } from '../../../domain/agent-adapter-icode/src/client/builtin-skills.js'
import { resolveReleaseDependencies } from '../../../../engineering/release/src/release-plan.js'
import { assertFrozenReleaseMember, checkedReleaseCombination, combinationId, releaseMetadataSha256 } from '../../../../engineering/release/src/release-combination.js'
import type { ReleaseCombination } from '../../../../engineering/release/contracts/release-combination.js'
import type { BuiltinSkillArtifact } from '../../../../framework/shared/plugin-contracts/builtin-skills.js'
import type { ClientComponentsSnapshot } from '../../../../framework/shared/plugin-contracts/client-components.js'
import { v1UpgradeFixture } from './v1-upgrade-fixture.js'
import { inspectUpgrade, applyUpgrade } from '../../../../.agents/skills/teams-resource-upgrade/scripts/upgrade.mjs'
import { prepareBuiltinSkills } from '../../../foundation/agent-execution/src/client/builtin-skills.js'
import { AgentAdapterRegistry } from '../../../foundation/agent-execution/contracts/adapter-registry.js'
import type { PreparedBuiltinSkill } from '../../../../framework/shared/plugin-contracts/builtin-skills.js'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const source = { ref: 'fixture', commit: 'a'.repeat(40) }
const builtAt = '2026-11-04T00:00:00Z'
function componentLifecycleFixture() {
  let snapshot: ClientComponentsSnapshot = { contractVersion: 1, revision: 0, ready: false, components: [] }
  const listeners = new Set<() => void>()
  return { getSnapshot: () => structuredClone(snapshot), subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    publish(components: ClientComponentsSnapshot['components'], ready = true) { snapshot = { contractVersion: 1, revision: snapshot.revision + 1, ready, components }; for (const listener of listeners) listener() },
    listenerCount: () => listeners.size,
  }
}
function release(artifact: BuiltinSkillArtifact): ReleaseManifest {
  const bytes = Buffer.from(JSON.stringify(artifact))
  return { componentId: artifact.componentId, version: artifact.version, hostApi: artifact.hostApi, type: 'skill', dependencies: artifact.dependencies,
    publisher: 'icode-teams-official', artifact: 'http://127.0.0.1/fixture.json', sha256: skillDigest(bytes), size: bytes.length, source, builtAt }
}

function deferredSkillRead() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function builtinOwnerConcurrencyFixture(t: { after(callback: () => Promise<void>): void }, options: {
  library?: 'legacy' | 'upgraded'
  names?: Array<(typeof builtinSkillNames)[number]>
  read?: (skills: Awaited<ReturnType<BuiltinSkillStore['skills']>>, ordinal: number) => Promise<Awaited<ReturnType<BuiltinSkillStore['skills']>>>
  release?: () => void
} = {}) {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { packAgentResources } = await import('../../../domain/agent-resources/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js'), { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'builtin-owner-concurrency-')), home = join(root, 'home'), resourceData = join(root, 'plugins/agent-resources/data')
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA }
  process.env.HOME = home; process.env.USERPROFILE = home; process.env.APPDATA = join(home, 'AppData/Roaming')
  const ctx = new Context(), records: Array<{ name?: string; attributes?: Record<string, unknown> }> = []
  const telemetry = setupTelemetry({ serviceName: 'builtin-owner-concurrency', nodeId: 'fixture', record: record => { records.push(record) } }); telemetry.provide(ctx)
  let closing: Promise<void> | undefined
  const close = () => closing ??= ctx.fiber.dispose()
  t.after(async () => {
    options.release?.()
    await close(); await telemetry.shutdown()
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA'] as const) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]
    }
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(home, { recursive: true })
  if (options.library) {
    await v1UpgradeFixture(root, true)
    if (options.library === 'upgraded') {
      const plan = await inspectUpgrade(resourceData)
      await applyUpgrade(resourceData, plan.planKey, { stopped: true })
      const final = await inspectUpgrade(resourceData)
      if (final.stage !== 'v2-v3') throw new Error('Missing v2 catalog before final upgrade')
      await applyUpgrade(resourceData, final.planKey, { stopped: true })
    }
  }
  const libraryPaths = [join(root, 'plugins/agent-management/data/configuration-resources.json'),
    ...['configuration-resources', 'acquired', 'published', 'applied', 'derived', 'subscriptions'].map(name => join(resourceData, name + '.json'))]
  const libraryBytes = await Promise.all(libraryPaths.map(async path => {
    try { return await readFile(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined }
  }))
  const store = new BuiltinSkillStore(join(root, 'core'))
  let selected: Awaited<ReturnType<BuiltinSkillStore['skills']>> = [], reads = 0
  const activate = async (version: string) => {
    for (const name of options.names ?? builtinSkillNames) {
      const artifact = await packBuiltinSkill(repository, name, version), metadata = release(artifact)
      await store.activate(await store.prepare(metadata, Buffer.from(JSON.stringify(artifact))), metadata)
    }
    selected = await store.skills()
  }
  await activate('1.0.0')
  const unusedCall = async () => { throw new Error('Unexpected adapter or account call') }
  const resourcesArtifact = await packAgentResources('1.0.0', join(root, 'resources.json')), resourcesFile = join(root, 'resources.mjs')
  await writeFile(resourcesFile, resourcesArtifact.files['business.js']!)
  await ctx.plugin((await importFixtureModule(pathToFileURL(resourcesFile).href)).default, {
    dataDir: resourceData,
    resources: { skills: async () => { const current = selected, ordinal = ++reads; return options.read ? options.read(current, ordinal) : current } },
  })
  const resources = ctx.get('agent-resources') as { call(input: unknown, call: typeof unusedCall, caller?: { componentId: string }): Promise<unknown> }
  const components = componentLifecycleFixture(), managerArtifact = await packAgentManagement('1.0.0', join(root, 'manager.json')), managerFile = join(root, 'manager.mjs')
  await writeFile(managerFile, managerArtifact.files['business.js']!)
  await ctx.plugin((await importFixtureModule(pathToFileURL(managerFile).href)).default, {
    dataDir: join(root, 'plugins/agent-management/data'), businessUrl: 'https://fixture.example', resources: {}, components, dependencies: { call: unusedCall },
    dispatch: { call: async (target: string, input: unknown) => { assert.equal(target, 'agent-resources'); return resources.call(input, unusedCall, { componentId: 'agent-management' }) } },
  })
  const manager = ctx.get('agent-management') as { call(input: unknown, call: typeof unusedCall): Promise<{ status: string }> }
  return {
    home, resourceData, records, close, activate, components,
    resourceCall: (input: unknown, componentId?: string) => resources.call(input, unusedCall, componentId ? { componentId } : undefined),
    assertLibraryUnchanged: async () => {
      for (const [index, path] of libraryPaths.entries()) {
        if (libraryBytes[index] === undefined) await assert.rejects(readFile(path), { code: 'ENOENT' })
        else assert.deepEqual(await readFile(path), libraryBytes[index], path)
      }
    },
    reads: () => reads,
    selected: () => selected,
    manual: () => manager.call({ action: 'builtin.sync' }, unusedCall),
    publish: () => components.publish([
      ...['agent-management', 'agent-resources'].map(id => ({ id, type: 'feature' as const, version: '1.0.0', active: true, runtimeRevision: 1 })),
      ...selected.map(item => ({ id: item.artifact.componentId, type: 'skill' as const, version: item.artifact.version, digest: item.sha256, active: true })),
    ]),
    pins: () => Promise.all(selected.map(async item => JSON.parse(await readFile(join(home, '.agents/skills', item.artifact.name, '.teams-builtin-skill.json'), 'utf8')) as { version: string; sha256: string })),
  }
}

async function waitForBuiltinOwner(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('Builtin Skill owner did not settle')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

for (const library of ['fresh', 'legacy', 'upgraded'] as const) caseTest(`official Skill acquisition and task preparation stay independent of the resource library: ${library}`, {
  category: 'harness', reason: 'Packed management and resource providers exercise real official caches and shared installations, plus the task preparation consumer, while fresh, released v1 and upgraded v2 catalogs remain unchanged.', timeout: 30000,
}, async t => {
  const fixture = await builtinOwnerConcurrencyFixture(t, { names: [builtinSkillNames[0]!], ...(library === 'fresh' ? {} : { library }) })
  const acquired = await fixture.resourceCall({ action: 'builtin.obtain' }, 'agent-management')
  assert.ok(Array.isArray(acquired), 'official acquisition must return Skills, never a library status object')
  assert.equal(acquired.length, 1)
  await assert.rejects(fixture.resourceCall({ action: 'builtin.obtain' }), /managed launch coordinator/)
  await assert.rejects(fixture.resourceCall({ action: 'builtin.obtain' }, 'team-collaboration'), /managed launch coordinator/)
  fixture.publish()
  await waitForBuiltinOwner(() => fixture.records.some(record => record.name === 'agent.builtin-skills.applied'))
  assert.equal((await fixture.manual()).status, 'already-applied')
  const expected = fixture.selected().map(({ artifact, sha256 }) => ({ componentId: artifact.componentId, version: artifact.version, name: artifact.name, sha256, contentSha256: artifact.files.find(file => file.path === 'SKILL.md')!.sha256 }))
  const source = await fixture.resourceCall({ action: 'builtin.obtain', consumerId: 'team-collaboration', expected }, 'agent-execution') as PreparedBuiltinSkill[]
  assert.ok(Array.isArray(source)); assert.equal(source.length, 1)
  assert.equal(source[0]!.sha256, expected[0]!.sha256)
  await assert.rejects(fixture.resourceCall({ action: 'builtin.obtain', consumerId: 'team-collaboration', expected }, 'agent-management'), /frozen official Skill request/)
  await assert.rejects(fixture.resourceCall({ action: 'builtin.obtain', consumerId: 'team-collaboration', expected: [{ ...expected[0]!, contentSha256: 'a'.repeat(64) }] }, 'agent-execution'), /identity differs/)
  const registry = new AgentAdapterRegistry([])
  t.mock.method(registry, 'invoke', async (...[_call, adapterId, command]: Parameters<AgentAdapterRegistry['invoke']>) => {
    assert.equal(adapterId, 'chrys'); assert.equal(command.action, 'work.builtin.inspect')
    return Promise.all((command.skills as PreparedBuiltinSkill[]).map(skill => inspectBuiltinSkill(join(fixture.home, '.agents'), skill)))
  })
  const pins = await prepareBuiltinSkills({ dataDir: fixture.resourceData, resources: { skills: async () => fixture.selected() },
    dispatch: { call: async (id, input) => { assert.equal(id, 'agent-resources'); return fixture.resourceCall(input, 'agent-execution') } } },
    'team-collaboration', registry, { owner: { adapterId: 'chrys', instanceId: 'fixture', environment: 'local' }, name: 'fixture',
      installation: { id: 'fixture', kind: 'cli', entry: 'fixture', target: 'fixture', status: 'ready', checkedAt: 'fixture' } },
    async () => { throw new Error('No account or native process call expected') }, false, expected)
  assert.equal(pins.length, 1)
  await verifyBuiltinSkillPin(pins[0]!)
  await fixture.assertLibraryUnchanged()
})

caseTest('manual builtin.sync shares the background owner execution before entering real resource-cache locks', { category: 'harness', reason: 'Packed manager and resource entries use real stored Skills and native locks while a controlled Core resource read exposes concurrent entry.', timeout: 30000 }, async t => {
  const first = deferredSkillRead()
  const fixture = await builtinOwnerConcurrencyFixture(t, { read: async (skills, ordinal) => { if (ordinal === 1) await first.promise; return skills }, release: first.resolve })
  fixture.publish(); await waitForBuiltinOwner(() => fixture.reads() === 1)
  const manual = fixture.manual().then(value => ({ value }), error => ({ error }))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(fixture.reads(), 1, 'manual must not concurrently obtain the same resource-cache files')
  first.resolve()
  const result = await manual
  assert.ok('value' in result, 'a same-owner manual request must not fail on its own background cache lock')
  assert.equal(result.value.status, 'already-applied')
  assert.deepEqual((await fixture.pins()).map(pin => pin.sha256), fixture.selected().map(skill => skill.sha256))
  assert.equal(fixture.records.filter(record => record.name === 'agent.builtin-skills.applied').length, 1)
})

caseTest('manual builtin.sync does not inherit a component-cancelled background signal', { category: 'harness', reason: 'A real lifecycle update cancels the older packed background call while a queued manual call must apply the current stored Skill selection.', timeout: 30000 }, async t => {
  const first = deferredSkillRead()
  const fixture = await builtinOwnerConcurrencyFixture(t, { read: async (skills, ordinal) => { if (ordinal === 1) await first.promise; return skills }, release: first.resolve })
  fixture.publish(); await waitForBuiltinOwner(() => fixture.reads() === 1)
  const manual = fixture.manual().then(value => ({ value }), error => ({ error }))
  await fixture.activate('1.0.1'); fixture.publish(); first.resolve()
  const result = await manual
  assert.ok('value' in result, 'cancelling background work must not cancel the independent manual request')
  assert.equal(result.value.status, 'applied')
  await waitForBuiltinOwner(() => fixture.reads() >= 3)
  assert.deepEqual((await fixture.pins()).map(pin => [pin.version, pin.sha256]), fixture.selected().map(skill => ['1.0.1', skill.sha256]))
  assert.equal(fixture.records.filter(record => record.name === 'agent.builtin-skills.sync.failed').length, 0, 'component cancellation is not a failed background retry')
  assert.ok(fixture.records.some(record => record.name === 'agent.builtin-skills.sync' && record.attributes?.['result.outcome'] === 'cancelled' && record.attributes?.['result.reason'] === 'superseded'))
  assert.ok(!fixture.records.some(record => record.name === 'operation.failed' && record.attributes?.name === 'agent.builtin-skills.sync'))
})

caseTest('builtin Skill sync reports independent aborts and parks EXDEV until a new request', {
  category: 'harness', reason: 'The scheduler distinguishes a rejected dependency from cancellation by its owner and does not loop on immutable mount boundaries.',
}, async t => {
  const { createBuiltinSkillSync } = await import('../../../foundation/agent-management/src/client/builtin-skill-sync.js')
  const external = AbortSignal.abort().reason
  const mount = Object.assign(new Error('readonly lower layer'), { code: 'EXDEV' })
  const failures: unknown[] = []
  const retryDelay = 1_000
  const retry = holdTimeout(t, retryDelay)
  let attempts = 0
  const sync = createBuiltinSkillSync(async () => {
    attempts++
    if (attempts === 1) throw external
    if (attempts === 2) throw mount
  }, error => failures.push(error), [retryDelay, retryDelay])
  try {
    sync.request()
    await retry()
    await waitForCondition(() => failures.length, count => count === 2, 'EXDEV reported')
    assert.equal(retry.scheduled(), 1)
    assert.equal(retry.pending(), 0)
    assert.deepEqual(failures, [external, mount])
    assert.equal(attempts, 2)
    sync.request()
    await waitForCondition(() => attempts, count => count === 3, 'explicit request resumes sync')
  } finally { await sync.close() }
})

caseTest('closing the builtin Skill owner cancels queued manual work and drains actual resource-cache activity', { category: 'harness', reason: 'The real packed owner is disposed during a resource read; queued work must not enter resources or write shared Skills after close.', timeout: 30000 }, async t => {
  const { fileLockHeld } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const first = deferredSkillRead()
  const fixture = await builtinOwnerConcurrencyFixture(t, { read: async (skills, ordinal) => { if (ordinal === 1) await first.promise; return skills }, release: first.resolve })
  fixture.publish(); await waitForBuiltinOwner(() => fixture.reads() === 1)
  const manual = fixture.manual().then(value => ({ value }), error => ({ error }))
  const closing = fixture.close(); await waitForBuiltinOwner(() => fixture.components.listenerCount() === 0); first.resolve()
  await closing
  const result = await manual
  assert.ok('error' in result); assert.equal(result.error.name, 'AbortError')
  assert.equal(fixture.reads(), 1, 'closed-owner manual work never calls the resource entry')
  for (const skill of fixture.selected()) {
    await assert.rejects(readFile(join(fixture.home, '.agents/skills', skill.artifact.name, '.teams-builtin-skill.json')), { code: 'ENOENT' })
    assert.equal(await fileLockHeld(join(fixture.resourceData, 'builtin', skill.sha256 + '.lock')), false)
  }
  fixture.publish(); await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(fixture.reads(), 1, 'disposed lifecycle subscriptions cannot start later work')
})

caseTest('builtin Skill owner preserves a real external cache-lock failure and permits the next independent call', { category: 'harness', reason: 'An external native lock still rejects the actual resource entry; the owner queue must preserve that error without becoming permanently rejected.', timeout: 30000 }, async t => {
  const { acquireFileLock } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const fixture = await builtinOwnerConcurrencyFixture(t, { names: [builtinSkillNames[0]!] })
  const parent = join(fixture.resourceData, 'builtin'); await mkdir(parent, { recursive: true })
  const unlock = await acquireFileLock(join(parent, fixture.selected()[0]!.sha256 + '.lock'))
  try { await assert.rejects(fixture.manual(), /client operation lock failed/) }
  finally { await unlock() }
  assert.equal((await fixture.manual()).status, 'applied')
  assert.deepEqual((await fixture.pins()).map(pin => pin.sha256), fixture.selected().map(skill => skill.sha256))
})

caseTest('both official Skills are independent data components with frozen dependency closure and self-contained workflow attachments', { category: 'harness', reason: 'Exercises actual Skill packing, frozen component storage and dependency resolution in temporary directories.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-components-'))
  try {
    const store = new BuiltinSkillStore(join(root, 'core'))
    const releases: ReleaseManifest[] = []
    for (const name of builtinSkillNames) {
      const artifact = await packBuiltinSkill(repository, name, '1.0.0')
      assert.deepEqual(artifact, await packBuiltinSkill(repository, name, '1.0.0'), 'unchanged inputs produce identical reusable bytes')
      const metadata = release(artifact), bytes = Buffer.from(JSON.stringify(artifact))
      const prepared = await store.prepare(metadata, bytes)
      assert.equal((await store.skills()).length, releases.length, 'acquisition does not commit an installation')
      await store.activate(prepared, metadata)
      releases.push(metadata)
      assert.equal((await store.components()).find(item => item.id === artifact.componentId)?.type, 'skill')
      assert.equal(Object.hasOwn(artifact, 'business'), false, 'a Skill is never an executable plugin')
    }
    const consumer: ReleaseManifest = { ...releases[0]!, componentId: 'consumer', hostApi: '5', type: 'feature', version: '9.0.0', dependencies: releases.map(item => ({ componentId: item.componentId, range: '>=1.0.0-0 <2.0.0-0', host: 'resource' })) }
    const cli: ReleaseManifest = { ...consumer, componentId: 'client-cli', version: '1.0.17', hostApi: 'component-v1', type: 'platform', dependencies: [] }
    const core = { ...cli, componentId: 'client-core', version: '1.0.25' }
    const selected = resolveReleaseDependencies([consumer], [...releases, cli, core])
    assert.deepEqual(
      selected.map(item => item.componentId).sort(),
      [consumer.componentId, cli.componentId, core.componentId, ...releases.map(item => item.componentId)].sort(),
    )
    assert.throws(() => resolveReleaseDependencies([consumer], [...releases, core]), /client-cli/)
    assert.throws(() => resolveReleaseDependencies([consumer], [...releases, cli, { ...core, version: '1.0.24' }]), /client-core/)
    const content: Omit<ReleaseCombination, 'id'> = { schemaVersion: 2, source, scope: 'fixture', operationKey: 'b'.repeat(64), projectDefault: false, createdAt: builtAt, runtimes: [],
      members: selected.map(item => ({ componentId: item.componentId, version: item.version, hostApi: item.hostApi, sha256: item.sha256, metadataSha256: releaseMetadataSha256(item), source, builtAt, dependencies: item.dependencies ?? [] })) }
    const combination = checkedReleaseCombination({ ...content, id: combinationId(content) })
    assertFrozenReleaseMember(releases[0]!, combination.members.find(item => item.componentId === releases[0]!.componentId)!)
    assert.throws(() => checkedReleaseCombination({ ...combination, members: combination.members.map((item, i) => i ? item : { ...item, sha256: '0'.repeat(64) }) }), /identity mismatch/)
    const workflow = (await store.skills()).find(item => item.artifact.name === 'teams-configuration')!.artifact
    const primary = Buffer.from(workflow.files.find(file => file.path === 'references/workflow-authoring.md')!.content, 'base64').toString('utf8')
    assert.doesNotMatch(primary, /\.\.\/\.\.\/\.\.\/business/)
    for (const attachment of ['references/feature.collaboration.txt', 'references/research.collaboration.txt', 'references/contract-types.ts', 'references/sdk.d.ts']) assert.ok(workflow.files.some(file => file.path === attachment))
    await assert.rejects(store.prepare(releases[0]!, Buffer.from('damaged download')), /digest or size/)
    const oversized = { ...releases[0]!, source: { ref: 'x'.repeat(2 * 1024 * 1024), commit: 'a'.repeat(40) } }
    await assert.rejects(store.activate({ componentId: oversized.componentId, version: oversized.version, sha256: oversized.sha256 }, oversized), /inventory exceeds limit/)
    assert.equal((await store.skills()).length, builtinSkillNames.length, 'an unreadable candidate cannot replace the committed inventory')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode guidance accepts installed and reused physical pins but rejects a redirected shared root', {
  category: 'unit',
  reason: 'Checks the restricted preparation directory guard with real official installations and Windows junctions or POSIX directory links.',
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'icode-guidance-')))
  try {
    const environment = { HOME: home, USERPROFILE: home }
    const root = userSharedAgentsRoot(environment), data = join(home, 'resources')
    const first = join(home, 'first'), second = join(home, 'second')
    const kind = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(first)
    await symlink(first, root, kind)
    const artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0')
    const source = await obtainBuiltinSkill(data, { artifact, sha256: skillDigest(JSON.stringify(artifact)) })
    const installed = await installBuiltinSkill(data, root, source)
    assert.equal(installed.directory, join(first, 'skills', installed.name))
    await verifyBuiltinGuidanceDirectory(environment, installed)
    const reused = await inspectBuiltinSkill(root, source)
    await verifyBuiltinGuidanceDirectory(environment, reused)
    const replacement = await installBuiltinSkill(data, second, source)
    await unlink(root)
    await symlink(second, root, kind)
    await assert.rejects(verifyBuiltinGuidanceDirectory(environment, reused), /Official guidance is not in the selected iCode Skill directory/)
    await verifyBuiltinGuidanceDirectory(environment, replacement)
  } finally { await rm(home, { recursive: true, force: true }) }
})

caseTest('official Skill update and explicit rollback retain exact instance ownership while discovery and reading remain distinct', { category: 'harness', reason: 'Exercises native file ownership and version rollback in temporary directories using native catalog protocol fixtures.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-update-'))
  try {
    const data = join(root, 'resources'), config = join(root, 'selected-icode'), other = join(root, 'other-icode')
    await mkdir(config); await mkdir(other)
    const original = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0')
    const oldRelease = release(original), store = new BuiltinSkillStore(join(root, 'core'))
    await store.activate(await store.prepare(oldRelease, Buffer.from(JSON.stringify(original))), oldRelease)
    const baseline = await store.snapshot()
    const oldSource = await obtainBuiltinSkill(data, (await store.skills())[0]!)
    await assert.rejects(inspectBuiltinSkill(config, oldSource), /ENOENT/)
    const alias = join(root, '.agents')
    await symlink(config, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const first = await installBuiltinSkill(data, alias, oldSource)
    assert.equal((await inspectBuiltinSkill(alias, oldSource)).directory, first.directory)
    assert.equal((await inspectBuiltinSkill(config, oldSource)).sha256, first.sha256)
    const text = Buffer.from(original.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8') + '\nNew published guidance.\n'
    const next = checkedBuiltinSkill({ ...original, version: '1.1.0', files: original.files.map(file => file.path === 'SKILL.md' ? { ...file, content: Buffer.from(text).toString('base64'), sha256: skillDigest(text) } : file) })
    const nextRelease = release(next)
    await store.activate(await store.prepare(nextRelease, Buffer.from(JSON.stringify(next))), nextRelease)
    const nextSource = await obtainBuiltinSkill(data, (await store.skills())[0]!)
    const baselineFiles = await readdir(join(config, 'skills'))
    const rootEntries = await readdir(config)
    const originalRename = fs.rename
    try {
      fs.rename = async (from, to) => {
        if (from === first.directory) throw Object.assign(new Error('lower directory'), { code: 'EXDEV' })
        return originalRename(from, to)
      }
      syncBuiltinESMExports()
      await assert.rejects(installBuiltinSkill(data, config, nextSource), { code: 'EXDEV', message: /可写卷/ })
    } finally { fs.rename = originalRename; syncBuiltinESMExports() }
    assert.deepEqual(await readdir(join(config, 'skills')), baselineFiles)
    assert.deepEqual(await readdir(config), rootEntries)
    await verifyBuiltinSkillPin(first)
    const updated = await installBuiltinSkill(data, config, nextSource)
    assert.equal(updated.version, '1.1.0')
    await assert.rejects(verifyBuiltinSkillPin(first), /changed after preparation/)
    const observed = await verifyBuiltinSkillDiscovery({ sessionId: 'actual', skillSources: { [updated.directory]: [updated.name] }, skillDetails: [{ name: updated.name, source: updated.directory }] }, 'actual', [updated])
    assert.equal(observed[0]!.discovery, 'verified'); assert.equal(observed[0]!.reading, 'unverified')
    await assert.rejects(verifyBuiltinSkillDiscovery({ sessionId: 'actual', skillSources: { [other]: [updated.name] }, skillDetails: [{ name: updated.name, source: other }] }, 'actual', [updated]), /absent or shadowed/)
    await assert.rejects(readFile(join(other, 'skills', updated.name, 'SKILL.md')), /ENOENT/)
    await store.restore(baseline, [next.componentId])
    const restored = await installBuiltinSkill(data, config, await obtainBuiltinSkill(data, (await store.skills())[0]!))
    assert.equal(restored.sha256, first.sha256)
    assert.equal(await readFile(join(restored.directory, 'SKILL.md'), 'utf8'), Buffer.from(original.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('superseded Skills are archived only when unchanged and no longer selected', { category: 'harness', reason: 'Exercises native ownership, selection and retirement without touching user installations.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-retirement-'))
  try {
    const data = join(root, 'resources'), config = join(root, 'native'); await mkdir(config)
    const replacement = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.1')
    const text = '---\nname: requirement-discussion\ndescription: Historical discussion guidance.\n---\nHistorical basis.\n'
    const old = checkedBuiltinSkill({ ...replacement, componentId: 'skill-requirement-discussion', name: 'requirement-discussion', version: '1.0.0', supersedes: [], files: [{ path: 'SKILL.md', sha256: skillDigest(text), executable: false, content: Buffer.from(text).toString('base64') }] })
    const source = async (artifact: BuiltinSkillArtifact) => obtainBuiltinSkill(data, { artifact, sha256: skillDigest(JSON.stringify(artifact)) })
    const oldSource = await source(old), newSource = await source(replacement)
    const inventory = [{ artifact: old, sha256: oldSource.sha256 }, { artifact: replacement, sha256: newSource.sha256 }]
    assert.equal(selectBuiltinSkills(inventory, new Set([old.componentId])).length, 2, 'an active consumer keeps the original Skill')
    assert.deepEqual(selectBuiltinSkills(inventory, new Set()).map(item => item.artifact.componentId), [replacement.componentId])
    const conflicting = { ...old, supersedes: [replacement.componentId] }
    assert.throws(() => selectBuiltinSkills([{ artifact: conflicting, sha256: oldSource.sha256 }, inventory[1]!], new Set()), /Conflicting/)
    const previousEnvironment = join(root, 'previous-environment')
    const previousSource = await obtainBuiltinSkill(previousEnvironment, { artifact: old, sha256: oldSource.sha256 })
    const installed = await installBuiltinSkill(previousEnvironment, config, previousSource)
    await installBuiltinSkill(data, config, newSource)
    await archiveSupersededSkills(data, config, [oldSource, newSource])
    assert.equal(await readFile(join(installed.directory, 'SKILL.md'), 'utf8'), text, 'a still-selected Skill is retained')
    await writeFile(join(installed.directory, 'SKILL.md'), 'user edit')
    await assert.rejects(archiveSupersededSkills(data, config, [newSource]), /locally modified/)
    assert.equal(await readFile(join(installed.directory, 'SKILL.md'), 'utf8'), 'user edit')
    await writeFile(join(installed.directory, 'SKILL.md'), text)
    await archiveSupersededSkills(data, config, [newSource])
    await assert.rejects(readFile(join(installed.directory, 'SKILL.md')), { code: 'ENOENT' })
    const archived = await readdir(join(config, '.teams-retired-skills'))
    assert.equal(archived.length, 1)
    assert.equal(await readFile(join(config, '.teams-retired-skills', archived[0]!, 'SKILL.md'), 'utf8'), text)
    const frozen = await obtainFrozenBuiltinSkill(data, { componentId: old.componentId, name: old.name, version: old.version, sha256: oldSource.sha256, contentSha256: skillDigest(text) })
    await assert.rejects(obtainFrozenBuiltinSkill(data, { componentId: old.componentId, name: old.name, version: old.version, sha256: oldSource.sha256, contentSha256: 'a'.repeat(64) }), /identity differs/)
    await assert.rejects(obtainFrozenBuiltinSkill(data, { componentId: old.componentId, name: old.name, version: old.version, sha256: 'a'.repeat(64), contentSha256: skillDigest(text) }), { code: 'ENOENT' })
    await installBuiltinSkill(data, config, frozen)
    assert.equal(await readFile(join(installed.directory, 'SKILL.md'), 'utf8'), text, 'exact cached history remains restorable')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('official updates authoritatively replace same-name regular directories (unmarked copies, local edits, damaged markers) while rejecting symlinks, non-directories, and invalid sources', { category: 'harness', reason: 'Exercises real filesystem replacement and symlink/non-directory/corrupt-source safety checks for official builtin Skills without touching user installations.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-conflicts-'))
  try {
    const artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0'), metadata = release(artifact)
    const data = join(root, 'resources'), config = join(root, 'selected-icode'), target = join(config, 'skills', artifact.name)
    const obtained = await obtainBuiltinSkill(data, { artifact, sha256: metadata.sha256 })
    await mkdir(target, { recursive: true })
    const original = Buffer.from(artifact.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8')
    await writeFile(join(target, 'SKILL.md'), 'stale manual copy')
    await writeFile(join(target, 'extra-stale.txt'), 'stale')
    await assert.rejects(inspectBuiltinSkill(config, obtained), /no official ownership marker/)
    const installed = await installBuiltinSkill(data, config, obtained)
    await verifyBuiltinSkillPin(installed)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), original)
    await assert.rejects(readFile(join(target, 'extra-stale.txt'), 'utf8'), { code: 'ENOENT' })
    const competingData = join(root, 'other-teams-resources')
    const competing = await obtainBuiltinSkill(competingData, { artifact, sha256: metadata.sha256 })
    const replacement = await installBuiltinSkill(competingData, config, competing)
    await verifyBuiltinSkillPin(replacement)
    await inspectBuiltinSkill(config, obtained)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), original)
    await writeFile(join(target, 'SKILL.md'), 'user edit')
    await assert.rejects(verifyBuiltinSkillPin(installed), /locally modified/)
    await installBuiltinSkill(data, config, obtained)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), original)
    await verifyBuiltinSkillPin(installed)
    const markerPath = join(target, '.teams-builtin-skill.json'), marker = await readFile(markerPath, 'utf8')
    await writeFile(markerPath, JSON.stringify({ ...JSON.parse(marker), files: [] }))
    await assert.rejects(verifyBuiltinSkillPin(installed), /marker differs or is damaged/)
    await installBuiltinSkill(data, config, obtained)
    await verifyBuiltinSkillPin(installed)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), original)
    const outsideDir = join(root, 'outside-user-dir')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'keep.txt'), 'keep')
    await rm(target, { recursive: true, force: true })
    await symlink(outsideDir, target, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(installBuiltinSkill(data, config, obtained), /not a regular directory/)
    assert.equal(await readFile(join(outsideDir, 'keep.txt'), 'utf8'), 'keep')
    await rm(target, { force: true })
    await writeFile(target, 'not a dir')
    await assert.rejects(installBuiltinSkill(data, config, obtained), /not a regular directory/)
    await rm(target, { force: true })
    await installBuiltinSkill(data, config, obtained)
    await writeFile(join(obtained.directory, 'artifact.json'), 'corrupt')
    await assert.rejects(obtainBuiltinSkill(data, { artifact, sha256: metadata.sha256 }), /cache has changed/)
    await writeFile(join(obtained.directory, 'artifact.json'), Buffer.alloc(4 * 1024 * 1024 + 1))
    await assert.rejects(obtainBuiltinSkill(data, { artifact, sha256: metadata.sha256 }), /大小限制/)
    assert.throws(() => checkedBuiltinSkill({ ...artifact, files: [{ ...artifact.files[0], path: '../outside' }] }), /invalid official Skill/)
    assert.throws(() => checkedBuiltinSkill({ ...artifact, files: artifact.files.map(file => file.path === 'SKILL.md' ? { ...file, content: Buffer.from('wrong bytes').toString('base64') } : file) }), /digest/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('concurrent Teams environments preserve exclusive replacement and invalidate superseded session pins', { category: 'harness', reason: 'Two independent resource caches update one real iCode Skill directory; checks exact package content, preserved unrelated files and stale launch rejection.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-shared-'))
  try {
    const config = join(root, 'icode'), main = join(root, 'main'), prod = join(root, 'prod')
    await mkdir(join(config, 'skills', 'personal'), { recursive: true })
    await writeFile(join(config, 'skills', 'personal', 'SKILL.md'), 'personal skill')
    const one = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0'), two = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.1')
    const a = await obtainBuiltinSkill(main, { artifact: one, sha256: skillDigest(JSON.stringify(one)) })
    const b = await obtainBuiltinSkill(prod, { artifact: two, sha256: skillDigest(JSON.stringify(two)) })
    const { acquireBuiltinSkillLock: acquireLock } = await import('../../../foundation/agent-management/src/client/builtin-skill-sync.js')
    await Promise.all([installBuiltinSkill(main, config, a, { acquireLock }), installBuiltinSkill(prod, config, b, { acquireLock })])
    const latest = await installBuiltinSkill(prod, config, b)
    await verifyBuiltinSkillPin(latest)
    await assert.rejects(inspectBuiltinSkill(config, a), /selected component version/)
    const restored = await installBuiltinSkill(main, config, a)
    await verifyBuiltinSkillPin(restored)
    await assert.rejects(verifyBuiltinSkillPin(latest), /changed after preparation/)
    await writeFile(join(b.directory, 'artifact.json'), 'corrupt')
    await assert.rejects(installBuiltinSkill(prod, config, b), /artifact changed/)
    await verifyBuiltinSkillPin(restored)
    assert.equal(await readFile(join(config, 'skills', 'personal', 'SKILL.md'), 'utf8'), 'personal skill')
    assert.deepEqual((await readdir(join(config, 'skills'))).filter(name => /\.(?:backup|transaction\.json)$|\.part-/.test(name)), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an interrupted installer keeps every transient Skill outside discovery and recovers on retry', { category: 'harness', reason: 'Stops the real installer Worker at filesystem boundaries before validation, during replacement and after publication.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-interrupt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'data'), name = 'teams-collaboration'
  const old = await packBuiltinSkill(repository, name, '1.0.0'), next = await packBuiltinSkill(repository, name, '1.0.1')
  const original = await obtainBuiltinSkill(data, { artifact: old, sha256: skillDigest(JSON.stringify(old)) })
  const source = await obtainBuiltinSkill(data, { artifact: next, sha256: skillDigest(JSON.stringify(next)) })
  const workerFile = join(root, 'interrupt.mjs')
  await build({ entryPoints: [join(repository, 'framework/shared/agent-runtime-utils/builtin-skill-install.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(root, 'installer.mjs') })
  await writeFile(workerFile, `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { basename } from 'node:path'
    import { workerData } from 'node:worker_threads'
    import { installBuiltinSkill } from './installer.mjs'
    const { step, data, config, source, target } = workerData
    const { writeFile, rename } = fs
    fs.writeFile = async (...args) => {
      await writeFile(...args)
      if (step === 'write' && basename(args[0]) === 'SKILL.md') process.exit(42)
    }
    fs.rename = async (from, to) => {
      await rename(from, to)
      if ((step === 'backup' && from === target) || (step === 'publish' && to === target)) process.exit(42)
    }
    syncBuiltinESMExports()
    await installBuiltinSkill(data, config, source)
  `)
  for (const step of ['write', 'backup', 'publish']) {
    const config = join(root, step), parent = join(config, 'skills')
    const { directory: target } = await installBuiltinSkill(data, config, original)
    const worker = new Worker(workerFile, { workerData: { step, data, config, source, target } })
    assert.deepEqual(await once(worker, 'exit'), [42])
    const directories = (await readdir(parent, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name)
    assert.deepEqual(directories, step === 'backup' ? [] : [name], step)
    const journal = join(parent, '.teams-' + name + '.transaction.json')
    const { staged } = JSON.parse(await readFile(journal, 'utf8'))
    assert.ok((await readdir(config)).includes(step === 'publish' ? staged + '.backup' : staged))
    const installed = await installBuiltinSkill(data, config, source)
    await verifyBuiltinSkillPin(installed)
    assert.equal(installed.version, next.version)
    assert.deepEqual((await readdir(config)).sort(), ['.teams-shared-skill-operation.lock', 'skills'])
    assert.deepEqual((await readdir(parent)).filter(entry => !entry.endsWith('.lock')), [name])
  }
})

caseTest('an unchanged official Skill retires only intact orphaned copies from earlier installers', { category: 'harness', reason: 'Recreates a completed staging write before the journal existed in a shared Skill discovery directory.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-orphans-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'agents'), parent = join(config, 'skills')
  const install = async (version: string) => {
    const artifact = await packBuiltinSkill(repository, 'teams-collaboration', version)
    const data = join(root, version)
    const source = await obtainBuiltinSkill(data, { artifact, sha256: skillDigest(JSON.stringify(artifact)) })
    return installBuiltinSkill(data, config, source)
  }
  const old = await install('1.0.0')
  const orphan = join(parent, '.teams-teams-collaboration.part-00000000-0000-4000-8000-000000000000')
  await rename(old.directory, join(root, 'old'))
  const active = await install('1.0.1')
  await rename(join(root, 'old'), orphan)
  const modified = orphan.slice(0, -1) + '1', unmarked = orphan.slice(0, -1) + '2', link = orphan.slice(0, -1) + '3'
  await cp(orphan, modified, { recursive: true })
  await writeFile(join(modified, 'SKILL.md'), 'local edits')
  await mkdir(unmarked)
  await writeFile(join(unmarked, 'SKILL.md'), 'personal')
  await symlink(active.directory, link, process.platform === 'win32' ? 'junction' : 'dir')
  await install('1.0.1')
  await verifyBuiltinSkillPin(active)
  await assert.rejects(readdir(orphan), { code: 'ENOENT' })
  const archive = join(config, '.teams-retired-skills')
  const entries = await readdir(archive)
  assert.equal(entries.length, 1)
  await verifyBuiltinSkillPin({ ...old, directory: join(archive, entries[0]!) })
  assert.equal(await readFile(join(modified, 'SKILL.md'), 'utf8'), 'local edits')
  assert.equal(await readFile(join(unmarked, 'SKILL.md'), 'utf8'), 'personal')
  assert.equal(await readFile(join(link, 'SKILL.md'), 'utf8'), await readFile(join(active.directory, 'SKILL.md'), 'utf8'))
})

caseTest('cached builtin sync still reconciles an orphan and rejects a linked staging directory', { category: 'harness', reason: 'Exercises the packed Agent management fast path after another instance leaves an interrupted transaction.' }, async t => {
  const fixture = await builtinOwnerConcurrencyFixture(t, { names: ['teams-collaboration'] })
  fixture.publish()
  await waitForBuiltinOwner(() => fixture.records.some(record => record.name === 'agent.builtin-skills.applied'))
  const config = join(fixture.home, '.agents'), parent = join(config, 'skills')
  const name = 'teams-collaboration', id = '00000000-0000-4000-8000-000000000000'
  const target = join(parent, name), orphan = join(parent, `.teams-${name}.part-${id}`)
  await cp(target, orphan, { recursive: true })
  assert.equal((await fixture.manual()).status, 'applied')
  await assert.rejects(readdir(orphan), { code: 'ENOENT' })
  assert.equal((await fixture.manual()).status, 'already-applied')
  const staged = `.teams-${name}.stage-${id}`, journal = join(parent, `.teams-${name}.transaction.json`)
  const { owner, componentId } = JSON.parse(await readFile(join(target, '.teams-builtin-skill.json'), 'utf8'))
  await symlink(target, join(config, staged), process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(journal, JSON.stringify({ owner, componentId, staged, hadPrevious: true }))
  await assert.rejects(fixture.manual(), /staging path is not a regular directory/)
  assert.equal((await fixture.pins())[0]!.version, '1.0.0')
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).staged, staged)
})

caseTest('interrupted official Skill transactions recover only verified owned files and reject a lost baseline', { category: 'harness', reason: 'Exercises interrupted native Skill installation journals and verifies recovery ownership against real temporary files.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-skill-recovery-'))
  try {
    const artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0'), data = join(root, 'resources'), config = join(root, 'selected-icode')
    await mkdir(config)
    const source = await obtainBuiltinSkill(data, { artifact, sha256: skillDigest(JSON.stringify(artifact)) })
    const pin = await installBuiltinSkill(data, config, source)
    const parent = join(config, 'skills'), backup = join(parent, '.teams-' + artifact.name + '.backup'), journal = join(parent, '.teams-' + artifact.name + '.transaction.json')
    const staged = '.teams-' + artifact.name + '.part-00000000-0000-0000-0000-000000000000'
    const marker = JSON.parse(await readFile(join(pin.directory, '.teams-builtin-skill.json'), 'utf8'))
    const record = { owner: marker.owner, componentId: artifact.componentId, staged, hadPrevious: true }
    await cp(pin.directory, join(parent, staged), { recursive: true })
    await rename(pin.directory, backup)
    await writeFile(journal, JSON.stringify(record))
    const otherData = join(root, 'other-environment'), otherSource = await obtainBuiltinSkill(otherData, { artifact, sha256: source.sha256 })
    const restored = await installBuiltinSkill(otherData, config, otherSource)
    assert.equal(restored.sha256, pin.sha256)
    await verifyBuiltinSkillPin(restored)
    await assert.rejects(readFile(journal), { code: 'ENOENT' })
    await assert.rejects(readFile(join(backup, 'SKILL.md')), { code: 'ENOENT' })
    await cp(pin.directory, join(parent, staged), { recursive: true })
    const currentMarker = JSON.parse(await readFile(join(pin.directory, '.teams-builtin-skill.json'), 'utf8'))
    await rm(pin.directory, { recursive: true })
    await writeFile(journal, JSON.stringify({ ...record, owner: currentMarker.owner, hadPrevious: false }))
    await installBuiltinSkill(data, config, source)
    await rm(pin.directory, { recursive: true })
    await writeFile(journal, JSON.stringify(record))
    await assert.rejects(installBuiltinSkill(data, config, source), /no verified destination or backup/)
    assert.equal(JSON.parse(await readFile(journal, 'utf8')).hadPrevious, true, 'a missing prior installation is not silently replaced')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('background Skill sync retries failures and coalesces concurrent requests', { category: 'harness', reason: 'Exercises the business Owner coordinator with controlled asynchronous calls and the existing bounded retry policy.' }, async () => {
  const { createBuiltinSkillSync } = await import('../../../foundation/agent-management/src/client/builtin-skill-sync.js')
  let calls = 0, release: (() => void) | undefined
  const failures: string[] = []
  const sync = createBuiltinSkillSync(async () => {
    calls++
    if (calls === 1) throw new Error('installation failed')
    if (calls === 2) await new Promise<void>(resolve => { release = resolve })
  }, error => { failures.push(String(error)) }, [10])
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000
    while (!predicate()) { if (Date.now() > deadline) throw new Error('sync did not settle'); await new Promise(resolve => setTimeout(resolve, 5)) }
  }
  try {
    sync.request()
    await waitFor(() => calls === 2 && !!release)
    sync.request(); sync.request(); sync.request()
    release!()
    await waitFor(() => calls === 3)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(calls, 3)
    assert.deepEqual(failures, ['Error: installation failed'])
  } finally { await sync.close() }
})

caseTest('V3/V4/V8: official builtin Skill sync installs to ~/.agents/skills without requiring iCode, supports multi-env LWW and retires legacy ~/.chrys/skills copies', { category: 'harness', reason: 'Verifies V3 (shared ~/.agents/skills sync independent of iCode instance selection), V4 (multi-environment Last-Write-Wins with serviceOrigin marker and stale pin invalidation), and V8 (archiving valid legacy ~/.chrys/skills copies while preserving unmarked user Skills and reporting corrupt markers).' }, async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { pathToFileURL } = await import('node:url')
  const { symlink } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'builtin-manager-sync-'))
  const fakeHome = join(root, 'home')
  const fakeAppData = join(fakeHome, 'AppData', 'Roaming')
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE, prevAppData = process.env.APPDATA
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.APPDATA = fakeAppData
  const ctx = new Context(), telemetry = setupTelemetry({ serviceName: 'builtin-manager-sync', nodeId: 'fixture' })
  telemetry.provide(ctx)
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  })
  await mkdir(fakeHome, { recursive: true })
  const resourceDataDir = join(root, 'plugins', 'agent-resources', 'data')
  const v1Artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0')
  const v2Artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.1.0')
  let activeSource = await obtainBuiltinSkill(resourceDataDir, { artifact: v1Artifact, sha256: skillDigest(JSON.stringify(v1Artifact)) })

  const legacyChrys = process.platform === 'win32' ? join(fakeAppData, 'chrys') : join(fakeHome, '.chrys')
  const legacyInstalled = await installBuiltinSkill(resourceDataDir, legacyChrys, activeSource, { serviceOrigin: 'https://legacy.example' })
  const userOwnedLegacy = join(legacyChrys, 'skills', 'my-private-skill')
  await mkdir(userOwnedLegacy, { recursive: true })
  await writeFile(join(userOwnedLegacy, 'SKILL.md'), '# user private skill\n')
  const corruptLegacy = join(legacyChrys, 'skills', 'corrupt-skill')
  await mkdir(corruptLegacy, { recursive: true })
  await writeFile(join(corruptLegacy, 'SKILL.md'), '# corrupt\n')
  await writeFile(join(corruptLegacy, '.teams-builtin-skill.json'), '{broken-json')
  if (process.platform !== 'win32') {
    await symlink(userOwnedLegacy, join(legacyChrys, 'skills', 'linked-skill'))
  }

  let failOnce = true
  const artifact = await packAgentManagement('1.0.0', join(root, 'manager.json'))
  const file = join(root, 'manager.mjs'); await writeFile(file, artifact.files['business.js'])
  await ctx.plugin((await importFixtureModule(pathToFileURL(file).href)).default, {
    dataDir: join(root, 'plugins', 'agent-management', 'data'),
    businessUrl: 'https://prod.teams.example',
    resources: {},
    components: componentLifecycleFixture(),
    dependencies: { call: async () => { throw new Error('adapter should not be invoked for shared builtin Skill sync') } },
    dispatch: {
      call: async () => {
        if (failOnce) { failOnce = false; throw new Error('fixture obtain failure') }
        return [activeSource]
      },
    },
  })
  const manager = ctx.get('agent-management') as { call(input: unknown, call: (component: string, input: any) => Promise<unknown>, caller?: { componentId: string }): Promise<any> }
  const unusedCall = async () => { throw new Error('unexpected adapter call') }

  await assert.rejects(manager.call({ action: 'builtin.sync' }, unusedCall, { componentId: 'team-collaboration' }), /coordinated/)
  await assert.rejects(manager.call({ action: 'builtin.sync' }, unusedCall), /fixture obtain failure/)

  const first = await manager.call({ action: 'builtin.sync' }, unusedCall)
  assert.equal(first.status, 'applied')
  assert.equal(first.target, userSharedAgentsRoot())
  const sharedTarget = join(fakeHome, '.agents', 'skills', 'teams-collaboration')
  const firstMarker = JSON.parse(await readFile(join(sharedTarget, '.teams-builtin-skill.json'), 'utf8'))
  assert.equal(firstMarker.version, '1.0.0')
  assert.equal(firstMarker.serviceOrigin, 'https://prod.teams.example')
  await assert.rejects(readFile(join(legacyInstalled.directory, 'SKILL.md'), 'utf8'), { code: 'ENOENT' })
  const retiredEntries = await readdir(join(legacyChrys, '.teams-retired-skills'))
  assert.equal(retiredEntries.length, 1)
  assert.equal(await readFile(join(userOwnedLegacy, 'SKILL.md'), 'utf8'), '# user private skill\n')
  assert.equal(await readFile(join(corruptLegacy, 'SKILL.md'), 'utf8'), '# corrupt\n')
  assert.ok(Array.isArray(first.migrationWarnings) && first.migrationWarnings.some((w: { name: string }) => w.name === 'corrupt-skill'))
  if (process.platform !== 'win32') {
    assert.ok(first.migrationWarnings.some((w: { name: string }) => w.name === 'linked-skill'))
  }

  assert.equal((await manager.call({ action: 'builtin.sync' }, unusedCall)).status, 'already-applied')

  activeSource = await obtainBuiltinSkill(resourceDataDir, { artifact: v2Artifact, sha256: skillDigest(JSON.stringify(v2Artifact)) })
  const second = await manager.call({ action: 'builtin.sync' }, unusedCall)
  assert.equal(second.status, 'applied')
  assert.equal(second.discovery, 'unverified')
  assert.equal(second.reading, 'unverified')
  assert.equal(JSON.parse(await readFile(join(sharedTarget, '.teams-builtin-skill.json'), 'utf8')).version, '1.1.0')

  const testDataDir = join(root, 'test-env-resources')
  const testSource = await obtainBuiltinSkill(testDataDir, { artifact: v1Artifact, sha256: skillDigest(JSON.stringify(v1Artifact)) })
  const testPin = await installBuiltinSkill(testDataDir, userSharedAgentsRoot(), testSource, { serviceOrigin: 'https://test.teams.example' })
  await verifyBuiltinSkillPin(testPin)
  assert.equal(JSON.parse(await readFile(join(sharedTarget, '.teams-builtin-skill.json'), 'utf8')).serviceOrigin, 'https://test.teams.example')
  await assert.rejects(verifyBuiltinSkillPin(second.skills[0]), /changed after preparation/)

  const isolatedHome = join(root, 'mode-b-home')
  const isolatedRoot = userSharedAgentsRoot({ HOME: isolatedHome, USERPROFILE: isolatedHome })
  await installBuiltinSkill(resourceDataDir, isolatedRoot, activeSource, { serviceOrigin: 'https://isolated.teams.example' })
  assert.equal(JSON.parse(await readFile(join(isolatedRoot, 'skills', 'teams-collaboration', '.teams-builtin-skill.json'), 'utf8')).version, '1.1.0')
  assert.equal(JSON.parse(await readFile(join(sharedTarget, '.teams-builtin-skill.json'), 'utf8')).version, '1.0.0', 'Mode B isolated HOME does not affect host ~/.agents/skills')

  const sameNameChrys = join(root, 'chrys-same-name')
  const userSameName = join(sameNameChrys, 'skills', 'teams-collaboration')
  await mkdir(userSameName, { recursive: true })
  await writeFile(join(userSameName, 'SKILL.md'), '# user override\n')
  const skipResult = await retireLegacyChrysBuiltinSkills(sameNameChrys)
  assert.equal(skipResult.archived.length, 0)
  assert.deepEqual(skipResult.skipped.map(item => [item.name, item.reason]), [['teams-collaboration', 'unmarked-user-skill']])
  assert.equal(await readFile(join(userSameName, 'SKILL.md'), 'utf8'), '# user override\n')
})

caseTest('background Skill retries stop after the bound and a later event can recover', { category: 'harness', reason: 'Verifies failure visibility, bounded retry and explicit reactivation without a polling loop.' }, async () => {
  const { createBuiltinSkillSync } = await import('../../../foundation/agent-management/src/client/builtin-skill-sync.js')
  let calls = 0, failuresRemaining = 4
  const errors: string[] = []
  const sync = createBuiltinSkillSync(async () => { calls++; if (failuresRemaining-- > 0) throw new Error('still unavailable') }, error => errors.push(String(error)), [5, 10])
  try {
    sync.request()
    await waitForCondition(() => ({ calls, errors: errors.length }), state => state.calls === 3 && state.errors === 3, 'initial retry budget exhausted')
    assert.equal(calls, 3); assert.equal(errors.length, 3)
    sync.request()
    await waitForCondition(() => ({ calls, errors: errors.length }), state => state.calls === 5 && state.errors === 4, 'reactivated sync succeeds after retry')
    assert.equal(calls, 5, 'a later event starts a fresh retry budget')
    assert.equal(errors.length, 4)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(calls, 5)
  } finally { await sync.close() }
})

caseTest('Agent management subscribes to generic lifecycle changes and eventually applies the latest resources to ~/.agents/skills after a same-version failure', { category: 'harness', reason: 'Uses the packed business Owner with controlled public lifecycle and isolated HOME; verifies bootstrap, retry, updates, removal, reload and cancellation without requiring an iCode instance or changing a real user home.' }, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js'), { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'builtin-owner-lifecycle-')), fakeHome = join(root, 'home'), fakeAppData = join(fakeHome, 'AppData', 'Roaming'), ctx = new Context(), records: Array<{ name?: string; attributes?: Record<string, unknown> }> = []
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE, prevAppData = process.env.APPDATA
  process.env.HOME = fakeHome; process.env.USERPROFILE = fakeHome; process.env.APPDATA = fakeAppData
  const telemetry = setupTelemetry({ serviceName: 'builtin-owner-lifecycle', nodeId: 'fixture', emit: record => { records.push(record as any) } }); telemetry.provide(ctx)
  let disposeReplacement: (() => Promise<void>) | undefined
  t.after(async () => {
    await disposeReplacement?.()
    await ctx.fiber.dispose(); await telemetry.shutdown()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(fakeHome, { recursive: true })
  const resourceDataDir = join(root, 'plugins', 'agent-resources', 'data')
  const prepareVersion = async (v: string) => {
    const a = await packBuiltinSkill(repository, 'teams-collaboration', v)
    return obtainBuiltinSkill(resourceDataDir, { artifact: a, sha256: skillDigest(JSON.stringify(a)) })
  }
  const sources = new Map<string, Awaited<ReturnType<typeof prepareVersion>>>()
  for (const v of ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0', '6.0.0']) sources.set(v, await prepareVersion(v))

  const components = componentLifecycleFixture(), required = ['agent-management', 'agent-resources'].map(id => ({ id, type: 'feature' as const, version: '1.0.0', active: true, runtimeRevision: 1 }))
  let version = '1.0.0', present = true, fail = true, hold = false, release!: () => void
  const obtained: string[] = []
  const appliedEvents = () => records.filter(record => record.name === 'agent.builtin-skills.applied').map(record => JSON.parse(String(record.attributes?.skills ?? '[]')).map((s: any) => s.version))
  const publish = () => components.publish([...required, ...(present ? [{ id: 'skill-teams-collaboration', type: 'skill' as const, version, digest: sources.get(version)!.sha256, active: true }] : [])])
  const call = async () => { throw new Error('Unexpected adapter action') }
  const artifact = await packAgentManagement('1.1.16', join(root, 'artifact.json')), module = join(root, 'manager.mjs'); await writeFile(module, artifact.files['business.js']!)
  await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default, {
    dataDir: join(root, 'plugins', 'agent-management', 'data'),
    components, resources: {}, dependencies: { call },
    dispatch: {
      call: async (target: string, input: any) => {
        assert.equal(target, 'agent-resources'); assert.equal(input.action, 'builtin.obtain')
        const snapshotVersion = version
        const snapshotPresent = present
        obtained.push(snapshotVersion)
        if (fail) { fail = false; throw new Error('same-version fixture failure') }
        if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve }) }
        return snapshotPresent ? [sources.get(snapshotVersion)!] : []
      },
    },
  })
  const waitFor = async (predicate: () => boolean) => { const deadline = Date.now() + 5000; while (!predicate()) { if (Date.now() > deadline) throw new Error('Owner sync did not settle'); await new Promise(resolve => setTimeout(resolve, 10)) } }
  assert.equal(obtained.length, 0, 'initial not-ready snapshot does not dispatch background work')
  publish(); await waitFor(() => appliedEvents().length === 1)
  await telemetry.flush(); assert.ok(records.some(record => record.name === 'agent.builtin-skills.sync.failed'))
  assert.deepEqual(appliedEvents(), [['1.0.0']])
  publish(); await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(appliedEvents().length, 1)
  version = '2.0.0'; publish(); await waitFor(() => appliedEvents().length === 2)
  version = '3.0.0'; hold = true; publish(); await waitFor(() => !!release)
  version = '4.0.0'; publish(); version = '5.0.0'; publish(); release()
  await waitFor(() => appliedEvents().at(-1)?.[0] === '5.0.0')
  assert.ok(obtained.includes('3.0.0') && !obtained.includes('4.0.0') && obtained.includes('5.0.0'), 'superseded 3.0.0 is aborted before disk write and intermediate 4.0.0 is coalesced into 5.0.0')
  assert.deepEqual(appliedEvents().slice(1), [['2.0.0'], ['5.0.0']])
  present = false; publish(); await waitFor(() => appliedEvents().at(-1)?.length === 0)
  const beforeStop = obtained.length; await ctx.fiber.dispose(); assert.equal(components.listenerCount(), 0)
  present = true; version = '6.0.0'; publish(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(obtained.length, beforeStop)

  const replacementRecords: Array<{ name?: string; attributes?: Record<string, unknown> }> = []
  const replacement = new Context(), replacementTelemetry = setupTelemetry({ serviceName: 'builtin-owner-reload', nodeId: 'fixture', emit: record => { replacementRecords.push(record as any) } }); replacementTelemetry.provide(replacement)
  disposeReplacement = async () => { await replacement.fiber.dispose(); await replacementTelemetry.shutdown() }
  await replacement.plugin((await importFixtureModule(pathToFileURL(module).href)).default, {
    dataDir: join(root, 'plugins', 'agent-management', 'data'),
    components, resources: {}, dependencies: { call },
    dispatch: { call: async () => present ? [sources.get(version)!] : [] },
  })
  await waitFor(() => replacementRecords.some(record => record.name === 'agent.builtin-skills.applied' && JSON.parse(String(record.attributes?.skills ?? '[]')).some((s: any) => s.version === '6.0.0')))
  const markerPath = join(fakeHome, '.agents', 'skills', 'teams-collaboration', '.teams-builtin-skill.json')
  assert.equal(JSON.parse(await readFile(markerPath, 'utf8')).version, '6.0.0')
  assert.equal(components.listenerCount(), 1)
  await replacement.fiber.dispose(); assert.equal(components.listenerCount(), 0)
})

caseTest('closing the Owner sync cancels its current continuation and prevents queued work or retry', { category: 'harness', reason: 'An abort-aware controlled stage makes cancellation observable; no queued operation may start after the Owner lifetime ends.' }, async () => {
  const { createBuiltinSkillSync } = await import('../../../foundation/agent-management/src/client/builtin-skill-sync.js')
  let entered = false, cancelled = false, calls = 0
  const failures: unknown[] = []
  const sync = createBuiltinSkillSync(async signal => { calls++; entered = true; await new Promise<void>(resolve => { signal.addEventListener('abort', () => { cancelled = true; resolve() }, { once: true }) }); signal.throwIfAborted() }, error => failures.push(error), [5])
  sync.request(); await Promise.resolve(); assert.equal(entered, true); sync.request(); await sync.close(); sync.request()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(cancelled, true); assert.equal(calls, 1); assert.deepEqual(failures, [])
})

caseTest('the manager rejects a legacy Core without lifecycle capability before migrating plugin storage', { category: 'harness', reason: 'The actual packed manager starts in a real Worker with an old host configuration; both the declared version floor and runtime capability fence reject it without plugin-state writes.' }, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { pathToFileURL } = await import('node:url')
  const { IsolatedPlugin } = await import('../../../../framework/shared/plugin-isolation/isolated-plugin.js'), { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const { dependencySatisfied } = await import('../../../../framework/shared/dependencies/dependencies.js'), { lstat } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'legacy-core-skill-')), context = new Context(), telemetry = setupTelemetry({ serviceName: 'legacy-core-skill', nodeId: 'fixture', emit: () => {} }); telemetry.provide(context)
  t.after(async () => { await context.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) })
  const artifact = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'artifact.json')), module = join(root, 'manager.mjs'), dataDir = join(root, 'manager-data')
  await writeFile(module, artifact.files['business.js']!)
  const floor = artifact.manifest.dependencies!.find(dependency => dependency.componentId === 'client-core')!.range
  assert.equal(dependencySatisfied('1.0.26-local.integration', floor), false)
  assert.equal(dependencySatisfied('1.0.27-0', floor), true)
  await assert.rejects(IsolatedPlugin.start(context, { componentId: 'agent-management', version: artifact.manifest.version, hostApi: '5', moduleUrl: pathToFileURL(module).href, journalDirectory: join(root, 'worker-journal'), config: { dataDir, resources: true, dependencies: true, hostDispatch: true }, observation: createPluginIsolationObservation(context) }, 5000, 5000), /requires Core component lifecycle/)
  await assert.rejects(lstat(dataDir), error => (error as NodeJS.ErrnoException).code === 'ENOENT')
})

caseTest('generic component notifications reach an unfamiliar real Worker and revoke its old subscription on reload and close', { category: 'harness', reason: 'Production BundleHost and Worker transport exercise bootstrap readiness, resource install/update/removal, same-version reload, immutable metadata and stopped subscriptions without any business roster in Core.' }, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js'), { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const root = await mkdtemp(join(tmpdir(), 'generic-components-')), context = new Context(), telemetry = setupTelemetry({ serviceName: 'generic-components', nodeId: 'fixture', emit: () => {} }); telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation)
  t.after(async () => { await host.close(); await context.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) })
  let resources = [{ id: 'unfamiliar-resource', type: 'skill' as const, version: '1.0.0', health: 'healthy' as const }]
  host.setComponentSource(() => resources); host.setComponentsReady(false); await host.restore()
  const directory = join(root, 'reader'), log = join(root, 'notifications.jsonl'); await mkdir(directory)
  const manifest = { id: 'unfamiliar-reader', version: '1.0.0', hostApi: '5', business: 'business.js', contract: 'contract.js', dependencies: [], pluginScope: { layer: 'business' as const, id: 'unfamiliar-reader' } }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)); await writeFile(join(directory, 'contract.js'), 'export {}')
  await writeFile(join(directory, 'business.js'), `import {appendFileSync} from 'node:fs';import {threadId} from 'node:worker_threads';export const version='1.0.0';export default function(ctx,config){let changes=0;const record=kind=>appendFileSync(${JSON.stringify(log)},JSON.stringify({kind,threadId,revision:config.components.getSnapshot().revision})+'\\n');const unsubscribe=config.components.subscribe(()=>{changes++;record('changed')});ctx.effect(()=>()=>{unsubscribe();appendFileSync(${JSON.stringify(log)},JSON.stringify({kind:'disposed',threadId})+'\\n')});ctx.provide('unfamiliar-reader',{version,health:()=>true,async call(input){if(input?.mutate){const value=config.components.getSnapshot();value.components[0].version='not-a-host-value'}return{snapshot:config.components.getSnapshot(),changes,threadId}}})}`)
  await host.apply(manifest, directory)
  const initial = await host.call('unfamiliar-reader', {}) as any
  assert.equal(initial.snapshot.ready, false)
  host.setComponentsReady(true)
  const first = await host.call('unfamiliar-reader', {}) as any
  assert.equal(first.snapshot.ready, true); assert.equal(first.snapshot.components.find((item: any) => item.id === 'unfamiliar-resource').version, '1.0.0')
  host.publishComponents()
  assert.equal((await host.call('unfamiliar-reader', {}) as any).changes, first.changes, 'unchanged facts do not create extra notifications')
  resources = [{ ...resources[0]!, version: '2.0.0' }]; host.publishComponents()
  const updated = await host.call('unfamiliar-reader', { mutate: true }) as any
  assert.ok(updated.snapshot.revision > first.snapshot.revision); assert.equal(updated.snapshot.components.find((item: any) => item.id === 'unfamiliar-resource').version, '2.0.0')
  resources = []; host.publishComponents()
  assert.equal((await host.call('unfamiliar-reader', {}) as any).snapshot.components.some((item: any) => item.id === 'unfamiliar-resource'), false)
  await host.apply(manifest, directory)
  const reloaded = await host.call('unfamiliar-reader', {}) as any
  assert.notEqual(reloaded.threadId, first.threadId)
  const lines = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const oldCount = (await lines()).filter(line => line.threadId === first.threadId).length
  resources = [{ id: 'unfamiliar-resource', type: 'skill', version: '3.0.0', health: 'healthy' }]; host.publishComponents()
  assert.equal((await host.call('unfamiliar-reader', {}) as any).snapshot.components.find((item: any) => item.id === 'unfamiliar-resource').version, '3.0.0')
  assert.equal((await lines()).filter(line => line.threadId === first.threadId).length, oldCount)
  await host.close(); const afterClose = (await lines()).length
  resources = [{ ...resources[0]!, version: '4.0.0' }]; host.publishComponents()
  assert.equal((await lines()).length, afterClose)
})

caseTest('packed management and resource Workers synchronize real stored Skills to ~/.agents/skills through generic lifecycle delivery', { category: 'harness', reason: 'Real BundleHost, manager and resource Workers exercise notifications, authorized background calls and host dispatch into an isolated HOME ~/.agents/skills directory without requiring an iCode instance.', timeout: 30000 }, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js'), { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js'), { uiApiHostIdsFor } = await import('../../../../engineering/release/contracts/ui-api.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { packAgentResources } = await import('../../../domain/agent-resources/pack.js')
  const root = await mkdtemp(join(tmpdir(), 'builtin-owner-workers-')), fakeHome = join(root, 'home'), fakeAppData = join(fakeHome, 'AppData', 'Roaming'), context = new Context(), telemetry = setupTelemetry({ serviceName: 'builtin-owner-workers', nodeId: 'fixture', emit: () => {} }); telemetry.provide(context)
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE, prevAppData = process.env.APPDATA
  process.env.HOME = fakeHome; process.env.USERPROFILE = fakeHome; process.env.APPDATA = fakeAppData
  await mkdir(fakeHome, { recursive: true })
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30000, undefined,
    async api => { if (!api) throw new Error('Fixture requires an exact UI API'); return uiApiHostIdsFor(api).map(componentId => ({ componentId, version: '1.0.27', hostApi: 'component-v1', supportedUiApis: [api] })) })
  t.after(async () => {
    await host.close(); await context.fiber.dispose(); await telemetry.shutdown()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    await rm(root, { recursive: true, force: true })
  })
  const store = new BuiltinSkillStore(join(root, 'core'))
  const activate = async (version: string) => {
    for (const name of builtinSkillNames) { const artifact = await packBuiltinSkill(repository, name, version), metadata = release(artifact); await store.activate(await store.prepare(metadata, Buffer.from(JSON.stringify(artifact))), metadata) }
  }
  await activate('1.0.0')
  let resourceFacts = await store.components()
  host.setBuiltinResources(store); host.setComponentSource(() => resourceFacts); host.setComponentsReady(false); await host.restore()
  const install = async (artifact: import('../../../../framework/shared/plugin-contracts/declarations.js').BundleArtifact) => {
    const directory = join(root, 'sources', artifact.manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, content] of Object.entries(artifact.files)) await writeFile(join(directory, name), content)
    await host.apply(artifact.manifest, directory); return directory
  }
  const manager = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'manager.json'))
  for (const dependency of manager.manifest.dependencies!.filter(item => /^agent-(adapter-|execution$)/.test(item.componentId))) {
    const id = dependency.componentId, version = id === 'agent-adapter-icode' ? '1.0.16' : id === 'agent-execution' ? '1.0.13' : '1.0.0'
    const code = `export const version=${JSON.stringify(version)};export default ctx=>ctx.provide(${JSON.stringify(id)},{version,health:()=>true,async call(input){if(input.action==='adapter.describe')return{id:${JSON.stringify(id === 'agent-adapter-icode' ? 'chrys' : id.replace('agent-adapter-', ''))},name:'fixture',uiBundleId:${JSON.stringify(id)},actions:[]};throw Error('Unexpected native fixture action')}})`
    await install({ manifest: { id, version, hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'business', id: 'agent-management' } }, files: { 'business.js': code, 'contract.js': 'export {}' } })
  }
  const resources = await packAgentResources('1.0.0', join(root, 'resources.json'))
  await install(resources); await install(manager)
  const readInstalledVersions = async () => {
    const out: Record<string, string> = {}
    for (const name of builtinSkillNames) {
      try {
        const raw = await readFile(join(fakeHome, '.agents', 'skills', name, '.teams-builtin-skill.json'), 'utf8')
        out[name] = JSON.parse(raw).version
      } catch { }
    }
    return out
  }
  const waitForVersion = async (expected: string) => {
    const deadline = Date.now() + 10000
    while (true) {
      const current = await readInstalledVersions()
      if (builtinSkillNames.every(name => current[name] === expected)) return current
      if (Date.now() > deadline) throw new Error(`Worker Skill sync did not reach ${expected} (got ${JSON.stringify(current)})`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  assert.deepEqual(await readInstalledVersions(), {}, 'bootstrap readiness prevents work before all Workers are installed')

  host.setComponentsReady(true)
  await waitForVersion('1.0.0')
  await activate('1.0.1'); resourceFacts = await store.components(); host.publishComponents()
  await waitForVersion('1.0.1')
  await host.close(); await activate('1.0.2'); resourceFacts = await store.components(); host.publishComponents()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await readInstalledVersions())[builtinSkillNames[0]!], '1.0.1', 'closed Workers never issue a later installation request')
})

caseTest('evicting agent-resources never bounces back mcp-market/skill-market/auth-management and warm agent-management wakeup skips redundant builtin sync', {
  category: 'harness',
  reason: 'Real BundleHost with packed agent-management and agent-resources plus lazy market/auth/adapter fixtures reproduces the M5 cooldown scenario and proves zero bounce-back after idle eviction and <= 4 active Workers on adapter.list.',
  timeout: 30000,
}, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js'), { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js'), { uiApiHostIdsFor } = await import('../../../../engineering/release/contracts/ui-api.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { packAgentResources } = await import('../../../domain/agent-resources/pack.js')
  const root = await mkdtemp(join(tmpdir(), 'builtin-no-bounce-')), fakeHome = join(root, 'home'), fakeAppData = join(fakeHome, 'AppData', 'Roaming')
  const context = new Context(), telemetry = setupTelemetry({ serviceName: 'builtin-no-bounce', nodeId: 'fixture', emit: () => {} }); telemetry.provide(context)
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE, prevAppData = process.env.APPDATA
  process.env.HOME = fakeHome; process.env.USERPROFILE = fakeHome; process.env.APPDATA = fakeAppData
  await mkdir(fakeHome, { recursive: true })
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30000, undefined,
    async api => { if (!api) throw new Error('Fixture requires an exact UI API'); return uiApiHostIdsFor(api).map(componentId => ({ componentId, version: '1.0.27', hostApi: 'component-v1', supportedUiApis: [api] })) },
    undefined, 15 * 60_000)
  t.after(async () => {
    await host.close(); await context.fiber.dispose(); await telemetry.shutdown()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    await rm(root, { recursive: true, force: true })
  })

  const store = new BuiltinSkillStore(join(root, 'core'))
  const artifact = await packBuiltinSkill(repository, builtinSkillNames[0]!, '1.0.0'), metadata = release(artifact)
  await store.activate(await store.prepare(metadata, Buffer.from(JSON.stringify(artifact))), metadata)
  const resourceFacts = await store.components()
  host.setBuiltinResources(store); host.setComponentSource(() => resourceFacts); host.setComponentsReady(false); await host.restore()

  const installDormant = async (bundle: import('../../../../framework/shared/plugin-contracts/declarations.js').BundleArtifact) => {
    const directory = join(root, 'sources', bundle.manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(bundle.manifest))
    for (const [name, content] of Object.entries(bundle.files)) await writeFile(join(directory, name), content)
    await host.apply(bundle.manifest, directory)
    if (host.loaded.has(bundle.manifest.id) && bundle.manifest.activation !== 'eager') {
      host.loaded.get(bundle.manifest.id)!.lastUsedAt = 0
      await host.evictIdleNow()
    }
  }
  const simpleBundle = (id: string, version: string, layer: 'platform' | 'business', scopeId: string, extra: Partial<import('../../../../framework/shared/plugin-contracts/declarations.js').FeatureBundleManifest> = {}) => ({
    manifest: { id, version, hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer, id: scopeId }, ...extra },
    files: { 'business.js': `export const version=${JSON.stringify(version)};export default ctx=>ctx.provide(${JSON.stringify(id)},{version,health:()=>true,call:async()=>({id:${JSON.stringify(id)}})})`, 'contract.js': 'export {}' },
  })

  await installDormant(simpleBundle('account-access', '1.4.8', 'platform', 'account-access', { activation: 'eager' }))
  await installDormant(simpleBundle('auth-management', '1.0.0', 'platform', 'auth-management'))
  await installDormant(simpleBundle('mcp-market', '0.1.26', 'business', 'agent-resources', { dependencies: [{ componentId: 'auth-management', range: '>=1.0.0-0 <2.0.0-0' }] }))
  await installDormant(simpleBundle('skill-market', '0.1.26', 'business', 'agent-resources', { dependencies: [{ componentId: 'auth-management', range: '>=1.0.0-0 <2.0.0-0' }] }))

  const manager = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'manager.json'))
  for (const dep of manager.manifest.dependencies!.filter(item => item.componentId === 'agent-execution')) {
    await installDormant(simpleBundle(dep.componentId, '2.0.0', 'platform', 'agent-execution'))
  }
  for (const [componentId, adapterId, ver] of [
    ['agent-adapter-icode', 'chrys', '2.0.0'],
    ['agent-adapter-codex', 'codex', '2.0.0'],
    ['agent-adapter-opencode', 'opencode', '2.0.0'],
    ['agent-adapter-pi', 'pi', '2.0.0'],
    ['agent-adapter-dsh', 'dsh', '2.0.0'],
    ['agent-adapter-claude-code', 'claude-code', '2.0.0'],
    ['agent-adapter-agy', 'agy', '1.0.0'],
  ] as const) {
    await installDormant({
      manifest: {
        id: componentId,
        version: ver,
        hostApi: '5',
        business: 'business.js',
        contract: 'contract.js',
        contributions: [],
        pluginScope: { layer: 'business', id: 'agent-management' },
        extensions: { implements: [{ point: 'agent.adapter', version: 1, id: adapterId }] },
      },
      files: {
        'business.js': `export const version=${JSON.stringify(ver)};export default ctx=>ctx.provide(${JSON.stringify(componentId)},{version,health:()=>true,call:async()=>({id:${JSON.stringify(adapterId)},name:${JSON.stringify(adapterId)},uiBundleId:${JSON.stringify(componentId)},actions:[]})})`,
        'contract.js': 'export {}',
      },
    })
  }
  const resources = await packAgentResources('1.0.0', join(root, 'resources.json'))
  await installDormant(resources)
  await installDormant(manager)
  host.setComponentsReady(true)

  assert.deepEqual(host.activeWorkerIds(), ['account-access'])

  const listed = await host.call('agent-management', { action: 'adapter.list' }) as { adapters: Array<{ id: string }> }
  assert.equal(listed.adapters.length, 7)
  await waitForBuiltinOwner(async () => {
    try {
      const marker = JSON.parse(await readFile(join(fakeHome, '.agents', 'skills', artifact.name, '.teams-builtin-skill.json'), 'utf8')) as { version: string }
      return marker.version === '1.0.0'
    } catch { return false }
  })
  for (const forbidden of ['mcp-market', 'skill-market', 'auth-management', 'agent-execution', 'agent-adapter-gemini']) {
    assert.equal(host.loaded.has(forbidden), false, `${forbidden} must remain dormant`)
  }

  host.loaded.get('agent-resources')!.lastUsedAt = 0
  const evictedResources = await host.evictIdleNow()
  assert.deepEqual(evictedResources, ['agent-resources'])
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(host.loaded.has('agent-resources'), false, 'agent-resources must stay evicted without bounce-back')
  assert.equal(host.loaded.has('mcp-market'), false, 'mcp-market must not bounce back')
  assert.equal(host.loaded.has('skill-market'), false, 'skill-market must not bounce back')
  assert.equal(host.loaded.has('auth-management'), false, 'auth-management must not bounce back')

  for (const id of host.activeWorkerIds()) {
    if (id !== 'account-access') host.loaded.get(id)!.lastUsedAt = 0
  }
  await host.evictIdleNow()
  assert.deepEqual(host.activeWorkerIds(), ['account-access'])
  await host.call('agent-management', { action: 'adapter.list' })
  await new Promise(resolve => setTimeout(resolve, 150))
  for (const forbidden of ['agent-resources', 'mcp-market', 'skill-market', 'auth-management', 'agent-execution']) {
    assert.equal(host.loaded.has(forbidden), false, `subsequent cold wakeup with unchanged skills must not wake ${forbidden}`)
  }

  const data = join(root, 'plugins', 'agent-resources', 'data')
  await rm(join(data, 'resource-writer.json'))
  const file = join(data, 'configuration-resources.json')
  const previous = { version: 2, resources: [], applications: [] }
  await writeFile(file, JSON.stringify(previous), { flag: 'wx' })
  const status = await host.call('agent-management', { action: 'resource.library-status' })
  assert.deepEqual(status, { guard: 'resource-library-status-v1', state: 'ready' })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...previous, version: 3 })
  assert.equal(host.loaded.has('agent-resources'), true)
  assert.equal(host.loaded.has('mcp-market'), false)
  assert.equal(host.loaded.has('skill-market'), false)
})

caseTest('remote-headless RemoteComponentsBuiltinSkillStore drives agent-management auto-sync into remote ~/.agents/skills', {
  category: 'unit',
  reason: 'Verifies official builtin skills unpacked under a remote-headless componentsDir (matching buildRemoteInstallScript layout, alongside skill-market feature manifest) flow through RemoteComponentsBuiltinSkillStore, BundleHost, agent-resources, and agent-management into remote ~/.agents/skills/<name>/.',
  timeout: 60_000,
}, async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const { uiApiHostIdsFor } = await import('../../../../engineering/release/contracts/ui-api.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js')
  const { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js')
  const { packAgentResources } = await import('../../../domain/agent-resources/pack.js')

  const root = await mkdtemp(join(tmpdir(), 'remote-headless-skill-sync-'))
  const fakeHome = join(root, 'remote-home')
  const componentsDir = join(root, 'releases', 'versions', '1.0.0', 'components')
  await mkdir(fakeHome, { recursive: true })
  await mkdir(join(componentsDir, 'client-core'), { recursive: true })
  await mkdir(join(componentsDir, 'skill-market'), { recursive: true })
  await writeFile(join(componentsDir, 'skill-market', 'manifest.json'), JSON.stringify({ id: 'skill-market', version: '0.1.26' }), 'utf8')

  const artifact = await packBuiltinSkill(repository, builtinSkillNames[0]!, '1.0.0')
  const skillDir = join(componentsDir, artifact.componentId)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'artifact.json'), JSON.stringify(artifact), 'utf8')
  for (const entry of artifact.files) {
    const target = join(skillDir, entry.path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, Buffer.from(entry.content, 'base64'))
  }
  const preExistingManualDir = join(fakeHome, '.agents', 'skills', artifact.name)
  await mkdir(preExistingManualDir, { recursive: true })
  await writeFile(join(preExistingManualDir, 'SKILL.md'), '# Stale manual copy\n', 'utf8')

  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE, prevAppData = process.env.APPDATA
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.APPDATA = join(fakeHome, 'AppData', 'Roaming')

  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'remote-headless-skill-sync-test', nodeId: 'remote-test' })
  telemetry.provide(ctx)
  const host = new BundleHost(
    ctx,
    createClientInstallationServices(join(root, 'native-artifacts'), join(root, 'native-inventory.json')),
    createPluginIsolationObservation,
    5_000,
    'https://teams-remote.example',
    undefined,
    30_000,
    undefined,
    async api => {
      if (!api) throw new Error('Fixture requires an exact UI API')
      return uiApiHostIdsFor(api).map(componentId => ({ componentId, version: '1.0.27', hostApi: 'component-v1', supportedUiApis: [api] }))
    },
  )
  t.after(async () => {
    await host.close()
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    await rm(root, { recursive: true, force: true })
  })

  const store = new RemoteComponentsBuiltinSkillStore(componentsDir)
  const resourceFacts = await store.components()
  assert.deepEqual(resourceFacts.map(item => ({ id: item.id, type: item.type, version: item.version })), [
    { id: artifact.componentId, type: 'skill', version: '1.0.0' },
  ])
  host.setBuiltinResources(store)
  host.setComponentSource(() => resourceFacts)
  host.setComponentsReady(false)
  await host.restore()

  const applyBundle = async (bundle: import('../../../../framework/shared/plugin-contracts/declarations.js').BundleArtifact) => {
    const directory = join(root, 'sources', bundle.manifest.id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(bundle.manifest))
    for (const [name, content] of Object.entries(bundle.files)) await writeFile(join(directory, name), content)
    await host.apply(bundle.manifest, directory)
  }
  const simpleBundle = (id: string, version: string, layer: 'platform' | 'business', scopeId: string, extra: Partial<import('../../../../framework/shared/plugin-contracts/declarations.js').FeatureBundleManifest> = {}) => ({
    manifest: { id, version, hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer, id: scopeId }, ...extra },
    files: { 'business.js': `export const version=${JSON.stringify(version)};export default ctx=>ctx.provide(${JSON.stringify(id)},{version,health:()=>true,call:async()=>({id:${JSON.stringify(id)}})})`, 'contract.js': 'export {}' },
  })

  await applyBundle(simpleBundle('account-access', '1.4.8', 'platform', 'account-access', { activation: 'eager' }))
  await applyBundle(simpleBundle('auth-management', '1.0.0', 'platform', 'auth-management'))
  await applyBundle(simpleBundle('mcp-market', '0.1.26', 'business', 'agent-resources', { dependencies: [{ componentId: 'auth-management', range: '>=1.0.0-0 <2.0.0-0' }] }))
  await applyBundle(simpleBundle('skill-market', '0.1.26', 'business', 'agent-resources', { dependencies: [{ componentId: 'auth-management', range: '>=1.0.0-0 <2.0.0-0' }] }))

  const manager = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'manager.json'))
  for (const dep of manager.manifest.dependencies!.filter(item => /^agent-(adapter-|execution$)/.test(item.componentId))) {
    const ver = dep.componentId === 'agent-adapter-agy' ? '1.0.0' : '2.0.0'
    await applyBundle(simpleBundle(dep.componentId, ver, 'business', 'agent-management'))
  }
  const resources = await packAgentResources('1.0.0', join(root, 'resources.json'))
  await applyBundle(resources)
  await applyBundle(manager)
  host.setComponentsReady(true)

  const installedSkillDir = join(fakeHome, '.agents', 'skills', artifact.name)
  await waitForBuiltinOwner(async () => {
    try {
      const marker = JSON.parse(await readFile(join(installedSkillDir, '.teams-builtin-skill.json'), 'utf8')) as {
        componentId: string; version: string; sha256: string; serviceOrigin?: string
      }
      return marker.componentId === artifact.componentId
        && marker.version === '1.0.0'
        && marker.sha256 === skillDigest(Buffer.from(JSON.stringify(artifact)))
        && marker.serviceOrigin === 'https://teams-remote.example'
    } catch {
      return false
    }
  })

  const installedSkillMd = await readFile(join(installedSkillDir, 'SKILL.md'), 'utf8')
  const expectedSkillMd = Buffer.from(artifact.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8')
  assert.equal(installedSkillMd, expectedSkillMd)
})

caseTest('真实资源与管理 Worker 在混装和在途切换时禁止提交来源卡，配套后可以重新添加', {
  category: 'harness', reason: '以隔离主目录和实际打包的两个插件核验宿主能力广播、写端重载、进程锁和来源清单。', timeout: 90000,
}, async t => {
  const { Context } = await import('@deepseek-ai/cordis'), { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js'), { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js'), { uiApiHostIdsFor } = await import('../../../../engineering/release/contracts/ui-api.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js'), { packAgentResources } = await import('../../../domain/agent-resources/pack.js')
  const { discoveryClient } = await import('../../../domain/agent-resources/src/shared/discovery-commands.js')
  const { acquireFileLock, fileLockHeld } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'source-workers-'))), home = join(root, 'home')
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA }
  const context = new Context(), telemetry = setupTelemetry({ serviceName: 'skill-source-workers', nodeId: 'fixture', emit: () => {} })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30000, undefined,
    async api => { if (!api) throw new Error('缺少 UI API'); return uiApiHostIdsFor(api).map(componentId => ({ componentId, version: '1.0.27', hostApi: 'component-v1', supportedUiApis: [api] })) })
  t.after(async () => {
    try { await host.close(); await context.fiber.dispose(); await telemetry.shutdown() }
    finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
      await rm(root, { recursive: true, force: true })
    }
  })
  process.env.HOME = home; process.env.USERPROFILE = home; process.env.APPDATA = join(home, 'AppData', 'Roaming')
  const folder = join(home, '.agents', 'skills', 'review')
  const dataDir = join(root, 'plugins', 'agent-resources', 'data'), catalog = join(dataDir, 'configuration-resources.json')
  await mkdir(folder, { recursive: true })
  const primary = join(folder, 'SKILL.md'), original = '---\nname: review\ndescription: 本地校验\n---\n审查'
  await writeFile(primary, original)
  await host.restore()
  const install = async (bundle: import('../../../../framework/shared/plugin-contracts/declarations.js').BundleArtifact) => {
    const directory = await mkdtemp(join(root, bundle.manifest.id + '-'))
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(bundle.manifest))
    for (const [name, content] of Object.entries(bundle.files)) await writeFile(join(directory, name), content)
    await host.apply(bundle.manifest, directory)
  }
  const accountVersion = releaseVersions.components['account-access']
  await install({
    manifest: { id: 'account-access', version: accountVersion, hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'platform', id: 'account-access' } },
    files: { 'business.js': `export const version=${JSON.stringify(accountVersion)};export default ctx=>ctx.provide('account-access',{version,health:()=>true,async call(input){if(input.action==='status')return{account:null};throw Error('Unexpected account request')}})`, 'contract.js': 'export {}' },
  })
  const manager = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'manager.json'))
  const resources = await packAgentResources(releaseVersions.components['agent-resources'], join(root, 'resources.json'))
  for (const artifact of [resources, manager]) {
    assert.ok(artifact.manifest.capabilities?.includes('resource-library-v4'))
    assert.ok(artifact.manifest.capabilities?.includes('skill-source-v2'))
  }
  const incompatible = await packAgentManagement(releaseVersions.components['agent-management'] + '-test.1', join(root, 'incompatible.json'))
  incompatible.manifest.capabilities = incompatible.manifest.capabilities?.filter(item => item !== 'skill-source-v2')
  await install(incompatible)
  await install(resources)
  host.setComponentsReady(true)
  const api = discoveryClient(async <T>(command: object) => await host.call('agent-resources', { ...command, discoveryIdentity: null, discoveryPage: 'a'.repeat(32) }) as T)
  const plan = await api.plan(true)
  const locationId = plan.locations.find(row => row.kind === 'shared')!.id
  const result = await api.scan(plan.planId, locationId)
  const candidate = { planId: plan.planId, revision: plan.revision, locationId, candidateId: result.directories[0].hits[0].candidateId }
  await assert.rejects(api.add(candidate), /配套/)
  await assert.rejects(readFile(catalog), { code: 'ENOENT' })
  await install(manager)
  const release = await acquireFileLock(join(dataDir, 'configuration-resources.lock'))
  const pending = api.add(candidate).then(value => ({ value }), error => ({ error }))
  try {
    await waitForBuiltinOwner(() => fileLockHeld(join(dataDir, 'migration.lock')))
    await install(incompatible)
  } finally { await release() }
  const interrupted = await pending
  assert.ok('error' in interrupted)
  assert.match(String(interrupted.error), /配套/)
  await assert.rejects(readFile(catalog), { code: 'ENOENT' })
  await install(manager)
  const added = await api.add(candidate)
  assert.equal(added.state, 'added')
  const stored = JSON.parse(await readFile(catalog, 'utf8'))
  assert.equal(stored.version, 4)
  assert.equal(stored.resources.length, 1)
  assert.equal(stored.resources[0].payload.directory, await realpath(folder))
  assert.equal(await readFile(primary, 'utf8'), original)
  assert.deepEqual(stored.applications, [])
})

caseTest('共享根与旧 iCode 目录同址时保留官方安装，批次改向不写入新目录', {
  category: 'harness', reason: '使用真实目录联接和官方包，核对归档、改向及无归属目录的保护。',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-linked-root-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'data'), legacy = join(root, 'chrys'), alias = join(root, '.agents'), other = join(root, 'other')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(legacy); await mkdir(other); await symlink(legacy, alias, kind)
  const artifact = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.0')
  const source = await obtainBuiltinSkill(data, { artifact, sha256: skillDigest(JSON.stringify(artifact)) })
  const expectedRoot = await realpath(alias)
  const pin = await installBuiltinSkill(data, alias, source, { expectedRoot })
  const result = await retireLegacyChrysBuiltinSkills(legacy, undefined, { sharedAgentsRoot: alias })
  assert.deepEqual(result.archived, [])
  await verifyBuiltinSkillPin(pin)
  const { terminalWork } = await import('@icode-teams/plugin-sdk/node')
  const { acquireFileLock } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const runtime = {
    id: 'fixture', entry: process.execPath, target: process.execPath, version: '1', configRoot: legacy,
    name: 'Fixture', binding: 'fixture', environment: { HOME: root, USERPROFILE: root }, configFiles: [], supported: true,
    create: async () => { throw new Error('unexpected session creation') }, locate: async () => undefined,
    terminal: () => { throw new Error('unexpected terminal launch') },
  }
  const plan = {
    contractVersion: 1, cwd: root, mode: 'new', configuration: { role: 'default', model: 'default' },
    cliCommand: process.execPath, invocationContext: JSON.stringify({ componentId: 'team-collaboration', requestId: 'fixture' }), builtinSkills: [pin],
  }
  const prepared = await terminalWork({ action: 'work.preflight', plan }, 'agent-execution', runtime, data, async () => runtime, {
    acquireFileLock, readBoundedFile: async () => undefined, startLocalTerminal: async () => { throw new Error('unexpected launch') },
  })
  assert.equal((prepared as { status: string }).status, 'ready')
  await unlink(alias); await symlink(other, alias, kind)
  await assert.rejects(installBuiltinSkill(data, alias, source, { expectedRoot }), /指向已变化/)
  assert.deepEqual(await readdir(other), [])
  const personal = join(other, 'skills', source.name)
  await mkdir(personal, { recursive: true }); await writeFile(join(personal, 'SKILL.md'), 'personal')
  await assert.rejects(installBuiltinSkill(data, alias, source), /缺少有效官方标记/)
  await writeFile(join(personal, '.teams-builtin-skill.json'), '{broken')
  await assert.rejects(installBuiltinSkill(data, alias, source), /缺少有效官方标记/)
  assert.equal(await readFile(join(personal, 'SKILL.md'), 'utf8'), 'personal')
  const home = join(root, 'home'), nested = join(other, '.agents')
  await mkdir(nested)
  await rename(join(other, 'skills'), join(nested, 'skills'))
  await symlink(other, home, kind)
  await assert.rejects(installBuiltinSkill(data, join(home, '.agents'), source), /缺少有效官方标记/)
  assert.equal(await readFile(join(nested, 'skills', source.name, 'SKILL.md'), 'utf8'), 'personal')
})
