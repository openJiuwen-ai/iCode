// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { access, mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { nativeHookPeerActions, type NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'
import { hookWriterActions, hookWriterRepositoryAction, hookWriterRepositoryInspectAction } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import hookManagementManifestSource from '../../../foundation/hook-management/manifest.json' with { type: 'json' }
const hookManagementManifest = hookManagementManifestSource.client
import hookWriterGitManifestSource from '../../../domain/hook-writer-git/manifest.json' with { type: 'json' }
const hookWriterGitManifest = hookWriterGitManifestSource.client
import { chrysHookProviderBundle } from '../../support/chrys-hook-provider.js'

const gitTarget = (repo: string, kind: string): NativeHookTarget => ({ tool: 'git', kind, repo })
const declaration = { action: 'hook.targets.declare', tool: 'git' }
const launcherPath = (root: string) => join(root, 'bin', 'icode-teams')
const token = (root: string) => process.platform === 'win32' ? `"${launcherPath(root).replaceAll('\\', '/')}"` : `'${launcherPath(root)}'`
const handlerBody = (root: string, id: string) => `#!/bin/sh\n${token(root)} hooks handler --registration ${id} --event pre-commit --deadline-ms 60000 || exit $?\n`
const deliveryBody = (root: string, id: string, event: string) => `#!/bin/sh\n${token(root)} hooks deliver --registration ${id} --event ${event} || exit $?\n`
const block = (id: string, body: string) => `# >>> hook-management:${id} >>>\n${body}\n# <<< hook-management:${id} <<<\n`
const withBlocks = (original: string, ...blocks: string[]) => original.replace('\n', '\n' + blocks.join(''))
const repositoriesFile = (root: string) => join(root, 'state', 'plugins', 'hook-writer-git', 'data', 'repositories.json')
const handlerDirectory = (root: string, id: string) => join(root, 'state', 'hook-management', 'handlers', id)
const exists = async (path: string) => access(path).then(() => true, () => false)

async function hostFixture(root: string, repositories: string[] | undefined) {
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'hook-writer-git-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: launcherPath(root), invocation:{command:process.execPath,args:[]} })
  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code); await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)); await host.apply(manifest, directory)
  }
  await host.restore()
  const chrysRoot = join(root, 'chrys-config'); await mkdir(join(chrysRoot, 'hooks'), { recursive: true }); await writeFile(join(chrysRoot, 'hooks/hooks.yaml'), 'version: 1\nhooks: []\n')
  const chrysEntry = join(root, 'chrys-icode'); await writeFile(chrysEntry, 'fixture installation')
  await apply({ id: 'agent-adapter-icode', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, await chrysHookProviderBundle({ entry: chrysEntry, target: await realpath(chrysEntry), configRoot: chrysRoot }))
  const provider = await build({ entryPoints: ['business/domain/hook-writer-git/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
  await apply({ id: 'hook-writer-git', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }] } }, provider.outputFiles![0].text)
  for (const id of ['agent-adapter-codex','agent-adapter-opencode','agent-adapter-pi','agent-adapter-dsh','agent-adapter-claude-code','agent-adapter-agy']) await apply({id,version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{implements:[{point:'agent.adapter',version:1,id:id.replace('agent-adapter-','')}]}},`export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:()=>({targets:[]})})`)
  const manager = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
  await apply({ id: 'hook-management', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'agent-management' }, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, peerActions: [...nativeHookPeerActions] }, manager.outputFiles![0].text)
  for (const id of ['fixture-owner', 'fixture-other']) {
    await apply({ id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'fixture-writer-scope' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] },
      `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:(input,call)=>call('hook-management',input)})`)
  }
  await mkdir(join(root, 'state', 'plugins', 'hook-writer-git', 'data'), { recursive: true })
  if (repositories) await writeFile(repositoriesFile(root), JSON.stringify(repositories))
  const call = (id: string, input: Record<string, unknown>) => host.call(id, input) as Promise<any>
  return { host, telemetry, call }
}

