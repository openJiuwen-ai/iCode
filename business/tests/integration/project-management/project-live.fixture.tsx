// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mountProjectTemplateLibrary } from '../../../domain/collaboration-workflow/src/client/ui/project-template-library.js'
import { mountProjectSessions } from '../../../domain/session-management/src/client/ui/project-sessions.js'
import type { SlotContribution } from '../../../../framework/client/ui/src/contracts/slot-contribution.js'
import { hasDirtyEditors } from '../../../../framework/client/ui/src/edit-state.js'
import { assertCurrentProjectInput } from '@icode-teams/plugin-sdk/foundation/workspace'
import { useSyncExternalStore } from 'react'
import { ExtensionContribution } from '../../../../framework/client/ui/src/components/extension-contribution.js'
import { parseRoute, registeredPages, resolveComposition } from '../../../../framework/client/ui/src/page-registry.js'
import { uiStateRuntime as runtime } from '../../../../framework/client/ui/src/ui-state-runtime.js'
import { syncUiBundles, type UiBundle } from '../../../../framework/client/ui/src/extension-runtime.js'
import { GlobalTools } from '../../../../framework/client/ui/src/components/global-tools.js'
import { BrowserObservationProvider } from '../../../../framework/client/ui/src/browser-observation.js'
import { collaborationAssistant } from '../../../domain/team-collaboration/src/client/ui/assistant-page.js'
import { taskAssistantContributions, taskConfigurationAssistantPage } from '../../../domain/team-collaboration/src/assistant-contributions.js'
import { taskConfigurationPage } from '../../../domain/team-collaboration/src/client/ui/assistant-configuration.js'
import { collaborationAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'
import { accountIdentityState } from '../../../foundation/account-access/src/contract.js'
import { teamSelectionState } from '../../../foundation/team-groups/src/contract.js'
import { projectSelectionState } from '@icode-teams/plugin-sdk/foundation/workspace'
import { mountAssistantProject } from '../../../domain/team-collaboration/src/client/ui/assistant-project.js'
import { installBrowserUiNavigation, navigationLocation, uiNavigation } from '../../../../framework/client/ui/src/ui-navigation.js'
import { installAccountIdentity, uiExtensions as accountExtensions } from '../../../foundation/account-access/src/client/ui/identity-provider.js'
import { installTeamSelection, uiExtensions as teamExtensions } from '../../../foundation/team-groups/src/client/ui/selection-provider.js'
import { installProjectSelection, uiExtensions as projectExtensions } from '../../../foundation/project-management/src/client/ui/selection-provider.js'
import type { UiPluginConfig } from '../../../../framework/client/ui/src/contracts/ui-state.js'
import { UI_REGION_PROBE_API_VERSION, confirmAction, type UiMountContext, type UiPageContext, type UiRegionTab } from '../../../../framework/client/ui/src/contracts/ui.js'
import { createFilePreview } from '../../../../framework/client/ui/src/file-preview/service.js'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountEnterpriseRegion } from '../../../domain/enterprise-connections/src/client/ui/regions.js'
import { LiveProjectHeader } from '../../../foundation/project-management/src/client/ui/project-header.js'
import { LiveProjects, mountAssistantDirectory } from '../../../foundation/project-management/src/client/ui/project-live.js'
import { mountProjectAiGuidePage, mountProjectOverviewAiGuide } from '../../../foundation/project-management/src/client/ui/project-ai-guide.js'
import { mountWorkflowLibrary } from '../../../domain/collaboration-workflow/src/client/ui/workflow-library.js'
import { mountProjectExperience } from '../../../domain/team-collaboration/src/client/ui/project-experience.js'
import { experienceController } from '../../../domain/team-collaboration/src/client/ui/experience-model.js'
import { assistantCapabilities } from '@icode-teams/plugin-sdk/host/assistant'
import { discoverAssistantObjects } from '../../../domain/teams-assistant/src/client/discovery.js'
import { workflowAssistant } from '../../../domain/collaboration-workflow/src/client/ui/assistant-page.js'
import { mountSharedWorkflowLibrary } from '../../../domain/collaboration-workflow/src/client/ui/shared-workflow-library.js'
import { mountAssistantTaskConfiguration } from '../../../domain/team-collaboration/src/client/ui/assistant-configuration.js'
import { mountScopeTaskConfiguration, mountTaskConfigurationCenter } from '../../../domain/team-collaboration/src/client/ui/task-configuration-center.js'
import { mountWorkbench, workbenchContribution } from '../../../domain/team-collaboration/src/client/ui/workbench.js'

