// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { canonicalSharedSkillRoot, sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installManagedSkill, removeManagedSkillInstall, unapplyManagedSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { patchCodexSkillEnabled } from '../../../domain/agent-adapter-codex/src/client/configuration-validation.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: Codex unapply fixture\n---\n# Skill\n'
;(globalThis as any).BUNDLE_VERSION = 'test'

async function withIsolatedHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const prevHome = process.env.HOME, prevUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  try { return await run() } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
  }
}

async function library(root: string, resourceId?: string) {
  const data = join(root, 'agent-resources', 'data')
  const source = join(data, 'packages', 'skill', 'shared-skill')
  await mkdir(join(source, 'references'), { recursive: true })
  await writeFile(join(source, 'SKILL.md'), content)
  await writeFile(join(source, 'references', 'help.txt'), 'reference')
  if (resourceId) await writeFile(source + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId, files: [
    { path: 'SKILL.md', sha256: hash(content) },
    { path: 'references/help.txt', sha256: hash('reference') },
  ] }))
  return { data, source }
}

caseTest('unapplyManagedSkill removes only the managed skill directory it installed', { category: 'unit', reason: 'Canceling a shared Skill application reverts the managed install itself: the ownership marker authorizes the delete, an uninstalled skill fails explicitly and an unmanaged user-owned same-name directory is never touched.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-skill-unapply-lib-'))
  try {
    const store = configurationResourceStore(join(root, 'agent-resources', 'data'))
    await library(root)
    const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: join(root, 'agent-resources', 'data', 'packages', 'skill', 'shared-skill'), content } }, null)
    const resourceId = saved.resources[0].id
    const { data, source } = await library(root, resourceId), sharedRoot = join(root, 'agents-root')
    await assert.rejects(unapplyManagedSkill(data, source, sharedRoot, 'shared-skill', resourceId), /尚未安装/)
    const skill = await installManagedSkill(data, source, sharedRoot, 'shared-skill', resourceId)
    assert.equal(await readFile(join(skill.target, 'SKILL.md'), 'utf8'), content)
    const unapplied = await unapplyManagedSkill(data, source, sharedRoot, 'shared-skill', resourceId)
    assert.equal(unapplied.removed, true)
    await assert.rejects(readFile(join(skill.target, 'SKILL.md')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', 'the installed skill directory is gone with its marker')
    await assert.rejects(unapplyManagedSkill(data, source, sharedRoot, 'shared-skill', resourceId), /尚未安装/)
    const foreign = join(sharedRoot, 'skills', 'foreign')
    await mkdir(foreign, { recursive: true })
    await writeFile(join(foreign, 'SKILL.md'), content)
    await assert.rejects(unapplyManagedSkill(data, source, sharedRoot, 'foreign', resourceId), /不受管|归属/)
    assert.equal(await readFile(join(foreign, 'SKILL.md'), 'utf8'), content, 'foreign skill survives')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('removeManagedSkillInstall re-verifies ownership and digest before deleting', { category: 'unit', reason: 'The shared remove primitive refuses modified directories until confirmed, treats an already-removed directory as the goal state, and never deletes a same-name directory owned by another resource.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-managed-skill-remove-lib-'))
  try {
    const store = configurationResourceStore(join(root, 'agent-resources', 'data'))
    await library(root)
    const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: join(root, 'agent-resources', 'data', 'packages', 'skill', 'shared-skill'), content } }, null)
    const id = saved.resources[0].id
    const { data, source } = await library(root, id), sharedRoot = join(root, 'agents-root')
    const skill = await installManagedSkill(data, source, sharedRoot, 'shared-skill', id)
    await writeFile(join(skill.target, 'references', 'help.txt'), 'locally edited')
    const modified = await removeManagedSkillInstall(data, source, sharedRoot, 'shared-skill', id)
    assert.equal('modified' in modified && modified.modified, true, 'a modified install is reported, not silently deleted')
    assert.equal(modified.removed, false)
    assert.equal(await readFile(join(skill.target, 'references', 'help.txt'), 'utf8'), 'locally edited', 'local edits survive the refused delete')
    const confirmed = await removeManagedSkillInstall(data, source, sharedRoot, 'shared-skill', id, true)
    assert.equal(confirmed.removed, true, 'the confirmed delete removes the modified directory')
    const again = await removeManagedSkillInstall(data, source, sharedRoot, 'shared-skill', id)
    assert.equal(again.removed, false, 'a directory removed meanwhile is the goal state, not an error')
    const reinstalled = await installManagedSkill(data, source, sharedRoot, 'shared-skill', id)
    const otherId = randomUUID()
    await writeFile(source + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId: otherId, files: [
      { path: 'SKILL.md', sha256: hash(content) },
      { path: 'references/help.txt', sha256: hash('reference') },
    ] }))
    await assert.rejects(removeManagedSkillInstall(data, source, sharedRoot, 'shared-skill', otherId), /并非此资源所有/)
    assert.equal(await readFile(join(reinstalled.target, 'SKILL.md'), 'utf8'), content, 'a same-name directory owned by another resource is never deleted')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('patchCodexSkillEnabled toggles an explicit native skills.config rule cleanly', { category: 'unit', reason: 'Native Codex skills.config editing in Agent configuration keeps deterministic enable/disable TOML patching.' }, async () => {
  const applied = patchCodexSkillEnabled('', join('native', 'skills', 'shared-skill', 'SKILL.md'), 'shared-skill', true)
  const reverted = patchCodexSkillEnabled(applied, join('native', 'skills', 'shared-skill', 'SKILL.md'), 'shared-skill', false)
  assert.match(reverted, /enabled = false/)
})

