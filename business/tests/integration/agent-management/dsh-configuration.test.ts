// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { dshCategorySources, saveDshPatchDocument } from '../../../domain/agent-adapter-dsh/src/client/categories.js'
import {
  extractDshPatchRows,
  MCP_SERVER_ROW_PLUGIN,
  PI_AI_PROVIDER_ROW_PLUGIN,
  upsertDshInsertRow,
  matchInsertRowByPluginConfig,
  validateDshPatchContent,
} from '../../../domain/agent-adapter-dsh/src/client/configuration-contract.js'
import { resolveDshLaunch } from '../../../domain/agent-adapter-dsh/src/client/launch.js'
import { dumpDshConfigIsolated, mergeDshEnvironment, type DshRuntimeInspection } from '../../../domain/agent-adapter-dsh/src/client/runtime.js'
import { dshConfigurationPort } from '../../../domain/agent-adapter-dsh/src/client/ui/configuration-port.js'
import { configurationTransport } from '../../../foundation/agent-management/contracts/configuration-transport.js'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ConfigurationOperations, configurationSaveRead, configurationSaveScope } from '../../../foundation/agent-management/src/client/configuration-operations.js'

const acpFixture = resolve(import.meta.dirname, '../agent-execution/fixtures/dsh-acp-server.mjs')

async function runtimeOf(root: string, agentsHome: string, version = '0.2.3-alpha.3', environment = process.env): Promise<DshRuntimeInspection> {
  const entry = await realpath(process.execPath)
  const resolved = await resolveDshLaunch(entry, entry, environment)
  return {
    root,
    agentsHome,
    entry,
    target: entry,
    version,
    launch: { command: process.execPath, args: [acpFixture], binding: resolved.binding },
    launchBinding: resolved.binding,
  }
}

const noopCheck = async () => {}

caseTest('DSH verifies exactly the dependent patch layers at save time even after a partial scan', {
  category: 'unit', reason: 'Use real Home and Profile patches, including a source becoming unreadable after selection, and assert on the original bytes before retry.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-layer-check-')))
  try {
    const runtime = await runtimeOf(root, join(root, 'agents'))
    const profiles = join(root, 'profiles'), home = join(root, 'cordis.patch.yml'), web = join(profiles, 'web', 'cordis.patch.yml')
    await mkdir(join(profiles, 'web'), {recursive:true})
    const empty = '[]\n', padding = '#' + 'x'.repeat(256 * 1024)
    const declarations = {
      mcp: '- id: mcp-manager\n  config:\n    servers:\n      search:\n        transport: stdio\n        command: node\n',
      model: '- id: llm-pi-ai\n  config:\n    providers:\n      search:\n        api: openai-completions\n        baseURL: https://example.com/v1\n',
    }
    for (const category of ['mcp', 'model'] as const) {
      for (const layer of ['home', 'profile'] as const) {
        const [target, other] = layer === 'home' ? [home, web] : [web, home]
        const candidate = declarations[category]
        await writeFile(target, empty)
        await writeFile(other, candidate)
        const source = (await dshCategorySources(runtime, category)).sources.find(item => item.document.path === target)!
        const save = (content = candidate) => saveDshPatchDocument(runtime, source, content, source.document.revision, noopCheck)
        await assert.rejects(save(), /同名冲突/)
        await writeFile(other, candidate + padding)
        const partial = await dshCategorySources(runtime, category)
        assert.ok(partial.diagnostics.length)
        assert.ok(partial.sources.some(item => item.document.path === target))
        await assert.rejects(save(), (error: Error & {code?:string}) => error.code === 'CONFIGURATION_NOT_COMMITTED' && /无法核对/.test(error.message))
        assert.equal(await readFile(target, 'utf8'), empty)
        await writeFile(other, '[invalid')
        await assert.rejects(save())
        assert.equal(await readFile(target, 'utf8'), empty)
        await rm(other)
        assert.equal((await save()).saved, true)
        assert.equal(await readFile(target, 'utf8'), candidate)
      }
    }
    await writeFile(home, empty)
    await writeFile(web, empty)
    await mkdir(join(profiles, 'other'))
    await writeFile(join(profiles, 'other', 'cordis.patch.yml'), padding)
    const state = await dshCategorySources(runtime, 'mcp')
    const write = (path:string, content:string) => {
      const source = state.sources.find(item => item.document.path === path)!
      return saveDshPatchDocument(runtime, source, content, source.document.revision, noopCheck)
    }
    assert.equal((await write(web, declarations.mcp)).saved, true, 'another Profile is independent')
    await rm(profiles, {recursive:true})
    await writeFile(profiles, 'not a directory')
    await assert.rejects(write(home, declarations.mcp), /无法核对/)
    assert.equal(await readFile(home, 'utf8'), empty)
    await rm(profiles)
    await mkdir(profiles)
    await mkdir(join(root, 'external'))
    await symlink(join(root, 'external'), join(profiles, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(write(home, declarations.model), /无法核对/)
    assert.equal((await write(home, '- id: agent-default-model\n  config:\n    model: good\n')).saved, true)
  } finally { await rm(root, {recursive:true, force:true}) }
})

