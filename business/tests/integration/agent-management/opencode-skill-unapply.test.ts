// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { canonicalSharedSkillRoot, sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { openCodeConfigurationPort } from '../../../domain/agent-adapter-opencode/src/client/ui/configuration-port.js'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: OpenCode shared skill fixture\n---\n# Skill\n'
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

caseTest('OpenCode configuration port retires managed Skill path injection into opencode.jsonc', { category: 'unit', reason: 'Managed Skills now unify under ~/.agents/skills/<name>/ instead of rewriting opencode.jsonc skills array; OpenCode configuration port must refuse direct managed Skill draft/save while keeping Model/Agent/MCP native config intact.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-skill-retired-'))
  try {
    const configRoot = join(root, 'opencode-config')
    await mkdir(configRoot, { recursive: true })
    const initialJsonc = '{\n  "model": "p/a",\n  "providers": {}\n}\n'
    await writeFile(join(configRoot, 'opencode.jsonc'), initialJsonc)
    const port = openCodeConfigurationPort(<T>(sub: Record<string, unknown>): Promise<T> => {
      if (sub.action === 'configuration.list') {
        return { configuration: { binding: 'b1', root: configRoot, version: '2.0.9', files: [], resources: { model: [], skill: [], mcp: [], plugin: [] }, model: 'p/a' } } as unknown as Promise<T>
      }
      throw new Error('unexpected opencode subcommand ' + String(sub.action))
    })
    const described = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'describe', category: 'skill' }) as { categories: string[] }
    assert.equal(described.categories.includes('skill'), true)
    await assert.rejects(
      port.applyDefinition!('skill', { category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: root, content } }),
      /统一应用至/,
    )
    assert.equal(await readFile(join(configRoot, 'opencode.jsonc'), 'utf8'), initialJsonc, 'opencode.jsonc stays untouched')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('managed Skill applies to shared ~/.agents/skills without modifying opencode.jsonc and legacy OpenCode binding unbinds safely', { category: 'unit', reason: 'Managed Skill application and cancellation operate on ~/.agents/skills/<name>/ (user-shared-skills) with zero writes to opencode.jsonc; historical adapter-scoped OpenCode skill bindings unbind with preserved:true without calling retired opencode.skill.unapply.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-skill-unapply-'))
  const fakeHome = join(root, 'home')
  try {
    await mkdir(fakeHome, { recursive: true })
    const configRoot = join(root, 'opencode-config')
    const dataDir = join(root, 'agent-management', 'data')
    const resourceDir = join(root, 'agent-resources', 'data')
    await mkdir(configRoot, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await mkdir(resourceDir, { recursive: true })
    const opencodeFile = join(configRoot, 'opencode.jsonc')
    const originalJsonc = '{\n  "model": "p/a",\n  "providers": {}\n}\n'
    await writeFile(opencodeFile, originalJsonc)

    const store = configurationResourceStore(resourceDir)
    const directory = join(resourceDir, 'packages', 'skill', 'shared-skill')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), content)
    const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory, content } }, null)
    const resource = saved.resources[0]
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), content)
    await writeFile(directory + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId: resource.id, files: [{ path: 'SKILL.md', sha256: hash(content) }] }))

    const adapterCommands: Array<Record<string, unknown>> = []
    const callPlugin = async (pluginId: string, input: any): Promise<unknown> => {
      const command = input.command ?? input
      if (command.action === 'adapter.describe') {
        if (pluginId === 'agent-adapter-opencode') return { id: 'opencode', toolType: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', nativeSessions: true, actions: ['adapter.probe', 'adapter.launch'] }
        if (pluginId === 'agent-adapter-icode') return { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['adapter.probe', 'configuration.invalidate'] }
        if (pluginId === 'agent-adapter-codex') return { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: ['adapter.probe', 'configuration.invalidate'] }
        if (pluginId === 'agent-adapter-pi') return { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-dsh') return { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-claude-code') return { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: ['adapter.probe'] }
        if (pluginId === 'agent-adapter-agy') return { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: ['adapter.probe'] }
        throw new Error('unexpected adapter ' + pluginId)
      }
      adapterCommands.push({ pluginId, command })
      if (command.action === 'configuration.invalidate') return { invalidated: true }
      throw new Error('unexpected adapter call for shared skill: ' + pluginId + '/' + String(command.action))
    }

    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    const ctx = new Context()
    ctx.provide('observe', { run: async (_name: string, _meta: unknown, fn: (op: { result(attr?: unknown): void }) => Promise<unknown>) => fn({ result() {} }) } as any)
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir, extensions: testAgentExtensions() })
    const service = ctx.get('agent-management') as { call(input: unknown, callPlugin: (id: string, input: unknown) => Promise<unknown>): Promise<any> }

    await withIsolatedHome(fakeHome, async () => {
      const targets: any = await service.call({ action: 'apply.targets', resourceId: resource.id }, callPlugin)
      assert.equal(targets.targets.length, 1, 'managed skill exposes the unified cross-agent shared target')
      assert.equal(targets.targets[0].target, USER_SHARED_SKILLS_TARGET)
      assert.deepEqual(targets.targets[0].owner, USER_SHARED_SKILLS_OWNER)
      assert.equal(targets.targets[0].disabledReason, undefined)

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
      const installedPath = join(fakeHome, '.agents', 'skills', 'shared-skill')
      assert.equal(await readFile(join(installedPath, 'SKILL.md'), 'utf8'), content)
      assert.equal(await readFile(opencodeFile, 'utf8'), originalJsonc, 'opencode.jsonc is untouched')
      assert.deepEqual(adapterCommands, ['agent-adapter-codex', 'agent-adapter-icode'].map(pluginId => ({ pluginId, command: { action: 'configuration.invalidate' } })), 'shared installation invalidates discovery caches without rewriting OpenCode configuration')

      const unbound: any = await service.call({
        action: 'resource.unapply',
        resourceId: resource.id,
        target: USER_SHARED_SKILLS_TARGET,
        nativeId: applied.nativeId,
        expectedRevision: (await store.read()).revision!,
        owner: USER_SHARED_SKILLS_OWNER,
      }, callPlugin)
      assert.equal(unbound.applications.length, 0)
      await assert.rejects(readFile(join(installedPath, 'SKILL.md'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      assert.equal(await readFile(join(directory, 'SKILL.md'), 'utf8'), content, 'library copy is preserved')

      const legacyTarget = JSON.stringify(['opencode', 'opencode'])
      const rebound = await store.bind({ resourceId: resource.id, target: legacyTarget, category: 'skill', nativeId: 'a'.repeat(32), appliedRevision: resource.revision }, (await store.read()).revision!)
      const legacyUnbound: any = await service.call({
        action: 'resource.unapply',
        resourceId: resource.id,
        target: legacyTarget,
        nativeId: 'a'.repeat(32),
        expectedRevision: rebound.revision!,
        owner: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' },
      }, callPlugin)
      assert.equal(legacyUnbound.status, 'completed')
      assert.deepEqual(legacyUnbound.effects, [{ kind: 'entry', state: 'untouched' }])
      assert.equal((await store.read()).applications.length, 0)
      assert.deepEqual(adapterCommands, ['agent-adapter-codex', 'agent-adapter-icode', 'agent-adapter-codex', 'agent-adapter-icode'].map(pluginId => ({ pluginId, command: { action: 'configuration.invalidate' } })), 'only install/removal cache invalidation is dispatched; legacy unbind performs no native write')
    })

    await ctx.fiber.dispose()
  } finally { await rm(root, { recursive: true, force: true }) }
})