caseTest('resource.apply and resource.unapply use ~/.agents/skills without touching ~/.codex/skills or config.toml', { category: 'unit', reason: 'Managed Skills unify under ~/.agents/skills/<name>/ (user-shared-skills) so Codex, iCode, Pi and OpenCode share one installation; Codex config.toml and ~/.codex/skills are never mutated, and historical adapter-scoped Codex skill bindings unbind with preserved:true.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-skill-shared-'))
  const fakeHome = join(root, 'home')
  try {
    await mkdir(fakeHome, { recursive: true })
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data)
    await library(root)
    const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: join(data, 'packages', 'skill', 'shared-skill'), content } }, null)
    const resource = saved.resources[0]
    await library(root, resource.id)
    const codexNative = join(root, 'codex-native')
    await mkdir(codexNative, { recursive: true })
    const codexConfig = join(codexNative, 'config.toml')
    await writeFile(codexConfig, 'model = "o3"\n')
    const entry = join(root, 'codex-cli')
    const commands: Array<Record<string, unknown>> = []
    const callPlugin = async (pluginId: string, input: any): Promise<unknown> => {
      const command = input.command ?? input
      if (command.action === 'adapter.describe') {
        if (pluginId === 'agent-adapter-codex') return { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: ['adapter.probe', 'config.native.read', 'config.native.save', 'configuration.invalidate'], recordActions: { inspect: 'codex.instance.inspect', discover: 'codex.instance.discover' } }
        if (pluginId === 'agent-adapter-icode') return { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['adapter.probe', 'configuration.invalidate'] }
        if (pluginId === 'agent-adapter-opencode') return { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-pi') return { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-dsh') return { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-claude-code') return { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-agy') return { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: ['adapter.probe'] }
        throw new Error('unexpected adapter ' + pluginId)
      }
      if (pluginId === 'agent-adapter-codex' && command.action === 'codex.instance.inspect') {
        return { inspection: { kind: 'cli', entry, target: entry, version: '0.160.1', configRoot: codexNative, checkedAt: new Date().toISOString(), status: 'ready' } }
      }
      commands.push({ pluginId, command })
      if (command.action === 'configuration.invalidate') return { invalidated: true }
      throw new Error('unexpected adapter command ' + pluginId + '/' + String(command.action))
    }

    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context()
    ctx.provide('observe', { run: async (_name: string, _meta: unknown, fn: (op: { result(attr?: unknown): void }) => Promise<unknown>) => fn({ result() {} }) } as any)
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: join(root, 'agent-management', 'data'), extensions: testAgentExtensions() })
    const service = ctx.get('agent-management') as { call(input: unknown, callPlugin: (id: string, input: unknown) => Promise<unknown>): Promise<any> }
    const adopted: any = await service.call({ action: 'adapter.call', adapterId: 'codex', command: { action: 'instance.adopt', kind: 'cli', entry, expectedTarget: entry, expectedVersion: '0.160.1' } }, callPlugin)
    const id = adopted.installation.id

    await withIsolatedHome(fakeHome, async () => {
      const targets: any = await service.call({ action: 'apply.targets', resourceId: resource.id }, callPlugin)
      assert.equal(targets.targets.length, 1)
      assert.equal(targets.targets[0].target, USER_SHARED_SKILLS_TARGET)
      assert.deepEqual(targets.targets[0].owner, USER_SHARED_SKILLS_OWNER)

      const catalog = await store.read()
      const applied: any = await service.call({
        action: 'resource.apply',
        resourceId: resource.id,
        owner: USER_SHARED_SKILLS_OWNER,
        category: 'skill',
        credentials: {},
        parameters: {},
        expectedRevision: catalog.revision!,
      }, callPlugin)
      assert.equal(applied.nativeId, sharedSkillAddress(await canonicalSharedSkillRoot(join(fakeHome, '.agents')), 'shared-skill'))
      const sharedTarget = join(fakeHome, '.agents', 'skills', 'shared-skill')
      assert.equal(await readFile(join(sharedTarget, 'SKILL.md'), 'utf8'), content)
      assert.equal(await readFile(join(sharedTarget, 'references', 'help.txt'), 'utf8'), 'reference')
      assert.equal(await readFile(codexConfig, 'utf8'), 'model = "o3"\n', 'Codex config.toml is untouched')
      await assert.rejects(readFile(join(codexNative, 'skills', 'shared-skill', 'SKILL.md'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', '~/.codex/skills is not written')
      assert.deepEqual(commands, ['agent-adapter-codex', 'agent-adapter-icode'].map(pluginId => ({ pluginId, command: { action: 'configuration.invalidate' } })))

      const unbound: any = await service.call({
        action: 'resource.unapply',
        resourceId: resource.id,
        target: USER_SHARED_SKILLS_TARGET,
        nativeId: applied.nativeId,
        expectedRevision: (await store.read()).revision!,
        owner: USER_SHARED_SKILLS_OWNER,
      }, callPlugin)
      assert.equal(unbound.applications.length, 0)
      await assert.rejects(readFile(join(sharedTarget, 'SKILL.md'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')

      const legacyBindingKey = JSON.stringify(['codex', id])
      const rebound = await store.bind({ resourceId: resource.id, target: legacyBindingKey, category: 'skill', nativeId: 'skill_legacy', appliedRevision: resource.revision, created: true }, (await store.read()).revision!)
      const legacyUnbound: any = await service.call({
        action: 'resource.unapply',
        resourceId: resource.id,
        target: legacyBindingKey,
        nativeId: 'skill_legacy',
        expectedRevision: rebound.revision!,
        owner: { adapterId: 'codex', instanceId: id, environment: 'local' },
      }, callPlugin)
      assert.equal(legacyUnbound.status, 'completed')
      assert.deepEqual(legacyUnbound.effects, [{ kind: 'entry', state: 'untouched' }])
      assert.equal((await store.read()).applications.length, 0)
      assert.deepEqual(commands, ['agent-adapter-codex', 'agent-adapter-icode', 'agent-adapter-codex', 'agent-adapter-icode'].map(pluginId => ({ pluginId, command: { action: 'configuration.invalidate' } })), 'install and removal only invalidate discovery; legacy unbind never dispatches retired native writes')
    })

    await ctx.fiber.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.unapply releases a legacy source skill row without touching the native directory', { category: 'unit', reason: 'Released v1 source declarations remain removable after upgrading; only the exact relation is removed and no native command or file deletion is allowed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-skill-unapply-discovered-'))
  try {
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data)
    const native = join(root, 'codex-native'), target = join(native, 'skills', 'shared-skill')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), content)
    const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: target, content } }, null)
    const resource = saved.resources[0]
    const entry = join(root, 'codex-cli')
    let id = ''
    const sourceKey = 'skill_' + hash(join(target, 'SKILL.md')).slice(0, 32)
    let nativeUnapplyDispatched = false
    const callPlugin = async (pluginId: string, input: any): Promise<unknown> => {
      const command = input.command ?? input
      if (command.action === 'adapter.describe') {
        if (pluginId === 'agent-adapter-codex') return { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: ['adapter.probe'], recordActions: { inspect: 'codex.instance.inspect', discover: 'codex.instance.discover' } }
        if (pluginId === 'agent-adapter-icode') return { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-opencode') return { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-pi') return { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-dsh') return { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-claude-code') return { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-agy') return { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: ['adapter.probe'] }
        throw new Error('unexpected adapter ' + pluginId)
      }
      if (pluginId !== 'agent-adapter-codex') throw new Error('unexpected plugin ' + pluginId)
      if (command.action === 'codex.instance.inspect') return { inspection: { kind: 'cli', entry, target: entry, version: '0.160.1', configRoot: native, checkedAt: new Date().toISOString(), status: 'ready' } }
      nativeUnapplyDispatched = true
      throw new Error('unexpected codex command ' + String(command.action))
    }
    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context()
    ctx.provide('observe', { run: async (_name: string, _meta: unknown, fn: (op: { result(attr?: unknown): void }) => Promise<unknown>) => fn({ result() {} }) } as any)
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: join(root, 'agent-management', 'data'), extensions: testAgentExtensions() })
    const service = ctx.get('agent-management') as { call(input: unknown, callPlugin: (id: string, input: unknown) => Promise<unknown>): Promise<any> }
    const adopted: any = await service.call({ action: 'adapter.call', adapterId: 'codex', command: { action: 'instance.adopt', kind: 'cli', entry, expectedTarget: entry, expectedVersion: '0.160.1' } }, callPlugin)
    id = adopted.installation.id
    const bindingKey = JSON.stringify(['codex', id])
    const bound = await store.bind({ resourceId: resource.id, target: bindingKey, category: 'skill', nativeId: sourceKey, appliedRevision: resource.revision }, (await store.read()).revision!)
    const result = await service.call({ action: 'resource.unapply', resourceId: resource.id, target: bindingKey, nativeId: sourceKey, expectedRevision: bound.revision!, owner: { adapterId: 'codex', instanceId: id, environment: 'local' } }, callPlugin)
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.effects, [{ kind: 'entry', state: 'untouched' }])
    assert.equal(nativeUnapplyDispatched, false, 'no native command dispatched for a source skill')
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), content, 'the user directory survives untouched')
    const state = await store.read()
    assert.deepEqual(state.resources, bound.resources, 'source cards remain unchanged')
    assert.deepEqual(state.applications, [], 'the historical declaration has been removed')
    await ctx.fiber.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})