caseTest('DSH revision rejection terminates the save operation and leaves independent files and retry usable', {
  category:'unit',reason:'The real DSH writer, durable operation journal and UI transport reproduce the reviewed stale revision failure without replacing the manager phase logic with a mock.',
},async()=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'teams-dsh-rejected-save-'))),root=join(base,'dsh'),agents=join(base,'agents')
  const journal=new ConfigurationOperations(join(base,'operations')),ids:string[]=[]
  let writes=0,queries=0
  try{
    await mkdir(join(root,'profiles','work'),{recursive:true});await mkdir(agents)
    await writeFile(join(root,'cordis.patch.yml'),'[]\n');await writeFile(join(root,'profiles','work','cordis.patch.yml'),'[]\n')
    const runtime=await runtimeOf(root,agents),target={tool:'dsh',instance:'dsh',configRoot:root,scope:'user' as const}
    const invoke=async(command:Record<string,unknown>)=>{
      const state=await dshCategorySources(runtime),source=state.sources.find(value=>value.document.key===command.key)!
      if(command.action==='configuration.read')return {document:source.document}
      writes++;return saveDshPatchDocument(runtime,source,String(command.content),String(command.expectedRevision),noopCheck)
    }
    const request=configurationTransport(async<T>(envelope:Record<string,unknown>):Promise<T>=>{
      if(envelope.action==='configuration.operation.target')return {scope:await configurationSaveScope(envelope.command as Record<string,unknown>,target,invoke)} as T
      if(envelope.action==='configuration.operation'){queries++;return await journal.status(String(envelope.operationId),'dsh',invoke,true) as T}
      const command=envelope.command as Record<string,unknown>;ids.push(String(envelope.operationId))
      return (await journal.save({adapterId:'dsh',operationId:String(envelope.operationId),command},target,'model',configurationSaveRead(command)!,invoke,async change=>change)).result as T
    },'dsh')
    const before=await dshCategorySources(runtime),home=before.sources.find(value=>value.document.layer==='home')!,other=before.sources.find(value=>value.document.profile==='work')!
    const command={action:'configuration.save',key:home.document.key,content:'# my draft\n[]\n',expectedRevision:home.document.revision}
    await writeFile(home.document.path,'# external change\n[]\n')
    await assert.rejects(request(command),error=>(error as {code:string}).code==='configuration-save-rejected'&&/修订版本不匹配/.test((error as Error).message))
    assert.equal((await journal.get(ids[0]))!.phase,'failed');assert.equal(queries,0)
    assert.equal(await readFile(home.document.path,'utf8'),'# external change\n[]\n')
    await request({...command,key:other.document.key,expectedRevision:other.document.revision})
    const current=await invoke({action:'configuration.read',key:home.document.key})
    await request({...command,expectedRevision:current.document.revision})
    assert.equal(writes,3);assert.equal(new Set(ids).size,3)
    assert.equal(await readFile(home.document.path,'utf8'),command.content)
    assert.equal(await readFile(other.document.path,'utf8'),command.content)
  }finally{await journal.close();await rm(base,{recursive:true,force:true})}
})

