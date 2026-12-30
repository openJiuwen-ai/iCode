// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { canonicalSharedSkillRoot, sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: Shared iCode cancellation fixture\n---\n# Skill\n'
const legacyNativeId = 'Code/skill/shared-skill'

type Envelope = { component: string; input: Record<string, any> }

async function withIsolatedHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  try { return await run() } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
  }
}

async function fixture(root: string) {
  const dataDir = join(root, 'plugins', 'agent-management', 'data')
  const resourceDir = join(root, 'plugins', 'agent-resources', 'data')
  const entry = join(root, 'bin', 'icode'), target = join(root, 'bin', 'icode-real'), configRoot = join(root, 'config', 'icode')
  const stale = { id: randomUUID(), kind: 'external', entry, target, version: '0.1.0', configRoot: join(root, 'stale'), checkedAt: new Date().toISOString(), status: 'ready' }
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'agent-instances.json'), JSON.stringify([{ adapterId: 'chrys', installation: stale }]))
  const store = configurationResourceStore(resourceDir)
  const sourceDir = join(resourceDir, 'packages', 'publication', '1.0.0')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'SKILL.md'), content)
  const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: sourceDir, content } }, null)
  const resource = saved.resources[0]
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'SKILL.md'), content)
  await writeFile(sourceDir + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId: resource.id, files: [{ path: 'SKILL.md', sha256: hash(content) }] }))

  const envelopes: Envelope[] = []
  const descriptions: Record<string, string> = { 'agent-adapter-icode': 'chrys', 'agent-adapter-codex': 'codex', 'agent-adapter-opencode': 'opencode', 'agent-adapter-pi': 'pi', 'agent-adapter-dsh': 'dsh', 'agent-adapter-claude-code': 'claude-code', 'agent-adapter-agy': 'agy' }
  const call = async (component: string, raw: unknown): Promise<unknown> => {
    const input = raw as Record<string, any>
    if (input.action === 'adapter.describe') {
      const id = descriptions[component]
      return { id, name: id === 'chrys' ? 'iCode' : id, uiBundleId: component, actions: id === 'chrys' ? ['status', 'chrys.configuration.*', 'configuration.invalidate'] : id === 'codex' ? ['adapter.probe', 'configuration.invalidate'] : ['adapter.probe'] }
    }
    envelopes.push({ component, input })
    if (input.command?.action === 'configuration.invalidate') return { invalidated: true }
    throw new Error(`unexpected adapter request: ${component}/${String(input.command?.action)}`)
  }
  const artifact = await packAgentManagement('1.0.0', join(root, 'management.json'))
  const file = join(root, 'management.mjs')
  await writeFile(file, artifact.files['business.js'])
  const plugin = (await importFixtureModule(pathToFileURL(file).href)).default
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'chrys-skill-unapply', nodeId: 'local-test', enabled: false })
  telemetry.provide(ctx)
  await ctx.plugin(plugin, {
    dataDir,
    extensions: testAgentExtensions(),
    components: { getSnapshot: () => ({ contractVersion: 1 as const, revision: 0, ready: false, components: [] }), subscribe: () => () => {} },
    dependencies: { call },
  })
  const service = ctx.get('agent-management') as { call(input: unknown, call?: (id: string, input: unknown) => Promise<unknown>): Promise<any> }
  return {
    ctx, telemetry, store, resource, envelopes, entry, target, configRoot, resourceDir, service, call,
    dispose: async () => { await ctx.fiber.dispose(); await telemetry.shutdown() },
  }
}

