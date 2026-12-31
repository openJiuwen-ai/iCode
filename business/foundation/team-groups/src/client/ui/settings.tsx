// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { App, Alert, Avatar, Button, ConfigProvider, Dropdown, Empty, Form, Input, Modal, Pagination, Segmented, Select, Space, Switch, Table, Tabs, Tag, Tooltip, theme } from 'antd'
import * as zhCNModule from 'antd/es/locale/zh_CN.js'
import type { Locale } from 'antd/es/locale/index.js'
import { ArrowRightOutlined, CheckOutlined, CopyOutlined, DeleteOutlined, InfoCircleOutlined, LogoutOutlined, MoreOutlined, PlusOutlined, ReloadOutlined, SafetyCertificateOutlined, SearchOutlined, TeamOutlined } from '@ant-design/icons'

const zhCN = zhCNModule.default as unknown as Locale
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { prefersReducedMotion, type ObservedUiMountContext, type UiRegionTab } from '@icode-teams/plugin-sdk/ui'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { AccountBoundUiError, accountBoundUiCall, accountProfileChanged, classifyBusinessFailure, type AccountRequestIdentity, type EmployeeCandidate, type EnterpriseIdentityState } from '../../../../account-access/src/contract.js'
import { GROUP_COLOR_PRESETS, teamSelectionState, type GroupAdministrator, type GroupColor, type GroupDirectoryEntry, type GroupDirectoryPage, type GroupJoinPolicy, type GroupListEntry, type GroupListPage, type GroupMember, type GroupMemberRole, type GroupServiceCommand, type PendingWork } from '../../contract.js'
import { checkedAdministrators, checkedGroupPage } from '../response-guards.js'
import { groupAbilities, groupRoleLabel, groupRoleTone } from './presentation.js'
import { teamSettingsCss } from './styles.js'

const DIRECTORY_PAGE_SIZE = 18
const DIRECTORY_SEARCH_DEBOUNCE_MS = 250
type DirectoryTab = 'mine' | 'discover'
type DirectoryData = {
  mineTotal: number
  tab: DirectoryTab
  query: string
  page: number
  groups: Array<GroupListEntry | GroupDirectoryEntry>
  total: number
  arbitrators: GroupAdministrator[]
  canArbitrate: boolean
}
type Data = { groups: GroupListEntry[]; directory?: DirectoryData; pending: PendingWork; members: GroupMember[]; enterpriseLogin: boolean; enterpriseRevision: number }
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value))
const roles = [{ value: 'member', label: '成员' }, { value: 'admin', label: '管理员' }]
const roleRank: Record<GroupMemberRole | 'owner', number> = { owner: 0, admin: 1, member: 2 }

const GROUP_COLOR_TOKENS: Readonly<Record<GroupColor, string>> = {
  violet: 'var(--ui-color-cat-1)',
  teal: 'var(--ui-color-cat-2)',
  amber: 'var(--ui-color-cat-4)',
  indigo: 'var(--ui-color-remote-indigo)',
  rose: 'var(--ui-color-cat-5)',
  emerald: 'var(--ui-color-cat-6)',
  slate: 'var(--ui-color-remote-slate)',
  blue: 'var(--ui-color-cat-3)',
  cyan: 'var(--ui-color-remote-teal)',
  orange: 'var(--ui-color-warning)',
}
const GROUP_COLOR_LABELS: Readonly<Record<GroupColor, string>> = {
  violet: '紫藤',
  teal: '青碧',
  amber: '琥珀',
  indigo: '靛蓝',
  rose: '玫瑰',
  emerald: '翡翠',
  slate: '岩灰',
  blue: '钴蓝',
  cyan: '天青',
  orange: '暖橙',
}
const JOIN_POLICY_OPTIONS: Array<{ value: GroupJoinPolicy; label: string }> = [
  { value: 'approval', label: '需审批' },
  { value: 'invite', label: '仅邀请' },
  { value: 'open', label: '公开' },
]
const JOIN_POLICY_LABELS: Readonly<Record<GroupJoinPolicy, string>> = {
  approval: '需审批',
  invite: '仅邀请',
  open: '公开加入',
}
const TEAM_TILE_TONES = [
  'var(--ui-color-cat-1)',
  'var(--ui-color-cat-2)',
  'var(--ui-color-cat-3)',
  'var(--ui-color-cat-4)',
  'var(--ui-color-cat-5)',
  'var(--ui-color-cat-6)',
] as const
function teamTileTone(seed: string): string {
  let hash = 5381
  for (let i = 0; i < seed.length; i += 1) hash = (((hash << 5) + hash) ^ seed.charCodeAt(i)) >>> 0
  return TEAM_TILE_TONES[hash % TEAM_TILE_TONES.length]!
}
function groupTileTone(name: string, color?: GroupColor): string {
  return color && color in GROUP_COLOR_TOKENS ? GROUP_COLOR_TOKENS[color] : teamTileTone(name)
}

const hashTab = (fallback?: string) => (typeof location !== 'undefined' ? new URLSearchParams(location.hash.split('?')[1]).get('tab') ?? undefined : undefined) ?? fallback

const emptyTabs: readonly UiRegionTab[] = []
const readEmptyTabs = () => emptyTabs
const subscribeEmptyTabs = () => () => {}

function ExtensionPanel({ tab, context }: { tab: UiRegionTab; context: ObservedUiMountContext }) {
  const ref = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    try {
      return tab.mount(ref.current!)
    } catch (cause) {
      context.reportError(cause)
      setError(failureMessage(cause))
    }
  }, [tab, context])
  return error ? <Alert type="error" title={error} /> : <div ref={ref} />
}

function SettingsGate({ context }: { context: ObservedUiMountContext }) {
  const state = requireUiState(context)
  const subscribeTeam = useCallback((listener: () => void) => state.subscribe(teamSelectionState, listener), [state])
  const readTeam = useCallback(() => state.read(teamSelectionState), [state])
  const team = useSyncExternalStore(subscribeTeam, readTeam)
  if (team.status === 'pending') return <div className="team-settings"><p aria-live="polite">正在读取团队…</p></div>
  if (team.status !== 'ready') {
    const detail = team.error ?? `${teamSelectionState.id}: ${team.status}`
    const failure = classifyBusinessFailure(team)
    const retryAction = <Button onClick={() => {
      void state.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
      })
    }}>重新读取</Button>
    if (failure.kind === 'offline') {
      return <div className="team-settings"><Alert type="warning" showIcon title="云端服务暂不可达" description={<Tooltip title={detail}><span>暂无法读取团队信息，请恢复网络后重试。</span></Tooltip>} action={retryAction} /></div>
    }
    return <div className="team-settings"><Alert type="error" title={detail} action={retryAction} /></div>
  }
  if (!team.value.identity) return <div className="team-settings"><Alert type="error" title="请先登录企业账号" /></div>
  return <Settings key={`${team.value.identityRevision}:${team.value.identity.serviceBindingId}:${team.value.identity.subject}`} context={context} identity={team.value.identity} />
}

