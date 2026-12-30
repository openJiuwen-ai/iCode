// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ownerCliContributions as agentsCli, executeOwnerCli as executeAgentsCli, createCliOperationCache as createAgentsCliCache } from '../../../foundation/agent-management/src/client/cli.js'
import { ownerCliContributions as resourcesCli, executeOwnerCli as executeResourcesCli } from '../../../domain/agent-resources/src/client/cli.js'
import { ownerCliContributions as hooksCli, executeOwnerCli as executeHooksCli } from '../../../foundation/hook-management/src/client/cli.js'
import { ownerCliContributions as designerCli, executeOwnerCli as executeDesignerCli } from '../../../domain/workflow-designer/src/client/cli.js'
import { checkedCliContributions, checkedPluginCliResult } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import { checkDependencies, checkHostDispatch, checkPluginCall } from '../../../../framework/shared/plugin-validation/runtime-policy.js'
import { dependencySatisfied } from '../../../../framework/shared/dependencies/dependencies.js'
import { automaticUpdateGroups, calculateUpdateGroup, type UpdatePlanSnapshot } from '../../../../framework/client/updates/src/update-plan.js'
import { formatPluginCliOutput } from '../../../../framework/client/cli/src/plugin-commands.js'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { managementBundles } from './adapter-fixture.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'

caseTest('resource application requires the management provider with an actual target receipt before activation', {
  category: 'unit',
  reason: 'The shared apply use case must reject an older provider before it can perform a native write.',
}, async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const dependency = manifest.dependencies.find((item: { componentId: string }) => item.componentId === 'agent-management')
  assert.ok(dependency)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.13' }], manifest.id), /agent-management/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.19' }], manifest.id), /agent-management/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.21' }], manifest.id), /agent-management/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.22' }], manifest.id), /agent-management/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.23' }], manifest.id), /agent-management/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.24' }], manifest.id), /agent-management/)
  for (const version of ['2.0.25','2.0.25-test.48477968411']) assert.throws(() => checkDependencies([dependency], [{id:'agent-management',version}],manifest.id), /agent-management/)
  for (const suffix of ['', '-test.1']) {
    for (const version of ['2.0.26', '2.0.33', '2.0.34', '2.0.38', '2.0.39', '2.0.40']) assert.throws(() => checkDependencies([dependency], [{ id: 'agent-management', version: version + suffix }], manifest.id), /agent-management/)
    checkDependencies([dependency], [{ id: 'agent-management', version: '2.0.41' + suffix }], manifest.id)
  }
})

caseTest('本地发现要求项目和工具提供方同时具备查询契约，拒绝单独升级资源插件', {
  category: 'unit', reason: '用实际组件清单和升级规划器核实新旧组合、测试版本以及按需调用权限。',
}, async () => {
  const versions = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const resources = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const providers = [
    { id: 'agent-management', manifest: new URL('../../../foundation/agent-management/manifest.json', import.meta.url), previous: '2.0.40', actions: ['resource.skill.capability', 'skill.discovery.locations'] },
    { id: 'project-management', manifest: new URL('../../../foundation/project-management/manifest.json', import.meta.url), previous: '1.0.62', actions: ['binding.member-list'] },
  ]
  const baseline = process.env.ICODE_TEST_BASE_SHA ?? 'HEAD'
  const prior = JSON.parse(execFileSync('git', ['show', baseline + ':engineering/release/versions.json'], { encoding: 'utf8' })).components
  for (const { id, manifest, previous, actions } of providers) {
    const provider = JSON.parse(await readFile(manifest, 'utf8')).client
    const before = JSON.parse(execFileSync('git', ['show', baseline + ':business/foundation/' + id + '/manifest.json'], { encoding: 'utf8' })).client
    const dependency = resources.dependencies.find((item: { componentId: string }) => item.componentId === id)
    assert.equal(dependency.activation, 'on-demand')
    for (const action of actions) {
      checkPluginCall(resources, id, { ...provider, version: versions[id] }, { action })
      if (dependencySatisfied(prior[id], dependency.range)) checkPluginCall(resources, id, { ...before, version: prior[id] }, { action })
    }
    for (const suffix of ['', '-test.1']) assert.throws(() => checkDependencies([dependency], [{ id, version: previous + suffix }], resources.id), /requires /)
  }
  const snapshot: UpdatePlanSnapshot = {
    installed: providers.map(({ id, previous }) => ({ id, version: previous })),
    candidates: [resources.id, ...providers.map(item => item.id)].map(id => ({
      id, version: versions[id]!, phase: 'ready' as const, ...(id === resources.id ? { dependencies: resources.dependencies } : {}),
    })),
    available: Object.entries(versions).map(([id, version]) => ({ id, version: providers.find(item => item.id === id)?.previous ?? version, health: 'healthy' })),
    unverified: new Set(),
  }
  for (const { id } of providers) {
    const selected = [resources.id, ...providers.filter(item => item.id !== id).map(item => item.id)]
    assert.match(calculateUpdateGroup(snapshot, selected).blockedReason ?? '', new RegExp(id))
  }
  assert.equal(calculateUpdateGroup(snapshot, snapshot.candidates.map(row => row.id)).blockedReason, undefined)
})