caseTest('shared post-commit dispatches only the registration for the committing worktree', {
  category: 'unit', reason: 'Git invokes one shared hooks file for registered and unregistered linked worktrees.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linked-hook-'))
  const primary = join(root, 'primary'), linked = join(root, "linked one's"), outside = join(root, 'outside')
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  await mkdir(primary)
  git(primary, 'init', '-q')
  git(primary, 'commit', '--allow-empty', '-qm', 'base')
  git(primary, 'worktree', 'add', '--quiet', '--detach', linked)
  git(primary, 'worktree', 'add', '--quiet', '--detach', outside)
  const { host, telemetry, call } = await hostFixture(root, [primary, linked])
  try {
    await mkdir(join(root, 'bin'), { recursive: true })
    const log = join(root, 'calls')
    await writeFile(launcherPath(root), `#!/bin/sh\nprintf '%s\\n' "$4" >> '${log.replaceAll('\\', '/').replaceAll("'", "'\\''")}'\n`, { mode: 0o755 })
    for (const [repo, registrationId] of [[primary, 'primary'], [linked, 'linked']] as const) {
      await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'post-commit'), registrationId, delivery: { action: 'fixture-owner.hook-event' } })
    }
    const ledgerDir = join(root, 'state/plugins/hook-management/data/hook-ownership')
    for (const name of await readdir(ledgerDir)) await rm(join(ledgerDir, name))
    const hookPath = join(primary, '.git/hooks/post-commit')
    const intact = await readFile(hookPath, 'utf8')
    const register = () => call('fixture-owner', { action: 'hooks.register', target: gitTarget(primary, 'post-commit'), registrationId: 'primary', delivery: { action: 'fixture-owner.hook-event' } })
    await writeFile(hookPath, intact.replace('hooks deliver', 'hooks modified'))
    await assert.rejects(register(), /同名条目 teams\..*未覆盖.*备份配置/)
    await writeFile(hookPath, intact)
    await register()
    assert.equal(await readFile(hookPath, 'utf8'), intact)
    for (const repo of [primary, outside, linked]) git(repo, 'commit', '--allow-empty', '-qm', 'observed')
    assert.deepEqual((await readFile(log, 'utf8')).trim().split(/\r?\n/u), ['teams.fixture-owner.primary', 'teams.fixture-owner.linked'])
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Git commits preserve managed failures and run checks before a user hook can exit', { category: 'unit', reason: 'Real BundleHost registration writes generated scripts into a real repository; Git executes them against a launcher fixture, proving failure, disabled sibling, early user exit, user failure and removal semantics.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook execution-')), repo = join(root, 'repository')
  await mkdir(repo)
  const hookDir = join(repo, '.git', 'hooks'), hookFile = join(hookDir, 'pre-commit'), calls = join(root, 'calls')
  const quote = (path: string) => `'${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`
  const git = (...args: string[]) => spawnSync('git', ['-C', repo, '-c', `core.hooksPath=${hookDir}`, '-c', 'user.name=Hook Test', '-c', 'user.email=hook@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
  assert.equal(git('init', '-q').status, 0)
  const original = `#!/usr/bin/env sh\n# preserved user hook\nprintf 'user\\n' >> ${quote(calls)}\nexit 0\n`
  await writeFile(hookFile, original)
  await mkdir(join(root, 'bin'))
  const launcher = (fail: boolean) => `#!/bin/sh\nprintf '%s\\n' "$4" >> ${quote(calls)}\n${fail ? 'case "$4" in teams.fixture-owner.failing) exit 7;; esac\n' : ''}exit 0\n`
  await writeFile(launcherPath(root), launcher(true), { mode: 0o755 })
  const { host, telemetry, call } = await hostFixture(root, [repo])
  const target = gitTarget(repo, 'pre-commit')
  const commit = async (expected: number, expectedCalls: string[]) => {
    await writeFile(calls, '')
    const result = git('commit', '--allow-empty', '-qm', 'hook regression')
    assert.equal(result.status, expected, result.stderr)
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), expectedCalls)
  }
  const setEnabled = async (owner: string, registrationId: string, enabled: boolean) => {
    const { revision } = await call(owner, { action: 'hooks.list', target })
    await call(owner, { action: 'hooks.set-enabled', target, registrationId, enabled, expectedRevision: revision })
  }
  try {
    await call('fixture-owner', { action: 'hooks.register', target, registrationId: 'failing', delivery: { action: 'fixture-owner.hook-event' } })
    await call('fixture-other', { action: 'hooks.register', target, registrationId: 'passing', delivery: { action: 'fixture-other.hook-event' } })
    const generated = await readFile(hookFile, 'utf8')
    assert.ok(generated.startsWith('#!/usr/bin/env sh\n'))
    assert.ok(generated.endsWith(original.slice(original.indexOf('\n') + 1)))
    await commit(1, ['teams.fixture-owner.failing'])
    await setEnabled('fixture-other', 'passing', false)
    await commit(1, ['teams.fixture-owner.failing'])
    await setEnabled('fixture-owner', 'failing', false)
    await commit(0, ['user'])
    await setEnabled('fixture-owner', 'failing', true)
    await commit(1, ['teams.fixture-owner.failing'])
    await writeFile(launcherPath(root), launcher(false))
    await setEnabled('fixture-other', 'passing', true)
    await commit(0, ['teams.fixture-owner.failing', 'teams.fixture-other.passing', 'user'])
    await writeFile(hookFile, (await readFile(hookFile, 'utf8')).replace(/exit 0\n$/, 'exit 9\n'))
    await commit(1, ['teams.fixture-owner.failing', 'teams.fixture-other.passing', 'user'])
    for (const [owner, registrationId] of [['fixture-owner', 'failing'], ['fixture-other', 'passing']]) {
      const { revision } = await call(owner, { action: 'hooks.list', target })
      await call(owner, { action: 'hooks.remove', target, registrationId, expectedRevision: revision })
    }
    assert.equal(await readFile(hookFile, 'utf8'), original.replace(/exit 0\n$/, 'exit 9\n'))
    for (const foreign of ['#!/usr/bin/env python3\nraise SystemExit(0)\n', '#!/bin/sh -n\nexit 0\n']) {
      await writeFile(hookFile, foreign)
      await assert.rejects(call('fixture-owner', { action: 'hooks.register', target, registrationId: 'foreign', delivery: { action: 'fixture-owner.hook-event' } }), /require a shell user hook/)
      assert.equal(await readFile(hookFile, 'utf8'), foreign)
    }
    await rm(hookFile)
    await writeFile(launcherPath(root), launcher(true))
    await call('fixture-owner', { action: 'hooks.register', target, registrationId: 'failing', handler: { path: launcherPath(root), interpreter: 'shell' } })
    assert.ok((await readFile(hookFile, 'utf8')).startsWith('#!/bin/sh\n'))
    await commit(1, ['teams.fixture-owner.failing'])
    if (process.platform !== 'win32') assert.equal(spawnSync(hookFile, [], { encoding: 'utf8' }).status, 7)
    const { revision } = await call('fixture-owner', { action: 'hooks.list', target })
    await call('fixture-owner', { action: 'hooks.remove', target, registrationId: 'failing', expectedRevision: revision })
    assert.equal(await readFile(hookFile, 'utf8'), '')
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git manages generated git hook blocks through hook-management register/update/remove with the executable bit', { category: 'unit', reason: 'The real hook-management plugin resolves the hook-writer-git provider over BundleHost; the owner only declares the trigger mode, hook-management generates the launcher run, and the ownership ledger, CAS and journal-first write stay in hook-management.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-writer-'))
  const repo = join(root, 'repository')
  const hookDir = join(repo, '.git', 'hooks'), hookFile = join(hookDir, 'pre-commit')
  const original = '#!/bin/sh\n# preserved user hook\nexit 0\n'
  await mkdir(hookDir, { recursive: true }); await writeFile(hookFile, original)
  const assets = join(root, 'assets'); await mkdir(assets)
  const handler = join(assets, 'owner.sh'); await writeFile(handler, '#!/bin/sh\nexit 0\n')
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const described = await call('hook-writer-git', { action: 'hook-writer.describe' })
    assert.equal(described.tool, 'git'); assert.equal(described.uiBundleId, 'hook-writer-git')
    assert.equal(described.capabilities.register, true); assert.equal(described.capabilities.setEnabled, false); assert.ok(described.capabilities.reason)
    assert.ok(described.capabilities.kinds.includes('pre-commit'))
    const targets = await call('hook-writer-git', { action: 'hook-writer.targets' })
    assert.ok(targets.targets.length > 0); assert.ok(targets.targets.every((item: any) => item.tool === 'git' && item.binding.repo === repo))
    assert.ok(targets.targets.some((item: any) => item.kind === 'pre-commit'))

    const first = await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'one', handler: { path: handler, interpreter: 'shell' } })
    assert.equal(first.registration.owner, 'fixture-owner')
    assert.equal(await readFile(hookFile, 'utf8'), withBlocks(original, block('teams.fixture-owner.one', handlerBody(root, 'teams.fixture-owner.one'))))
    const reading = await call('hook-writer-git', { action: 'hook-writer.read', target: { tool: 'git', kind: 'pre-commit', label: 'Git', version: '1.0.0', writable: true, binding: { repo } } })
    assert.equal(reading.path, hookFile); assert.equal(reading.mode, 0o755); assert.deepEqual(reading.entries.map((entry: any) => entry.id), ['teams.fixture-owner.one'])
    const parsed = await call('hook-writer-git', { action: 'hook-writer.entries', target: { tool: 'git', kind: 'pre-commit', label: 'Git', version: '1.0.0', writable: true, binding: {repo} }, content: reading.content })
    assert.deepEqual(parsed.entries,reading.entries)
    if (process.platform !== 'win32') assert.equal((await stat(hookFile)).mode & 0o777, 0o755)

    await call('fixture-other', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'two', delivery: { action: 'fixture-other.hook-event' } })
    const shared = await readFile(hookFile, 'utf8')
    assert.equal(shared, withBlocks(original, block('teams.fixture-owner.one', handlerBody(root, 'teams.fixture-owner.one')), block('teams.fixture-other.two', deliveryBody(root, 'teams.fixture-other.two', 'pre-commit'))))

    const beforeUpdate = await call('fixture-owner', { action: 'hooks.list', target: gitTarget(repo, 'pre-commit') })
    const updated = await call('fixture-owner', { action: 'hooks.update', target: gitTarget(repo, 'pre-commit'), registrationId: 'one', delivery: { action: 'fixture-owner.hook-event' }, expectedRevision: beforeUpdate.revision })
    assert.ok(updated.revision)
    const afterUpdate = await readFile(hookFile, 'utf8')
    assert.equal(afterUpdate, withBlocks(original, block('teams.fixture-owner.one', deliveryBody(root, 'teams.fixture-owner.one', 'pre-commit')), block('teams.fixture-other.two', deliveryBody(root, 'teams.fixture-other.two', 'pre-commit'))))
    assert.ok(!afterUpdate.includes('hooks handler --registration teams.fixture-owner.one'))
    assert.ok(afterUpdate.includes(block('teams.fixture-other.two', deliveryBody(root, 'teams.fixture-other.two', 'pre-commit'))))
    assert.equal(await exists(handlerDirectory(root, 'teams.fixture-owner.one')), false)

    const listed = await call('fixture-owner', { action: 'hooks.list', target: gitTarget(repo, 'pre-commit') })
    await call('fixture-owner', { action: 'hooks.remove', target: gitTarget(repo, 'pre-commit'), registrationId: 'one', expectedRevision: listed.revision })
    const afterRemove = await readFile(hookFile, 'utf8')
    assert.equal(afterRemove, withBlocks(original, block('teams.fixture-other.two', deliveryBody(root, 'teams.fixture-other.two', 'pre-commit'))))

    await assert.rejects(call('fixture-other', { action: 'hooks.set-enabled', target: gitTarget(repo, 'pre-commit'), registrationId: 'two', enabled: false, expectedRevision: 'a'.repeat(64) }), /revision conflict/)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Git inspection reports drift and only explicit owner recovery restores managed blocks', { category: 'unit', reason: 'Managed block IDs survive edits; inspection never writes, while explicit recovery preserves user scripts and the executable bit.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-reconcile-'))
  const repo = join(root, 'repository'), hookFile = join(repo, '.git', 'hooks', 'pre-commit')
  const original = '#!/bin/sh\n# preserved user hook\nexit 0\n'
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await writeFile(hookFile, original)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'one', delivery: { action: 'fixture-owner.hook-event' } })
    assert.equal(await readFile(hookFile, 'utf8'), withBlocks(original, block('teams.fixture-owner.one', deliveryBody(root, 'teams.fixture-owner.one', 'pre-commit'))))
    await writeFile(hookFile, original + block('teams.fixture-owner.one', '#!/bin/sh\nexit 7'))
    const inspected = await call('fixture-owner', { action: 'hooks.list', target: gitTarget(repo, 'pre-commit') })
    assert.equal(inspected.registrations[0].state, 'drifted')
    const repaired = await call('fixture-owner', { action: 'hooks.repair', target: gitTarget(repo, 'pre-commit'), expectedRevision: inspected.revision })
    assert.equal(repaired.repaired, true)
    assert.deepEqual(repaired.registrations.map((item: any) => item.state), ['configured'])
    assert.equal(await readFile(hookFile, 'utf8'), withBlocks(original, block('teams.fixture-owner.one', deliveryBody(root, 'teams.fixture-owner.one', 'pre-commit'))))
    if (process.platform !== 'win32') assert.equal((await stat(hookFile)).mode & 0o777, 0o755)
    assert.equal((await call('fixture-owner', { action: 'hooks.list', target: gitTarget(repo, 'pre-commit') })).repaired, false)
    await writeFile(hookFile, original)
    const view = await call('hook-management', { action: 'hook.native.read', target: gitTarget(repo, 'pre-commit'), key: 'pre-commit' })
    assert.equal(view.key, 'pre-commit')
    assert.deepEqual(view.entries.map((entry: any) => entry.id), [])
    assert.deepEqual(view.owners, { 'teams.fixture-owner.one': 'fixture-owner' })
    assert.ok(view.diagnostics.length > 0)
    assert.equal(await readFile(hookFile, 'utf8'), original)
    await call('fixture-owner', { action: 'hooks.restore' })
    assert.equal(await readFile(hookFile, 'utf8'), withBlocks(original, block('teams.fixture-owner.one', deliveryBody(root, 'teams.fixture-owner.one', 'pre-commit'))))
    const duplicated = original + block('teams.fixture-owner.one', deliveryBody(root, 'teams.fixture-owner.one', 'pre-commit')) + block('teams.fixture-owner.one', '#!/bin/sh\nexit 9')
    await writeFile(hookFile, duplicated)
    const conflicted = await call('fixture-owner', { action: 'hooks.list', target: gitTarget(repo, 'pre-commit') })
    assert.equal(conflicted.repaired, false)
    assert.equal(conflicted.registrations[0].state, 'conflict')
    assert.ok(conflicted.registrations[0].conflict)
    assert.equal(await readFile(hookFile, 'utf8'), duplicated)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-management declares the git repositories a provider may manage and rejects anything that is not a real repository', { category: 'unit', reason: 'The declaration channel lets an owner supply the repositories hook-writer-git may manage without writing the provider private data; every entry is validated as a real git repository and the set replaces the previous declaration.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-declare-'))
  const repo = join(root, 'repository'), notGit = join(root, 'not-a-repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await mkdir(notGit)
  const { host, telemetry, call } = await hostFixture(root, undefined)
  try {
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
    const declared = await call('fixture-owner', { ...declaration, repositories: [repo, repo] })
    assert.deepEqual(declared, { repositories: [repo] })
    const targets = await call('hook-writer-git', { action: 'hook-writer.targets' })
    assert.ok(targets.targets.length > 0); assert.ok(targets.targets.every((item: any) => item.binding.repo === repo))
    await assert.rejects(call('fixture-owner', { ...declaration, repositories: [notGit] }), /not a git repository/)
    await assert.rejects(call('fixture-owner', { ...declaration, repositories: ['./relative'] }), /absolute/)
    await assert.rejects(call('fixture-owner', { ...declaration, repositories: [join(root, 'missing')] }), /does not exist/)
    assert.deepEqual(await call('fixture-owner', { ...declaration, repositories: [] }), { repositories: [] })
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git rejects undeclared, non-absolute and non-git repositories instead of guessing', { category: 'unit', reason: 'The provider validates its own declared configuration and the hook-management binding fence rejects undeclared repositories, so a forged git target never reaches the ownership ledger.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-reject-'))
  const repo = join(root, 'repository'), notGit = join(root, 'not-a-repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await mkdir(notGit)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  const delivery = { action: 'fixture-owner.hook-event' }
  try {
    await assert.rejects(call('fixture-owner', { action: 'hooks.register', target: gitTarget(join(root, 'missing'), 'pre-commit'), registrationId: 'missing', delivery }), /not declared|does not exist/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.register', target: { tool: 'git', kind: 'pre-commit', repo: './relative' }, registrationId: 'relative', delivery }), /complete git Hook binding/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.register', target: gitTarget(notGit, 'pre-commit'), registrationId: 'not-git', delivery }), /not declared|not a git repository/)
    await assert.rejects(call('hook-writer-git', { action: 'hook-writer.read', target: { tool: 'git', kind: 'not-a-hook', label: 'Git', version: '1.0.0', writable: true, binding: { repo } } }), /Unsupported git hook kind/)
    await writeFile(repositoriesFile(root), JSON.stringify([notGit]))
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
    assert.deepEqual((await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })).repositories.map((item: any) => item.state), ['not-repository'])
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git declares no repositories when repositories.json is absent', { category: 'unit', reason: 'An absent declaration file is not an error: the provider advertises no git targets instead of guessing one.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-absent-'))
  const { host, telemetry, call } = await hostFixture(root, undefined)
  try {
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git reports a non-absolute or unusable declared repository instead of failing the whole declaration', { category: 'unit', reason: 'The provider validates its own repositories.json: a relative path is a malformed declaration and fails discovery, while a declared path that cannot be used is reported per entry so the usable declarations stay discoverable.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-repository-file-'))
  const { host, telemetry, call } = await hostFixture(root, undefined)
  try {
    await writeFile(repositoriesFile(root), JSON.stringify(['relative/repository']))
    await assert.rejects(call('hook-writer-git', { action: 'hook-writer.targets' }), /absolute path/)
    const missing = join(root, 'missing-repository')
    await writeFile(repositoriesFile(root), JSON.stringify([missing]))
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' }),
      { repositories: [{ path: missing, state: 'missing', reason: `The git repository ${missing} does not exist` }] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('the hook plugins publish the frozen manifest contract their bundles are resolved from', { category: 'unit', reason: 'The hook fixtures declare the resolved bundle surface by hand; this pins both published manifests to the host API, entry names, dependency actions and settings contribution the runtime resolves, and the git provider empty UI entry to the current UI API.' }, async () => {
  assert.equal(hookManagementManifest.id, 'hook-management')
  assert.equal(hookManagementManifest.hostApi, '5')
  assert.equal(hookManagementManifest.hostDispatch, true)
  assert.equal(hookManagementManifest.business, 'business.js')
  assert.equal(hookManagementManifest.ui, 'ui.js')
  assert.equal(hookManagementManifest.contract, 'contract.js')
  assert.deepEqual(hookManagementManifest.contributions, [{ id: 'hook-management-settings', slot: 'settings', title: 'Hook 诊断' }])
  assert.deepEqual(hookManagementManifest.peerActions, [...nativeHookPeerActions])
  assert.deepEqual(hookManagementManifest.dependencies.map(item => item.componentId), ['client-cli'])
  assert.deepEqual(hookManagementManifest.dependencies.find(item => item.componentId === 'client-cli'),
    { componentId: 'client-cli', range: '>=1.0.52-0 <2.0.0-0', host: 'core' })
  assert.deepEqual(hookManagementManifest.extensions, {
    defines: [{ point: 'agent.hook-writer', version: 1 }],
    consumes: [{ point: 'agent.adapter', version: 1 }],
  })

  assert.equal(hookWriterGitManifest.id, 'hook-writer-git')
  assert.equal(hookWriterGitManifest.hostApi, '4')
  assert.equal(hookWriterGitManifest.business, 'business.js')
  assert.equal(hookWriterGitManifest.ui, 'ui.js')
  assert.deepEqual(hookWriterGitManifest.contributions, [])
  assert.deepEqual(hookWriterGitManifest.dependencies, [])
  assert.deepEqual(hookWriterGitManifest.extensions, {
    implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }],
  })

  ;(globalThis as { BUNDLE_VERSION?: string }).BUNDLE_VERSION ??= hookWriterGitManifest.version
  const ui = await import('../../../domain/hook-writer-git/src/client/ui/index.js')
  assert.equal(ui.version, hookWriterGitManifest.version)
  assert.equal(ui.uiApi, hookWriterGitManifest.uiApi)
  assert.deepEqual(ui.contributions, [])
  assert.equal(typeof ui.default, 'function')
})

caseTest('business feature health and recovery share one ledger across iCode and Git and never restore another owner', { category: 'unit', reason: 'Real providers and formal Workers check both projections without writes, recover only the calling business feature, preserve user content and sibling drift, and leave ledger bytes unchanged.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-feature-health-')), repo = join(root,'repo')
  await mkdir(join(repo,'.git','hooks'),{recursive:true})
  const { host, telemetry, call } = await hostFixture(root,[repo])
  try {
    const discovered = await call('fixture-owner',{action:'hook.targets.list'})
    const chrys = discovered.targets.find((item:any)=>item.target.tool==='chrys').target
    const git = gitTarget(repo,'pre-commit')
    const nativeChrys = join(chrys.configRoot,'hooks','hooks.yaml'), nativeGit = join(repo,'.git','hooks','pre-commit')
    for (const owner of ['fixture-owner','fixture-other']) for (const target of [chrys,git]) {
      await call(owner,{action:'hooks.register',target,featureId:'safety-check',registrationId:target.tool,definition:target.tool==='chrys'?{event:'session_start'}:{},delivery:{action:`${owner}.check`}})
    }
    const ledgerDir = join(root,'state','plugins','hook-management','data','hook-ownership')
    const { readdir } = await import('node:fs/promises')
    const ledgerBefore = await Promise.all((await readdir(ledgerDir)).sort().map(name=>readFile(join(ledgerDir,name),'utf8')))
    const chrysDamaged = '# user comment retained\nversion: 1\nhooks: []\n', gitDamaged = '#!/bin/sh\n# user script retained\n'
    await writeFile(nativeChrys,chrysDamaged);await writeFile(nativeGit,gitDamaged)
    const health = await call('fixture-owner',{action:'hooks.check',featureId:'safety-check'})
    assert.equal(health.healthy,false);assert.equal(health.registrations.length,2)
    assert.ok(health.registrations.every((item:any)=>item.owner==='fixture-owner'&&item.state==='missing'))
    assert.equal(await readFile(nativeChrys,'utf8'),chrysDamaged);assert.equal(await readFile(nativeGit,'utf8'),gitDamaged)
    assert.equal((await call('hook-management',{action:'hooks.check'})).registrations.length,4)
    await assert.rejects(call('hook-management',{action:'hooks.restore'}),/owning business/)
    await assert.rejects(call('fixture-owner',{action:'hooks.restore',owner:'fixture-other'}),/ownership/)
    const recovered = await call('fixture-owner',{action:'hooks.restore',featureId:'safety-check'})
    assert.equal(recovered.healthy,true);assert.equal(recovered.registrations.length,2)
    assert.ok((await readFile(nativeChrys,'utf8')).startsWith('# user comment retained'))
    assert.equal(await readFile(nativeGit,'utf8'), withBlocks(gitDamaged, block('teams.fixture-owner.git', deliveryBody(root, 'teams.fixture-owner.git', 'pre-commit'))))
    assert.ok((await call('fixture-other',{action:'hooks.check'})).registrations.every((item:any)=>item.state==='missing'))
    const query = await call('fixture-owner',{action:'hooks.query',featureId:'safety-check'})
    assert.equal(query.registrations.length,2);assert.ok(query.registrations.every((item:any)=>item.owner==='fixture-owner'))
    assert.deepEqual(await Promise.all((await readdir(ledgerDir)).sort().map(name=>readFile(join(ledgerDir,name),'utf8'))),ledgerBefore)
    const current = await call('fixture-owner',{action:'hooks.list',target:git})
    const disabled = await call('fixture-owner',{action:'hooks.set-enabled',target:git,registrationId:'git',enabled:false,expectedRevision:current.revision})
    assert.equal(disabled.registration.enabled,false)
    assert.ok((await readFile(nativeGit,'utf8')).includes('# Hook disabled by hook-management'))
    assert.ok(!(await readFile(nativeGit,'utf8')).includes('hooks deliver --registration teams.fixture-owner.git'))
    assert.equal((await call('hook-management',{action:'hooks.deliver',registrationId:'teams.fixture-owner.git',event:'pre-commit'})).error.type,'disabled')
    assert.equal((await call('hook-management',{action:'hooks.deliver',registrationId:'teams.fixture-owner.chrys',event:'wrong-event'})).error.type,'event-mismatch')
  } finally { await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true}) }
})