export const liveFixtureRegion = 'project.experience'
export async function mountLiveProjectFixture(options: { hostContribution?: boolean; configurationCenter?: boolean; remoteEndpoint?: { id: string; name: string }; overviewRegions?: boolean } = {}) {
  const workflowUi = await import('../../../domain/collaboration-workflow/src/client/ui/index.js')
  const assistantUi = await import('../../../domain/teams-assistant/src/client/ui/index.js')
  const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style)
  document.body.innerHTML = '<div class="framework-root"><header class="application-bar"><div id="header" style="flex:1;min-width:0"></div><div id="actions"></div><div id="global-tools"></div></header><div class="app-shell framework-shell"><div class="shell-workspace"><main class="framework-main native-main"><div class="page-scroll layout-detail" tabindex="0" aria-label="项目正文"><div><article class="native-workspace"><div id="root" class="native-page-mount"></div></article></div></div></main><div id="global-panel" class="global-panel-host"></div></div></div></div>'
  const configs: Record<string, UiPluginConfig> = {}, refreshers: Record<string, () => void> = {}, modules: Record<string, any> = {}
  ;(window as any).fixtureUiModules = modules
  const moduleUrl = (id: string, module: any) => { modules[id] = module; return URL.createObjectURL(new Blob([`const m=globalThis.fixtureUiModules[${JSON.stringify(id)}];export const version=m.version,uiApi=m.uiApi,uiExtensions=m.uiExtensions,contributions=m.contributions;export default m.default;export const mount=m.mount;`], { type:'text/javascript' })) }
  const provider = (id: string, extensions: typeof accountExtensions, install: (config: UiPluginConfig) => void, contributions: any[] = [], mount?: any) => ({ version:'fixture-1',uiApi:'9',uiExtensions:extensions,contributions,mount,default(_ctx:unknown,config:UiPluginConfig) { configs[id]=config;install({...config,onRefresh(listener){refreshers[id]=listener;return config.onRefresh(listener)}});contributions.forEach(config.register) } })
  const projectRegions: SlotContribution[] = [
    { id: 'assistant-directory', slot: 'region', target: 'assistant.project-directory', title: '项目目录准备' },
    { id: 'project-ai-guide', slot: 'region', target: 'project.ai-guide', title: 'AI 指南' },
  ]
  const collaborationRegions: SlotContribution[] = [{ id:'assistant-task-configuration',slot:'region',target:'assistant.task-configuration',title:'任务配置' }, { id:'assistant-project',slot:'region',target:'assistant.project',title:'项目工作' }, ...(options.hostContribution ? [{ id:'project-experience',slot:'region' as const,target:liveFixtureRegion,title:'真实项目任务',routeLifecycle:'retained' as const }] : [])]
  if (options.hostContribution) projectRegions.push({ id:'project-demo',slot:'page',title:'项目',hostPage:'projects',region:'main',workspace:'full',routeLifecycle:'retained' })
  if (options.hostContribution) collaborationRegions.push(workbenchContribution)
  const definitions = [
    ['account-access',provider('account-access',accountExtensions,installAccountIdentity)],
    ['team-groups',provider('team-groups',teamExtensions,installTeamSelection)],
    ['project-management',{ ...provider('project-management',projectExtensions,installProjectSelection,projectRegions,(container:HTMLElement,context:UiMountContext)=>context.contributionId==='project-demo'?mountReact(container,context,<LiveProjects context={context}/>):context.contributionId==='project-ai-guide'?mountProjectAiGuidePage(container,context):mountAssistantDirectory(container,context)), uiApi: UI_REGION_PROBE_API_VERSION }],
    ['team-collaboration',provider('team-collaboration',{provides:[collaborationAssistantPage,taskConfigurationAssistantPage],contributes:taskAssistantContributions,consumes:[accountIdentityState,teamSelectionState,projectSelectionState]},config=>{collaborationAssistant.install(config);taskConfigurationPage.install(config)},collaborationRegions,(container:HTMLElement,context:UiMountContext)=>{ if(context.contributionId==='personal-workbench')return mountWorkbench(container,context);if(context.contributionId==='project-experience'){(window as any).taskEditorContext=context;return mountProjectExperience(container,context)};return context.contributionId==='assistant-task-configuration'?mountAssistantTaskConfiguration(container,context):mountAssistantProject(container,context) })],
    ['collaboration-workflow',provider('collaboration-workflow',workflowUi.uiExtensions,config=>workflowAssistant.install(config),workflowUi.contributions,workflowUi.mount)],
    ['teams-assistant',{...assistantUi,default(ctx:Parameters<typeof assistantUi.default>[0],config:UiPluginConfig){configs['teams-assistant']=config;return assistantUi.default(ctx,config)}}],
  ] as const
  const bundles = definitions.map(([id,module])=>({id,version:module.version,uiApi:module.uiApi,uiExtensions:module.uiExtensions,contributions:module.contributions,module:moduleUrl(id,module)})) as UiBundle[]
  const slots = await syncUiBundles(bundles,undefined,browserObservation)
  ;(window as any).workspaceState = {
    assistantObjects: () => { const state=configs['teams-assistant'].state, account=state.read(accountIdentityState); return discoverAssistantObjects(state,state.discover(assistantCapabilities),account.status==='ready'?account.value.identityRevision:undefined,uiNavigation.current()?.hash??'') },
    resyncBundles: () => syncUiBundles(bundles, undefined, browserObservation),
    navigate: (hash: string) => uiNavigation.go(hash),
    retiredEditor: () => { const captured=(window as any).taskEditorContext as UiMountContext; let error=''; try { assertCurrentProjectInput(captured,{projectId:'project-one',teamId:'team-one',requestIdentity:(captured.regionInput as {requestIdentity:unknown}).requestIdentity}) } catch(cause) { error=cause instanceof Error?cause.message:String(cause) }; return {aborted:captured.signal.aborted,error} },
    refreshAccount: () => configs['account-access'].state.request(accountIdentityState, { type: 'refresh' }),
    recheckAccount: () => refreshers['account-access'](),
    refreshTeam: () => configs['team-groups'].state.request(teamSelectionState, { type: 'refresh' }),
    refreshProject: () => configs['project-management'].state.request(projectSelectionState, { type: 'refresh' }),
    snapshots: () => [accountExtensions, teamExtensions, projectExtensions].map(extension => runtime.read(extension.provides[0])),
  }
  const searchParams = new URLSearchParams(location.search)
  const queryRemoteId = searchParams.get('remoteEndpointId')
  const queryRemoteName = searchParams.get('remoteEndpointName')
  const remoteEndpoint = options.remoteEndpoint ?? (queryRemoteId ? { id: queryRemoteId, name: queryRemoteName ?? queryRemoteId } : undefined)
  const disabledRegions = new Set((searchParams.get('disabledRegions') ?? '').split(',').map(item => item.trim()).filter(Boolean))
  const regionSubscribers = new Set<() => void>()
  const extraDynamicTabs: UiRegionTab[] = []
  let dynamicTabSnapshot: readonly UiRegionTab[] = []
  const notifyRegionChange = () => {
    dynamicTabSnapshot = [...extraDynamicTabs]
    for (const listener of regionSubscribers) listener()
  }
  const hasRegion = (target: string) => {
    if (disabledRegions.has(target)) return false
    if (target === 'project.overview.ai-guide' || target === 'project.overview.domains' || target === 'project.overview.quality' || target === 'project.overview.environments') {
      return Boolean(options.overviewRegions || searchParams.get('overviewRegions') === '1')
    }
    return ['project.ai-guide', 'project.blueprint', 'project.architecture', 'project.testing', 'project.cicd', 'project.environments', 'project.sessions', 'project.session-assistant', 'project.workflow-library', 'project.task-configuration', 'project.repository-picker', 'project.template-library', 'shared.workflow-library', liveFixtureRegion].includes(target)
  }
  ;(window as any).fixtureRegions = {
    setDisabled(targets: string[]) {
      disabledRegions.clear()
      for (const t of targets) disabledRegions.add(t)
      notifyRegionChange()
    },
    setDynamicTabs(tabs: Array<{ key: string; title: string; text: string }>) {
      extraDynamicTabs.length = 0
      for (const tab of tabs) {
        extraDynamicTabs.push({
          key: tab.key,
          title: tab.title,
          mount(host) {
            const el = document.createElement('section')
            el.setAttribute('aria-label', tab.title)
            el.textContent = tab.text
            host.append(el)
            return () => el.remove()
          },
        })
      }
      notifyRegionChange()
    },
  }
  const context: UiMountContext = {
    state: configs['project-management'].state, navigation: uiNavigation, route: navigationLocation(location.hash),
    device: 'local', ...(remoteEndpoint ? { remoteEndpoint } : {}), preview: false, contributionId: 'project-live-fixture', signal: new AbortController().signal,
    observation: browserObservation, setDirty: dirty => { document.body.dataset.dirty = String(dirty) }, reportError: error => { throw error },
    appearance: { mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', subscribe(listener) { const observer = new MutationObserver(listener); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); return () => observer.disconnect() } },
    regions: {
      has: hasRegion,
      observe(target) {
        return {
          read: () => hasRegion(target),
          subscribe(listener) { regionSubscribers.add(listener); return () => { regionSubscribers.delete(listener) } },
        }
      },
      subscribe(listener) { regionSubscribers.add(listener); return () => { regionSubscribers.delete(listener) } },
      tabs(target) {
        return {
          read: () => target === 'project.tabs' ? dynamicTabSnapshot : [],
          subscribe(listener) { regionSubscribers.add(listener); return () => { regionSubscribers.delete(listener) } },
        }
      },
      mount(container, request) {
      if (disabledRegions.has(request.target)) throw new Error(`Region ${request.target}: expected one provider, found 0`)
      const child = { ...context, ...request.context, regionInput: request.input, emitIntent: request.onIntent, ...([liveFixtureRegion,'project.task-configuration'].includes(request.target)?{state:configs['team-collaboration'].state}:['project.workflow-library','shared.workflow-library'].includes(request.target)?{state:configs['collaboration-workflow'].state}:{}) }
      if (request.target === 'project.ai-guide') return mountProjectAiGuidePage(container, child)
      if (request.target === 'project.blueprint' || request.target === 'project.architecture' || request.target === 'project.testing' || request.target === 'project.cicd') {
        const section = document.createElement('section')
        const title = request.target === 'project.blueprint' ? '业务蓝图' : request.target === 'project.architecture' ? '架构蓝图' : request.target === 'project.cicd' ? 'CI/CD' : '质量看护'
        section.setAttribute('aria-label', title)
        section.dataset.regionInput = JSON.stringify(request.input)
        section.textContent = title
        container.append(section)
        return () => section.remove()
      }
      if (request.target === 'project.sessions') return mountProjectSessions(container, child)
      if (request.target === 'project.repository-picker') return mountEnterpriseRegion(container, { ...child, contributionId: 'repository-picker' })
      if (request.target === 'project.template-library') return mountProjectTemplateLibrary(container, child)
      if (request.target === 'shared.workflow-library') return mountSharedWorkflowLibrary(container, child)
      if (request.target === 'project.workflow-library') return mountWorkflowLibrary(container, child)
      if (request.target === 'project.task-configuration') return mountScopeTaskConfiguration(container, child)
      if (request.target === 'project.overview.ai-guide' || request.target === 'project.overview.domains' || request.target === 'project.overview.quality' || request.target === 'project.overview.environments') {
        const enableOverviewRegions = options.overviewRegions || new URLSearchParams(location.search).get('overviewRegions') === '1'
        if (!enableOverviewRegions) throw new Error(`Region ${request.target}: expected one provider, found 0`)
        if (request.target === 'project.overview.ai-guide') return mountProjectOverviewAiGuide(container, child)
        const titles: Record<string, { id: string; label: string; cap?: string }> = {
          'project.overview.domains': { id: 'domains', label: '业务域进展' },
          'project.overview.quality': { id: 'quality', label: '质量门禁', cap: 'testcase.use' },
          'project.overview.environments': { id: 'environments', label: '项目环境', cap: 'env.use' },
        }
        const meta = titles[request.target]!
        let section: HTMLElement | undefined
        const renderStub = (req: typeof request) => {
          const input = (req.input ?? {}) as { capabilities?: string[]; autoHideWhenEmpty?: boolean }
          const hasCap = !meta.cap || !Array.isArray(input.capabilities) || input.capabilities.includes(meta.cap)
          const emptyCaps = new URLSearchParams(location.search).get('emptyCaps') === '1'
          const visible = hasCap && !(emptyCaps && input.autoHideWhenEmpty && meta.cap)
          req.onIntent?.({ type: 'overview.card-visibility', cardId: meta.id, visible })
          if (!visible) {
            section?.remove()
            section = undefined
            return
          }
          if (!section) {
            section = document.createElement('section')
            section.setAttribute('aria-label', meta.label)
            const heading = document.createElement('h3')
            heading.textContent = meta.label
            section.append(heading)
            container.append(section)
          }
        }
        renderStub(request)
        return Object.assign(() => { section?.remove(); section = undefined }, { update: renderStub })
      }
      if (request.target === 'task.external-records') throw new Error('Region task.external-records: expected one provider, found 0')
      if (request.target !== liveFixtureRegion) throw new Error(`Unexpected region ${request.target}`)
      const abort = new AbortController(), listeners = new Set<() => void>()
      const preview = location.search.includes('experience=real'), live = location.search.includes('experience=live')
      const projectInput = (value: unknown) => {
        if (!preview) return value
        const input = value as { project: object }, scene = new URLSearchParams(location.search).get('scene') || 'empty'
        return { ...input, project: scene === 'normal' || scene === 'trial' ? { ...input.project, id: 'teams' } : input.project, scene }
      }
      let current = request, snapshot = { context: { ...request.context, preview, state: configs['team-collaboration'].state }, input: projectInput(request.input) }
      const counts = (window as any).regionLifecycle ??= { mounts: 0, disposals: 0, updates: 0 }
      counts.mounts++
      let cleanup: () => void
      if (preview || live) {
        if (preview && new URLSearchParams(location.search).get('scene') === 'trial') experienceController('teams').change(state => { state.tasks[0].id = 'trial-probe'; state.tasks[0].purpose = 'template-trial'; state.selectedTask = 'trial-probe' })
        cleanup = mountProjectExperience(container, { ...child, preview, signal: AbortSignal.any([child.signal, abort.signal]), regionInput: snapshot.input,
          inputs: { read: () => snapshot, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } }, emitIntent: intent => current.onIntent?.(intent) })
      } else {
        const pre = document.createElement('pre'); pre.dataset.region = liveFixtureRegion; pre.textContent = JSON.stringify(request.input); container.append(pre)
        cleanup = () => pre.remove()
      }
      ;(window as any).configureProjectDirectory = () => current.onIntent?.({ type: 'experience.configure-path' })
      return Object.assign(() => { counts.disposals++; abort.abort(); listeners.clear(); cleanup() }, { update(next: typeof request) {
        counts.updates++; current = next; snapshot = { context: { ...next.context, preview, state: configs['team-collaboration'].state }, input: projectInput(next.input) }
        const pre = container.querySelector('pre'); if (pre) pre.textContent = JSON.stringify(next.input)
        for (const listener of listeners) listener()
      } })
    } },
  }
  context.filePreview = createFilePreview({ ...context, observation: browserObservation }, UI_REGION_PROBE_API_VERSION)
  mountReact(document.getElementById('header')!, context, <LiveProjectHeader />)
  mountReact(document.getElementById('actions')!, context, <LiveProjectHeader actions />)
  mountReact(document.getElementById('global-tools')!,context,<BrowserObservationProvider value={browserObservation}><GlobalTools slots={slots} panelHost={document.getElementById('global-panel')} preview={false} /></BrowserObservationProvider>)
  let dispose: (() => void) | undefined
  let partition = ''
  installBrowserUiNavigation({
    prepare: runtime.prepareNavigation.bind(runtime), dirty: () => options.hostContribution ? hasDirtyEditors() : document.body.dataset.dirty === 'true', confirm: () => !(options.hostContribution ? hasDirtyEditors() : document.body.dataset.dirty === 'true') ? Promise.resolve(true) : confirmAction({title:'放弃未保存的更改？',message:'离开将卸载当前页面，未保存的更改会丢失。',confirmText:'放弃并离开',cancelText:'继续编辑'}),
    failed: error => { const alert = document.createElement('p'); alert.setAttribute('role', 'alert'); alert.textContent = error instanceof Error ? error.message : String(error); document.getElementById('root')!.append(alert) },
    accept: route => {
      if (options.hostContribution) return;
      const inputs = runtime.context(), configurationCenter = options.configurationCenter || route.hash.startsWith('#extension/team-collaboration/task-configuration-center'), next = JSON.stringify([inputs,configurationCenter]);
      if (partition !== next || !dispose) { dispose?.(); partition = next; Object.assign(context, inputs, { route }); dispose = configurationCenter ? mountTaskConfigurationCenter(document.getElementById('root')!, {...context,state:configs['team-collaboration'].state}) : mountReact(document.getElementById('root')!, context, <LiveProjects context={{ ...context }} />) }
    },
  })
  if (options.hostContribution) {
    function HostedProject() {
      useSyncExternalStore(runtime.subscribe, runtime.version)
      const current = useSyncExternalStore(uiNavigation.subscribe, uiNavigation.current) ?? navigationLocation(location.hash)
      const route = parseRoute(current.hash)
      const inputs: UiPageContext = { ...runtime.context(), device: 'local', ...(remoteEndpoint ? { remoteEndpoint } : {}), preview: false, route: current, tab: route.tab, objectId: route.objectId }
      const page = registeredPages(slots, inputs).find(item => item.id === route.path)
      return <BrowserObservationProvider value={browserObservation}>{resolveComposition(page, route, slots, inputs).entries.map(entry => <ExtensionContribution key={`${entry.item.bundleId}:${entry.item.id}`} entry={entry} />)}</BrowserObservationProvider>
    }
    mountReact(document.getElementById('root')!, context, <HostedProject />)
  }
}