caseTest('DSH read-only scanning has zero disk side effects and isolated dump-config never pollutes real $DSH_HOME', {
  category: 'unit',
  reason: 'Verifies that listing/reading an uninitialized $DSH_HOME creates no files or directories, and configuration.inspect executes --dump-config strictly inside an isolated temp copy so prepareProfile side effects never touch real $DSH_HOME.',
}, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-readonly-')))
  const dshHome = join(base, 'dsh-home')
  const agentsHome = join(base, 'agents-home')
  try {
    await mkdir(dshHome)
    await mkdir(agentsHome)
    const dumpEnv = process.platform === 'win32'
      ? mergeDshEnvironment(process.env, { dsh_home: dshHome })
      : { ...process.env, DSH_HOME: dshHome }
    const runtime = await runtimeOf(dshHome, agentsHome, undefined, dumpEnv)

    const state = await dshCategorySources(runtime)
    assert.deepEqual(await readdir(dshHome), [], 'regular config read must not create profiles or files')
    assert.equal(state.files.some(file => file.layer === 'home' && file.newFile === true), true)

    await writeFile(join(dshHome, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: mcp-server-demo',
      '      name: "@deepseek-ai/dsh-mcp-manager/server"',
      '      config:',
      '        serverName: demo',
      '        transport: stdio',
      '        command: npx',
      '',
    ].join('\n'))
    if (process.platform === 'win32') {
      const merged = mergeDshEnvironment({ dsh_home: dshHome, OTHER: '1' }, { DSH_HOME: join(base, 'override') })
      assert.equal(merged.dsh_home, undefined)
      assert.equal(merged.DSH_HOME, join(base, 'override'))
    }
    await assert.rejects(dumpDshConfigIsolated(runtime, 'web', mergeDshEnvironment(dumpEnv, { DSH_HOME: join(base, 'other') })), /installation changed/)
    const yaml = await dumpDshConfigIsolated(runtime, 'web', dumpEnv)
    assert.ok(yaml.includes('serverName: demo'))
    assert.deepEqual(await readdir(dshHome), ['cordis.patch.yml'], 'isolated dump-config must never pollute real $DSH_HOME')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('DSH YAML AST engine preserves comments and !!js tags, blocks plaintext apiKey, cross-layer collisions, desktop edits and unverified writes', {
  category: 'unit',
  reason: 'Exercises real YAML CST edits, credential isolation (never reading/writing .credentials.yaml), cross-layer collision detection, reserved desktop profile protection and unverified-version read-only gating.',
}, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-yaml-')))
  const dshHome = join(base, 'dsh-home')
  const agentsHome = join(base, 'agents-home')
  try {
    await mkdir(join(dshHome, 'profiles', 'web'), { recursive: true })
    await mkdir(join(dshHome, 'profiles', 'desktop'), { recursive: true })
    await writeFile(join(dshHome, '.credentials.yaml'), 'OPENAI_API_KEY: top-secret-value\n')

    const initialHome = [
      '# top user comment',
      '- id: custom-plugin',
      '  disabled: !!js "process.env.NO_CUSTOM === \'1\'"',
      '  config:',
      '    dynamic: !!js "1 + 1"',
      '',
    ].join('\n')
    await writeFile(join(dshHome, 'cordis.patch.yml'), initialHome)
    await writeFile(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: mcp-manager',
      '  config:',
      '    servers:',
      '      profile-only-mcp:',
      '        transport: stdio',
      '        command: node',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      profile-only-provider:',
      '        api: openai-completions',
      '        baseURL: https://example.com/v1',
      '',
    ].join('\n'))
    await writeFile(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: desktop-only\n  config: {}\n')

    const runtime = await runtimeOf(dshHome, agentsHome)
    const state = await dshCategorySources(runtime)
    const homeMcpFile = state.files.find(f => f.layer === 'home' && f.category === 'mcp')!
    const homeSource = state.sources.find(s => s.document.key === homeMcpFile.key)!
    const desktopSource = state.sources.find(s => s.document.profile === 'desktop')!

    assert.equal(desktopSource.document.readOnly, true)
    assert.match(desktopSource.document.readOnlyReason!, /desktop/)
    await assert.rejects(
      saveDshPatchDocument(runtime, desktopSource, desktopSource.document.content, desktopSource.document.revision, noopCheck),
      /desktop|只读/,
    )

    const fromEmpty = upsertDshInsertRow('[]\n', matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', 'fresh'), {
      id: 'mcp-server-fresh',
      name: MCP_SERVER_ROW_PLUGIN,
      config: { serverName: 'fresh', transport: 'streamable-http', url: 'https://fresh.example.com' },
    })
    assert.ok(fromEmpty.startsWith('- insert:\n'), `expected block-style YAML, got: ${fromEmpty}`)

    const withMcp = upsertDshInsertRow(homeSource.document.content, matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', 'github'), {
      id: 'mcp-server-github',
      name: MCP_SERVER_ROW_PLUGIN,
      config: { serverName: 'github', transport: 'streamable-http', url: 'https://mcp.example.com' },
    })
    assert.ok(withMcp.includes('# top user comment'))
    assert.ok(withMcp.includes('!!js'))
    const savedMcp = await saveDshPatchDocument(runtime, homeSource, withMcp, homeSource.document.revision, noopCheck)
    assert.equal(savedMcp.saved, true)
    const diskText = await readFile(join(dshHome, 'cordis.patch.yml'), 'utf8')
    assert.ok(diskText.includes('# top user comment'))
    assert.ok(diskText.includes('!!js'))
    assert.ok(diskText.includes('serverName: github'))

    const refreshedAfterMcp = (await dshCategorySources(runtime)).sources.find(s => s.document.key === homeMcpFile.key)!

    assert.throws(() => upsertDshInsertRow(savedMcp.document.content, matchInsertRowByPluginConfig(PI_AI_PROVIDER_ROW_PLUGIN, 'provider', 'corp'), {
      id: 'pi-ai-provider-corp',
      name: PI_AI_PROVIDER_ROW_PLUGIN,
      config: { provider: 'corp', api: 'openai-completions', baseURL: 'https://llm.corp.invalid/v1', apiKey: 'sk-raw-secret' },
    }), /不能写入明文密钥/)

    const refProvider = upsertDshInsertRow(savedMcp.document.content, matchInsertRowByPluginConfig(PI_AI_PROVIDER_ROW_PLUGIN, 'provider', 'corp'), {
      id: 'pi-ai-provider-corp',
      name: PI_AI_PROVIDER_ROW_PLUGIN,
      config: { provider: 'corp', api: 'openai-completions', baseURL: 'https://llm.corp.invalid/v1', apiKey: '${credential:CORP_KEY}' },
    })
    const savedProvider = await saveDshPatchDocument(runtime, refreshedAfterMcp, refProvider, savedMcp.document.revision, noopCheck)
    assert.equal(savedProvider.saved, true)

    const refreshedAfterProvider = (await dshCategorySources(runtime)).sources.find(s => s.document.key === homeMcpFile.key)!

    const badMcpEnabled = `- insert:\n    - name: "${MCP_SERVER_ROW_PLUGIN}"\n      config:\n        serverName: bad\n        transport: stdio\n        command: npx\n        enabled: true\n`
    assert.throws(() => validateDshPatchContent(badMcpEnabled), /不支持 config\.enabled|enabled/)

    const collidingMcp = upsertDshInsertRow(savedProvider.document.content, matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', 'profile-only-mcp'), {
      id: 'mcp-server-profile-only-mcp',
      name: MCP_SERVER_ROW_PLUGIN,
      config: { serverName: 'profile-only-mcp', transport: 'stdio', command: 'npx' },
    })
    await assert.rejects(
      saveDshPatchDocument(runtime, refreshedAfterProvider, collidingMcp, savedProvider.document.revision, noopCheck),
      /Profile「web」.*同名冲突/,
    )

    await assert.rejects(
      saveDshPatchDocument(runtime, refreshedAfterProvider, savedProvider.document.content, homeSource.document.revision, noopCheck),
      /修订版本不匹配|changed/,
    )

    const newerRuntime = await runtimeOf(dshHome, agentsHome, '0.2.4-alpha.1')
    const newerState = await dshCategorySources(newerRuntime)
    assert.equal(newerState.sources.find(s => s.document.key === homeMcpFile.key)!.document.readOnly, undefined)
    const unverifiedRuntime = await runtimeOf(dshHome, agentsHome, '0.2.1')
    const unverifiedState = await dshCategorySources(unverifiedRuntime)
    assert.ok(unverifiedState.sources.every(s => s.document.readOnly === true))
    const unverifiedHome = unverifiedState.sources.find(s => s.document.key === homeMcpFile.key)!
    await assert.rejects(
      saveDshPatchDocument(unverifiedRuntime, unverifiedHome, savedProvider.document.content, unverifiedHome.document.revision, noopCheck),
      /只读|版本未验证|not been verified/,
    )

    assert.equal(await readFile(join(dshHome, '.credentials.yaml'), 'utf8'), 'OPENAI_API_KEY: top-secret-value\n')
    assert.equal(JSON.stringify(state).includes('top-secret-value'), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('DSH ConfigurationPort discovers Skills, Presets, Plugins, Hooks and executes portable MCP apply/unapply', {
  category: 'unit',
  reason: 'Exercises dshConfigurationPort and answerConfigurationApplication across all 6 categories, including ~/.agents/skills discovery, Skill collection, portable MCP apply/remove on Home layer and read-only scanning.',
}, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-port-')))
  const dshHome = join(base, 'dsh-home')
  const agentsHome = join(base, 'agents-home')
  try {
    await mkdir(join(dshHome, 'skills', 'local-bundle'), { recursive: true })
    await mkdir(join(dshHome, 'skills', '.system', 'hidden'), { recursive: true })
    await mkdir(join(dshHome, 'profiles', 'web'), { recursive: true })
    await mkdir(join(agentsHome, 'skills', 'shared-skill'), { recursive: true })
    await writeFile(join(dshHome, 'skills', 'local-bundle', 'SKILL.md'), '---\nname: local-bundle\ndescription: DSH local skill\n---\n# Local\n')
    await writeFile(join(dshHome, 'skills', '.system', 'hidden', 'SKILL.md'), '---\nname: hidden\n---\n')
    await writeFile(join(agentsHome, 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: Shared agents skill\n---\n# Shared\n')
    await writeFile(join(agentsHome, 'skills', 'quick-note.md'), '# Quick Note\n')
    await writeFile(join(dshHome, 'profiles', 'web', 'cordis.yml'), 'plugins: {}\n')
    await writeFile(join(dshHome, 'profiles', 'web', 'package.json'), JSON.stringify({
      name: 'user-dsh-web-profile',
      dependencies: { '@example/dsh-ext': '1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-bundle-web'] } },
    }))
    await writeFile(join(dshHome, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: preset-reviewer',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: reviewer',
      '        name: Code Reviewer',
      '        description: Code reviewer preset',
      '',
    ].join('\n'))

    const runtime = await runtimeOf(dshHome, agentsHome)
    let activeBinding = 'binding-1'
    const request = async <T>(command: Record<string, unknown>): Promise<T> => {
      const state = await dshCategorySources(runtime)
      if (command.action === 'configuration.list') {
        return {
          configuration: {
            ...(command.category ? { category: command.category } : {}),
            binding: activeBinding,
            root: dshHome,
            agentsHome,
            version: runtime.version,
            profiles: state.profiles,
            files: state.files,
            resources: state.resources,
            hooks: state.hooks,
            diagnostics: state.diagnostics,
          },
        } as T
      }
      if (command.action === 'configuration.read') {
        const found = state.sources.find(s => s.document.key === command.key)
        if (!found) throw new Error('not found: ' + String(command.key))
        return { document: found.document } as T
      }
      if (command.action === 'configuration.save') {
        if (command.binding !== activeBinding) {
          throw new Error('DeepSeek Harness 安装或配置目录已变化，当前草稿已保留')
        }
        const found = state.sources.find(s => s.document.key === command.key)
        if (!found) throw new Error('not found: ' + String(command.key))
        return await saveDshPatchDocument(runtime, found, String(command.content), String(command.expectedRevision), noopCheck) as T
      }
      if (command.action === 'configuration.inspect') {
        const yaml = await dumpDshConfigIsolated(runtime, String(command.profile || 'web'), { ...process.env, DSH_HOME: dshHome })
        return { profile: String(command.profile || 'web'), yaml, readAt: new Date().toISOString() } as T
      }
      throw new Error('unexpected command ' + String(command.action))
    }

    const state = await dshCategorySources(runtime)
    assert.ok(state.resources.agent.some(a => a.name.includes('reviewer')))
    assert.ok(state.resources.plugin.some(p => p.name === '@deepseek-ai/dsh-bundle-web'))
    assert.ok(state.resources.plugin.some(p => p.name === '@example/dsh-ext@1.0.0'))
    assert.equal(state.resources.skill.some(s => s.name === 'hidden'), false, '.system skills must be skipped')

    const port = dshConfigurationPort(request, { tool: 'dsh', instance: 'dsh', version: runtime.version, scope: 'user' })
    const skills = await port.list('skill')
    assert.ok(skills.some(s => s.name === 'local-bundle'))
    assert.ok(skills.some(s => s.name === 'shared-skill'))
    assert.ok(skills.some(s => s.name === 'quick-note'))

    const sharedSkillDoc = await port.read('skill', skills.find(s => s.name === 'shared-skill')!)
    const collectedSkill = await port.definition!('skill', sharedSkillDoc, sharedSkillDoc.content)
    assert.equal(collectedSkill.toolType, null)
    assert.equal(collectedSkill.payload.kind, 'skill')
    await assert.rejects(port.applyDefinition!('skill', collectedSkill), /~\/\.agents\/skills\//)

    const described = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'describe', category: 'mcp' }) as { toolType: string; categories: string[] }
    assert.equal(described.toolType, 'dsh')
    assert.deepEqual(described.categories, ['model', 'skill', 'mcp'])

    const mcpDef = {
      category: 'mcp' as const,
      name: 'shared-http',
      toolType: null,
      payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://mcp.shared.invalid/v1', headers: { Authorization: 'Bearer token' } },
    }
    const drafted = await port.applyDefinition!('mcp', mcpDef)
    const saved = await port.save('mcp', drafted, drafted.content)
    const rowsAfterSave = extractDshPatchRows(saved.content)
    assert.ok(rowsAfterSave.some(r => r.name === MCP_SERVER_ROW_PLUGIN && typeof r.config === 'object' && r.config && 'serverName' in r.config && (r.config as Record<string, unknown>).serverName === 'shared-http'))

    const exportedMcp = await port.definition!('mcp', saved, saved.content)
    assert.equal(exportedMcp.toolType, null)
    assert.equal(exportedMcp.payload.kind, 'mcp')
    assert.equal(exportedMcp.payload.kind === 'mcp' && exportedMcp.payload.transport, 'http')

    await port.remove!('mcp', saved)
    const afterRemove = await readFile(join(dshHome, 'cordis.patch.yml'), 'utf8')
    assert.equal(afterRemove.includes('shared-http'), false)
    assert.equal(afterRemove.includes('preset-reviewer'), true)

    const draftPort = dshConfigurationPort(request, { tool: 'dsh', instance: 'dsh', version: runtime.version, scope: 'user' })
    const secondDraft = await draftPort.applyDefinition!('mcp', mcpDef)
    activeBinding = 'changed-installation-binding'
    const freshSavePort = dshConfigurationPort(request, { tool: 'dsh', instance: 'dsh', version: runtime.version, scope: 'user' })
    await assert.rejects(freshSavePort.save('mcp', secondDraft, secondDraft.content), /已变化/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})


caseTest('DSH partial reads isolate profile directories, home patches and Skill roots', {category:'unit',reason:'Independent real files remain available with source diagnostics; unreadable home patches never become new-file placeholders.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-partial-read-')),home=join(root,'shared')
  try{
    await mkdir(home);const runtime=await runtimeOf(root,home)
    await writeFile(join(root,'profiles'),'not a directory');await writeFile(join(root,'cordis.patch.yml'),'- id: agent-default-model\n  config:\n    provider: openai\n    model: good\n')
    const model=await dshCategorySources(runtime,'model');assert.ok(model.resources.model.length);assert.ok(model.diagnostics.some(message=>message.includes('profiles')))
    await writeFile(join(root,'skills'),'not a directory');await mkdir(join(home,'skills/good'),{recursive:true});await writeFile(join(home,'skills/good/SKILL.md'),'---\nname: good\ndescription: fixture\n---\nBody')
    await rm(join(root,'cordis.patch.yml'));await mkdir(join(root,'cordis.patch.yml'))
    const skills=await dshCategorySources(runtime,'skill');assert.ok(skills.resources.skill.some(row=>row.name==='good'));assert.ok(skills.diagnostics.some(message=>message.includes('skills')))
    const invalid=await dshCategorySources(runtime,'model');assert.equal(invalid.sources.length,0);assert.ok(invalid.diagnostics.some(message=>message.includes('cordis.patch.yml')))
  }finally{await rm(root,{recursive:true,force:true})}
})
