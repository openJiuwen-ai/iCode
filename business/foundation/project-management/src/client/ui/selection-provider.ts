// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { projectAssistantContributions } from '../../assistant-contributions.js'
import { commandSearchContributionPoint, uiMonogramFor, type CommandSearchItem, type CommandSearchSnapshot } from '@icode-teams/plugin-sdk/ui'
import { readyUiState, type UiExtensionsDeclaration, type UiPluginConfig, type UiStateOwner, type UiStateRef } from '@icode-teams/plugin-sdk/ui/state'
import { AccountBoundUiError, accountBoundUiCall, accountIdentityState } from '../../../../../foundation/account-access/src/contract.js'
import { teamSelectionState, type TeamSelectionSnapshot } from '../../../../../foundation/team-groups/src/contract.js'
import { projectSelectionState, type ProjectSelectionSnapshot } from '@icode-teams/plugin-sdk/foundation/workspace'
import { liveAccess, liveProject } from './project-live-client.js'
import { projectAssistantPage } from '@icode-teams/plugin-sdk/foundation/assistant'
import { projectAssistant } from './assistant-page.js'

export const projectCommandSearchState: UiStateRef<CommandSearchSnapshot, never> = { id: 'project-management.command-search', version: 1 }
let projectSearchOwner: UiStateOwner<CommandSearchSnapshot> | undefined
let lastPublishedSearchKey = ''
export function publishProjectCommandSearchItems(items: readonly CommandSearchItem[]) {
  if (!projectSearchOwner) return
  const key = JSON.stringify(items)
  if (key === lastPublishedSearchKey) return
  lastPublishedSearchKey = key
  projectSearchOwner.publish({ items })
}