caseTest('MCP lifecycle decouples adapters via agent.adapter SPI v1 instead of required dependencies', { category: 'unit', reason: 'Stage 1 inverts optional Agent adapters from agent-management required dependencies to agent.adapter@1 SPI declarations.' }, async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  assert.deepEqual(manifest.dependencies.filter((item: { componentId: string }) => item.componentId.startsWith('agent-adapter-')), [])
  assert.ok(manifest.extensions?.defines?.some((item: { point: string; version: number }) => item.point === 'agent.adapter' && item.version === 1))
  for (const id of ['agent-adapter-icode', 'agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-dsh', 'agent-adapter-claude-code']) {
    const adapterManifest = JSON.parse(await readFile(new URL(`../../../domain/${id}/manifest.json`, import.meta.url), 'utf8'))
    assert.equal(adapterManifest.deployment, 'optional', id)
    assert.ok(adapterManifest.client.extensions?.implements?.some((item: { point: string; version: number }) => item.point === 'agent.adapter' && item.version === 1), id)
  }
})

type ManagementContractFixture = NonNullable<Parameters<typeof checkPluginCall>[2]> & {
  sourceCommit: string
  dependencies: UpdatePlanSnapshot['installed'][number]['dependencies']
}
interface ResourceCompatibilityFixture {
  previousResource: UpdatePlanSnapshot['installed'][number] & { sourceCommit: string }
  preMcpResource: UpdatePlanSnapshot['installed'][number] & { sourceCommit: string; dispatchActions: string[] }
  providers: ManagementContractFixture[]
  releaseProfiles: Array<{ name: string; sourceCommit: string; versions: Record<string, string> }>
}
async function resourceCompatibilityFixture(): Promise<ResourceCompatibilityFixture> {
  return JSON.parse(await readFile(new URL('./fixtures/resource-provider-compatibility.json', import.meta.url), 'utf8'))
}

caseTest('MCP admission rejects every incomplete old/new runtime combination', {
  category: 'unit', reason: 'Frozen historical profiles still cover all 64 combinations; none may claim the new filesystem proof protocol by reusing an older version label.',
}, async () => {
  const resources = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const management = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const current = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const { releaseProfiles: [previous, supported] } = await resourceCompatibilityFixture()
  const ids = Object.keys(supported!.versions)
  assert.equal(ids.length, 6, 'Keep all changed MCP protocol providers in the frozen compatibility matrix')
  assert.deepEqual(Object.keys(previous!.versions), ids)
  for (const suffix of ['', '-test.1']) for (let mask = 0; mask < 1 << ids.length; mask++) {
    const versions = { ...current }
    ids.forEach((id, bit) => { versions[id] = (mask & 1 << bit ? supported! : previous!).versions[id]! + suffix })
    const providers = Object.entries(versions).map(([id, version]) => ({ id, version, health: 'healthy' }))
    const admit = () => {
      checkDependencies(resources.dependencies, providers, resources.id)
      checkDependencies(management.dependencies, providers, management.id)
    }
    assert.throws(admit, /requires /, `Admitted incomplete MCP runtime mask ${mask}${suffix}; raise the responsible consumer's dependency floor to the actual capable release`)
  }
})

caseTest('文件身份核对的新旧提供方组合只有配套完整时才准入', { category: 'unit', reason: '在真实旧版本记录与当前源码清单之间枚举八个活跃提供方的 256 种组合，稳定版及 TEST 版均核对；旧缓存/字符串比较实现不能冒充 v2 证明能力。' }, async () => {
  const resources = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const management = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const current = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const fixture = await resourceCompatibilityFixture(), old = fixture.releaseProfiles[0]!, before = fixture.releaseProfiles[2]!
  const early: Record<string, string> = { ...before.versions, 'client-core': old.versions['client-core']!, 'agent-resources-server': old.versions['agent-resources-server']! }
  const main = fixture.releaseProfiles.find(item => item.name === 'main-before-mcp-programs')!.versions
  assert.deepEqual(Object.keys(main).sort(), Object.keys(early).sort())
  assert.deepEqual(Object.keys(main).filter(id => !(id in current)), ['agent-adapter-gemini'])
  const ids = Object.keys(main).filter(id => id in current && !id.startsWith('agent-adapter-'))
  assert.equal(ids.length, 3)
  for (const previous of [early, main]) for (const suffix of ['', '-test.1']) for (let mask = 0; mask < 1 << ids.length; mask++) {
    const versions = { ...current }
    ids.forEach((id, bit) => { versions[id] = (mask & 1 << bit ? current[id]! : previous[id]!) + suffix })
    const providers = Object.entries(versions).map(([id, version]) => ({ id, version, health: 'healthy' }))
    const admit = () => { checkDependencies(resources.dependencies, providers, resources.id); checkDependencies(management.dependencies, providers, management.id) }
    if (mask === (1 << ids.length) - 1) assert.doesNotThrow(admit)
    else assert.throws(admit, /requires /, `不完整配套被准入：${mask}${suffix}`)
  }
})