caseTest('the unified Hook runtime bounds admission and cancels real handlers while configuration and diagnostics remain responsive', { category: 'unit', reason: 'A real Node handler runs under the service; both owner and browser see its task, other owners cannot cancel it, and cancellation waits for the process to die without blocking feature queries or configuration.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(),'teams-hook-runtime-')),repo=join(root,'repo')
  await mkdir(join(repo,'.git','hooks'),{recursive:true})
  const { host, telemetry, call } = await hostFixture(root,[repo])
  try {
    const handler=join(root,'slow.mjs'),pidFile=join(root,'pid')
    await writeFile(handler, `import {writeFileSync} from 'node:fs';writeFileSync(process.argv[2],String(process.pid));setTimeout(()=>{},60000)`)
    const target=gitTarget(repo,'pre-commit')
    await call('fixture-owner',{action:'hooks.register',target,registrationId:'slow',featureId:'safety-check',handler:{path:handler,interpreter:'node',argv:[pidFile],timeoutMs:10000}})
    let finished=false
    const running=call('hook-management',{action:'hooks.deliver',registrationId:'teams.fixture-owner.slow',event:'pre-commit'}).then(result=>{finished=true;return result})
    const deadline=Date.now()+10000
    while (!(await exists(pidFile))) { if(Date.now()>deadline)throw new Error('Handler did not start');await new Promise(resolve=>setTimeout(resolve,20)) }
    const tasks=await call('fixture-owner',{action:'hooks.executions'})
    assert.equal(tasks.executions.length,1);assert.equal(tasks.executions[0].state,'running')
    assert.equal((await call('fixture-other',{action:'hooks.executions'})).executions.length,0)
    await assert.rejects(call('fixture-other',{action:'hooks.cancel',executionId:tasks.executions[0].id}),/does not belong/)
    assert.equal((await call('hook-management',{action:'hooks.deliver',registrationId:'teams.fixture-owner.slow',event:'pre-commit'})).error.type,'execution-busy')
    assert.equal((await call('fixture-owner',{action:'hooks.check',featureId:'safety-check'})).healthy,true)
    await call('fixture-other',{action:'hooks.register',target,registrationId:'another',delivery:{action:'fixture-other.event'}})
    assert.equal(finished,false)
    const cancelled=await call('fixture-owner',{action:'hooks.cancel',executionId:tasks.executions[0].id})
    assert.equal(cancelled.execution.state,'cancelled');assert.equal((await running).exitCode,130)
    const pid=Number(await readFile(pidFile,'utf8'))
    assert.throws(()=>process.kill(pid,0),error=>(error as NodeJS.ErrnoException).code==='ESRCH')
  } finally { await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true}) }
})

