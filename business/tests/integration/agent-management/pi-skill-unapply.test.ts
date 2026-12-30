// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: Pi shared skill fixture\n---\n# Skill\n'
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

async function fixture(root: string) {
  const piRoot = join(root, 'pi-agent')
  const dataDir = join(root, 'agent-management', 'data')
  const resourceDir = join(root, 'agent-resources', 'data')
  const cli = join(root, 'pi-cli.cjs')
  await writeFile(cli, `const args = process.argv.slice(2).join(' ')
if (args.includes('--offline')) { console.log('provider  model  context  max-out  thinking  images'); process.exit(0) }
console.log(process.env.TEAMS_PI_TEST_VERSION ?? '0.85.1')
`)
  await mkdir(piRoot, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(resourceDir, { recursive: true })
  const store = configurationResourceStore(resourceDir)
  const directory = join(resourceDir, 'packages', 'skill', 'shared-skill')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), content)
  const saved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory, content } }, null)
  const resource = saved.resources[0]
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), content)
  await writeFile(directory + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId: resource.id, files: [{ path: 'SKILL.md', sha256: hash(content) }] }))

  const commands: Array<Record<string, unknown>> = []
  const previous = { dir: process.env.PI_CODING_AGENT_DIR, command: process.env.ICODE_PI_COMMAND, script: process.env.ICODE_PI_SCRIPT }
  process.env.PI_CODING_AGENT_DIR = piRoot
  delete process.env.ICODE_PI_COMMAND
  process.env.ICODE_PI_SCRIPT = cli
  const { packAgentAdapterPi } = await import('../../../domain/agent-adapter-pi/pack.js')
  const artifact = await packAgentAdapterPi('1.0.0', join(root, 'pi-bundle.json'))
  const moduleFile = join(root, 'pi-adapter.mjs')
  await writeFile(moduleFile, artifact.files['business.js'])
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const piAdapter = (await importFixtureModule(pathToFileURL(moduleFile).href)).default
  const ctx = new Context()
  ctx.provide('observe', { event() {}, run: async (_name: string, _meta: unknown, fn: (op: { result(attr?: unknown): void }) => Promise<unknown>) => fn({ result() {} }) } as any)
  await ctx.plugin(piAdapter)
  const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
  await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir, extensions: testAgentExtensions() })
  const service = ctx.get('agent-management') as { call(input: unknown, callPlugin: (id: string, input: unknown) => Promise<unknown>): Promise<any> }
  const callPlugin = async (pluginId: string, input: any): Promise<unknown> => {
    const command = input.command ?? input
    if (command.action === 'adapter.describe') {
      if (pluginId === 'agent-adapter-pi') return { id: 'pi', toolType: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', nativeSessions: true, configurationCapabilities: { minVersion: '0.85.1', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'adapter.launch', 'pi.config', 'config.native.*', 'configuration.application'] }
      if (pluginId === 'agent-adapter-icode') return { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['adapter.probe'] }
      if (pluginId === 'agent-adapter-codex') return { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: ['adapter.probe'] }
      if (pluginId === 'agent-adapter-opencode') return { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', actions: ['adapter.probe'] }
      if (pluginId === 'agent-adapter-dsh') return { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: ['adapter.probe'] }
      if (pluginId === 'agent-adapter-claude-code') return { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: ['adapter.probe'] }
      if (pluginId === 'agent-adapter-agy') return { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: ['adapter.probe'] }
      throw new Error('unexpected adapter ' + pluginId)
    }
    if (pluginId !== 'agent-adapter-pi') throw new Error('unexpected plugin ' + pluginId)
    commands.push(command)
    const piService = ctx.get('agent-adapter-pi') as { call(input: unknown): Promise<unknown> }
    return await piService.call({ command, ...(input.installation !== undefined ? { installation: input.installation } : {}) })
  }
  return {
    ctx, store, resource, directory, commands, piRoot, cli, previous, service, callPlugin, dataDir, resourceDir,
    restore: () => { if (previous.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.dir; if (previous.command === undefined) delete process.env.ICODE_PI_COMMAND; else process.env.ICODE_PI_COMMAND = previous.command; if (previous.script === undefined) delete process.env.ICODE_PI_SCRIPT; else process.env.ICODE_PI_SCRIPT = previous.script },
    settings: async () => JSON.parse(await readFile(join(piRoot, 'settings.json'), 'utf8')) as { skills?: string[] },
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

caseTest('managed Skill applies and cancels under ~/.agents/skills without modifying Pi settings.json', { category: 'unit', timeout: 30_000, reason: 'Managed Skills unify under ~/.agents/skills/<name>/ (user-shared-skills) instead of injecting paths into Pi settings.json; sibling Skills install and cancel independently, and legacy Pi bindings unbind safely with preserved:true.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-skill-shared-'))
  const fakeHome = join(root, 'home')
  await mkdir(fakeHome, { recursive: true })
  const env = await fixture(root)
  try {
    await withIsolatedHome(fakeHome, async () => {
      const secondContent = '---\nname: second-skill\ndescription: Pi sibling fixture\n---\n# Second\n'
      const secondDir = join(env.resourceDir, 'packages', 'skill', 'second-skill')
      await mkdir(secondDir, { recursive: true })
      await writeFile(join(secondDir, 'SKILL.md'), secondContent)
      const secondSaved = await env.store.save({ category: 'skill', name: 'second-skill', toolType: null, payload: { kind: 'skill', directory: secondDir, content: secondContent } }, (await env.store.read()).revision!)
      const second = secondSaved.resources.find(r => r.name === 'second-skill')!
      await mkdir(secondDir, { recursive: true })
      await writeFile(join(secondDir, 'SKILL.md'), secondContent)
      await writeFile(secondDir + '.manifest.json', JSON.stringify({ schemaVersion: 1, resourceId: second.id, files: [{ path: 'SKILL.md', sha256: hash(secondContent) }] }))

      const applied: any = await env.service.call({ action: 'resource.apply', resourceId: env.resource.id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await env.store.read()).revision! }, env.callPlugin)
      await env.service.call({ action: 'resource.apply', resourceId: second.id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await env.store.read()).revision! }, env.callPlugin)

      const firstPath = join(fakeHome, '.agents', 'skills', 'shared-skill')
      const secondPath = join(fakeHome, '.agents', 'skills', 'second-skill')
      assert.equal(await readFile(join(firstPath, 'SKILL.md'), 'utf8'), content)
      assert.equal(await readFile(join(secondPath, 'SKILL.md'), 'utf8'), secondContent)
      await assert.rejects(env.settings(), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', 'Pi settings.json is never written for managed Skills')
      assert.equal(env.commands.length, 0, 'no Pi adapter command is needed for managed Skills')

      await env.service.call({ action: 'resource.unapply', resourceId: env.resource.id, target: USER_SHARED_SKILLS_TARGET, nativeId: applied.nativeId, expectedRevision: (await env.store.read()).revision!, owner: USER_SHARED_SKILLS_OWNER }, env.callPlugin)
      await assert.rejects(readFile(join(firstPath, 'SKILL.md'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      assert.equal(await readFile(join(secondPath, 'SKILL.md'), 'utf8'), secondContent, 'sibling Skill stays intact')
      assert.equal(await readFile(join(env.directory, 'SKILL.md'), 'utf8'), content, 'library copy stays untouched')

      const legacyTarget = JSON.stringify(['pi', 'pi'])
      const rebound = await env.store.bind({ resourceId: env.resource.id, target: legacyTarget, category: 'skill', nativeId: 'settings', appliedRevision: env.resource.revision }, (await env.store.read()).revision!)
      const legacyUnbound: any = await env.service.call({ action: 'resource.unapply', resourceId: env.resource.id, target: legacyTarget, nativeId: 'settings', expectedRevision: rebound.revision!, owner: { adapterId: 'pi', instanceId: 'pi', environment: 'local' } }, env.callPlugin)
      assert.equal(legacyUnbound.status, 'completed')
      assert.deepEqual(legacyUnbound.effects, [{ kind: 'entry', state: 'untouched' }])
      assert.equal(env.commands.length, 0, 'retired pi.skill.unapply is never dispatched')
    })
  } finally { await env.dispose(); env.restore(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Pi adapter rejects retired pi.skill.unapply and gates unverified CLI versions for native Model config', { category: 'unit', timeout: 30_000, reason: 'Retiring pi.skill.unapply removes the old settings.skills mutation channel while keeping the Pi version gate active for native configuration.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-pi-skill-gate-'))
  const fakeHome = join(root, 'home')
  await mkdir(fakeHome, { recursive: true })
  const env = await fixture(root)
  try {
    await withIsolatedHome(fakeHome, async () => {
      const piService = env.ctx.get('agent-adapter-pi') as { call(input: unknown): Promise<unknown> }
      await assert.rejects(piService.call({ command: { action: 'pi.skill.unapply', source: env.directory } }), /invalid agent management command/)

      const modelSaved = await env.store.save({ category: 'model', name: 'pi-model', toolType: 'pi', payload: { kind: 'native', format: 'json', content: '{"defaultModel":"pi-model"}' } }, (await env.store.read()).revision!)
      const modelId = modelSaved.resources.at(-1)!.id
      process.env.TEAMS_PI_TEST_VERSION = '0.84.0'
      const targets: any = await env.service.call({ action: 'apply.targets', resourceId: modelId }, env.callPlugin)
      const pi = targets.targets.find((t: any) => t.owner.adapterId === 'pi')
      assert.ok(pi, 'pi target listed for native model')
      assert.equal(pi.disabledReason, 'Pi 此版本不支持配置应用', 'unverified Pi version remains gated')
      await assert.rejects(env.settings(), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', 'settings were never written')
    })
  } finally { await env.dispose(); env.restore(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Pi saved operations reconcile one lost reply under the probed configuration root and reject a changed root', {category:'unit',reason:'The packed Pi adapter and real management journal exercise the cross-component identity contract, postcommit response loss and read-only reconciliation without replaying a write.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-pi-reconcile-')),fakeHome=join(root,'home')
  await mkdir(fakeHome,{recursive:true})
  const env=await fixture(root),operationId='e'.repeat(32)
  try{
    await withIsolatedHome(fakeHome, async () => {
      delete process.env.TEAMS_PI_TEST_VERSION
      await writeFile(join(env.piRoot,'settings.json'),'{}')
      const pi=env.ctx.get('agent-adapter-pi') as {call(input:unknown):Promise<any>}
      const probe=await pi.call({action:'adapter.probe'})
      assert.equal(probe.configRoot,env.piRoot);assert.equal(probe.entry,env.cli)
      const installation={id:'pi',entry:probe.entry,target:probe.target,configRoot:probe.configRoot,version:probe.provider.version}
      assert.ok((await pi.call({command:{action:'native.capabilities'},installation})).capabilities)
      await assert.rejects(pi.call({command:{action:'native.capabilities'},installation:{...installation,configRoot:join(root,'wrong')}}),/binding changed/)
      await env.service.call({action:'adapter.call',adapterId:'pi',command:{action:'attachment.add',id:'pi'}},env.callPlugin)
      const document=(await pi.call({action:'config.native.read',key:'settings'})).document
      let writes=0
      const lost=async(id:string,input:any)=>{const result=await env.callPlugin(id,input);if((input.command??input).action==='config.native.save'){writes++;throw Error('reply lost after commit')}return result}
      const request={action:'adapter.call',adapterId:'pi',operationId,configurationCategory:'model',command:{action:'config.native.save',key:'settings',content:'{"defaultModel":"saved-model"}',expectedRevision:document.revision}}
      await assert.rejects(env.service.call(request,lost),/reply lost/)
      const recovered=await env.service.call({action:'configuration.operation',adapterId:'pi',operationId,reconcile:true},env.callPlugin)
      assert.equal(recovered.operation.phase,'saved');assert.equal(recovered.result.document.content,'{"defaultModel":"saved-model"}')
      await env.service.call(request,env.callPlugin)
      assert.equal(writes,1);assert.equal(env.commands.filter(c=>c.action==='config.native.save').length,1)
      const other=join(root,'other-config');await mkdir(other);process.env.PI_CODING_AGENT_DIR=other
      await assert.rejects(env.service.call({action:'configuration.operation',adapterId:'pi',operationId,reconcile:true},env.callPlugin),/绑定已变化/)
    })
  }finally{await env.dispose();env.restore();await rm(root,{recursive:true,force:true})}
})