caseTest('MCP local providers can be upgraded jointly or before their consumer', {
  category: 'unit', reason: 'Exercises production update planning for every local MCP dependency edge, including Core and adapters; Service admission belongs to Control rather than this local planner.',
}, async () => {
  const resources = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const management = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const versions = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const fixture = await resourceCompatibilityFixture()
  const previous = fixture.releaseProfiles[0]!, beforeProof = fixture.releaseProfiles[2]!
  const early = {...previous.versions,...Object.fromEntries(Object.entries(beforeProof.versions).filter(([id])=>id.startsWith('agent-adapter-')))}
  const main = fixture.releaseProfiles.find(item => item.name === 'main-before-mcp-programs')!
  const histories = [
    { versions: early, manager: fixture.providers[0]!, resource: fixture.previousResource },
    { versions: main.versions, manager: fixture.providers.find(item => item.sourceCommit === main.sourceCommit)!, resource: fixture.preMcpResource },
  ]
  for (const history of histories) for (const id of Object.keys(beforeProof.versions).filter(id => id in versions && id !== 'agent-resources-server' && !id.startsWith('agent-adapter-'))) {
    const consumer = id.startsWith('agent-adapter-') ? management : resources
    const previousVersions = history.versions
    const previousConsumer = consumer.id === management.id ? history.manager : history.resource
    const provider = { id, version: versions[id]!, phase: 'ready' as const }
    const candidate = { id: consumer.id, version: versions[consumer.id]!, dependencies: consumer.dependencies, phase: 'ready' as const }
    const snapshot: UpdatePlanSnapshot = {
      installed: [previousConsumer, { id, version: previousVersions[id]! }],
      available: Object.entries(versions).map(([componentId, version]) => ({ id: componentId,
        version: componentId === id ? previousVersions[id]! : componentId === consumer.id ? previousConsumer.version : version, health: 'healthy' })),
      candidates: [candidate, provider], unverified: new Set(),
    }
    assert.match(calculateUpdateGroup(snapshot, [consumer.id]).blockedReason ?? '', new RegExp(id), `A consumer-only update must reject old ${id}`)
    assert.equal(calculateUpdateGroup(snapshot, [consumer.id, id]).blockedReason, undefined)
    const upgraded = { ...snapshot, installed: [previousConsumer, provider],
      available: snapshot.available.map(item => item.id === id ? { ...item, version: provider.version } : item) }
    assert.equal(calculateUpdateGroup(upgraded, [consumer.id]).blockedReason, undefined)
  }
})

caseTest('every admitted management contract exports the resource plugin peer actions', {
  category: 'unit', reason: 'An admitted historical provider must satisfy the real cross-plugin action guard, so adding actions without raising the version floor cannot pass.',
}, async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const dependency = manifest.dependencies.find((item: { componentId: string }) => item.componentId === 'agent-management')
  assert.ok(dependency)
  const { providers } = await resourceCompatibilityFixture()
  const currentManifest = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const currentVersions = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components
  providers.push({...currentManifest,version:currentVersions['agent-management'],sourceCommit:'working-tree'})
  let admitted = 0
  for (const provider of providers) {
    if (!dependencySatisfied(provider.version, dependency.range)) {
      assert.throws(() => checkDependencies([dependency], [provider], manifest.id), /agent-management/)
      continue
    }
    admitted++
    checkDependencies([dependency], [provider], manifest.id)
    for (const action of dependency.actions) {
      assert.doesNotThrow(() => checkPluginCall(manifest, provider.id, provider, { action }),
        `Admitted agent-management@${provider.version} lacks ${action}; raise the dependency floor to a recorded provider exporting every requested action`)
    }
  }
  assert.ok(admitted > 0, 'Record the real contract of the newly admitted management version; do not relabel an older fixture')
})