export const uiExtensions: UiExtensionsDeclaration = {
  provides: [projectSelectionState, projectAssistantPage, projectCommandSearchState],
  contributes: [
    ...projectAssistantContributions,
    { id: 'project-management.command-search-projects', point: commandSearchContributionPoint, state: projectCommandSearchState, data: { group: 'projects', label: '项目' } },
  ],
  consumes: [accountIdentityState, teamSelectionState],
  navigation: { state: projectSelectionState.id, contextKeys: ['projectId'] },
}
const FOREGROUND_REFRESH_THROTTLE_MS = 60_000
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export function installProjectSelection(config: UiPluginConfig) {
  projectAssistant.install(config)
  projectSearchOwner = config.provide(projectCommandSearchState)
  lastPublishedSearchKey = ''
  projectSearchOwner.publish({ items: [] })
  config.signal.addEventListener('abort', () => { projectSearchOwner = undefined; lastPublishedSearchKey = '' }, { once: true })
  let current: ProjectSelectionSnapshot | undefined, teamRevision = -1, generation = 0
  let request: AbortController | undefined
  let searchRequest: AbortController | undefined
  let lastSearchScope = ''
  let lastRevalidateAt = 0
  const refreshCommandSearch = (team: Readonly<TeamSelectionSnapshot>) => {
    const scopeKey = `${team.identityRevision}:${team.teamId ?? ''}`
    if (!team.identity || !team.teamId) {
      searchRequest?.abort()
      lastSearchScope = ''
      publishProjectCommandSearchItems([])
      return
    }
    if (scopeKey === lastSearchScope) return
    lastSearchScope = scopeKey
    searchRequest?.abort()
    const controller = new AbortController()
    searchRequest = controller
    const combined = AbortSignal.any([controller.signal, config.signal])
    void config.observation.observeBrowserOperation('project.command-search.index', { teamId: team.teamId }, async operation => {
      try {
        const raw = await accountBoundUiCall(config.observation, team.identity!, 'project-management', { action: 'project.list', teamId: team.teamId }, combined) as { projects?: Array<{ project?: { projectId?: string; name?: string; description?: string; repositories?: Array<{ remoteUrl?: string }> } }> }
        combined.throwIfAborted()
        const list = Array.isArray(raw?.projects) ? raw.projects : []
        const items: CommandSearchItem[] = list.flatMap(entry => {
          const p = entry?.project
          if (!p?.projectId || !p?.name) return []
          const repo = p.repositories?.[0]?.remoteUrl?.replace(/^https?:\/\/|^ssh:\/\/|^git@/, '').replace(/\.git$/, '')
          return [{
            id: `project:${p.projectId}`,
            group: 'projects',
            groupLabel: '项目',
            title: p.name,
            subtitle: repo || p.description || undefined,
            subtitleMono: Boolean(repo),
            monogram: uiMonogramFor(p.name),
            toneSeed: p.name,
            hash: `#projects?object=${encodeURIComponent(p.projectId)}&tab=overview`,
            keywords: [p.projectId, repo ?? '', p.description ?? ''].filter(Boolean),
          }]
        })
        publishProjectCommandSearchItems(items)
      } catch (cause) {
        if (!combined.aborted) operation.event('project.command-search.failed', {}, cause)
      }
    })
  }
  const owner = config.provide(projectSelectionState, async (action, signal) => {
    if (action.type !== 'refresh') throw new Error('Unknown project selection action')
    await config.state.request(teamSelectionState, { type: 'refresh' }, signal)
    return refresh(signal)
  })
  const resolutions = new WeakMap<AbortSignal, { identityRevision: string; view: ReturnType<typeof liveProject>; access: ReturnType<typeof liveAccess> }>()
  const resolveProject = async (projectId: string, identity: NonNullable<ProjectSelectionSnapshot['identity']>, signal: AbortSignal) => {
    const read = (action: 'project.get' | 'project.access.resolve') =>
      config.observation.observeBrowserOperation('project.selection.read', { action }, async operation => {
        try {
          return await accountBoundUiCall(config.observation, identity, 'project-management', { action, projectId }, signal)
        } catch (cause) {
          signal.throwIfAborted()
          const stage = action === 'project.get' ? '读取项目' : '核验项目权限'
          const detail = cause instanceof Error ? cause.message : String(cause)
          operation.event('project.selection.read.failed', cause instanceof AccountBoundUiError ? { status: cause.status } : {}, cause)
          const forbidden = cause instanceof AccountBoundUiError && (cause.status === 403 || /\(403\)/.test(detail))
          throw new Error(forbidden ? `无权访问该项目或已被移出团队（${detail}）` : `${stage}失败：${detail}`, { cause })
        }
      })
    const view = liveProject(await read('project.get'))
    if (view.subject !== identity.subject || view.project.projectId !== projectId) throw new Error('项目响应与当前身份或项目不一致')
    const access = liveAccess(await read('project.access.resolve'), view)
    return { view, access }
  }
  const candidate = async (team: Readonly<TeamSelectionSnapshot>, projectId: string | undefined, signal: AbortSignal): Promise<ProjectSelectionSnapshot> => {
    const value: ProjectSelectionSnapshot = { identity: team.identity, identityRevision: team.identityRevision, teamSelectionRevision: team.selectionRevision, ...(team.teamId ? { teamId: team.teamId } : {}) }
    if (!projectId) return value
    if (!team.identity) throw new Error('选择项目需要真实账号身份')
    const resolved = resolutions.get(signal)
    const { view, access } = resolved?.identityRevision === team.identityRevision && resolved.view.project.projectId === projectId ? resolved : await resolveProject(projectId, team.identity, signal)
    if (access.access !== 'public' && access.access !== 'member' && view.project.teamId !== team.teamId) throw new Error('指定项目不属于当前团队，请显式选择其所属团队')
    value.scope = { projectId, teamId: view.project.teamId, projectRevision: view.project.revision, rolesRevision: access.rolesRevision, access: access.access, capabilities: access.capabilities, permissions: access.permissions }
    return value
  }
  const publish = (value: ProjectSelectionSnapshot) => {
    if (!same(current, value) || config.state.read(projectSelectionState).status !== 'ready') owner.publish(value)
    current = value; teamRevision = config.state.read(teamSelectionState).revision
    lastRevalidateAt = Date.now()
  }
  const refresh = async (signal: AbortSignal = config.signal, background = false) => {
    if (background && signal.aborted) return
    signal.throwIfAborted()
    const team = readyUiState(config.state, teamSelectionState)
    lastRevalidateAt = Date.now()
    request?.abort(); const controller = new AbortController(); request = controller
    const publication = owner.begin()
    const epoch = ++generation, combined = AbortSignal.any([signal, controller.signal, config.signal, publication.signal])
    const id = current?.identityRevision === team.identityRevision && current.teamId === team.teamId ? current.scope?.projectId : undefined
    try {
      const value = await candidate(team, id, combined)
      combined.throwIfAborted()
      if (epoch !== generation || readyUiState(config.state, teamSelectionState).selectionRevision !== team.selectionRevision) throw new Error('项目读取期间团队已变化')
      if (!same(current, value) || config.state.read(projectSelectionState).status !== 'ready') publication.publish(value)
      current = value; teamRevision = config.state.read(teamSelectionState).revision
      refreshCommandSearch(team)
      return value
    } catch (cause) {
      const cancelled = combined.aborted || cause instanceof DOMException && cause.name === 'AbortError'
      if (!cancelled && epoch === generation) owner.fail(cause)
      if (!background) throw combined.aborted ? combined.reason : cause
    } finally {
      if (request === controller) request = undefined
    }
  }
  const observe = () => {
    const team = config.state.read(teamSelectionState)
    if (team.revision === teamRevision && team.status === 'ready') return
    generation++; request?.abort()
    if (team.status !== 'ready') {
      if (team.status === 'pending') owner.pending()
      else owner.fail(Object.assign(new Error(`团队状态不可用：${team.error ?? team.status}`), {
        ...(team.status === 'failed' && team.errorCode ? { code: team.errorCode } : {}),
        ...(team.status === 'failed' && team.errorStatus !== undefined ? { status: team.errorStatus } : {}),
      }))
      return
    }
    void refresh(config.signal, true)
  }
  const revalidate = () => {
    if ((request && !request.signal.aborted) || !current?.scope || config.state.read(teamSelectionState).status !== 'ready') return
    if (Date.now() - lastRevalidateAt < FOREGROUND_REFRESH_THROTTLE_MS) return
    void refresh(config.signal, true)
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') revalidate()
  }
  config.state.subscribe(teamSelectionState, observe)
  config.onRefresh(() => { if (config.state.read(projectSelectionState).status !== 'ready') observe() })
  config.navigation(projectSelectionState, {
    async resolveInputs(location, signal) {
      const hasProject = Object.hasOwn(location.params, 'project'), object = location.path === 'projects' ? location.params.object : undefined
      if (hasProject && object !== undefined && location.params.project !== object) throw new Error('项目路由包含冲突的项目标识')
      const id = hasProject ? location.params.project || undefined : object
      if (!id) return []
      const selected = config.state.read(projectSelectionState)
      const account = config.state.read(accountIdentityState)
      const team = config.state.read(teamSelectionState)
      if (selected.status === 'ready' && account.status === 'ready' && team.status === 'ready'
        && selected.value.identityRevision === account.value.identityRevision
        && selected.value.teamSelectionRevision === team.value.selectionRevision
        && selected.value.scope?.projectId === id) {
        return selected.value.scope.access === 'member' && team.value.teams.some(item => item.id === selected.value.scope!.teamId)
          ? [{ state: teamSelectionState, input: { type: 'select', teamId: selected.value.scope.teamId } }] : []
      }
      await config.state.request(accountIdentityState, { type: 'refresh' }, signal)
      const identity = readyUiState(config.state, accountIdentityState)
      if (!identity.identity) throw new Error('选择项目需要真实账号身份')
      if (location.params.team) {
        const currentTeam = config.state.read(teamSelectionState)
        const cachedMember = currentTeam.status === 'ready'
          && currentTeam.value.identityRevision === identity.identityRevision
          && currentTeam.value.teams.some(item => item.id === location.params.team)
        if (!cachedMember) {
          const teams = await accountBoundUiCall(config.observation, identity.identity, 'team-groups', { action: 'list' }, signal)
          if (!Array.isArray(teams) || !teams.some(item => item && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id === location.params.team)) {
            throw new Error('无权访问该项目或已被移出团队')
          }
        }
      }
      const resolved = await resolveProject(id, identity.identity, signal)
      if (readyUiState(config.state, accountIdentityState).identityRevision !== identity.identityRevision) throw new Error('项目授权期间身份已变化')
      resolutions.set(signal, { ...resolved, identityRevision: identity.identityRevision })
      if (resolved.access.access !== 'member') return []
      const activeIdentity = identity.identity
      const currentTeam = config.state.read(teamSelectionState)
      const inOwnerTeam = currentTeam.status === 'ready'
        && currentTeam.value.identityRevision === identity.identityRevision
        ? currentTeam.value.teams.some(item => item.id === resolved.view.project.teamId)
        : await (async () => {
            const teams = await accountBoundUiCall(config.observation, activeIdentity, 'team-groups', { action: 'list' }, signal)
            return Array.isArray(teams) && teams.some(item => item && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id === resolved.view.project.teamId)
          })()
      return inOwnerTeam ? [{ state: teamSelectionState, input: { type: 'select', teamId: resolved.view.project.teamId } }] : []
    },
    async prepare(location, preparation) {
      const teamSnapshot = preparation.snapshot(teamSelectionState)
      if (teamSnapshot.status !== 'ready') {
        if (Object.hasOwn(location.params, 'project') || location.path === 'projects' && Object.hasOwn(location.params, 'object')) {
          throw Object.assign(new Error(`项目依赖的团队状态不可用：${teamSnapshot.error ?? teamSnapshot.status}`), {
            ...(teamSnapshot.status === 'failed' && teamSnapshot.errorCode ? { code: teamSnapshot.errorCode } : {}),
            ...(teamSnapshot.status === 'failed' && teamSnapshot.errorStatus !== undefined ? { status: teamSnapshot.errorStatus } : {}),
          })
        }
        return { commit() {} }
      }
      const team = teamSnapshot.value
      const explicit = Object.hasOwn(location.params, 'project') || location.path === 'projects' && Object.hasOwn(location.params, 'object')
      const fromProject = location.params.project
      const fromObject = location.path === 'projects' ? location.params.object : undefined
      if (Object.hasOwn(location.params, 'project') && fromObject !== undefined && fromProject !== fromObject) throw new Error('项目路由包含冲突的项目标识')
      const sameParent = current?.identityRevision === team.identityRevision && current.teamId === team.teamId
      const inheritProject = location.path !== 'projects' && sameParent
      const projectId = explicit ? Object.hasOwn(location.params, 'project') ? fromProject || undefined : fromObject || undefined : inheritProject ? current?.scope?.projectId : undefined
      const selected = config.state.read(projectSelectionState)
      if (selected.status === 'ready' && selected.value.identityRevision === team.identityRevision
        && selected.value.teamSelectionRevision === team.selectionRevision
        && selected.value.teamId === team.teamId && selected.value.scope?.projectId === projectId) {
        return { value: selected.value, commit() {} }
      }
      const value = await candidate(team, projectId, preparation.signal)
      return { value, commit() { generation++; request?.abort(); publish(value) } }
    },
    context: value => ({ projectId: value.scope?.projectId }),
  })
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', revalidate, { signal: config.signal })
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange, { signal: config.signal })
  }
  config.signal.addEventListener('abort', () => { generation++; request?.abort() }, { once: true })
  observe()
}