caseTest('My Resources installs and cancels managed Skills under ~/.agents/skills and safely unbinds legacy iCode role bindings', {
  category: 'unit', timeout: 30_000,
  reason: 'Managed Skills now install directly to ~/.agents/skills/<name>/ (user-shared-skills) without touching Code.yaml or dispatching chrys.configuration.skill-unapply; local edits require explicit confirmation before removal, and historical adapter-scoped iCode Skill bindings unbind cleanly with preserved:true.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-skill-unapply-'))
  const fakeHome = join(root, 'home')
  await mkdir(fakeHome, { recursive: true })
  const shared = join(root, 'External'), alias = join(fakeHome, '.agents')
  await mkdir(shared)
  await symlink(shared, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const value = await fixture(root)
  try {
    await withIsolatedHome(fakeHome, async () => {
      const codeYaml = join(value.configRoot, 'agents', 'Code.yaml')
      await mkdir(join(value.configRoot, 'agents'), { recursive: true })
      const originalCodeYaml = 'name: Code\nid: builtin-code\nskills:\n  paths: []\n'
      await writeFile(codeYaml, originalCodeYaml)

      const initialCatalog = await value.store.read()
      const applied = await value.service.call({
        action: 'resource.apply',
        resourceId: value.resource.id,
        owner: USER_SHARED_SKILLS_OWNER,
        category: 'skill',
        credentials: {},
        parameters: {},
        expectedRevision: initialCatalog.revision!,
      }, value.call)
      assert.equal(applied.nativeId, sharedSkillAddress(await canonicalSharedSkillRoot(join(fakeHome, '.agents')), 'shared-skill'))
      assert.deepEqual(value.envelopes.map(({ component, input }) => [component, input.command.action]), [['agent-adapter-codex', 'configuration.invalidate'], ['agent-adapter-icode', 'configuration.invalidate']], 'shared installation only invalidates discovery caches; no native configuration write is dispatched')
      assert.equal(await readFile(codeYaml, 'utf8'), originalCodeYaml, 'Code.yaml is never rewritten')

      const installedDir = join(shared, 'skills', 'shared-skill')
      assert.equal(await readFile(join(installedDir, 'SKILL.md'), 'utf8'), content)

      await writeFile(join(installedDir, 'SKILL.md'), content + '\n# local edit\n')
      const blocked = await value.service.call({
        action: 'resource.unapply',
        resourceId: value.resource.id,
        target: USER_SHARED_SKILLS_TARGET,
        nativeId: applied.nativeId,
        expectedRevision: (await value.store.read()).revision!,
        owner: USER_SHARED_SKILLS_OWNER,
      }, value.call)
      assert.equal(blocked.status, 'confirmation-required', 'modified shared skill requires explicit confirmation')
      assert.equal(blocked.reason, 'local-modifications')
      assert.equal((await value.store.read()).applications.length, 1)

      const other = join(root, 'other'), otherFile = join(other, 'skills', 'shared-skill', 'SKILL.md')
      await mkdir(join(other, 'skills', 'shared-skill'), { recursive: true })
      await writeFile(otherFile, 'unrelated')
      await unlink(alias)
      await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
      const removed = await value.service.call({
        action: 'resource.unapply',
        resourceId: value.resource.id,
        target: USER_SHARED_SKILLS_TARGET,
        nativeId: applied.nativeId,
        expectedRevision: (await value.store.read()).revision!,
        owner: USER_SHARED_SKILLS_OWNER,
        confirmModified: true,
      }, value.call)
      assert.equal(removed.applications.length, 0)
      assert.equal(await readFile(otherFile, 'utf8'), 'unrelated')
      await assert.rejects(readFile(join(installedDir, 'SKILL.md'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')

      const legacyBindingKey = JSON.stringify(['chrys', value.entry])
      const rebound = await value.store.bind({ resourceId: value.resource.id, target: legacyBindingKey, category: 'skill', nativeId: legacyNativeId, appliedRevision: value.resource.revision }, (await value.store.read()).revision!)
      const legacyUnbound = await value.service.call({
        action: 'resource.unapply',
        resourceId: value.resource.id,
        target: legacyBindingKey,
        nativeId: legacyNativeId,
        expectedRevision: rebound.revision!,
        owner: { adapterId: 'chrys', instanceId: value.entry, environment: 'local' },
      }, value.call)
      assert.equal(legacyUnbound.status, 'completed')
      assert.deepEqual(legacyUnbound.effects, [{ kind: 'entry', state: 'untouched' }])
      assert.equal((await value.store.read()).applications.length, 0)
      assert.deepEqual(value.envelopes.map(({ component, input }) => [component, input.command.action]), ['agent-adapter-codex', 'agent-adapter-icode', 'agent-adapter-codex', 'agent-adapter-icode'].map(component => [component, 'configuration.invalidate']), 'only install/removal cache invalidation is dispatched; legacy unbind performs no native write')
    })
  } finally { await value.dispose(); await rm(root, { recursive: true, force: true }) }
})
