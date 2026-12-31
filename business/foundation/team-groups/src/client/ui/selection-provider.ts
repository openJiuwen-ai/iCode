// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiExtensionsDeclaration, UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { readyUiState } from '@icode-teams/plugin-sdk/ui/state'
import { accountBoundUiCall, accountIdentityState, type AccountIdentitySnapshot } from '../../../../account-access/src/contract.js'
import { teamSelectionState, type GroupListEntry, type TeamSelectionSnapshot } from '../../contract.js'

export const uiExtensions: UiExtensionsDeclaration = { provides: [teamSelectionState], consumes: [accountIdentityState], navigation: { state: teamSelectionState.id, contextKeys: ['teamId'] } }

export function teamRoute(hash: string, teamId: string): string {
  const path = hash.replace(/^#\/?/, '').split('?')[0] || 'home'
  return `#${path}?${new URLSearchParams({ team: teamId })}`
}
const memoryKey = (identity: NonNullable<TeamSelectionSnapshot['identity']>) => `team-groups.selection.v1:${identity.serviceBindingId}:${identity.subject}`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const backgroundRelevant = (snapshot: TeamSelectionSnapshot | undefined) => {
  if (!snapshot) return undefined
  const activeTeam = snapshot.teamId ? snapshot.teams.find(team => team.id === snapshot.teamId) : undefined
  return {
    identity: snapshot.identity,
    identityRevision: snapshot.identityRevision,
    selectionRevision: snapshot.selectionRevision,
    teamId: snapshot.teamId,
    teams: snapshot.teamId
      ? activeTeam ? [{ id: activeTeam.id, name: activeTeam.name, ownerUserId: activeTeam.ownerUserId, myRole: activeTeam.myRole, capabilities: activeTeam.capabilities }] : []
      : snapshot.teams.map(team => ({
        id: team.id,
        name: team.name,
        ownerUserId: team.ownerUserId,
        myRole: team.myRole,
        capabilities: team.capabilities,
      })),
  }
}
export function checkedTeamList(value: unknown): GroupListEntry[] {
  if (!Array.isArray(value) || new Set(value.map(item => item?.id)).size !== value.length || value.some(item => !item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || typeof item.ownerUserId !== 'string' || !['owner', 'admin', 'member'].includes(item.myRole))) throw new Error('团队列表响应无效')
  return value as GroupListEntry[]
}

const FOREGROUND_REFRESH_THROTTLE_MS = 60_000
const TEAM_SPACE_PATHS = new Set([
  'team-settings',
  'projects',
  'insights',
  'connections',
  'members',
  'extension/team-groups/team-groups-page',
  'extension/team-collaboration/task-configuration-center',
])

export function installTeamSelection(config: UiPluginConfig, memory: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = localStorage) {
  let current: TeamSelectionSnapshot | undefined, identityKey: string | undefined
  let request: { controller: AbortController; promise: Promise<TeamSelectionSnapshot>; backgroundOnly: boolean } | undefined
  let generation = 0, revision = 0
  let lastRefreshAt = 0
  const owner = config.provide(teamSelectionState, async (action, signal) => {
    if (action.type === 'refresh') {
      await config.state.request(accountIdentityState, { type: 'refresh' }, signal)
      cancel(); return refresh(signal)
    }
    if (action.type !== 'select' && action.type !== 'clear') throw new Error('Unknown team selection action')
    return config.navigate.go(teamRoute(location.hash, action.type === 'clear' ? '' : action.teamId))
  })
  const selection = (identity: AccountIdentitySnapshot, teams: GroupListEntry[], teamId?: string): TeamSelectionSnapshot => {
    const changed = !current || current.identityRevision !== identity.identityRevision || current.teamId !== teamId
    return { identity: identity.identity, identityRevision: identity.identityRevision, selectionRevision: changed ? `${identity.identityRevision}:${++revision}` : current!.selectionRevision, ...(teamId ? { teamId } : {}), teams }
  }
  const publish = (value: TeamSelectionSnapshot) => {
    if (!same(current, value) || config.state.read(teamSelectionState).status !== 'ready') owner.publish(value)
    current = value
  }
  const refresh = async (signal: AbortSignal = config.signal, background = false): Promise<TeamSelectionSnapshot> => {
    signal.throwIfAborted()
    const identity = readyUiState(config.state, accountIdentityState)
    const key = identity.identityRevision
    if (request && identityKey === key) {
      if (!background) request.backgroundOnly = false
      const result = await request.promise; signal.throwIfAborted(); return result
    }
    lastRefreshAt = Date.now()
    request?.controller.abort(); const controller = new AbortController()
    const publication = owner.begin()
    const epoch = ++generation; identityKey = key
    const combined = AbortSignal.any([config.signal, controller.signal, publication.signal])
    const state = { controller, promise: undefined as unknown as Promise<TeamSelectionSnapshot>, backgroundOnly: background }
    const promise = (async () => {
      try {
        const teams = identity.identity ? checkedTeamList(await accountBoundUiCall(config.observation, identity.identity, 'team-groups', { action: 'list' }, combined)) : []
        combined.throwIfAborted()
        if (epoch !== generation || readyUiState(config.state, accountIdentityState).identityRevision !== key) throw new Error('团队读取期间身份已变化')
        const remembered = identity.identity ? current?.identityRevision === key ? current.teamId : memory.getItem(memoryKey(identity.identity)) ?? undefined : undefined
        const teamId = teams.some(team => team.id === remembered) ? remembered : undefined
        if (remembered && !teamId && identity.identity) memory.removeItem(memoryKey(identity.identity))
        const next = selection(identity, teams, teamId)
        const ready = config.state.read(teamSelectionState).status === 'ready'
        const changed = state.backgroundOnly && ready
          ? !same(backgroundRelevant(current), backgroundRelevant(next))
          : !same(current, next)
        if (changed || !ready) { publication.publish(next); current = next; return next }
        return current ?? next
      } catch (cause) { if (combined.aborted) throw combined.reason; if (epoch === generation) owner.fail(cause); throw cause }
    })()
    state.promise = promise
    request = state
    promise.then(() => { if (request?.promise === promise) request = undefined }, () => { if (request?.promise === promise) request = undefined })
    const result = await promise; signal.throwIfAborted(); return result
  }
  const cancel = () => { generation++; request?.controller.abort(); request = undefined }
  const observe = (background = false) => {
    const identity = config.state.read(accountIdentityState)
    if (identity.status !== 'ready') {
      cancel()
      if (identity.status === 'pending') owner.pending()
      else owner.fail(Object.assign(new Error(`账号状态不可用：${identity.error ?? identity.status}`), {
        ...(identity.status === 'failed' && identity.errorCode ? { code: identity.errorCode } : {}),
        ...(identity.status === 'failed' && identity.errorStatus !== undefined ? { status: identity.errorStatus } : {}),
      }))
      return
    }
    void refresh(config.signal, background).catch(cause => { if (!config.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) owner.fail(cause) })
  }
  config.state.subscribe(accountIdentityState, () => observe(false))
  config.onRefresh(() => { if (config.state.read(teamSelectionState).status !== 'ready') observe(false) })
  config.navigation(teamSelectionState, {
    async prepare(location, { signal, inputs }) {
      const proposed = inputs.map(input => {
        const value = input as { type?: unknown; teamId?: unknown }
        if (!value || value.type !== 'select' || typeof value.teamId !== 'string' || !value.teamId) throw new Error('团队导航输入无效')
        return value.teamId
      })
      if (new Set(proposed).size > 1) throw new Error('团队导航输入冲突')
      const explicit = Object.hasOwn(location.params, 'team')
      const targetTeam = explicit ? location.params.team : proposed[0]
      const needsTeamContext = explicit || inputs.length > 0 || TEAM_SPACE_PATHS.has(location.path)
      const account = config.state.read(accountIdentityState)
      const selected = config.state.read(teamSelectionState)
      if (!needsTeamContext) {
        if (account.status === 'ready' && selected.status === 'ready' && selected.value.identityRevision === account.value.identityRevision) {
          return { value: selected.value, commit() {} }
        }
        return { commit() {} }
      }
      let base: TeamSelectionSnapshot
      try {
        if (!request && account.status === 'ready' && selected.status === 'ready' && selected.value.identityRevision === account.value.identityRevision
          && (!targetTeam || selected.value.teams.some(team => team.id === targetTeam))) {
          base = selected.value
        } else {
          await config.state.request(accountIdentityState, { type: 'refresh' }, signal)
          base = await refresh(signal)
        }
      }
      catch (cause) {
        signal.throwIfAborted()
        if (Object.hasOwn(location.params, 'team') || inputs.length) throw cause
        return { commit() {} }
      }
      const requested = explicit ? location.params.team || undefined : proposed[0] ?? base.teamId
      if (proposed.length && requested !== proposed[0]) throw new Error('指定团队与项目所属团队冲突')
      if (requested && !base.teams.some(team => team.id === requested)) throw new Error('指定团队不可用或当前账号无权访问')
      const candidate = selection({ identity: base.identity, identityRevision: base.identityRevision }, base.teams, requested)
      return { value: candidate, commit() {
        if (candidate.identity) { if (candidate.teamId) memory.setItem(memoryKey(candidate.identity), candidate.teamId); else memory.removeItem(memoryKey(candidate.identity)) }
        publish(candidate)
      } }
    },
    context: value => ({ teamId: value.teamId }),
  })
  const observeForeground = () => {
    if (Date.now() - lastRefreshAt < FOREGROUND_REFRESH_THROTTLE_MS) return
    observe(true)
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') observeForeground()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('teams-groups-changed', () => { cancel(); observe(false) }, { signal: config.signal })
    window.addEventListener('focus', observeForeground, { signal: config.signal })
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange, { signal: config.signal })
  }
  config.signal.addEventListener('abort', () => { request?.controller.abort() }, { once: true })
  observe(false)
}
