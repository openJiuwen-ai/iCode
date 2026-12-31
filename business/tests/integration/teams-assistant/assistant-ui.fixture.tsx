// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mountProjectSessions } from '../../../domain/session-management/src/client/ui/project-sessions.js'
import { taskAssistantContributions, taskConfigurationAssistantPage } from '../../../domain/team-collaboration/src/assistant-contributions.js'
import { projectAssistantContributions } from '../../../foundation/project-management/src/assistant-contributions.js'
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import * as assistant from '../../../domain/teams-assistant/src/client/ui/index.js'
import { mountAssistantProject, mountProjectSessionAssistant } from '../../../domain/team-collaboration/src/client/ui/assistant-project.js'
import { accountIdentityState } from '../../../foundation/account-access/src/contract.js'
import { type AssistantObject, type AssistantRegionInput } from '@icode-teams/plugin-sdk/host/assistant'
import { projectAssistantPage } from '@icode-teams/plugin-sdk/foundation/workspace'
import { collaborationAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'
import { ConfigurationSessionPanel } from '@icode-teams/internal-collab-ui/assistant'
import { GlobalTools } from '../../../../framework/client/ui/src/components/global-tools.js'
import { BrowserObservationProvider } from '../../../../framework/client/ui/src/browser-observation.js'
import { syncUiBundles, type UiBundle } from '../../../../framework/client/ui/src/extension-runtime.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { uiNavigation, installBrowserUiNavigation } from '../../../../framework/client/ui/src/ui-navigation.js'
import { uiStateRuntime } from '../../../../framework/client/ui/src/ui-state-runtime.js'
import { teamsTheme } from '../../../../framework/client/ui/src/theme.js'
import type { UiPluginConfig } from '../../../../framework/client/ui/src/contracts/ui-state.js'
import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import { teamSelectionState } from '../../../foundation/team-groups/src/contract.js'
import { projectSelectionState } from '@icode-teams/plugin-sdk/foundation/workspace'
import { collaborationAssistant } from '../../../domain/team-collaboration/src/client/ui/assistant-page.js'

const w = window as any

export function startConfigurationSessionFixture() {
  let lifecycle = new AbortController()
  const receipt = (requestId: string, title: string, start = 'started', extra: Record<string, unknown> = {}) => ({ requestId, title, createdAt: '2026-11-07T00:00:00Z', preparation: 'prepared', context: start === 'started' ? 'loaded' : start === 'unknown' ? 'unknown' : 'pending', start, opened: start === 'started', ...(start === 'started' ? { native: { sessionId: 'native-' + requestId } } : {}), ...extra })
  const state = w.configuration = {
    calls: [] as Array<Record<string, any>>,
    sessions: { a: [receipt('original-a', '连接配置原会话')], b: [] } as Record<string, any[]>,
    callbacks: [] as string[],
    intents: [] as unknown[],
    held: undefined as (() => void) | undefined,
    hold: false,
    listGates: {} as Record<string, (() => void) | undefined>,
    holdList: false,
    holdStart: false,
    getStart: 'unknown',
    failNext: false,
    failNextHttp: undefined as { status: number; message: string } | undefined,
    optionsOverride: undefined as Record<string, unknown> | undefined,
    objectOverride: undefined as Record<string, unknown> | undefined,
  }
  const execute = async (input: Record<string, any>, _signal: AbortSignal) => {
    state.calls.push(input)
    const target = input.target.id as 'a' | 'b'
    if (input.action === 'assistant.session.options') {
      return state.optionsOverride ?? { title: `配置 ${target}`, canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode', roleName: '配置助手', modelName: '受控模型' } }
    }
    if (input.action === 'assistant.session.list') { const sessions = [...state.sessions[target]]; if (state.holdList) await new Promise<void>(resolve => { state.listGates[target] = resolve }); return { sessions, hasMore: false } }
    if (input.action === 'assistant.session.prepare') {
      if (state.hold) await new Promise<void>(resolve => { state.held = resolve })
      if (state.failNextHttp) {
        const failure = state.failNextHttp
        state.failNextHttp = undefined
        throw Object.assign(new Error(failure.message), { status: failure.status })
      }
      if (state.failNext) { state.failNext = false; throw new Error('请求结果待核对') }
      return receipt(input.requestId, `配置 ${target}`, 'not-started')
    }
    if (input.action === 'assistant.session.abandon') {
      const list = state.sessions[target] ?? []
      const idx = list.findIndex(item => item.requestId === input.requestId)
      const abandoned = receipt(input.requestId, idx >= 0 ? list[idx].title : `配置 ${target}`, 'failed', { abandoned: true, canAbandon: undefined, diagnostic: '已由用户放弃该未决配置请求' })
      if (idx >= 0) list[idx] = abandoned
      return abandoned
    }
    if (input.action === 'assistant.session.start' || input.action === 'assistant.session.resume') { if (state.holdStart) await new Promise<void>(resolve => { state.held = resolve }); return receipt(input.requestId, `配置 ${target}`) }
    if (input.action === 'assistant.session.get') return receipt(input.requestId, `配置 ${target}`, state.getStart)
    throw new Error('Unexpected controlled configuration action')
  }
  const context = { signal: lifecycle.signal, emitIntent: (intent: unknown) => state.intents.push(intent) } as unknown as UiMountContext
  function Frame() {
    const [signal, setSignal] = useState(lifecycle.signal)
    w.replaceConfigurationSignal = () => { lifecycle.abort(); lifecycle = new AbortController(); setSignal(lifecycle.signal) }
    const [selection, setSelection] = useState({ id: 'a', mode: 'default' as 'default' | 'new' })
    w.selectConfiguration = (id: string, mode: 'default' | 'new' = 'default') => setSelection({ id, mode })
    const request: AssistantRegionInput = { schema: 'teams-assistant-view-v1', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` }, query: '', mine: false, view: 'launch', mode: selection.mode, object: { capability: 'fixture.configuration', key: selection.id, title: `配置 ${selection.id}`, kind: 'configuration', region: 'assistant.configuration', input: { target: { id: selection.id } }, access: { view: true, modify: true, sessions: true, records: false, launch: true }, ...(state.objectOverride ?? {}) } as AssistantObject }
    return <ConfigProvider theme={globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? { token: { motion: false } } : undefined}><ConfigurationSessionPanel presentation="inline" context={{ ...context, signal }} request={request} execute={execute} onSession={id => state.callbacks.push(id)} /></ConfigProvider>
  }
  createRoot(document.getElementById('root')!).render(<StrictMode><Frame /></StrictMode>)
}
let identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` }, epoch = 1
let readOnly = false
let visibleMembers: Array<{ id: string; name: string }> = []
let account: ReturnType<UiPluginConfig['provide']>, project: ReturnType<UiPluginConfig['provide']>, collaboration: ReturnType<UiPluginConfig['provide']>
const objects = new Map<string, AssistantObject>()
let fixtureProjectId = 'isolated-project'
function target(taskId?: string, nodeId?: string): AssistantObject {
  const projectId = fixtureProjectId
  return { capability: 'team-collaboration.task-work', key: JSON.stringify([projectId, taskId, taskId ? nodeId : undefined]), title: taskId ? `任务 ${taskId}${nodeId ? ` · ${nodeId}` : ''}` : '隔离项目', kind: taskId ? nodeId ? 'node' : 'task' : 'project', access: { view: true, modify: !readOnly, sessions: true, records: true, launch: !readOnly }, reason: readOnly ? '公开只读' : undefined, region: 'assistant.project', input: {
    projectId, projectName: '隔离项目', access: readOnly ? 'public' : 'member', ...(taskId ? { taskId, ...(nodeId ? { nodeId } : {}) } : {}),
    experience: { schema: 'project-experience-v1', project: { id: projectId, teamId: 'team', name: '隔离项目', teamName: 'Team', description: '', repository: '', repositoryUrl: '', ownerId: identity.subject, isPublic: false, localPath: '/new-project-root' }, actor: { id: identity.subject, name: identity.subject }, members: [{ id: identity.subject, name: identity.subject }, ...visibleMembers], access: readOnly ? 'public' : 'member', page: 'workspace', scene: 'normal', taskId, nodeId },
  } }
}
function publish() {
  const route = uiNavigation.current(), params = route?.params ?? {}
  let object: AssistantObject | null = route?.path === 'projects' ? target(params.task, params.node) : null
  if (object) objects.set(object.key, object)
  const value = { identityRevision: `identity-${epoch}`, routeHash: route?.hash ?? '#projects', object }
  collaboration.publish(value)
  project.publish({ ...value, object: route?.path === 'settings' ? { ...target(), capability: 'project-management.project-reading', key: 'configuration', title: '项目设置', kind: 'configuration', access: { view: true, modify: false, sessions: true, records: true, launch: false }, reason: '当前配置未提供处理能力' } : null })
}
function moduleUrl(id: string, module: unknown) {
  w.modules[id] = module
  return URL.createObjectURL(new Blob([`const m=globalThis.modules[${JSON.stringify(id)}];export const version=m.version,uiApi=m.uiApi,uiExtensions=m.uiExtensions;export default m.default;export const mount=m.mount;`], { type: 'text/javascript' }))
}
export async function startAssistantFixture(options: { projectId?: string; assistantModule?: string; projectModule?: string } = {}) {
  if (options.projectId) fixtureProjectId = options.projectId
  const assistantUi: typeof assistant = options.assistantModule ? await import(options.assistantModule) : assistant
  const projectUi: { mountAssistantProject: typeof mountAssistantProject } = options.projectModule ? await import(options.projectModule) : { mountAssistantProject }
  const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style)
  w.modules = {}; w.mounts = { tool: 0, provider: 0, cleaned: 0 }
  const accountModule = { version: '1', uiApi: '9' as const, contributions: [], uiExtensions: { provides: [accountIdentityState], consumes: [] }, default(_ctx: unknown, config: UiPluginConfig) { account = config.provide(accountIdentityState); account.publish({ identity, identityRevision: `identity-${epoch}` }) } }
  const projectModule = { version: '1', uiApi: '9' as const, contributions: [], uiExtensions: { provides: [projectAssistantPage], contributes: projectAssistantContributions, consumes: [accountIdentityState] }, default(_ctx: unknown, config: UiPluginConfig) { project = config.provide(projectAssistantPage); project.publish(null) } }
  const providerSlots = [{ id: 'assistant-project', slot: 'region' as const, title: '项目工作', target: 'assistant.project' }]
  const provider = (version = '1') => ({ version, uiApi: '9', uiExtensions: { provides: [collaborationAssistantPage, taskConfigurationAssistantPage], contributes: taskAssistantContributions, consumes: [accountIdentityState] }, default(_ctx: unknown, config: UiPluginConfig) { collaboration = config.provide(collaborationAssistantPage); collaboration.publish(null); config.provide(taskConfigurationAssistantPage).publish(null); providerSlots.forEach(config.register) }, mount(container: HTMLElement, context: any) { w.mounts.provider++; const stop = projectUi.mountAssistantProject(container, context); return () => { w.mounts.cleaned++; stop() } } })
  const tool = { ...assistantUi, mount(container: HTMLElement, context: any) { w.mounts.tool++; return assistantUi.mount(container, context) } }
  const sessionSlots = [{ id: 'project-sessions', slot: 'region' as const, title: '项目会话', target: 'project.sessions' }]
  const sessionModule = { version: '1', uiApi: '9' as const, contributions: sessionSlots, uiExtensions: {provides: [], consumes: [accountIdentityState]}, default(_ctx: unknown, config: UiPluginConfig) { sessionSlots.forEach(config.register) }, mount: mountProjectSessions }
  const directorySlots = [{ id: 'project-directory', slot: 'region' as const, title: '项目目录', target: 'assistant.project-directory' }]
  const directoryModule = {
    version: '1', uiApi: '9' as const, contributions: directorySlots, uiExtensions: { provides: [], consumes: [accountIdentityState] },
    default(_ctx: unknown, config: UiPluginConfig) { directorySlots.forEach(config.register) },
    mount(container: HTMLElement, context: any) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = '保存本机目录'
      button.onclick = () => context.emitIntent?.({ type: 'assistant.configured' })
      container.append(button)
      return () => container.replaceChildren()
    },
  }
  let bundles: UiBundle[] = [
    { id: 'session-management', ...sessionModule, module: moduleUrl('session-management', sessionModule) },
    { id: 'account-access', ...accountModule, module: moduleUrl('account-access', accountModule) },
    { id: 'project-management', ...projectModule, module: moduleUrl('project-management', projectModule) },
    { id: 'project-directory', ...directoryModule, module: moduleUrl('project-directory', directoryModule) },
    { id: 'team-collaboration', uiApi: '9', version: '1', contributions: providerSlots, uiExtensions: provider().uiExtensions, module: moduleUrl('team-collaboration', provider()) },
    { id: 'teams-assistant', uiApi: '9', version: assistantUi.version, contributions: assistantUi.contributions, uiExtensions: assistantUi.uiExtensions, module: moduleUrl('teams-assistant', tool) },
  ]
  let slots = await syncUiBundles(bundles, undefined, browserObservation)
  installBrowserUiNavigation({ prepare: uiStateRuntime.prepareNavigation.bind(uiStateRuntime), dirty: () => false, confirm: async () => true, accept: () => publish(), failed: error => { w.navigationFailure = String(error) } })
  function Frame() {
    const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null), [revision, setRevision] = useState(0), [dark, setDark] = useState(false)
    w.refreshSlots = () => setRevision(value => value + 1)
    w.switchIdentity = (subject: string, service = 'a') => { identity = { ...identity, subject, serviceBindingId: `sha256:${service.repeat(64)}` }; epoch++; account.publish({ identity, identityRevision: `identity-${epoch}` }); publish() }
    w.replaceProvider = async () => { const replacement = provider('2'); bundles = bundles.map(bundle => bundle.id === 'team-collaboration' ? { ...bundle, version: '2', module: moduleUrl('team-collaboration-v2', replacement) } : bundle); slots = await syncUiBundles(bundles, undefined, browserObservation); publish(); w.refreshSlots() }
    w.removeProvider = async () => { bundles = bundles.filter(bundle => bundle.id !== 'team-collaboration'); slots = await syncUiBundles(bundles, undefined, browserObservation); project.publish(null); w.refreshSlots() }
    w.publicView = (supportsSessions = true) => {
      readOnly = true; publish()
      if (!supportsSessions) {
        const route = uiNavigation.current()!, object = target(route.params.task, route.params.node)
        collaboration.publish({ identityRevision: `identity-${epoch}`, routeHash: route.hash, object: { ...object, access: { ...object.access, sessions: false } } })
      }
    }
    w.setVisibleMembers = (members: Array<{ id: string; name: string }>) => { visibleMembers = members; publish() }
    w.setScope = async (scope: { kind: string; taskId?: string; nodeId?: string }, access = 'owner') => { readOnly = access === 'public'; const params = new URLSearchParams(); if (scope.kind !== 'project' && scope.taskId) params.set('task',scope.taskId); if (scope.kind === 'node' && scope.nodeId) params.set('node',scope.nodeId); await uiNavigation.go(`#projects${params.size ? '?'+params : ''}`); publish() }
    w.conflict = () => { const object = target(); project.publish({ identityRevision: `identity-${epoch}`, routeHash: uiNavigation.current()!.hash, object: { ...object, capability: 'project-management.project-reading', kind: 'configuration', access: { ...object.access, modify: false, launch: false }, key: 'conflict' } }) }
    return <BrowserObservationProvider value={browserObservation}><ConfigProvider theme={teamsTheme(dark ? 'dark' : 'light')}><div className="framework-root" data-revision={revision} style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><header className="application-bar" style={{ flexShrink: 0 }}><a href="#projects?task=first&node=node-a">任务一</a><a href="#projects?task=second&node=node-b">任务二</a><a href="#projects">项目概览</a><a href="#settings">项目设置</a><a href="#configuration">任务配置</a><a href="#account">个人资料</a><button onClick={() => { document.documentElement.dataset.theme = dark ? 'light' : 'dark'; setDark(!dark) }}>切换主题</button><GlobalTools slots={slots} panelHost={panelHost} preview={false} /></header><div className="shell-workspace" style={{ flex: 1, minHeight: 0 }}><main className="framework-main"><p>页面正文</p></main><div className="global-panel-host" ref={setPanelHost} /></div></div></ConfigProvider></BrowserObservationProvider>
  }
  createRoot(document.getElementById('root')!).render(<Frame />)
  await uiNavigation.go(location.hash || '#projects?task=first&node=node-a', { replace: true }); publish()
}

export async function mountExperienceWithAssistant(element: HTMLElement, context: UiMountContext) {
  const { mountProjectExperience } = await import('../../../domain/team-collaboration/src/client/ui/project-experience.js')
  const input = context.regionInput as any, identity = input.requestIdentity, configs: Record<string, UiPluginConfig> = {}
  const fixed = (id: string, ref: any, value: unknown, consumes: any[] = []) => ({ version:'fixture-1',uiApi:'9',contributions:[],uiExtensions:{provides:[ref],consumes},default(_ctx:unknown,config:UiPluginConfig){configs[id]=config;config.provide(ref).publish(value)} })
  const account=fixed('account-access',accountIdentityState,{identity,identityRevision:'fixture-identity'})
  const team=fixed('team-groups',teamSelectionState,{identity,identityRevision:'fixture-identity',selectionRevision:'fixture-team',teamId:input.project.teamId,teams:[]},[accountIdentityState])
  const project=fixed('project-management',projectSelectionState,{identity,identityRevision:'fixture-identity',teamSelectionRevision:'fixture-team',teamId:input.project.teamId,scope:{projectId:input.project.id,teamId:input.project.teamId,projectRevision:1,rolesRevision:0,access:input.access==='public'?'public':'member',capabilities:input.access==='public'?[]:input.access==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:input.access!=='public',manage:input.access==='owner',loadContext:input.access!=='public'}}},[accountIdentityState,teamSelectionState])
  const slots=[{id:'assistant-project',slot:'region' as const,target:'assistant.project',title:'项目工作'}]
  const collaboration={version:'fixture-1',uiApi:'9',contributions:slots,uiExtensions:{provides:[collaborationAssistantPage,taskConfigurationAssistantPage],contributes:taskAssistantContributions,consumes:[accountIdentityState,teamSelectionState,projectSelectionState]},default(_ctx:unknown,config:UiPluginConfig){configs['team-collaboration']=config;collaborationAssistant.install(config);config.provide(taskConfigurationAssistantPage).publish(null);slots.forEach(config.register)},mount:mountAssistantProject}
  w.modules={}
  const definitions=[['account-access',account],['team-groups',team],['project-management',project],['team-collaboration',collaboration],['teams-assistant',assistant]] as const
  const bundles=definitions.map(([id,module])=>({id,version:module.version,uiApi:module.uiApi,uiExtensions:module.uiExtensions,contributions:module.contributions,module:moduleUrl(id,module)})) as UiBundle[]
  const contributions=await syncUiBundles(bundles,undefined,browserObservation)
  installBrowserUiNavigation({prepare:uiStateRuntime.prepareNavigation.bind(uiStateRuntime),dirty:()=>false,confirm:async()=>true,accept:()=>{},failed:error=>context.reportError?.(error)})
  await uiNavigation.go(location.hash||'#projects',{replace:true})
  const header=document.createElement('header'),work=document.createElement('div'),main=document.createElement('main'),body=document.createElement('div'),panel=document.createElement('div')
  element.className='framework-root';header.className='application-bar';work.className='shell-workspace';main.className='framework-main';main.style.overflow='auto';panel.className='global-panel-host';main.append(body);work.append(main,panel);element.append(header,work)
  const child={...context,state:configs['team-collaboration'].state,route:uiNavigation.current()!,navigation:uiNavigation}
  const stop=context.contributionId === 'project-session-assistant' ? mountProjectSessionAssistant(body,{...child,regionInput:{projectId:input.project.id,projectName:input.project.name,access:input.access,members:input.members,requestIdentity:identity}}) : mountProjectExperience(body,child)
  const root=createRoot(header);root.render(<BrowserObservationProvider value={browserObservation}><ConfigProvider theme={teamsTheme('light')}><GlobalTools slots={contributions} panelHost={panel} preview={!!context.preview}/></ConfigProvider></BrowserObservationProvider>)
  return ()=>{stop();root.unmount()}
}

export async function startProjectSessionAssistantFixture() {
  const input = target().input.experience
  const context = { contributionId: 'project-session-assistant', signal: new AbortController().signal, regionInput: { ...input as object, requestIdentity: identity }, appearance: {mode: () => 'light', subscribe: () => () => {}}, setDirty() {} } as unknown as UiMountContext
  await mountExperienceWithAssistant(document.getElementById('root')!, context)
}
