// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { UiStateRuntime } from '../../../../framework/client/ui/src/ui-state-runtime.js'
import { accountIdentityState } from '../../../foundation/account-access/src/contract.js'
import { teamSelectionState } from '../../../foundation/team-groups/src/contract.js'
import { connectionAssistant } from '../../../domain/enterprise-connections/src/client/ui/assistant.js'
import { enterpriseAssistantPage } from '../../../domain/enterprise-connections/src/assistant-contributions.js'
import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { mountEnterpriseRegion } from '../../../domain/enterprise-connections/src/client/ui/regions.js'
import { mountProjectExperience } from '../../../domain/team-collaboration/src/client/ui/project-experience.js'
import { projectStateFixture } from '../project-management/project-state.fixture.js'
import { registeredPages, resolveComposition, pageRouteHash } from '../../../../framework/client/ui/src/page-registry.js'
export const enterpriseFixtureIdentity = { contractVersion: 1 as const, subject: 'author', serviceBindingId: `sha256:${'a'.repeat(64)}` }
export async function mountEnterpriseFixture() {
  const search = new URLSearchParams(location.search), mode = search.has('dark') ? 'dark' : 'light'
  document.documentElement.dataset.theme = mode
  const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style)
  document.body.innerHTML = '<div class="page-scroll"><div id="root"></div></div><pre id="intent"></pre>'
  const context: UiMountContext = { device: 'local', preview: false, contributionId: search.has('connections') ? 'enterprise-connections-page' : search.has('repositories') ? 'repository-picker' : 'project-source-picker', signal: new AbortController().signal, observation: browserObservation, setDirty: () => {}, reportError: error => { throw error }, appearance: { mode: () => mode, subscribe: () => () => {} }, regionInput: { schema: 'project-source-picker-v1', projectId: 'project-a', teamId: 'team-a', repositories: search.has('multi') ? [{ repositoryId: 'project-repo-a', identity: 'github.com/org/repo' }, { repositoryId: 'project-repo-b', identity: 'github.com/org/other' }] : undefined, readonly: false, taskRefs: [], requestIdentity: enterpriseFixtureIdentity }, emitIntent: intent => { document.getElementById('intent')!.textContent = JSON.stringify(intent) } }
  if (!search.has('connections')) context.state=projectStateFixture(enterpriseFixtureIdentity,'team-a','project-a')
  if(new URLSearchParams(location.search).has('connections')) {
    const ui=await import('../../../domain/enterprise-connections/src/client/ui/index.js'),slots=ui.contributions.map(item=>({...item,bundleId:'enterprise-connections'})),navigation={device:'local' as const,preview:false}
    const runtime = new UiStateRuntime()
    const account = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] })
    account.provide(accountIdentityState).publish({ identity: enterpriseFixtureIdentity, identityRevision: 'fixture-identity' }); runtime.activate(account)
    const team = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] }), owner = team.provide(teamSelectionState)
    let revision = 0
    const select = (teamId?: string) => owner.publish({ identity: enterpriseFixtureIdentity, identityRevision: 'fixture-identity', selectionRevision: `team-${++revision}`, teamId, teams: teamId ? [{ id: teamId, name: teamId, ownerUserId: 'author', ownerUsername: 'Author', myRole: 'owner', createdAt: '2026-11-09', memberCount: 1 }] : [] })
    select(search.has('no-team') ? undefined : 'team-a'); runtime.activate(team)
    const lease = runtime.prepare('enterprise-connections', ui.uiExtensions)
    connectionAssistant.install({ signal: lease.controller.signal, state: lease.access, observation: browserObservation, provide: lease.provide.bind(lease), register: () => () => {}, onRefresh: lease.onRefresh.bind(lease), navigate: { go: async () => true }, navigation: lease.navigation.bind(lease) })
    runtime.activate(lease)
    context.state = lease.access; context.route = { hash: '#connections', path: 'connections', params: {} }
    Object.assign(window, { selectEnterpriseTeam: select, enterpriseAssistantSnapshot: () => runtime.read(enterpriseAssistantPage) })
    const pages=registeredPages(slots,navigation),nav=document.createElement('nav');nav.setAttribute('aria-label','应用导航')
    for(const page of pages){const link=document.createElement('a');link.textContent=page.title;link.href=pageRouteHash(page,navigation);link.dataset.group=page.groupId;nav.append(link)}
    document.getElementById('root')!.before(nav)
    const composition=resolveComposition(pages.find(page=>page.route==='connections'),{path:'connections'},slots,navigation)
    if(composition.issue||composition.entries.length!==1)throw new Error(composition.issue||'企业连接缺少唯一主内容')
    return ui.mount(document.getElementById('root')!,{...context,...composition.entries[0].context,regionInput:undefined,contributionId:composition.entries[0].item.id})
  }
  if (new URLSearchParams(location.search).has('workspace')) {
    context.regions = { mount(container, request) {
      if (request.target !== 'project.source-picker' && request.target !== 'task.external-records') throw new Error(`Unexpected region ${request.target}`)
      const abort = new AbortController()
      const contributionId = request.target === 'task.external-records' ? 'task-external-records' : 'project-source-picker'
      const dispose = mountEnterpriseRegion(container, { ...context, ...request.context, contributionId, regionInput: request.input, emitIntent: request.onIntent, signal: AbortSignal.any([context.signal, abort.signal]) })
      return () => { abort.abort(); dispose() }
    } }
    context.regionInput = { schema: 'project-experience-v1', requestIdentity: enterpriseFixtureIdentity, project: { id: 'project-a', teamId: 'team-a', name: 'Project', teamName: 'Team', description: '', repository: 'org/repo', repositoryUrl: 'https://github.com/org/repo', ownerId: 'author', isPublic: false, localPath: '' }, actor: { id: 'author', name: 'Author' }, members: [{ id: 'author', name: 'Author' }], access: 'owner', page: 'tasks', scene: 'normal' }
    mountProjectExperience(document.getElementById('root')!, context)
  } else mountEnterpriseRegion(document.getElementById('root')!, context)
}