caseTest('MCP 升级以真实主干的版本和接口为准，支持配套升级及旧 Skill 操作', {
  category: 'unit', reason: '主干可能先用掉预期的版本号，核对冻结的历史组合及本次门禁实际基准，避免用新接口冒充旧插件。',
}, async () => {
  const versions = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const resources = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const manager = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const fixture = await resourceCompatibilityFixture()
  const previous = fixture.preMcpResource
  const provider = fixture.providers.find(item => item.sourceCommit === previous.sourceCommit)!
  const before = fixture.releaseProfiles.find(profile => profile.sourceCommit === previous.sourceCommit)!
  const candidates = [resources, manager].map(({ id, dependencies }) => ({ id, dependencies, version: versions[id]!, phase: 'ready' as const }))
  const snapshot: UpdatePlanSnapshot = {
    installed: [previous, provider], candidates, unverified: new Set(),
    available: Object.entries(versions).map(([id, version]) => ({
      id, version: id === previous.id ? previous.version : id === provider.id ? provider.version : version, health: 'healthy',
    })),
  }
  assert.match(calculateUpdateGroup(snapshot, [resources.id]).blockedReason ?? '', /agent-management/)
  const [group] = automaticUpdateGroups(snapshot)
  assert.deepEqual(group?.componentIds.sort(), ['agent-management', 'agent-resources'])
  assert.equal(group?.blockedReason, undefined)
  assert.throws(() => checkHostDispatch(manager, previous, { action: 'local.writer-capability' }), /did not open/)
  for (const action of ['local.skill-writer-capability', 'local.skill-confirmation-scope']) {
    assert.throws(() => checkHostDispatch(manager, previous, { action }), /did not open/)
    checkHostDispatch(manager, resources, { action })
  }
  checkHostDispatch(manager, resources, { action: 'local.writer-capability' })
  for (const action of ['resource.list', 'skill.discovery', 'skill.discovery.locations', 'resource.skill.capability', 'resource.preview', 'resource.mcp.capability']) {
    checkPluginCall(resources, manager.id, { ...manager, version: versions[manager.id] }, { action })
  }

  const base = process.env.ICODE_TEST_BASE_SHA ?? 'HEAD'
  const baseline = (path: string) => JSON.parse(execFileSync('git', ['show', base + ':' + path], { encoding: 'utf8' }))
  const baselinePath = (...paths: string[]) => {
    const existing = execFileSync('git', ['ls-tree', '--name-only', base, '--', ...paths], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
    return paths.find(candidate => existing.includes(candidate)) ?? paths[0]!
  }
  const priorVersions = baseline('engineering/release/versions.json').components
  const priorManager = baseline(baselinePath('business/foundation/agent-management/manifest.json', 'business/domain/agent-management/manifest.json')).client
  if (!baseline('business/domain/agent-resources/manifest.json').client.capabilities?.includes('resource-library-v3')) {
    for (const id of Object.keys(before.versions)) {
      const consumer = id.startsWith('agent-adapter-') ? manager : resources
      const dependency = consumer.dependencies.find((item: { componentId: string }) => item.componentId === id)
      assert.ok(dependency)
      assert.equal(dependencySatisfied(priorVersions[id], dependency.range), false,
        `主干 ${id}@${priorVersions[id]} 尚无完整 MCP 能力，请同步更新组件声明和依赖下限`)
    }
  }
  const dep = resources.dependencies.find((item: { componentId: string }) => item.componentId === manager.id)
  if (dependencySatisfied(priorVersions[manager.id], dep.range)) {
    for (const action of dep.actions) checkPluginCall(resources, manager.id, { ...priorManager, version: priorVersions[manager.id] }, { action })
  }
})

caseTest('resource-only update is blocked until the management contract is upgraded', {
  category: 'unit', reason: 'Uses real old/new manifests in the production update planner: reject a resource-only switch, allow a joint switch or a previously upgraded provider.',
}, async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const versions = JSON.parse(await readFile(new URL('../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const fixture = await resourceCompatibilityFixture()
  const oldProvider = fixture.providers.find(provider => provider.version === '2.0.24')!
  const currentManifest = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
  const newProvider = {...currentManifest,version:versions['agent-management']!}
  const resource = { id: manifest.id, version: versions['agent-resources']!, dependencies: manifest.dependencies, phase: 'ready' as const }
  const provider = { id: newProvider.id, version: newProvider.version, dependencies: newProvider.dependencies, phase: 'ready' as const }
  const snapshot: UpdatePlanSnapshot = {
    installed: [fixture.previousResource, oldProvider],
    available: Object.entries(versions).map(([id, version]) => ({ id,
      version: id === oldProvider.id ? oldProvider.version : id === fixture.previousResource.id ? fixture.previousResource.version : version,
      health: 'healthy' })),
    candidates: [resource, provider], unverified: new Set(),
  }
  assert.match(calculateUpdateGroup(snapshot, [resource.id]).blockedReason ?? '', /agent-management/)
  assert.equal(calculateUpdateGroup(snapshot, [resource.id, provider.id]).blockedReason, undefined)
  const upgraded: UpdatePlanSnapshot = {
    ...snapshot,
    installed: [fixture.previousResource, newProvider],
    available: snapshot.available.map(item => item.id === provider.id ? { ...item, version: provider.version } : item),
  }
  assert.equal(calculateUpdateGroup(upgraded, [resource.id]).blockedReason, undefined)
})

flowTest('Agent management routes declared adapters and migrates old records without retaining old plugins',{category:'business',timeout:30000},async flow=>{
 const root=await mkdtemp(join(tmpdir(),'teams-adapter-boundaries-')),dataDir=join(root,'state'),legacy=join(dataDir,'plugins/agent-tool-management/data'),id='11111111-1111-4111-8111-111111111111'
 const oldRecord=[{id,kind:'cli',entry:'/old/codex',target:'/old/codex',checkedAt:'2026-09-19T00:00:00Z',status:'needs-auth'}];await mkdir(legacy,{recursive:true});await writeFile(join(legacy,'codex-installations.json'),JSON.stringify(oldRecord));await writeFile(join(legacy,'provider-state.json'),JSON.stringify({disabled:['pi']}))
 let core:Awaited<ReturnType<typeof startCore>>|undefined;const records:TelemetryRecord[]=[]
 try{
  await installClientPlatformFixture(dataDir, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  core=await startCore({credential:'boundaries',dataDir,daemonUrl:'http://127.0.0.1:1',initialBundles:await managementBundles(join(root,'bundles')),recordTelemetry:r=>records.push(r)})
  const call=(plugin:string,input:unknown)=>{const headers:Record<string,string>={authorization:'Bearer boundaries','content-type':'application/json'};traceHeaders(headers);return requestJson<{result:any}>(`http://127.0.0.1:${core!.port}/api/bundles/${plugin}/call`,{method:'POST',headers,body:JSON.stringify(input)})}
  const adapter=(adapterId:string,command:unknown)=>call('agent-management',{action:'adapter.call',adapterId,command})
  await observedOperation(flow,()=>records,{name:'agent.management.call',componentId:'agent-management',terminal:'ok',parentOperations:[{name:'core.bundle_call',componentId:'client-core'},{name:'plugin.call',componentId:'agent-management'}]},async(check:Assertions)=>{check.deepEqual((await adapter('codex',{action:'instance.list'})).result.installations,oldRecord)})
  await flow.precondition('migration retains originals while management owns the exact new records',async(check:Assertions)=>{
    check.deepEqual(JSON.parse(await readFile(join(legacy,'codex-installations.json'),'utf8')),oldRecord)
    check.deepEqual(JSON.parse(await readFile(join(dataDir,'plugins/agent-management/data/agent-instances.json'),'utf8')),[{adapterId:'codex',installation:oldRecord[0]}])
    check.deepEqual(JSON.parse(await readFile(join(dataDir,'plugins/agent-management/data/provider-state.json'),'utf8')),{disabled:['pi']})
    check.deepEqual((await adapter('pi',{action:'attachment.list'})).result,{removed:[],legacyRemoved:true,attached:[]});await check.rejects(adapter('pi',{action:'enable'}),/removed|attachment|support|移除/i)
    await check.rejects(adapter('unknown',{action:'adapter.probe'}),/not registered/);await check.rejects(adapter('opencode',{action:'chrys.status'}),/not declared/)
    await check.rejects(call('agent-tool-management',{action:'list'}),/not loaded|not active|not found|unknown|unavailable/i)
    await check.rejects(call('agent-configuration',{action:'codex.config',id}),/not loaded|not active|not found|unknown|unavailable/i)
    await check.rejects(call('agent-runtime',{action:'codex.session.status',id}),/not loaded|not active|not found|unknown|unavailable/i)
  })
  await flow.precondition('native configuration and terminal launch reject stale migrated installations',async(check:Assertions)=>{
    await check.rejects(adapter('codex',{action:'codex.config',id}),/configuration is unavailable|changed|unavailable|ENOENT|no such file/i)
    await check.rejects(call('agent-management',{action:'terminal.launch',adapterId:'codex',instanceId:id,cwd:root}),/ENOENT|no such file|unavailable/i)
    await check.rejects(adapter('codex',{action:'codex.session.status',id}),/ENOENT|no such file|unavailable/i);check.deepEqual((await adapter('codex',{action:'instance.list'})).result.installations,oldRecord)
  })
  await flow.precondition('installed owner CLI contributions are discoverable',async(check:Assertions)=>{
    const inventory=await requestJson<{commands:Array<{componentId:string;id:string;definition:{path:string[]}}> }>(`http://127.0.0.1:${core!.port}/api/cli/commands`,{headers:{authorization:'Bearer boundaries'}})
    check.ok(inventory.commands.some(command=>command.componentId==='agent-management'&&command.id==='read-instances'))
    check.ok(inventory.commands.some(command=>command.componentId==='hook-management'&&command.definition.path[0]==='hook-management'))
  })
  await observedOperation(flow,()=>records,{name:'agent.management.call',componentId:'agent-management',terminal:'ok',parentOperations:[{name:'core.local_api',componentId:'client-core'},{name:'plugin.call',componentId:'agent-management'}]},async(check:Assertions)=>{
    const headers:Record<string,string>={authorization:'Bearer boundaries','content-type':'application/json'};traceHeaders(headers)
    const response=await requestJson<{result:{status:string;value:{instances:Array<{owner:{adapterId:string;instanceId:string}}>}}}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'read-instances',values:{}})})
    check.equal(response.result.status,'ok',String((response.result as unknown as {error?:{message?:string}}).error?.message))
    check.ok(response.result.value.instances.some(instance=>instance.owner.adapterId==='codex'&&instance.owner.instanceId===id))
  })
  await flow.precondition('agents work-capabilities CLI works through real Owner while direct caller-less work.instances remains blocked',async(check:Assertions)=>{
    const headers:Record<string,string>={authorization:'Bearer boundaries','content-type':'application/json'};traceHeaders(headers)
    const workCaps=await requestJson<{result:{status:string;value:{contractVersion:number;instances:unknown[]}}}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'read-work-capabilities',values:{}})})
    check.equal(workCaps.result.status,'ok')
    check.equal(workCaps.result.value.contractVersion,1)
    check.ok(Array.isArray(workCaps.result.value.instances))
    await check.rejects(call('agent-management',{action:'work.instances'}),/owning business plugin/)
    const badContext=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'context-package',values:{'operation-id':'req-1',input:'{bad-json'}})})
    const checkedContext=checkedPluginCliResult(badContext.result)
    check.equal(checkedContext.status,'rejected')
    check.equal(checkedContext.status==='rejected'&&checkedContext.error.code,'invalid-input')
    const mismatchContext=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'context-package',values:{'operation-id':'req-1',input:JSON.stringify({componentId:'team-collaboration',requestId:'req-2',operation:'bind'})}})})
    const checkedMismatch=checkedPluginCliResult(mismatchContext.result)
    check.equal(checkedMismatch.status,'rejected')
    check.equal(checkedMismatch.status==='rejected'&&checkedMismatch.error.code,'invalid-input')
    const cwdDir=join(root,'work-cwd');await mkdir(cwdDir,{recursive:true})
    const setCwd=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'write-working-directory-set',values:{adapter:'codex',instance:id,directory:cwdDir,'operation-id':'op-cwd-1'}})})
    check.equal(checkedPluginCliResult(setCwd.result).status,'ok')
    const replayCwd=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'write-working-directory-set',values:{adapter:'codex',instance:id,directory:cwdDir,'operation-id':'op-cwd-1'}})})
    check.deepEqual(checkedPluginCliResult(replayCwd.result),checkedPluginCliResult(setCwd.result))
    const conflictCwd=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'write-working-directory-set',values:{adapter:'codex',instance:id,directory:root,'operation-id':'op-cwd-1'}})})
    const checkedConflictCwd=checkedPluginCliResult(conflictCwd.result)
    check.equal(checkedConflictCwd.status,'rejected')
    check.equal(checkedConflictCwd.status==='rejected'&&checkedConflictCwd.error.code,'revision-conflict')
    const listCwd=await requestJson<{result:{status:string;value:{directories:Record<string,string>}}}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'read-working-directories',values:{}})})
    check.equal(listCwd.result.status,'ok')
    check.equal(listCwd.result.value.directories[JSON.stringify(['codex',id])],cwdDir)
    const missingAttach=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'write-attach',values:{adapter:'codex',instance:'22222222-2222-4222-8222-222222222222','operation-id':'op-attach-missing'}})})
    const checkedMissing=checkedPluginCliResult(missingAttach.result)
    check.equal(checkedMissing.status,'rejected')
    check.equal(checkedMissing.status==='rejected'&&checkedMissing.error.code,'not-found')
    const badCwd=await requestJson<{result:unknown}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'write-working-directory-set',values:{adapter:'codex',instance:id,directory:'relative/path','operation-id':'op-cwd-bad'}})})
    const checkedBadCwd=checkedPluginCliResult(badCwd.result)
    check.equal(checkedBadCwd.status,'rejected')
    check.equal(checkedBadCwd.status==='rejected'&&checkedBadCwd.error.code,'invalid-input')
    check.equal((await requestJson<{result:{status:string;value:{directories:Record<string,string>}}}>(`http://127.0.0.1:${core!.port}/api/cli/execute`,{method:'POST',headers,body:JSON.stringify({componentId:'agent-management',commandId:'read-working-directories',values:{}})})).result.value.directories[JSON.stringify(['codex',id])],cwdDir)
  })
  await core.close();core=await startCore({credential:'boundaries',dataDir,daemonUrl:'http://127.0.0.1:1',initialBundles:await managementBundles(join(root,'restart'))})
  await flow.precondition('legacy disabled choices remain removed after restart',async(check:Assertions)=>{check.deepEqual((await adapter('codex',{action:'instance.list'})).result.installations,oldRecord);check.deepEqual(JSON.parse(await readFile(join(dataDir,'plugins/agent-management/data/provider-state.json'),'utf8')),{disabled:['pi']});check.deepEqual((await adapter('pi',{action:'attachment.list'})).result,{removed:[],legacyRemoved:true,attached:[]})})
 }finally{await core?.close();await rm(root,{recursive:true,force:true})}
})