function Settings({ context, identity }: { context: ObservedUiMountContext; identity: AccountRequestIdentity }) {
  const { modal, message } = App.useApp()
  const [boundIdentity] = useState(identity)
  const [data, setData] = useState<Data>()
  const [error, setError] = useState('')
  const [errorCause, setErrorCause] = useState<unknown>(undefined)
  const [loading, setLoading] = useState(true)
  const [pendingLoading, setPendingLoading] = useState(false)
  const [pendingError, setPendingError] = useState('')
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [directoryTab, setDirectoryTab] = useState<DirectoryTab>('mine')
  const [directorySearch, setDirectorySearch] = useState('')
  const [directoryPage, setDirectoryPage] = useState(1)
  const [directoryLoading, setDirectoryLoading] = useState(false)
  const [directoryError, setDirectoryError] = useState('')
  const [dialog, setDialog] = useState<'create' | 'add' | 'arbitrators'>()
  const [dialogError, setDialogError] = useState('')
  const [employeeNumber, setEmployeeNumber] = useState('')
  const [employee, setEmployee] = useState<EmployeeCandidate>()
  const [employeeLoading, setEmployeeLoading] = useState(false)
  const [domainAccount, setDomainAccount] = useState('')
  const [addedRole, setAddedRole] = useState<GroupMemberRole>('member')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [groupColor, setGroupColor] = useState<GroupColor | undefined>(undefined)
  const [joinPolicy, setJoinPolicy] = useState<GroupJoinPolicy>('invite')
  const [discoverable, setDiscoverable] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [createColor, setCreateColor] = useState<GroupColor | undefined>(undefined)
  const [dirty, setDirty] = useState(false)
  const epoch = useRef(0)
  const pendingEpoch = useRef(0)
  const directoryEpoch = useRef(0)
  const directoryQueryRef = useRef<{ tab: DirectoryTab; query: string; page: number }>({ tab: 'mine', query: '', page: 1 })
  const directoryAbort = useRef<AbortController | undefined>(undefined)
  const directorySearchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lookupEpoch = useRef(0)
  const locked = useRef(false)
  const clearDirectoryTimer = useCallback(() => {
    if (directorySearchTimer.current) { clearTimeout(directorySearchTimer.current); directorySearchTimer.current = undefined }
  }, [])
  const abortDirectoryRead = useCallback(() => {
    directoryAbort.current?.abort()
    directoryAbort.current = undefined
  }, [])
  const subscribeNav = useCallback((listener: () => void) => {
    const unsub = context.navigation?.subscribe?.(listener)
    if (typeof window === 'undefined') return () => { unsub?.() }
    window.addEventListener('hashchange', listener)
    return () => { unsub?.(); window.removeEventListener('hashchange', listener) }
  }, [context.navigation])
  const routeTab = useSyncExternalStore(subscribeNav, () => {
    const loc = context.navigation?.current?.()
    if (loc) {
      if (Object.hasOwn(loc.params, 'team') && (loc.params.team || undefined) !== context.teamId) return context.tab
      return loc.params.tab ?? context.tab
    }
    return hashTab(context.tab)
  })
  const group = data?.groups.find(item => item.id === context.teamId)
  const directory = !context.teamId || routeTab === 'directory' || context.contributionId === 'team-groups-page'
  const tab = routeTab === 'directory' ? 'basics' : routeTab ?? 'basics'
  const tabStore = useMemo(() => context.regions?.tabs?.('team-settings.tabs.members'), [context.regions])
  const extensions = useSyncExternalStore(tabStore?.subscribe ?? subscribeEmptyTabs, tabStore?.read ?? readEmptyTabs)
  const activeExtension = extensions.find(extension => extension.key === tab)
  const abilities = groupAbilities(group?.myRole)
  const requests = abilities.canManageMembers ? data?.pending.requests.filter(item => item.groupId === group?.id) ?? [] : []
  const api = useCallback(async <T,>(input: GroupServiceCommand, signal: AbortSignal = context.signal): Promise<T> => accountBoundUiCall(context.observation, boundIdentity, 'team-groups', input, signal) as Promise<T>, [context, boundIdentity])
  const navigate = (hash: string) => { if (!context.navigation) throw new Error('宿主未提供导航能力'); void context.navigation.go(hash).catch(context.reportError) }
  const route = (id: string, selected = 'basics') => `#team-settings?${new URLSearchParams({ team: id, tab: selected })}`
  const fetchDirectoryPage = useCallback(async (activeTab: DirectoryTab, query: string, page: number, signal: AbortSignal) => {
    const requestPage = async (targetPage: number): Promise<GroupListPage | GroupDirectoryPage> => {
      const command: GroupServiceCommand = activeTab === 'mine'
        ? { action: 'list', ...(query ? { query } : {}), offset: (targetPage - 1) * DIRECTORY_PAGE_SIZE, limit: DIRECTORY_PAGE_SIZE }
        : { action: 'discover', ...(query ? { query } : {}), offset: (targetPage - 1) * DIRECTORY_PAGE_SIZE, limit: DIRECTORY_PAGE_SIZE }
      return activeTab === 'mine'
        ? checkedGroupPage<GroupListEntry>(await api<unknown>(command, signal))
        : checkedGroupPage<GroupDirectoryEntry>(await api<unknown>(command, signal))
    }
    let result = await requestPage(page)
    let resolvedPage = page
    if (!result.groups.length && result.total > 0 && page > 1) {
      resolvedPage = Math.max(1, Math.ceil(result.total / DIRECTORY_PAGE_SIZE))
      result = await requestPage(resolvedPage)
    }
    return { result, page: resolvedPage }
  }, [api])
  const loadDirectoryPage = useCallback(async (activeTab: DirectoryTab, query: string, page: number): Promise<boolean> => {
    clearDirectoryTimer()
    abortDirectoryRead()
    const controller = new AbortController()
    directoryAbort.current = controller
    const signal = AbortSignal.any([context.signal, controller.signal])
    const request = ++directoryEpoch.current
    const scope = epoch.current
    directoryQueryRef.current = { tab: activeTab, query, page }
    setDirectoryLoading(true)
    setDirectoryError('')
    try {
      const { result, page: resolvedPage } = await fetchDirectoryPage(activeTab, query, page, signal)
      signal.throwIfAborted()
      if (request !== directoryEpoch.current || scope !== epoch.current) return false
      directoryQueryRef.current = { tab: activeTab, query, page: resolvedPage }
      setDirectoryPage(resolvedPage)
      setData(current => {
        if (!current?.directory) return current
        return {
          ...current,
          directory: {
            ...current.directory,
            mineTotal: activeTab === 'mine' && !query ? result.total : current.directory.mineTotal,
            tab: activeTab,
            query,
            page: resolvedPage,
            groups: result.groups,
            total: result.total,
          },
        }
      })
      return true
    } catch (cause) {
      if (!signal.aborted && !context.signal.aborted && request === directoryEpoch.current && scope === epoch.current) {
        setDirectoryError(failureMessage(cause))
      }
      return false
    } finally {
      if (!context.signal.aborted && request === directoryEpoch.current && scope === epoch.current) {
        if (directoryAbort.current === controller) directoryAbort.current = undefined
        setDirectoryLoading(false)
      }
    }
  }, [abortDirectoryRead, clearDirectoryTimer, context.signal, fetchDirectoryPage])
  const load = useCallback(async (preserveDraft = false) => {
    clearDirectoryTimer()
    abortDirectoryRead()
    const request = ++epoch.current
    directoryEpoch.current++; setDirectoryLoading(false); setDirectoryError('')
    pendingEpoch.current++; setPendingLoading(false)
    setLoading(true)
    try {
      if (directory) {
        const { tab: activeTab, query: activeQuery, page: activePage } = directoryQueryRef.current
        const needMineCount = activeTab !== 'mine' || Boolean(activeQuery)
        const [pageReply, mineCountReply, enterprise, arbitrators, permissions] = await Promise.all([
          fetchDirectoryPage(activeTab, activeQuery, activePage, context.signal),
          needMineCount ? api<unknown>({ action: 'list', offset: 0, limit: 1 }).then(checkedGroupPage<GroupListEntry>) : Promise.resolve(undefined),
          accountBoundUiCall(context.observation, boundIdentity, 'account-access', { action: 'enterprise', input: { action: 'get' } }, context.signal) as Promise<EnterpriseIdentityState>,
          api<unknown>({ action: 'administrators', details: true }).then(checkedAdministrators),
          api<{ arbitrator: boolean }>({ action: 'permissions' }),
        ])
        context.signal.throwIfAborted()
        if (request !== epoch.current) return
        directoryQueryRef.current = { tab: activeTab, query: activeQuery, page: pageReply.page }
        setDirectoryPage(pageReply.page)
        setData({
          groups: [],
          directory: {
            mineTotal: mineCountReply ? mineCountReply.total : pageReply.result.total,
            tab: activeTab,
            query: activeQuery,
            page: pageReply.page,
            groups: pageReply.result.groups,
            total: pageReply.result.total,
            arbitrators,
            canArbitrate: permissions.arbitrator,
          },
          pending: { requests: [] },
          members: [],
          enterpriseLogin: Boolean(enterprise.config?.login),
          enterpriseRevision: enterprise.revision,
        })
        setError(''); setErrorCause(undefined); setPendingError('')
        return
      }
      const [groups, pending, members, enterprise] = await Promise.all([
        api<GroupListEntry[]>({ action: 'list' }), api<PendingWork>({ action: 'pending' }),
        context.teamId ? api<GroupMember[]>({ action: 'members', groupId: context.teamId }) : Promise.resolve([]),
        accountBoundUiCall(context.observation, boundIdentity, 'account-access', { action: 'enterprise', input: { action: 'get' } }, context.signal) as Promise<EnterpriseIdentityState>,
      ])
      context.signal.throwIfAborted()
      if (request !== epoch.current) return
      if (context.teamId && !groups.some(item => item.id === context.teamId)) throw new Error('当前团队不可用，请切换团队')
      setData({ groups, pending, members, enterpriseLogin: Boolean(enterprise.config?.login), enterpriseRevision: enterprise.revision })
      const selected = groups.find(item => item.id === context.teamId)
      if (!preserveDraft) {
        setName(selected?.name ?? '')
        setDescription(selected?.description ?? '')
        setGroupColor(selected?.color)
        setJoinPolicy(selected?.joinPolicy ?? 'invite')
        setDiscoverable(Boolean(selected?.discoverable))
        setDirty(false)
      }
      setError(''); setErrorCause(undefined); setPendingError('')
    } catch (cause) { if (!context.signal.aborted && request === epoch.current) { setData(undefined); setErrorCause(cause); setError(failureMessage(cause)) } }
    finally { if (!context.signal.aborted && request === epoch.current) setLoading(false) }
  }, [abortDirectoryRead, api, boundIdentity, clearDirectoryTimer, context, directory, fetchDirectoryPage])
  const refreshPending = useCallback(async () => {
    const request = ++pendingEpoch.current, scope = epoch.current
    setPendingLoading(true)
    try {
      const pending = await api<PendingWork>({ action: 'pending' })
      context.signal.throwIfAborted()
      if (request !== pendingEpoch.current || scope !== epoch.current) return
      setData(current => current ? { ...current, pending } : current)
      setPendingError('')
    } catch (cause) { if (!context.signal.aborted && request === pendingEpoch.current && scope === epoch.current) setPendingError(failureMessage(cause)) }
    finally { if (!context.signal.aborted && request === pendingEpoch.current && scope === epoch.current) setPendingLoading(false) }
  }, [api, context.signal])
  useEffect(() => {
    const reads = epoch, pendingReads = pendingEpoch, directoryReads = directoryEpoch, lookups = lookupEpoch
    void load()
    return () => {
      reads.current++; pendingReads.current++; directoryReads.current++; lookups.current++
      clearDirectoryTimer(); abortDirectoryRead()
      context.setDirty(false)
    }
  }, [abortDirectoryRead, clearDirectoryTimer, context, load])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onProfileChanged = () => { if (!locked.current) void load(true) }
    window.addEventListener(accountProfileChanged, onProfileChanged)
    return () => window.removeEventListener(accountProfileChanged, onProfileChanged)
  }, [load])
  const prevRoute = useRef({ context, directory, tab })
  useEffect(() => {
    const previous = prevRoute.current
    prevRoute.current = { context, directory, tab }
    if (previous.context === context && previous.directory === directory && !directory && previous.tab !== tab) {
      void refreshPending()
    }
  }, [context, directory, tab, refreshPending])
  useEffect(() => { context.setDirty(dirty || dialog === 'create' && Boolean(createName || createDescription)) }, [context, dirty, dialog, createName, createDescription])
  const mutate = async (input: GroupServiceCommand | (() => Promise<unknown>), success: string, after?: (result: unknown) => void) => {
    if (locked.current) return
    locked.current = true; setBusy(true); setError(''); setDialogError('')
    try {
      const result = typeof input === 'function' ? await input() : await api(input)
      const action = typeof input === 'function' ? undefined : input.action
      if (directory && (action === 'request-join' || action === 'cancel-pending')) {
        const { tab: activeTab, query: activeQuery, page: activePage } = directoryQueryRef.current
        const refreshed = await loadDirectoryPage(activeTab, activeQuery, activePage)
        if (context.signal.aborted || !refreshed) return
      } else {
        await load()
        if (context.signal.aborted) return
      }
      if (action && !['request-join', 'cancel-pending', 'reject-join'].includes(action)) window.dispatchEvent(new Event('teams-groups-changed'))
      void message.success(success)
      after?.(result)
    } catch (cause) {
      if (!context.signal.aborted) {
        const detail = failureMessage(cause)
        if (!(cause instanceof AccountBoundUiError) || cause.status === 400 || cause.status >= 500) {
          epoch.current++; directoryEpoch.current++; lookupEpoch.current++
          clearDirectoryTimer(); abortDirectoryRead()
          setData(undefined); setDialog(undefined)
          setError(detail)
        } else if (dialog) setDialogError(detail.replace(/^business request failed \(\d+\): /, ''))
        else setError(detail)
      }
    } finally { locked.current = false; if (!context.signal.aborted) setBusy(false) }
  }
  const openDirectoryFromTeam = () => {
    clearDirectoryTimer()
    abortDirectoryRead()
    directoryQueryRef.current = { tab: 'mine', query: '', page: 1 }
    setDirectoryTab('mine')
    setDirectorySearch('')
    setDirectoryPage(1)
    setDirectoryError('')
    navigate(route(context.teamId ?? '', 'directory'))
  }
  const handleDirectorySearchChange = (value: string) => {
    setDirectorySearch(value)
    const trimmed = value.trim()
    clearDirectoryTimer()
    if (trimmed === directoryQueryRef.current.query && directoryQueryRef.current.tab === directoryTab) return
    if (!trimmed) {
      setDirectoryPage(1)
      void loadDirectoryPage(directoryTab, '', 1)
      return
    }
    directorySearchTimer.current = setTimeout(() => {
      directorySearchTimer.current = undefined
      setDirectoryPage(1)
      void loadDirectoryPage(directoryTab, trimmed, 1)
    }, DIRECTORY_SEARCH_DEBOUNCE_MS)
  }
  const handleDirectorySearchSubmit = () => {
    clearDirectoryTimer()
    const trimmed = directorySearch.trim()
    if (!directoryError && trimmed === directoryQueryRef.current.query && directoryQueryRef.current.tab === directoryTab && directoryQueryRef.current.page === 1) return
    setDirectoryPage(1)
    void loadDirectoryPage(directoryTab, trimmed, 1)
  }
  const refreshDirectory = () => {
    clearDirectoryTimer()
    const trimmed = directorySearch.trim()
    if (trimmed !== directoryQueryRef.current.query) {
      directoryQueryRef.current = { ...directoryQueryRef.current, query: trimmed, page: 1 }
      setDirectoryPage(1)
    }
    void load()
  }
  const open = (value: typeof dialog) => { lookupEpoch.current++; setDialogError(''); setEmployeeNumber(''); setDomainAccount(''); setEmployee(undefined); setAddedRole('member'); setCreateName(''); setCreateDescription(''); setCreateColor(undefined); setDialog(value) }
  const close = () => { if (busy) return; lookupEpoch.current++; setDialog(undefined); setDialogError(''); setEmployeeLoading(false) }
  const lookup = async () => {
    const query = employeeNumber.trim(), request = ++lookupEpoch.current
    setEmployee(undefined); setDialogError(''); setEmployeeLoading(true)
    try {
      const found = await api<EmployeeCandidate>({ action: 'employee', employeeNumber: query, ...(group ? { groupId: group.id } : {}) })
      if (!context.signal.aborted && request === lookupEpoch.current) setEmployee(found)
    } catch (cause) { if (!context.signal.aborted && request === lookupEpoch.current) setDialogError(failureMessage(cause)) }
    finally { if (!context.signal.aborted && request === lookupEpoch.current) setEmployeeLoading(false) }
  }
  const destructive = async (input: GroupServiceCommand, title: string, content: string, success: string, twice = false) => {
    if (!await modal.confirm({ title, content, okText: title, cancelText: '取消', okButtonProps: { danger: true } })) return
    if (twice && !await modal.confirm({ title: `再次确认${title}`, content, okText: `仍要${title}`, cancelText: '取消', okButtonProps: { danger: true } })) return
    if (context.signal.aborted) return
    await mutate(input, success, () => { if (input.action === 'delete' || input.action === 'leave-group') { context.setDirty(false); navigate(route('', 'directory')) } })
  }
  const personName = (user: { displayName?: string; username: string }) => user.displayName?.trim() || user.username
  const avatar = (value: string) => <Avatar className="team-avatar">{value.trim().slice(0, 1).toUpperCase()}</Avatar>
  const badge = (role: unknown) => <Tag className={`team-role-pill ${groupRoleTone(role)}`}><span className="team-role-dot" aria-hidden />{groupRoleLabel(role)}</Tag>
  if (!data) {
    if (!error) return <div className="team-settings"><p aria-live="polite">正在读取团队…</p></div>
    const failure = classifyBusinessFailure(errorCause ?? error)
    const retryAction = <Button onClick={() => void load()}>重新读取</Button>
    return <div className="team-settings">{failure.kind === 'offline'
      ? <Alert type="warning" showIcon title="云端服务暂不可达" description={<Tooltip title={error}><span>暂无法读取团队信息，请恢复网络后重试。</span></Tooltip>} action={retryAction} />
      : <Alert type="error" title={error} action={retryAction} />}</div>
  }
  const directoryView = directory ? data.directory : undefined
  const switchingDirectoryTab = Boolean(directoryView && directoryView.tab !== directoryTab)
  const directoryCards = directoryView && !switchingDirectoryTab && !directoryError ? directoryView.groups : []
  const directoryTotal = directoryView && !switchingDirectoryTab && !directoryError ? directoryView.total : 0
  const activeDirectoryQuery = directoryView && !switchingDirectoryTab ? directoryView.query : ''
  const heroTone = group ? groupTileTone(group.name, dirty ? groupColor : group.color) : 'var(--ui-color-primary)'
  const pendingChangeCount = group
    ? Number(name !== group.name)
      + Number(description !== (group.description ?? ''))
      + Number(groupColor !== group.color)
      + Number(joinPolicy !== (group.joinPolicy ?? 'invite'))
      + Number(discoverable !== Boolean(group.discoverable))
    : 0
  return <section className="team-settings" aria-label={directory ? '团队目录' : '团队设置'} aria-busy={loading || pendingLoading || directoryLoading}>
    <header className="team-page-head">{directory ? <div><h2>团队目录</h2><p className="team-page-sub">加入或切换你的协作团队</p></div> : group && <div className="team-context">
      <span className="team-hero-tile" aria-hidden style={{ '--team-tile-tone': heroTone } as CSSProperties}>{group.name.trim().slice(0, 1).toUpperCase() || 'T'}</span>
      <div className="team-hero-info">
        <div className="team-hero-title-row"><h2>{group.name}</h2>{badge(group.myRole)}</div>
        <div className="team-hero-meta">
          <span>{data.members.length + 1} 名成员</span>
          <span>·</span>
          <span>创建于 {date(group.createdAt)}</span>
          <span>·</span>
          <span className="team-hero-id"><code>{group.id}</code><Button type="text" size="small" icon={<CopyOutlined aria-hidden />} aria-label="复制团队 ID" onClick={() => { void writeClipboardText(group.id).then(() => message.success('团队 ID 已复制')).catch(context.reportError) }} /></span>
        </div>
      </div>
    </div>}
      {directory ? <Space wrap><Button icon={<SafetyCertificateOutlined aria-hidden />} onClick={() => open('arbitrators')}>平台仲裁者</Button><Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={() => open('create')}>创建团队</Button></Space> : <Button onClick={openDirectoryFromTeam}>团队目录 ↗</Button>}
    </header>
    {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
    {pendingError && <Alert type="error" title={pendingError} closable onClose={() => setPendingError('')} />}
    {directoryView ? <>
      <Tabs activeKey={directoryTab} onChange={value => {
        const nextTab = value as DirectoryTab
        setDirectoryTab(nextTab)
        setDirectorySearch('')
        setDirectoryPage(1)
        void loadDirectoryPage(nextTab, '', 1)
      }} items={[{ key: 'mine', label: `我的团队 ${directoryView.mineTotal}` }, { key: 'discover', label: '发现团队' }]} />
      <div className="team-toolbar team-directory-toolbar"><Input prefix={<SearchOutlined aria-hidden />} placeholder="搜索团队名称或说明" aria-label="搜索团队" maxLength={240} value={directorySearch} onChange={event => handleDirectorySearchChange(event.target.value)} onPressEnter={handleDirectorySearchSubmit} allowClear /><Button icon={<ReloadOutlined aria-hidden />} loading={loading || directoryLoading} onClick={refreshDirectory} aria-label="刷新团队" /></div>
      {directoryError
        ? <Alert type="error" title={directoryError} action={<Button onClick={() => void loadDirectoryPage(directoryTab, directorySearch.trim(), directoryPage)}>重试</Button>} />
        : switchingDirectoryTab
          ? <p aria-live="polite">正在读取团队…</p>
          : <>
              <div className="team-directory">{directoryCards.map(item => {
                const tone = groupTileTone(item.name, item.color)
                const isCurrent = Boolean(context.teamId && item.id === context.teamId)
                return <article className={`team-panel team-directory-card${isCurrent ? ' is-current' : ''}`} key={item.id}>
                  <div className="team-identity">
                    <span className="team-dir-tile" aria-hidden style={{ '--team-tile-tone': tone } as CSSProperties}>{item.name.trim().slice(0, 1).toUpperCase() || 'T'}</span>
                    <div>
                      <div className="team-identity-title">
                        <h3>{item.name}</h3>
                        {isCurrent && <Tag className="team-current-pill">当前</Tag>}
                        {'myRole' in item && badge(item.myRole)}
                        {!('myRole' in item) && item.joinPolicy && <Tag className="team-policy-pill">{JOIN_POLICY_LABELS[item.joinPolicy]}</Tag>}
                      </div>
                      <span className="team-muted">所有者 · {item.ownerDisplayName ?? item.ownerUsername}</span>
                    </div>
                  </div>
                  {'description' in item && item.description?.trim() ? <p className="team-dir-desc">{item.description.trim()}</p> : 'myRole' in item ? <p className="team-dir-desc">暂无团队说明</p> : null}
                  <div className="team-card-foot"><span className="team-muted"><TeamOutlined aria-hidden /> {item.memberCount + 1} 位成员</span>{'myRole' in item ? <Button size="small" type={isCurrent ? 'default' : 'primary'} ghost={!isCurrent} onClick={() => navigate(route(item.id))}>进入团队 <ArrowRightOutlined aria-hidden /></Button> : item.myPending === 'request' ? <Space><Button type="link" size="small" disabled={busy} onClick={() => void mutate({ action: 'cancel-pending', groupId: item.id }, '已撤回申请')}>撤回申请</Button><Tag>申请中</Tag></Space> : <Button size="small" disabled={busy} onClick={() => void mutate({ action: 'request-join', groupId: item.id }, '申请已提交')}>申请加入</Button>}</div>
                </article>
              })}</div>
              {!directoryCards.length && !directoryLoading && <Empty description={activeDirectoryQuery ? '没有匹配的团队' : directoryTab === 'mine' ? '尚未加入团队' : '没有可加入的团队'} />}
              {directoryTotal > DIRECTORY_PAGE_SIZE && <div className="team-directory-foot">
                <Pagination current={directoryPage} pageSize={DIRECTORY_PAGE_SIZE} total={directoryTotal} showSizeChanger={false} disabled={directoryLoading || busy} onChange={nextPage => {
                  clearDirectoryTimer()
                  setDirectorySearch(activeDirectoryQuery)
                  setDirectoryPage(nextPage)
                  void loadDirectoryPage(directoryTab, activeDirectoryQuery, nextPage)
                }} />
              </div>}
            </>}
    </> : directory ? <p aria-live="polite">正在读取团队…</p> : group ? <>
      <Tabs activeKey={tab} onChange={value => navigate(route(group.id, value))} items={[{ key: 'basics', label: '基础信息' }, { key: 'members', label: <Space>成员与角色<span className="team-muted">{data.members.length + 1}</span></Space> }, ...extensions.map(({ key, title }) => ({ key, label: title })), { key: 'requests', label: <Space>加入申请{!!requests.length && <Tag>{requests.length}</Tag>}</Space> }]} />
      {activeExtension && <ExtensionPanel key={tab} tab={activeExtension} context={context} />}
      {!activeExtension && !['basics', 'members', 'requests'].includes(tab) && <Alert type="warning" title="此页签不可用" />}
      {tab === 'basics' && <>
        <section className="team-basics-wrap" data-team-basics>
          <Form layout="vertical" onFinish={() => void mutate({
            action: 'update',
            groupId: group.id,
            name: name.trim(),
            description: description.trim(),
            ...(groupColor !== group.color ? { color: groupColor ?? '' } : {}),
            ...(joinPolicy !== (group.joinPolicy ?? 'invite') ? { joinPolicy } : {}),
            ...(discoverable !== Boolean(group.discoverable) ? { discoverable } : {}),
          }, '团队资料已保存')} data-edit>
            <div className="team-set-row">
              <div className="team-set-label">团队名称</div>
              <div className="team-set-control"><Form.Item required><Input aria-label="团队名称" value={name} maxLength={80} disabled={!abilities.canEditGroup || busy} onChange={event => { setName(event.target.value); setDirty(true) }} /></Form.Item></div>
            </div>
            <div className="team-set-row">
              <div className="team-set-label">团队说明</div>
              <div className="team-set-control"><Form.Item><Input.TextArea aria-label="团队说明" value={description} maxLength={512} rows={3} disabled={!abilities.canEditGroup || busy} onChange={event => { setDescription(event.target.value); setDirty(true) }} /></Form.Item></div>
            </div>
            <div className="team-set-row">
              <div className="team-set-label">团队标识色</div>
              <div className="team-set-control">
                <div className="team-color-swatches" role="radiogroup" aria-label="团队标识色">
                  {GROUP_COLOR_PRESETS.map(preset => {
                    const selected = groupColor === preset
                    return (
                      <Tooltip key={preset} title={GROUP_COLOR_LABELS[preset]}>
                        <button
                          type="button"
                          role="radio"
                          aria-label={`团队标识色：${GROUP_COLOR_LABELS[preset]}`}
                          aria-checked={selected}
                          disabled={!abilities.canEditGroup || busy}
                          className={`team-color-swatch${selected ? ' is-selected' : ''}`}
                          style={{ '--swatch-tone': GROUP_COLOR_TOKENS[preset] } as CSSProperties}
                          onClick={() => { setGroupColor(preset); setDirty(true) }}
                        >
                          {selected && <CheckOutlined aria-hidden />}
                        </button>
                      </Tooltip>
                    )
                  })}
                </div>
              </div>
            </div>
            <div className="team-set-row">
              <div className="team-set-label">加入方式</div>
              <div className="team-set-control">
                <Segmented
                  aria-label="加入方式"
                  value={joinPolicy}
                  disabled={!abilities.canEditGroup || busy}
                  options={JOIN_POLICY_OPTIONS}
                  onChange={value => { setJoinPolicy(value as GroupJoinPolicy); setDirty(true) }}
                />
              </div>
            </div>
            <div className="team-set-row">
              <div className="team-set-label">团队目录可见</div>
              <div className="team-set-control">
                <Space size={10} align="center" style={{ paddingTop: 4 }}>
                  <Switch
                    aria-label="团队目录可见"
                    checked={discoverable}
                    disabled={!abilities.canEditGroup || busy}
                    onChange={checked => { setDiscoverable(checked); setDirty(true) }}
                  />
                  <span className="team-muted">{discoverable ? '其他成员可在团队目录中发现此团队' : '仅团队成员可见'}</span>
                </Space>
              </div>
            </div>
            <dl className="team-facts">
              <div className="team-set-row">
                <dt className="team-set-label">所有者</dt>
                <dd className="team-set-control" style={{ paddingTop: 4 }}><Space>{avatar(group.ownerDisplayName ?? group.ownerUsername)}<span style={{ fontWeight: 500 }}>{group.ownerDisplayName ?? group.ownerUsername}</span></Space></dd>
              </div>
              <div className="team-set-row">
                <dt className="team-set-label">创建时间</dt>
                <dd className="team-set-control" style={{ paddingTop: 5, color: 'var(--ui-color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>{date(group.createdAt)}</dd>
              </div>
            </dl>
            {abilities.canEditGroup && (
              <div className={`team-form-foot${dirty ? ' is-dirty' : ''}`}>
                {dirty && <span className="team-dirty-hint"><span className="team-dirty-dot" aria-hidden />有 {Math.max(1, pendingChangeCount)} 项未保存的更改</span>}
                <Space size={8}>
                  {dirty && <Button disabled={busy} onClick={() => { setName(group.name); setDescription(group.description ?? ''); setGroupColor(group.color); setJoinPolicy(group.joinPolicy ?? 'invite'); setDiscoverable(Boolean(group.discoverable)); setDirty(false) }}>取消</Button>}
                  <Button type="primary" htmlType="submit" loading={busy} disabled={!dirty || !name.trim()}>保存修改</Button>
                </Space>
              </div>
            )}
          </Form>
        </section>
        <div className="team-danger-card">
          <div>
            <div className="team-danger-title">{abilities.canDeleteGroup ? '删除团队' : '退出团队'}</div>
            <div className="team-danger-desc">{abilities.canDeleteGroup ? '删除后无法恢复，成员关系与团队授权将一并清除。' : '退出后将立即失去该团队的访问与协作权限。'}</div>
          </div>
          {abilities.canDeleteGroup ? <Button danger icon={<DeleteOutlined aria-hidden />} disabled={busy} onClick={() => void destructive({ action: 'delete', groupId: group.id }, '删除团队', `“${group.name}”删除后无法恢复，成员关系与团队授权将一并清除。`, '团队已删除', true)}>删除团队</Button> : <Button danger icon={<LogoutOutlined aria-hidden />} disabled={busy} onClick={() => void destructive({ action: 'leave-group', groupId: group.id }, '退出团队', `退出“${group.name}”后将立即失去团队授权。`, '已退出团队')}>退出团队</Button>}
        </div>
      </>}
      {tab === 'members' && <div data-team-members>
        <div className="team-toolbar"><Space wrap className="team-member-filters"><Input aria-label="搜索成员" prefix={<SearchOutlined aria-hidden />} placeholder="搜索成员或工号" value={search} onChange={event => setSearch(event.target.value)} allowClear /><Select aria-label="筛选成员角色" value={roleFilter} onChange={setRoleFilter} options={[{ value: 'all', label: '全部角色' }, { value: 'owner', label: '所有者' }, ...roles]} /></Space>{abilities.canManageMembers && <Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={() => open('add')}>添加成员</Button>}</div>
        <div className="team-table"><Table size="middle" pagination={false} rowKey="id" locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的成员" /> }} scroll={{ x: 640 }} dataSource={[
          { id: group.ownerUserId, username: group.ownerUsername, employeeNumber: group.ownerEmployeeNumber ?? '', displayName: group.ownerDisplayName, department: group.ownerDepartment, role: 'owner' as const, createdAt: group.createdAt }, ...data.members,
        ].filter(member => (roleFilter === 'all' || member.role === roleFilter) && `${member.displayName ?? ''} ${member.username} ${member.employeeNumber}`.toLowerCase().includes(search.toLowerCase())).sort((a, b) => roleRank[a.role] - roleRank[b.role] || a.createdAt.localeCompare(b.createdAt))} columns={[
          { title: '成员', dataIndex: 'username', render: (value: string, member) => <Space>{avatar(member.displayName ?? value)}<div><strong>{member.displayName ?? value}</strong>{member.department && <div className="team-muted">{member.department}</div>}</div></Space> },
          { title: '工号', dataIndex: 'employeeNumber', render: (value: string) => value || '—' },
          { title: <Space>角色<Tooltip title="所有者管理团队及成员；管理员编辑资料、管理成员；成员查看团队与成员。"><InfoCircleOutlined tabIndex={0} aria-label="角色权限" /></Tooltip></Space>, dataIndex: 'role', render: badge },
          { title: '加入时间', dataIndex: 'createdAt', render: date },
          { title: '', key: 'actions', width: 56, render: (_, member) => member.role !== 'owner' && abilities.canManageMembers && <Dropdown trigger={['click']} menu={{ items: [{ key: 'role', label: member.role === 'admin' ? '设为成员' : '设为管理员', onClick: () => void mutate({ action: 'set-member-role', groupId: group.id, userId: member.id, role: member.role === 'admin' ? 'member' : 'admin' }, '成员角色已更新') }, { type: 'divider' }, { key: 'remove', danger: true, label: '移出团队', onClick: () => void destructive({ action: 'remove-member', groupId: group.id, userId: member.id }, '移出团队', `将“${member.displayName ?? member.username}”移出团队后，其团队授权将立即失效；若其名下仍有进行中的任务或节点，请在移出后前往对应项目完成分工交接。`, '成员已移出团队') }] }}><Button type="text" disabled={busy} icon={<MoreOutlined aria-hidden />} aria-label={`管理 ${member.displayName ?? member.username}`} /></Dropdown> },
        ]} /></div>
      </div>}
      {tab === 'requests' && <><div className="team-toolbar team-page-actions"><Button icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => void load()} aria-label="刷新申请" /></div><div className="team-table"><Table size="middle" rowKey={row => `${row.groupId}:${row.userId}`} pagination={false} dataSource={requests} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无待处理的加入申请" /> }} scroll={{ x: 560 }} columns={[
        { title: '申请人', dataIndex: 'username', render: (value: string, row) => <Space>{avatar(row.displayName ?? value)}<div><strong>{row.displayName ?? value}</strong>{row.department && <div className="team-muted">{row.department}</div>}</div></Space> }, { title: '工号', dataIndex: 'employeeNumber' }, { title: '申请时间', dataIndex: 'createdAt', render: date },
        { title: '操作', key: 'actions', align: 'right', render: (_, row) => <Space><Button disabled={busy} onClick={() => void destructive({ action: 'reject-join', groupId: group.id, userId: row.userId }, '拒绝申请', `拒绝“${row.displayName ?? row.username}”的加入申请？`, '申请已拒绝')}>拒绝</Button><Button type="primary" disabled={busy} onClick={() => void mutate({ action: 'approve-join', groupId: group.id, userId: row.userId }, '已批准加入申请')}>批准</Button></Space> },
      ]} /></div></>}
    </> : loading ? <p aria-live="polite">正在读取团队…</p> : null}
    <Modal centered width={560} title="创建团队" open={dialog === 'create'} onCancel={close} confirmLoading={busy} okText="创建团队" cancelText="取消" okButtonProps={{ disabled: !createName.trim() }} onOk={() => void mutate({ action: 'create', name: createName.trim(), description: createDescription.trim(), ...(createColor ? { color: createColor } : {}) }, '团队已创建', result => { context.setDirty(false); setDialog(undefined); navigate(route((result as { id: string }).id)) })} destroyOnHidden>
      <Form layout="vertical">
        <Form.Item label="团队名称" required><Input value={createName} maxLength={80} disabled={busy} onChange={event => setCreateName(event.target.value)} /></Form.Item>
        <Form.Item label="团队说明"><Input.TextArea value={createDescription} maxLength={512} disabled={busy} rows={3} onChange={event => setCreateDescription(event.target.value)} /></Form.Item>
        <Form.Item label="团队标识色">
          <div className="team-color-swatches" role="radiogroup" aria-label="新团队标识色">
            {GROUP_COLOR_PRESETS.map(preset => {
              const selected = createColor === preset
              return (
                <Tooltip key={preset} title={GROUP_COLOR_LABELS[preset]}>
                  <button
                    type="button"
                    role="radio"
                    aria-label={GROUP_COLOR_LABELS[preset]}
                    aria-checked={selected}
                    disabled={busy}
                    className={`team-color-swatch${selected ? ' is-selected' : ''}`}
                    style={{ '--swatch-tone': GROUP_COLOR_TOKENS[preset] } as CSSProperties}
                    onClick={() => setCreateColor(prev => (prev === preset ? undefined : preset))}
                  >
                    {selected && <CheckOutlined aria-hidden />}
                  </button>
                </Tooltip>
              )
            })}
          </div>
        </Form.Item>
      </Form>{dialogError && <Alert type="error" title={dialogError} />}
    </Modal>
    <Modal centered width={560} title={<Space>添加成员<span className="team-muted">{group?.name}</span></Space>} open={dialog === 'add'} onCancel={close} confirmLoading={busy} okText="添加成员" cancelText="取消" okButtonProps={{ disabled: !/^[A-Za-z0-9_.-]{3,64}$/.test(domainAccount.trim()) }} onOk={() => { if (group) void mutate(async () => {
        if (data.enterpriseLogin) return api({ action: 'add-domain-member', groupId: group.id, domainAccount: domainAccount.trim(), enterpriseRevision: data.enterpriseRevision, role: addedRole })
        const local = await api<EmployeeCandidate>({ action: 'employee', employeeNumber: domainAccount.trim() })
        if (!local.id) throw new Error('该账号尚未注册')
        return api({ action: 'add-member', groupId: group.id, userId: local.id, role: addedRole })
      }, '成员已添加', () => setDialog(undefined)) }} destroyOnHidden>
      <Form layout="vertical"><Form.Item label={data.enterpriseLogin ? '域账号' : '账号'}><Input aria-label={data.enterpriseLogin ? '域账号' : '账号'} value={domainAccount} maxLength={64} disabled={busy} placeholder={data.enterpriseLogin ? '输入完整域账号' : '输入已注册账号'} onChange={event => { setDomainAccount(event.target.value); setDialogError('') }} /></Form.Item>
      <Form.Item label="角色"><Select aria-label="团队角色" value={addedRole} options={roles} disabled={busy} onChange={setAddedRole} /></Form.Item></Form>{dialogError && <Alert type="error" title={dialogError} />}
    </Modal>
    {data.directory && <Modal centered width={560} title="平台仲裁者" open={dialog === 'arbitrators'} closable={{ 'aria-label': '关闭对话框' }} onCancel={close} footer={<Button onClick={close}>关闭</Button>} destroyOnHidden>
      {data.directory.arbitrators.map(arbitrator => { const name = personName(arbitrator); const identity = [arbitrator.username !== name ? arbitrator.username : '', arbitrator.department].filter(Boolean).join(' · '); return <div className="team-arbitrator-row" key={arbitrator.id}><Space>{avatar(name)}<span title={identity || arbitrator.id}>{name}</span>{arbitrator.employeeNumber && arbitrator.employeeNumber !== arbitrator.username && arbitrator.employeeNumber !== name ? <span className="team-muted">工号 {arbitrator.employeeNumber}</span> : arbitrator.username !== name && <span className="team-muted">{arbitrator.username}</span>}</Space>{data.directory?.canArbitrate && <Button danger disabled={busy} onClick={() => void destructive({ action: 'revoke-administrator', userId: arbitrator.id }, '移除仲裁者', `移除“${name}”的平台仲裁者资格？`, '仲裁者已移除')}>移除</Button>}</div> })}
      {!data.directory.arbitrators.length && <Empty description="暂无仲裁者" />}
      {data.directory.canArbitrate && <Form layout="vertical" onFinish={() => { if (employee?.id) void mutate({ action: 'grant-administrator', userId: employee.id }, '仲裁者已添加', () => { setEmployee(undefined); setEmployeeNumber('') }) }}><Form.Item label="按工号添加仲裁者"><Space.Compact block><Input aria-label="仲裁者工号" value={employeeNumber} onChange={event => { lookupEpoch.current++; setEmployeeNumber(event.target.value); setEmployee(undefined) }} /><Button onClick={() => void lookup()} loading={employeeLoading}>查询</Button></Space.Compact></Form.Item>{employee?.id && <Space>{employee.displayName ?? employee.username}<Button htmlType="submit" disabled={busy || data.directory.arbitrators.some(user => user.id === employee.id)}>添加仲裁者</Button></Space>}</Form>}{dialogError && <Alert type="error" title={dialogError} />}
    </Modal>}
  </section>
}