caseTest('a declared wait budget stops a synchronous Hook and releases the trigger tool at the budget', { category: 'unit', reason: 'A registration that declares maxWaitMs bounds its own blocking invocation: the generated git run carries the budget, the service kills the handler tree at the budget although the handler asked for far longer, and a caller-supplied deadline cannot extend it.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-wait-budget-')), repo = join(root, 'repo')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const handler = join(root, 'slow.mjs'), pidFile = join(root, 'pid')
    await writeFile(handler, `import {writeFileSync} from 'node:fs';writeFileSync(process.argv[2],String(process.pid));setTimeout(()=>{},60000)`)
    const target = gitTarget(repo, 'pre-commit')
    await call('fixture-owner', { action: 'hooks.register', target, registrationId: 'slow', handler: { path: handler, interpreter: 'node', argv: [pidFile], timeoutMs: 60_000, maxWaitMs: 1_500 } })
    assert.match(await readFile(join(repo, '.git', 'hooks', 'pre-commit'), 'utf8'), /--deadline-ms 1500/)
    const started = Date.now()
    const outcome = await call('hook-management', { action: 'hooks.deliver', registrationId: 'teams.fixture-owner.slow', event: 'pre-commit', deadlineMs: 600_000 })
    assert.equal(outcome.status, 'timeout')
    assert.equal(outcome.exitCode, 124)
    assert.match(outcome.stderr, /Handler exceeded 1[0-9]{3} ms/)
    assert.ok(Date.now() - started < 10_000, 'the declared budget must stop the handler well before its own timeout')
    const pid = Number(await readFile(pidFile, 'utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    assert.throws(() => process.kill(pid, 0), error => (error as NodeJS.ErrnoException).code === 'ESRCH')
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git reports every declared repository state while listing only the usable targets', { category: 'unit', reason: 'One unusable declaration must not hide the usable repositories: discovery lists only usable targets, while the read-only inspection names every declared path with its state and reason and never changes the declaration.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-inventory-'))
  const repo = join(root, 'repository'), notGit = join(root, 'not-a-repository'), missing = join(root, 'missing-repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await mkdir(notGit)
  const { host, telemetry, call } = await hostFixture(root, undefined)
  try {
    await writeFile(repositoriesFile(root), JSON.stringify([repo, notGit, missing]))
    const targets = await call('hook-writer-git', { action: 'hook-writer.targets' })
    assert.ok(targets.targets.length > 0)
    assert.ok(targets.targets.every((item: any) => item.tool === 'git' && item.binding.repo === repo))
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.deepEqual(inspected.repositories.map((item: any) => [item.path, item.state]),
      [[repo, 'ok'], [notGit, 'not-repository'], [missing, 'missing']])
    assert.equal(inspected.repositories[0].reason, undefined)
    assert.match(inspected.repositories[1].reason, /not a git repository/)
    assert.match(inspected.repositories[2].reason, /does not exist/)
    await assert.rejects(call('hook-writer-git', { action: 'hook-writer.read', target: { tool: 'git', kind: 'pre-commit', label: 'Git', version: '1.0.0', writable: true, binding: { repo: missing } } }), /does not exist/)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git refuses to claim a repository whose core.hooksPath bypasses <git-dir>/hooks', { category: 'unit', reason: 'Git runs hooks from core.hooksPath when configured; the filesystem-only provider must report that repository as unsupported instead of writing an unexecuted .git/hooks file and claiming success.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-hookspath-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  await writeFile(join(repo, '.git', 'config'), '[core]\n\thooksPath = .husky\n')
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.deepEqual(inspected.repositories.map((item: any) => [item.path, item.state]), [[repo, 'unsupported']])
    assert.match(inspected.repositories[0].reason, /core\.hooksPath/)
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
    await assert.rejects(call('hook-writer-git', {
      action: 'hook-writer.read',
      target: { tool: 'git', kind: 'post-commit', label: 'Git', version: '1.0.0', writable: true, binding: { repo } },
    }), /core\.hooksPath/)
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.repositories', repositories: [repo] }), { repositories: [repo] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git isolates Git config read failures as unknown repository state', { category: 'unit', reason: 'An unreadable Git config does not prove core.hooksPath is configured or that the repository vanished. It must not fail inspection for other repositories or authorise ledger cleanup.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-config-error-')), repo = join(root, 'repository'), other = join(root, 'other-repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await mkdir(join(other, '.git', 'hooks'), { recursive: true })
  await mkdir(join(repo, '.git', 'config'), { recursive: true })
  const { host, telemetry, call } = await hostFixture(root, [repo, other])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.deepEqual(inspected.repositories.map((item: any) => [item.path, item.state]), [[repo, 'unknown'], [other, 'ok']])
    const targets = await call('hook-writer-git', { action: 'hook-writer.targets' })
    assert.ok(targets.targets.length > 0)
    assert.ok(targets.targets.every((item: any) => item.binding.repo === other))
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git does not guess unmatched non-gitdir conditional includes', { category: 'unit', reason: 'onbranch cannot be evaluated from the filesystem and the included file sets core.hooksPath. Assuming a non-match could advertise a hook file git never executes, so the provider must report unknown instead of ok.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-include-branch-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  await writeFile(join(root, 'included.gitconfig'), '[core]\n\thooksPath = .husky\n')
  await writeFile(join(repo, '.git', 'config'), `[includeIf "onbranch:release/*"]\n\tpath = ${join(root, 'included.gitconfig').replace(/\\/g, '/') }\n`)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.equal(inspected.repositories[0].state, 'unknown')
    assert.match(inspected.repositories[0].reason, /unevaluable|may set core\.hooksPath/)
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git detects core.hooksPath from included Git config', { category: 'unit', reason: 'Git include directives contribute to the effective core.hooksPath; the provider must resolve effective Git configuration before advertising the default hooks directory.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-include-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  await writeFile(join(root, 'included.gitconfig'), '[core]\n\thooksPath = .husky\n')
  await writeFile(join(repo, '.git', 'config'), `[include]\n\tpath = ${join(root, 'included.gitconfig').replace(/\\/g, '/') }\n`)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.equal(inspected.repositories[0].state, 'unsupported')
    assert.match(inspected.repositories[0].reason, /core\.hooksPath/)
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.targets' }), { targets: [] })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git detects conditional gitdir includes', { category: 'unit', reason: 'A conditional include keyed by the repository gitdir is part of the effective Git configuration and must not bypass the unsupported hook-path state.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-include-if-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  await writeFile(join(root, 'included.gitconfig'), '[core]\n\thooksPath = .husky\n')
  await writeFile(join(repo, '.git', 'config'), `[includeIf "gitdir:${join(repo, '.git').replace(/\\/g, '/')}" ]\n\tpath = ${join(root, 'included.gitconfig').replace(/\\/g, '/') }\n`)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.equal(inspected.repositories[0].state, 'unsupported')
    assert.match(inspected.repositories[0].reason, /core\.hooksPath/)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('core.hooksPath is reported as unsupported and never authorises a ledger-only discard', { category: 'unit', reason: 'A repository whose default hooks directory is bypassed still has a live managed block. Mapping that state to vanished and deleting only the ledger would leave an unowned hook; the manager must report unsupported and refuse the cleanup.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-hookspath-discard-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'guarded', delivery: { action: 'fixture-owner.hook-event' } })
    const file = join(repo, '.git', 'hooks', 'pre-commit')
    const before = await readFile(file, 'utf8')
    await writeFile(join(repo, '.git', 'config'), '[core]\n\thooksPath = .husky\n')
    const bindings = await call('fixture-owner', { action: 'hooks.bindings' })
    assert.equal(bindings.bindings.length, 1)
    assert.equal(bindings.bindings[0].state, 'unsupported')
    assert.match(bindings.bindings[0].reason, /core\.hooksPath/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: bindings.bindings[0].revision }), /not unusable/)
    assert.equal(await readFile(file, 'utf8'), before, 'the live managed block must remain until the native document is retired')
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-writer-git follows symlinked, large and non-UTF-8 global Git configuration', { category: 'unit', reason: 'Git itself follows a stowed ~/.gitconfig and has no 256 KiB limit. Reusing the native configuration reader made one dotfile or one long alias file disable hook management for every repository; the Git config reader must follow the link, allow a larger bound and decode non-UTF-8 bytes without treating the file as unreadable.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-config-shape-')), home = join(root, 'home'), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true }); await mkdir(home)
  const previousHome = process.env.HOME
  process.env.HOME = home
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    const inspect = async () => (await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })).repositories[0]
    const global = join(home, '.gitconfig')
    await writeFile(global, '[user]\n\temail = fixture@example.invalid\n' + ('# ' + 'x'.repeat(200) + '\n').repeat(1600))
    assert.equal((await inspect()).state, 'ok', 'a 300 KiB global config is readable')
    await writeFile(global, Buffer.concat([Buffer.from('[user]\n\tname = '), Buffer.from([0xff]), Buffer.from('\n')]))
    assert.equal((await inspect()).state, 'ok', 'a non-UTF-8 byte outside the hook keys does not disable hook management')
    if (process.platform !== 'win32') {
      const real = join(home, 'real.gitconfig')
      await writeFile(real, '[user]\n\temail = fixture@example.invalid\n')
      await rm(global); await symlink(real, global)
      assert.equal((await inspect()).state, 'ok', 'a symlinked ~/.gitconfig is followed like git does')
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('hook-writer-git resolves gitdir include globs and does not guess unevaluable conditions', { category: 'unit', reason: 'A ~/work/ gitdir include is a common dotfile setup and git appends ** for a trailing slash. A matched onbranch include may set core.hooksPath, so treating the condition as a non-match would advertise a hook file git never executes; the provider must report unknown instead.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-include-semantics-')), home = join(root, 'home')
  const included = join(home, 'work.gitconfig')
  const workRepo = join(home, 'work', 'repository'), branched = join(root, 'branched'), worktree = join(root, 'worktree-config')
  for (const repo of [workRepo, branched, worktree]) await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  await writeFile(included, '[core]\n\thooksPath = .husky\n')
  await writeFile(join(home, '.gitconfig'), '[includeIf "gitdir:~/work/"]\n\tpath = ~/work.gitconfig\n')
  await writeFile(join(branched, '.git', 'config'), `[includeIf "onbranch:release/*"]\n\tpath = ${join(home, 'work.gitconfig').replace(/\\/g, '/')}\n`)
  await writeFile(join(worktree, '.git', 'config.worktree'), '[core]\n\thooksPath = .husky\n')
  const previousHome = process.env.HOME
  process.env.HOME = home
  const { host, telemetry, call } = await hostFixture(root, [workRepo, branched, worktree])
  try {
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.deepEqual(inspected.repositories.map((item: any) => [item.path, item.state]), [[workRepo, 'unsupported'], [branched, 'unknown'], [worktree, 'ok']])
    assert.match(inspected.repositories[0].reason, /core\.hooksPath/)
    assert.match(inspected.repositories[1].reason, /unevaluable|may set core\.hooksPath/)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('hook-writer-git declares a repository with a malformed pointer without failing the whole batch', { category: 'unit', reason: 'Declaration validates the path and the .git marker; a corrupt pointer is a per-repository inspection state. Failing the declaration would leave every other repository unregistered until the corrupt one is removed.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-declare-isolation-')), valid = join(root, 'valid'), broken = join(root, 'broken')
  await mkdir(join(valid, '.git', 'hooks'), { recursive: true })
  await mkdir(broken); await writeFile(join(broken, '.git'), 'not a gitdir pointer\n')
  const { host, telemetry, call } = await hostFixture(root, [])
  try {
    assert.deepEqual(await call('hook-writer-git', { action: 'hook-writer.repositories', repositories: [valid, broken] }), { repositories: [valid, broken] })
    const targets = await call('hook-writer-git', { action: 'hook-writer.targets' })
    assert.ok(targets.targets.length > 0)
    assert.ok(targets.targets.every((item: any) => item.binding.repo === valid), 'only the usable repository is advertised')
    const inspected = await call('hook-writer-git', { action: 'hook-writer.repositories.inspect' })
    assert.deepEqual(inspected.repositories.map((item: any) => [item.path, item.state]), [[valid, 'ok'], [broken, 'not-repository']])
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('shell handlers keep running when the inherited PATH is empty', { category: 'unit', reason: 'The interpreter is resolved from the OS directory (cmd.exe/powershell.exe/taskkill.exe on Windows, /bin/sh on POSIX), so a stale managed-service PATH must not turn a missing interpreter into a handler failure.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-shell-')), repo = join(root, 'repository'), out = join(root, 'handler-output')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  const shellFile = join(root, process.platform === 'win32' ? 'probe.cmd' : 'probe.sh')
  await writeFile(shellFile, process.platform === 'win32'
    ? `@echo off\r\n> "${out}" echo ok\r\n`
    : `#!/bin/sh\nprintf ok > '${out.replaceAll("'", "'\\''")}'\n`)
  const { host, telemetry, call } = await hostFixture(root, [repo])
  const previousPath = process.env.PATH
  try {
    await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'shell', handler: { path: shellFile, interpreter: 'shell' } })
    process.env.PATH = ''
    const outcome = await call('hook-management', { action: 'hooks.deliver', registrationId: 'teams.fixture-owner.shell', event: 'pre-commit' })
    assert.equal(outcome.status, 'delivered')
    assert.equal(outcome.exitCode, 0)
    assert.equal((await readFile(out, 'utf8')).trim(), 'ok')
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('a repository that vanished or left the declaration is reported at binding level and only its owner may discard the ledger entries', { category: 'unit', reason: 'A dead binding leaves its native document unreachable, so the manager judges the binding from the provider declaration, reports a binding state with a machine-readable reason, and lets only the owning business drop its own entries under a ledger compare-and-swap while the native document is never touched.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-hook-dead-binding-')), repo = join(root, 'repository')
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
  const { host, telemetry, call } = await hostFixture(root, [repo])
  try {
    await call('fixture-owner', { action: 'hooks.register', target: gitTarget(repo, 'pre-commit'), registrationId: 'one', featureId: 'safety-check', delivery: { action: 'fixture-owner.hook-event' } })
    await call('fixture-other', { action: 'hooks.register', target: gitTarget(repo, 'post-commit'), registrationId: 'two', delivery: { action: 'fixture-other.hook-event' } })
    const healthy = await call('fixture-owner', { action: 'hooks.bindings' })
    assert.equal(healthy.bindings.length, 1)
    assert.deepEqual([healthy.bindings[0].tool, healthy.bindings[0].repo, healthy.bindings[0].kind, healthy.bindings[0].state, healthy.bindings[0].reason],
      ['git', repo, 'pre-commit', 'healthy', undefined])
    const revision = healthy.bindings[0].revision
    assert.match(revision, /^[a-f0-9]{64}$/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: revision }), /not unusable/)
    await rm(repo, { recursive: true, force: true })
    const health = await call('fixture-owner', { action: 'hooks.check', featureId: 'safety-check' })
    assert.equal(health.healthy, false)
    assert.equal(health.registrations.length, 1)
    assert.equal(health.registrations[0].state, 'conflict')
    assert.equal(health.registrations[0].reasonCode, 'repository-vanished')
    assert.match(health.registrations[0].conflict, /does not exist/)
    const vanished = await call('fixture-owner', { action: 'hooks.bindings' })
    assert.equal(vanished.bindings.length, 1)
    assert.equal(vanished.bindings[0].state, 'vanished')
    assert.equal(vanished.bindings[0].revision, revision)
    assert.match(vanished.bindings[0].reason, /does not exist/)
    assert.equal((await call('hook-management', { action: 'hooks.bindings' })).bindings.length, 2)
    await assert.rejects(call('hook-management', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: revision }), /owning business/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: 'a'.repeat(64) }), /revision conflict/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: revision, registrationIds: ['two'] }), /not owned/)
    await assert.rejects(call('fixture-owner', { action: 'hooks.discard', tool: 'chrys', repo, kind: 'hooks', expectedRevision: revision }), /git repository/)
    const discarded = await call('fixture-owner', { action: 'hooks.discard', tool: 'git', repo, kind: 'pre-commit', expectedRevision: revision, registrationIds: ['one'] })
    assert.deepEqual(discarded.discarded.map((item: any) => item.nativeId), ['teams.fixture-owner.one'])
    const { readdir } = await import('node:fs/promises')
    const ledgerDir = join(root, 'state', 'plugins', 'hook-management', 'data', 'hook-ownership')
    const owners = await Promise.all((await readdir(ledgerDir)).sort().map(async name => JSON.parse(await readFile(join(ledgerDir, name), 'utf8')).entries.map((entry: any) => entry.owner).join(',')))
    assert.deepEqual(owners.sort(), ['fixture-other'])
    assert.deepEqual((await call('fixture-owner', { action: 'hooks.query' })).registrations, [])
    assert.equal((await call('fixture-other', { action: 'hooks.check' })).registrations.length, 1)
    await call('fixture-other', { ...declaration, repositories: [] })
    const undeclared = await call('fixture-other', { action: 'hooks.bindings' })
    assert.equal(undeclared.bindings[0].state, 'undeclared')
    assert.match(undeclared.bindings[0].reason, /no longer declared/)
    const cleared = await call('fixture-other', { action: 'hooks.discard', tool: 'git', repo, kind: 'post-commit', expectedRevision: undeclared.bindings[0].revision })
    assert.deepEqual(cleared.discarded.map((item: any) => item.nativeId), ['teams.fixture-other.two'])
    assert.deepEqual((await call('fixture-other', { action: 'hooks.bindings' })).bindings, [])
    assert.deepEqual((await call('fixture-other', { action: 'hooks.check' })).registrations, [])
    assert.deepEqual(await call('fixture-other', { action: 'hooks.discard', tool: 'git', repo, kind: 'post-commit', expectedRevision: cleared.revision }), { discarded: [], retired: [], revision: cleared.revision })
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