caseTest('owner read and write CLI fixes actions and preserves business diagnostics across human and Agent output', {
  category: 'unit', reason: 'Rejects action/identity injection before dispatch and verifies input mapping, reserved command roots, write operation-id/revision gates and non-success business states in public CLI declarations.',
}, async () => {
  for (const [commands, execute] of [[agentsCli, executeAgentsCli], [resourcesCli, executeResourcesCli], [hooksCli, executeHooksCli], [designerCli, executeDesignerCli]] as const) {
    assert.equal(checkedCliContributions(commands).length, commands.length)
    assert.ok(commands.length <= 64)
    for (const command of commands) {
      assert.ok(command.effect === 'read' || command.effect === 'write')
      let called = false
      const rejected = checkedPluginCliResult(await execute({ action: command.action, values: { action: 'work.start', caller: 'team-collaboration' } }, async () => { called = true }))
      assert.equal(rejected.status, 'rejected'); assert.equal(called, false)
    }
  }
  const seen: unknown[] = []
  const inventory = { instances: [{ owner: { adapterId: 'codex', instanceId: 'one', environment: 'local' }, name: 'Codex', selected: true }] }
  const agents = await executeAgentsCli({ action: 'agent-management-cli.instances', values: {} }, async command => { seen.push(command); return inventory })
  assert.deepEqual(agents, { status: 'ok', value: inventory })
  assert.deepEqual(seen[0], { action: 'session.instances' })
  const unavailable = { contractVersion: 1, guard: 'acquisition-page-v1', state: 'unavailable', message: 'market offline' }
  const market = await executeResourcesCli({ action: 'agent-resources-cli.market-list', values: { kind: 'skill', query: 'review', page: 2, limit: 10 } }, async command => { seen.push(command); return unavailable })
  assert.deepEqual(seen.at(-1), { action: 'market.list', view: 'acquisition', kind: 'skill', keyword: 'review', page: 2, pageSize: 10 })
  assert.deepEqual(market, { status: 'ok', value: unavailable })
  assert.match(formatPluginCliOutput(market, resourcesCli.find(c => c.id === 'read-market-list')!.output), /market offline/)
  await executeResourcesCli({ action: 'agent-resources-cli.market-list', values: { kind: 'mcp' } }, async command => { seen.push(command); return unavailable })
  assert.deepEqual(seen.at(-1), { action: 'market.list', view: 'acquisition', kind: 'mcp', page: 1, pageSize: 20 })
  assert.equal((await executeResourcesCli({ action: 'agent-resources-cli.market-list', values: { kind: 'other', page: 1, limit: 10 } }, async () => { throw new Error('must not forward') })).status, 'rejected')
  const target = { tool: 'git', repo: '/work/repo', kind: 'pre-commit' }
  assert.equal((await executeHooksCli({ action: 'hook-management-cli.read', values: { target: JSON.stringify(target) } }, async () => { throw new Error('must not forward without key') })).status, 'rejected')
  await executeHooksCli({ action: 'hook-management-cli.read', values: { target: JSON.stringify(target), key: 'pre-commit' } }, async command => { seen.push(command); return { revision: 'one', entries: [] } })
  assert.deepEqual(seen.at(-1), { action: 'hook.native.read', target, key: 'pre-commit' })
  const failed = await executeDesignerCli({ action: 'workflow-designer-cli.scripts', values: { directory: '/work/repo' } }, async command => { seen.push(command); throw new Error('disk read failed') })
  assert.deepEqual(seen.at(-1), { action: 'scripts.overview', directory: '/work/repo' })
  assert.equal(failed.status, 'unknown')
  assert.equal((await executeDesignerCli({ action: 'workflow-designer-cli.read', values: { key: 'a' } }, async () => { throw Object.assign(new Error('not authorized'), { status: 403 }) })).status, 'rejected')

  const chrysInst = { owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' }, name: 'iCode', selected: true, installation: { id: '/opt/icode', kind: 'pyapp', entry: '/opt/icode', target: '/opt/icode', configRoot: '/cfg', version: '0.28.0', checkedAt: '2026-01-01T00:00:00Z', status: 'ready' } }
  const forwarded: unknown[] = []
  const savedCfg = await executeAgentsCli({ action: 'agent-management-cli.config-save', values: { adapter: 'chrys', instance: '/opt/icode', 'expected-revision': 'a'.repeat(64), input: JSON.stringify({ key: 'demo', category: 'model', content: 'id: demo\n' }), 'operation-id': 'cfg-1' } }, async command => {
    forwarded.push(command)
    if (command.action === 'adapter.list') return { adapters: [{ id: 'chrys', toolType: 'icode', actions: ['chrys.configuration.*'] }] }
    if (command.action === 'session.instances') return { instances: [chrysInst] }
    return { document: { revision: 'b'.repeat(64) } }
  })
  assert.equal(savedCfg.status, 'ok')
  assert.deepEqual(forwarded.at(-1), { action: 'adapter.call', adapterId: 'chrys', command: { action: 'chrys.configuration.save', target: { entry: '/opt/icode', target: '/opt/icode', configRoot: '/cfg', version: '0.28.0' }, kind: 'model', key: 'demo', content: 'id: demo\n', expectedRevision: 'a'.repeat(64) } })
  const beforeRetiredRequest = forwarded.length
  const retired = await executeAgentsCli({ action: 'agent-management-cli.icode-write', values: { kind: 'confirm-operation', input: JSON.stringify({ outcome: 'completed', evidence: 'checked', acknowledged: true }), 'operation-id': 'op-1' } }, async command => { forwarded.push(command); return {} })
  assert.equal(retired.status, 'rejected')
  assert.match(JSON.stringify(retired), /已停用|confirm-operation/)
  assert.equal(forwarded.length, beforeRetiredRequest)

  const readOnlyErr = checkedPluginCliResult(await executeAgentsCli({ action: 'agent-management-cli.config-save', values: { adapter: 'pi', 'expected-revision': 'a'.repeat(64), input: JSON.stringify({ key: 'settings', content: '{}' }), 'operation-id': 'op-2' } }, async () => { throw new Error('Pi native configuration is read-only: this CLI version has not been verified') }))
  assert.equal(readOnlyErr.status, 'rejected'); assert.equal(readOnlyErr.status === 'rejected' && readOnlyErr.error.code, 'unsupported')
  const revErr = checkedPluginCliResult(await executeAgentsCli({ action: 'agent-management-cli.config-save', values: { adapter: 'pi', 'expected-revision': 'a'.repeat(64), input: JSON.stringify({ key: 'settings', content: '{}' }), 'operation-id': 'op-3' } }, async () => { throw new Error('Pi 程序或运行环境已变化，请重新读取配置；当前草稿保留') }))
  assert.equal(revErr.status, 'rejected'); assert.equal(revErr.status === 'rejected' && revErr.error.code, 'revision-conflict')

  for (const command of [...agentsCli, ...resourcesCli, ...hooksCli]) {
    assert.ok(JSON.stringify(command.documentation).length <= 128 * 1024)
    if (command.documentation?.actions) {
      const kindOpt = command.definition.options?.find(opt => opt.name === 'kind')
      assert.ok(kindOpt, `${command.id} must declare --kind`)
      assert.equal(kindOpt!.description, `Declared action: ${Object.keys(command.documentation.actions).sort().join(', ')}`)
    }
  }
  assert.equal(agentsCli.length, 28)

  const routeForwarded: unknown[] = []
  const routeForward = async (command: Record<string, unknown>) => { routeForwarded.push(command); return { ok: true, chat: { status: 'idle', messages: [] }, sessions: [] } }
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.native-read', values: { kind: 'history', adapter: 'chrys', instance: '/opt/icode', input: '{"sessionId":"s1"}' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'native.call', owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' }, command: { action: 'native.history', sessionId: 's1' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.native-write', values: { kind: 'send', adapter: 'chrys', instance: '/opt/icode', input: '{"sessionId":"s1","message":"hi"}', 'operation-id': 'nw-1' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'native.call', owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' }, command: { action: 'native.send', sessionId: 's1', message: 'hi' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.chat-read', values: { kind: 'codex-status', instance: 'codex-1' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'adapter.call', adapterId: 'codex', command: { action: 'codex.session.status', id: 'codex-1' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.chat-read', values: { kind: 'pi-status' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'adapter.call', adapterId: 'pi', command: { action: 'chat.status', providerId: 'pi' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.chat-write', values: { kind: 'codex-send', instance: 'codex-1', message: 'hello', 'operation-id': 'cw-1' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'adapter.call', adapterId: 'codex', command: { action: 'codex.session.send', id: 'codex-1', message: 'hello' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.chat-write', values: { kind: 'pi-reset', 'operation-id': 'cw-2' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'adapter.call', adapterId: 'pi', command: { action: 'chat.reset', providerId: 'pi' } })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.work-sessions-read', values: { input: '{"projectId":"proj-1"}' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'work.session.list', projectId: 'proj-1' })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.work-sessions-write', values: { kind: 'resume', input: '{"projectId":"proj-1","associationId":"assoc-1"}', 'operation-id': 'ws-1' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'work.session.resume', projectId: 'proj-1', associationId: 'assoc-1', requestId: 'ws-1' })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.work-sessions-write', values: { kind: 'cleanup', input: '{"projectId":"proj-1"}', 'operation-id': 'ws-2' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'work.session.cleanup', projectId: 'proj-1' })
  assert.equal((await executeAgentsCli({ action: 'agent-management-cli.terminal-launch', values: { adapter: 'chrys', instance: '/opt/icode', directory: '/work/repo', terminal: 'default', 'operation-id': 'tl-1' } }, routeForward)).status, 'ok')
  assert.deepEqual(routeForwarded.at(-1), { action: 'terminal.launch', adapterId: 'chrys', instanceId: '/opt/icode', cwd: '/work/repo', terminal: 'default' })

  const agentCache = createAgentsCliCache()
  let cacheCalls = 0
  const firstAttach = await executeAgentsCli({ action: 'agent-management-cli.attach', values: { adapter: 'pi', instance: 'pi', 'operation-id': 'ag-op-1' } }, async () => { cacheCalls++; return { id: 'pi', attached: true } }, agentCache)
  assert.equal(firstAttach.status, 'ok')
  const replayAttach = await executeAgentsCli({ action: 'agent-management-cli.attach', values: { adapter: 'pi', instance: 'pi', 'operation-id': 'ag-op-1' } }, async () => { cacheCalls++; return { id: 'pi', attached: false } }, agentCache)
  assert.deepEqual(replayAttach, firstAttach)
  assert.equal(cacheCalls, 1)
  const conflictAttach = await executeAgentsCli({ action: 'agent-management-cli.detach', values: { adapter: 'pi', instance: 'pi', 'operation-id': 'ag-op-1' } }, async () => { cacheCalls++; return { id: 'pi', attached: false } }, agentCache)
  assert.equal(conflictAttach.status, 'rejected')
  assert.equal(conflictAttach.status === 'rejected' && conflictAttach.error.code, 'revision-conflict')
  assert.equal(cacheCalls, 1)
  const pendingConfirm = await executeAgentsCli({ action: 'agent-management-cli.icode-write', values: { kind: 'upgrade', version: '0.30.0', 'operation-id': 'ag-op-pending' } }, async () => { cacheCalls++; return { operation: { id: 'up-1', phase: 'pending-confirmation' } } }, agentCache)
  assert.equal(pendingConfirm.status, 'ok')
  assert.equal(agentCache.committed.has('ag-op-pending'), false, 'pending-confirmation must never be cached as committed')
  const needsConfirm = await executeAgentsCli({ action: 'agent-management-cli.native-write', values: { kind: 'send', adapter: 'chrys', instance: '/opt/icode', input: '{"sessionId":"s1","message":"go"}', 'operation-id': 'ag-op-confirm' } }, async () => { cacheCalls++; return { needsConfirmation: true } }, agentCache)
  assert.equal(needsConfirm.status, 'ok')
  assert.equal(agentCache.committed.has('ag-op-confirm'), false, 'needsConfirmation must never be cached as committed')
})