export function mountSettings(container: HTMLElement, context: ObservedUiMountContext) {
  if (!context.appearance) throw new Error('宿主未提供 UI 主题能力')
  const root = createRoot(container, { identifierPrefix: reactRootIdentifierPrefix() })
  function Surface() {
    const [mode, setMode] = useState(context.appearance!.mode())
    useEffect(() => context.appearance!.subscribe(() => { flushSync(() => setMode(context.appearance!.mode())) }), [])
    const css = getComputedStyle(container)
    const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
    const dark = mode === 'dark'
    const primary = color('primary'), surface = color('surface'), sunken = color('surface-sunken'), fill = color('fill')
    const control = color('control') ?? surface, controlDisabled = color('control-disabled') ?? sunken
    const elevated = color('elevated') ?? surface, tableHeader = color('table-header') ?? sunken
    const primarySoft = color('primary-soft'), primaryFaint = color('primary-faint')
    const text = color('text'), textSecondary = color('text-secondary')
    const placeholder = color('placeholder') ?? color('muted'), textDisabled = color('text-disabled') ?? color('muted')
    const border = color('border'), borderStrong = color('border-strong') ?? border, divider = color('divider')
    return <ConfigProvider locale={zhCN} button={{ autoInsertSpace: false }} theme={{
      algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
      components: {
        Segmented: { trackBg: sunken, itemColor: textSecondary, itemHoverColor: text, itemHoverBg: primaryFaint, itemSelectedBg: primarySoft, itemSelectedColor: primary },
        Table: { headerBg: tableHeader, headerColor: text, headerSplitColor: divider, fixedHeaderSortActiveBg: tableHeader, footerBg: tableHeader, footerColor: text, borderColor: divider, rowHoverBg: primaryFaint, stickyScrollBarBg: placeholder },
        Tabs: { itemColor: textSecondary, itemHoverColor: text, itemSelectedColor: primary, inkBarColor: primary },
        Collapse: { headerBg: sunken, contentBg: surface, colorTextHeading: textSecondary },
        Input: { colorBgContainer: control, activeBg: control, hoverBg: control, colorBorder: borderStrong },
        Select: { selectorBg: control, clearBg: control, optionSelectedBg: primarySoft, colorBorder: borderStrong, colorTextPlaceholder: placeholder, colorTextDisabled: textDisabled, colorBgContainerDisabled: controlDisabled },
        Tag: { defaultBg: fill, defaultColor: textSecondary },
        Button: { defaultBg: control, defaultColor: text, defaultBorderColor: borderStrong, defaultHoverBg: primaryFaint, defaultHoverColor: primary, defaultHoverBorderColor: primary, defaultBgDisabled: controlDisabled, dashedBgDisabled: controlDisabled, borderColorDisabled: border, defaultShadow: 'none', primaryShadow: 'none', ...(dark ? { primaryColor: surface } : {}) },
      },
      token: {
        colorPrimary: primary, colorLink: primary, colorInfo: primary, colorPrimaryBg: primarySoft, colorPrimaryBgHover: primaryFaint,
        colorText: text, colorTextSecondary: textSecondary, colorTextTertiary: placeholder, colorTextQuaternary: placeholder, colorTextPlaceholder: placeholder, colorTextDisabled: textDisabled, colorIcon: placeholder, colorIconHover: text,
        colorBgContainer: surface, colorBgElevated: elevated, colorBgLayout: sunken, colorBgContainerDisabled: controlDisabled,
        colorBorder: border, colorBorderSecondary: divider, colorSplit: divider, borderRadius: 8, fontSize: 13.5, controlHeight: 32,
        ...(prefersReducedMotion() ? { motion: false } : {}),
      },
    }}><App><style>{teamSettingsCss}</style><SettingsGate context={context} /></App></ConfigProvider>
  }
  root.render(<Surface />)
  return () => { root.unmount(); context.setDirty(false) }
}
