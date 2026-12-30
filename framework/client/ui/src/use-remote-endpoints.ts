// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp } from 'antd'
import type { BrowserObservation } from './contracts/browser-observation.js'
import {
  isValidRemoteEndpointId,
  LOCAL_ENDPOINT_ID,
  REMOTE_ENDPOINT_HEADER,
  REMOTE_ENDPOINT_QUERY_PARAM,
  type RemoteDeployStep,
  type RemoteDirectoryListing,
  type RemoteEndpointColor,
  type RemoteEndpointConnectionState,
  type RemoteEndpointConnectOptions,
  type RemoteEndpointInput,
  type RemoteEndpointStatus,
  type RemoteLocalSshKeyCandidate,
  type RemoteSshHostCandidate,
} from './contracts/remote-endpoints.js'
import { clearDirtyEditors, hasDirtyEditors } from './edit-state.js'

export const REMOTE_ENDPOINT_COLORS: readonly RemoteEndpointColor[] = [
  'slate',
  'indigo',
  'teal',
  'amber',
  'rose',
  'emerald',
] as const

export const REMOTE_ENDPOINT_COLOR_LABELS: Readonly<Record<RemoteEndpointColor, string>> = {
  slate: '岩灰',
  indigo: '靛蓝',
  teal: '青碧',
  amber: '琥珀',
  rose: '莓红',
  emerald: '翠绿',
}

export const REMOTE_DEPLOY_STEPS: readonly { readonly key: RemoteDeployStep; readonly label: string }[] = [
  { key: 'tunnel', label: '建立通道' },
  { key: 'sync', label: '同步运行时' },
  { key: 'start', label: '启动 Core' },
  { key: 'ready', label: '就绪' },
] as const

export function remoteColorVar(color: RemoteEndpointColor): string {
  return `var(--ui-remote-${color})`
}

export function remoteColorSoftVar(color: RemoteEndpointColor): string {
  return `var(--ui-remote-${color}-soft)`
}

export function readEndpointIdFromLocation(search: string = typeof location === 'undefined' ? '' : location.search): string {
  const value = new URLSearchParams(search).get(REMOTE_ENDPOINT_QUERY_PARAM)
  return isValidRemoteEndpointId(value) ? value : LOCAL_ENDPOINT_ID
}

export function activeEndpointHeader(endpointId: string): Record<string, string> {
  if (endpointId === LOCAL_ENDPOINT_ID || !isValidRemoteEndpointId(endpointId)) return {}
  return { [REMOTE_ENDPOINT_HEADER]: endpointId }
}

function writeEndpointIdToLocation(endpointId: string): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return
  const url = new URL(location.href)
  if (endpointId === LOCAL_ENDPOINT_ID) url.searchParams.delete(REMOTE_ENDPOINT_QUERY_PARAM)
  else url.searchParams.set(REMOTE_ENDPOINT_QUERY_PARAM, endpointId)
  const next = `${url.pathname}${url.search}${url.hash}`
  if (`${location.pathname}${location.search}${location.hash}` !== next) {
    history.replaceState(history.state, '', next)
  }
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text()
  if (!text.trim()) {
    if (!response.ok) throw new Error(`请求失败 (${response.status})`)
    return {} as T
  }
  const parsed = JSON.parse(text) as T & { error?: unknown; code?: unknown }
  if (!response.ok) {
    const err = new Error(typeof parsed?.error === 'string' && parsed.error ? parsed.error : `请求失败 (${response.status})`)
    if (typeof parsed?.code === 'string' && parsed.code) {
      Object.assign(err, { code: parsed.code })
    }
    throw err
  }
  return parsed
}

function extractEndpointStatus(payload: unknown): RemoteEndpointStatus {
  if (payload && typeof payload === 'object') {
    const record = payload as { endpoint?: RemoteEndpointStatus; status?: RemoteEndpointStatus; config?: unknown }
    if (record.endpoint && typeof record.endpoint === 'object') return record.endpoint
    if (record.status && typeof record.status === 'object' && 'config' in record.status) return record.status
    if ('config' in record) return record as unknown as RemoteEndpointStatus
  }
  throw new Error('远端设备响应格式无效')
}

function upsertEndpoint(list: RemoteEndpointStatus[], next: RemoteEndpointStatus): RemoteEndpointStatus[] {
  const index = list.findIndex(item => item.config.id === next.config.id)
  if (index < 0) return [...list, next]
  const copy = [...list]
  copy[index] = next
  return copy
}

export interface RemoteEndpointsController {
  activeEndpointId: string
  activeEndpoint: RemoteEndpointStatus | undefined
  isRemote: boolean
  endpoints: RemoteEndpointStatus[]
  sshHosts: RemoteSshHostCandidate[]
  sshKeys: RemoteLocalSshKeyCandidate[]
  available: boolean
  loading: boolean
  sshHostsLoading: boolean
  sshKeysLoading: boolean
  busyEndpointId: string | undefined
  error: string
  sshHostsError: string
  activeEndpointHeader: () => Record<string, string>
  refreshEndpoints: (options?: { background?: boolean }) => Promise<void>
  loadSshHosts: () => Promise<RemoteSshHostCandidate[]>
  loadSshKeys: () => Promise<RemoteLocalSshKeyCandidate[]>
  selectEndpoint: (endpointId: string) => Promise<boolean>
  connect: (endpointId: string, options?: RemoteEndpointConnectOptions) => Promise<RemoteEndpointStatus>
  disconnect: (endpointId: string) => Promise<RemoteEndpointStatus>
  clearPassword: (endpointId: string) => Promise<RemoteEndpointStatus>
  syncVersion: (endpointId: string) => Promise<RemoteEndpointStatus>
  createEndpoint: (input: RemoteEndpointInput) => Promise<RemoteEndpointStatus>
  updateEndpoint: (endpointId: string, input: Partial<RemoteEndpointInput>) => Promise<RemoteEndpointStatus>
  deleteEndpoint: (endpointId: string) => Promise<void>
  listRemoteDirectory: (endpointId: string, path?: string) => Promise<RemoteDirectoryListing>
}

const TRANSITIONAL_STATES = new Set<RemoteEndpointConnectionState>(['connecting', 'syncing', 'starting'])
const POLLING_ACTIONS = new Set<EndpointMutationAction>(['connect', 'sync-version'])

type EndpointMutationAction = 'connect' | 'disconnect' | 'sync-version' | 'delete'

interface BusyEndpointAction {
  readonly token: number
  readonly endpointId: string
  readonly action: EndpointMutationAction
  readonly initialState?: RemoteEndpointConnectionState
}

function applyOptimisticTransition(
  endpoint: RemoteEndpointStatus,
  pending: BusyEndpointAction,
): RemoteEndpointStatus {
  if (TRANSITIONAL_STATES.has(endpoint.state)) return endpoint
  if (
    endpoint.state !== pending.initialState
    && (
      endpoint.state === 'connected'
      || endpoint.state === 'takeover-required'
      || endpoint.state === 'version-mismatch'
      || endpoint.state === 'rebuilt'
    )
  ) {
    return endpoint
  }
  return pending.action === 'connect'
    ? { ...endpoint, state: 'connecting', deployStep: 'tunnel', lastError: undefined }
    : { ...endpoint, state: 'syncing', deployStep: 'sync', lastError: undefined }
}

function sameEndpoints(left: readonly RemoteEndpointStatus[], right: readonly RemoteEndpointStatus[]): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right)
}

export function useRemoteEndpoints(observation: BrowserObservation): RemoteEndpointsController {
  const { modal } = AntdApp.useApp()
  const [activeEndpointId, setActiveEndpointId] = useState<string>(() => readEndpointIdFromLocation())
  const [rawEndpoints, setRawEndpoints] = useState<RemoteEndpointStatus[]>([])
  const [sshHosts, setSshHosts] = useState<RemoteSshHostCandidate[]>([])
  const [sshKeys, setSshKeys] = useState<RemoteLocalSshKeyCandidate[]>([])
  const [available, setAvailable] = useState(false)
  const [loading, setLoading] = useState(false)
  const [sshHostsLoading, setSshHostsLoading] = useState(false)
  const [sshKeysLoading, setSshKeysLoading] = useState(false)
  const [busyActions, setBusyActions] = useState<BusyEndpointAction[]>([])
  const [error, setError] = useState('')
  const [sshHostsError, setSshHostsError] = useState('')
  const mountedRef = useRef(true)
  const csrfTokenRef = useRef<string | undefined>(undefined)
  const rawEndpointsRef = useRef<RemoteEndpointStatus[]>([])
  const availableRef = useRef(false)
  const errorRef = useRef('')
  const actionTokenRef = useRef(0)
  const mutationSeqRef = useRef(0)
  const refreshSeqRef = useRef(0)
  const manualRefreshSeqRef = useRef(0)
  const refreshInFlightRef = useRef(false)
  const refreshAbortRef = useRef<AbortController | null>(null)

  const commitAvailable = useCallback((next: boolean) => {
    if (availableRef.current === next) return
    availableRef.current = next
    setAvailable(next)
  }, [])

  const commitError = useCallback((next: string) => {
    if (errorRef.current === next) return
    errorRef.current = next
    setError(next)
  }, [])

  const commitRawEndpoints = useCallback((
    updater: RemoteEndpointStatus[] | ((previous: RemoteEndpointStatus[]) => RemoteEndpointStatus[]),
  ) => {
    const next = typeof updater === 'function' ? updater(rawEndpointsRef.current) : updater
    if (sameEndpoints(rawEndpointsRef.current, next)) return
    rawEndpointsRef.current = next
    setRawEndpoints(next)
  }, [])

  const invalidateInFlightRefresh = useCallback((bumpMutation: boolean) => {
    if (bumpMutation) mutationSeqRef.current += 1
    refreshAbortRef.current?.abort()
    refreshAbortRef.current = null
    refreshInFlightRef.current = false
  }, [])

  const acquireCsrfToken = useCallback(async (forceRefresh = false): Promise<string | undefined> => {
    if (!forceRefresh && csrfTokenRef.current) return csrfTokenRef.current
    const sessionResponse = await observation.tracedFetch('ui.remote-endpoints.session', '/api/browser-session', {
      method: 'POST',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    })
    if (!sessionResponse.ok) {
      if (sessionResponse.status === 404) return undefined
      const payload = await readJsonResponse<{ error?: string }>(sessionResponse)
      throw new Error(payload?.error || `浏览器会话初始化失败 (${sessionResponse.status})`)
    }
    const payload = await sessionResponse.json() as { csrfToken?: unknown }
    if (typeof payload?.csrfToken === 'string' && payload.csrfToken) {
      csrfTokenRef.current = payload.csrfToken
      return payload.csrfToken
    }
    return undefined
  }, [observation])

  const remoteMutationFetch = useCallback(async (
    traceName: string,
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    const attempt = async (forceRefresh: boolean) => {
      const csrf = await acquireCsrfToken(forceRefresh)
      const headers = new Headers(init.headers)
      if (csrf) headers.set('x-icode-csrf', csrf)
      return observation.tracedFetch(traceName, url, { ...init, headers })
    }
    const first = await attempt(false)
    if (first.status === 401) {
      const previewText = await first.clone().text()
      const isSshAuthError = previewText.includes('"SSH_PASSWORD_REQUIRED"') || previewText.includes('"SSH_AUTH_FAILED"')
      if (!isSshAuthError) {
        csrfTokenRef.current = undefined
        return attempt(true)
      }
    }
    return first
  }, [acquireCsrfToken, observation])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshAbortRef.current?.abort()
      refreshAbortRef.current = null
      refreshInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    const syncFromHistory = () => setActiveEndpointId(readEndpointIdFromLocation())
    window.addEventListener('popstate', syncFromHistory)
    return () => window.removeEventListener('popstate', syncFromHistory)
  }, [])

  const fetchEndpoints = useCallback(async (options?: { background?: boolean }) => {
    const background = options?.background === true
    if (background && refreshInFlightRef.current) return
    if (!background) {
      refreshAbortRef.current?.abort()
    }
    const controller = new AbortController()
    refreshAbortRef.current = controller
    refreshInFlightRef.current = true
    const seq = ++refreshSeqRef.current
    const manualSeq = background ? 0 : ++manualRefreshSeqRef.current
    const mutationBefore = mutationSeqRef.current
    if (!background) setLoading(true)
    try {
      const response = await observation.tracedFetch('ui.remote-endpoints.list', '/api/remote-endpoints', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      })
      if (!mountedRef.current || controller.signal.aborted || seq !== refreshSeqRef.current || mutationSeqRef.current !== mutationBefore) {
        return
      }
      if (response.status === 404) {
        commitAvailable(false)
        commitRawEndpoints([])
        commitError('')
        return
      }
      const payload = await readJsonResponse<{ endpoints?: RemoteEndpointStatus[] } | RemoteEndpointStatus[]>(response)
      if (!mountedRef.current || controller.signal.aborted || seq !== refreshSeqRef.current || mutationSeqRef.current !== mutationBefore) {
        return
      }
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.endpoints) ? payload.endpoints : []
      commitAvailable(true)
      commitRawEndpoints(list)
      commitError('')
    } catch (cause) {
      if (!mountedRef.current || controller.signal.aborted || seq !== refreshSeqRef.current) return
      commitError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null
        refreshInFlightRef.current = false
      }
      if (mountedRef.current && !background && manualSeq === manualRefreshSeqRef.current) {
        setLoading(false)
      }
    }
  }, [commitAvailable, commitError, commitRawEndpoints, observation])

  const refreshEndpoints = useCallback(
    (options?: { background?: boolean }) => fetchEndpoints({ background: options?.background === true }),
    [fetchEndpoints],
  )

  useEffect(() => {
    void refreshEndpoints()
  }, [refreshEndpoints])

  const endpoints = useMemo(() => {
    const pendingByEndpoint = new Map<string, BusyEndpointAction>()
    for (const entry of busyActions) {
      if (POLLING_ACTIONS.has(entry.action)) {
        pendingByEndpoint.set(entry.endpointId, entry)
      }
    }
    if (pendingByEndpoint.size === 0) return rawEndpoints
    return rawEndpoints.map(item => {
      const pending = pendingByEndpoint.get(item.config.id)
      return pending ? applyOptimisticTransition(item, pending) : item
    })
  }, [busyActions, rawEndpoints])

  const busyEndpointId = busyActions.at(-1)?.endpointId
  const hasTransitional = rawEndpoints.some(item => TRANSITIONAL_STATES.has(item.state))
  const hasBusyPolling = busyActions.some(item => POLLING_ACTIONS.has(item.action))
  const shouldPoll = available && (hasTransitional || hasBusyPolling)
  useEffect(() => {
    if (!shouldPoll) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void fetchEndpoints({ background: true })
    }, 1_500)
    return () => clearInterval(timer)
  }, [fetchEndpoints, shouldPoll])

  const loadSshHosts = useCallback(async (): Promise<RemoteSshHostCandidate[]> => {
    setSshHostsLoading(true)
    setSshHostsError('')
    try {
      const response = await observation.tracedFetch('ui.remote-endpoints.ssh-hosts', '/api/remote-endpoints/ssh-hosts', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      })
      if (response.status === 404) {
        if (mountedRef.current) setSshHosts([])
        return []
      }
      const payload = await readJsonResponse<{ hosts?: RemoteSshHostCandidate[] } | RemoteSshHostCandidate[]>(response)
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.hosts) ? payload.hosts : []
      if (mountedRef.current) setSshHosts(list)
      return list
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (mountedRef.current) setSshHostsError(message)
      throw cause
    } finally {
      if (mountedRef.current) setSshHostsLoading(false)
    }
  }, [observation])

  const loadSshKeys = useCallback(async (): Promise<RemoteLocalSshKeyCandidate[]> => {
    setSshKeysLoading(true)
    try {
      const response = await observation.tracedFetch('ui.remote-endpoints.ssh-keys', '/api/remote-endpoints/ssh-keys', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      })
      if (response.status === 404) {
        if (mountedRef.current) setSshKeys([])
        return []
      }
      const payload = await readJsonResponse<{ keys?: RemoteLocalSshKeyCandidate[] } | RemoteLocalSshKeyCandidate[]>(response)
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.keys) ? payload.keys : []
      if (mountedRef.current) setSshKeys(list)
      return list
    } finally {
      if (mountedRef.current) setSshKeysLoading(false)
    }
  }, [observation])

  const selectEndpoint = useCallback(async (nextId: string): Promise<boolean> => {
    const normalized = nextId === LOCAL_ENDPOINT_ID || isValidRemoteEndpointId(nextId) ? nextId : LOCAL_ENDPOINT_ID
    if (normalized === activeEndpointId) return true
    if (hasDirtyEditors()) {
      const confirmed = await modal.confirm({
        title: '放弃未保存的更改？',
        content: '切换连接设备将重新加载当前视图，未保存的更改会丢失。',
        okText: '放弃并切换',
        cancelText: '继续编辑',
      })
      if (!confirmed) return false
      clearDirtyEditors()
    }
    writeEndpointIdToLocation(normalized)
    setActiveEndpointId(normalized)
    return true
  }, [activeEndpointId, modal])

  const createEndpoint = useCallback(async (input: RemoteEndpointInput): Promise<RemoteEndpointStatus> => {
    commitError('')
    const response = await remoteMutationFetch('ui.remote-endpoints.create', '/api/remote-endpoints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(input),
    })
    const created = extractEndpointStatus(await readJsonResponse(response))
    if (mountedRef.current) {
      invalidateInFlightRefresh(true)
      commitAvailable(true)
      commitRawEndpoints(previous => upsertEndpoint(previous, created))
    }
    return created
  }, [commitAvailable, commitError, commitRawEndpoints, invalidateInFlightRefresh, remoteMutationFetch])

  const updateEndpoint = useCallback(async (endpointId: string, input: Partial<RemoteEndpointInput>): Promise<RemoteEndpointStatus> => {
    commitError('')
    const response = await remoteMutationFetch('ui.remote-endpoints.update', `/api/remote-endpoints/${encodeURIComponent(endpointId)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(input),
    })
    const updated = extractEndpointStatus(await readJsonResponse(response))
    if (mountedRef.current) {
      invalidateInFlightRefresh(true)
      commitRawEndpoints(previous => upsertEndpoint(previous, updated))
    }
    return updated
  }, [commitError, commitRawEndpoints, invalidateInFlightRefresh, remoteMutationFetch])

  const deleteEndpoint = useCallback(async (endpointId: string): Promise<void> => {
    commitError('')
    const token = ++actionTokenRef.current
    setBusyActions(previous => [...previous, { token, endpointId, action: 'delete' }])
    try {
      const response = await remoteMutationFetch('ui.remote-endpoints.delete', `/api/remote-endpoints/${encodeURIComponent(endpointId)}`, {
        method: 'DELETE',
        headers: { accept: 'application/json' },
      })
      if (!response.ok && response.status !== 204) {
        await readJsonResponse(response)
      }
      if (!mountedRef.current) return
      invalidateInFlightRefresh(true)
      commitRawEndpoints(previous => previous.filter(item => item.config.id !== endpointId))
      if (activeEndpointId === endpointId) {
        writeEndpointIdToLocation(LOCAL_ENDPOINT_ID)
        setActiveEndpointId(LOCAL_ENDPOINT_ID)
      }
    } finally {
      if (mountedRef.current) {
        setBusyActions(previous => previous.filter(item => item.token !== token))
      }
    }
  }, [activeEndpointId, commitError, commitRawEndpoints, invalidateInFlightRefresh, remoteMutationFetch])

  const runEndpointAction = useCallback(async (
    traceName: string,
    endpointId: string,
    action: 'connect' | 'disconnect' | 'sync-version',
    body?: Record<string, unknown>,
  ): Promise<RemoteEndpointStatus> => {
    commitError('')
    const token = ++actionTokenRef.current
    const initialState = rawEndpointsRef.current.find(item => item.config.id === endpointId)?.state
    if (POLLING_ACTIONS.has(action)) {
      invalidateInFlightRefresh(false)
    }
    setBusyActions(previous => [...previous, { token, endpointId, action, initialState }])
    let failed = false
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
      const init: RequestInit = { method: 'POST', headers }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await remoteMutationFetch(
        traceName,
        `/api/remote-endpoints/${encodeURIComponent(endpointId)}/${action}`,
        init,
      )
      const status = extractEndpointStatus(await readJsonResponse(response))
      if (mountedRef.current) {
        invalidateInFlightRefresh(true)
        commitRawEndpoints(previous => upsertEndpoint(previous, status))
      }
      return status
    } catch (cause) {
      failed = true
      const code = (cause as { code?: unknown })?.code
      const message = cause instanceof Error ? cause.message : String(cause)
      if (mountedRef.current && code !== 'SSH_PASSWORD_REQUIRED' && code !== 'SSH_AUTH_FAILED') {
        commitError(message)
      }
      throw cause
    } finally {
      if (mountedRef.current) {
        setBusyActions(previous => previous.filter(item => item.token !== token))
        if (failed && POLLING_ACTIONS.has(action)) {
          void fetchEndpoints({ background: true })
        }
      }
    }
  }, [commitError, commitRawEndpoints, fetchEndpoints, invalidateInFlightRefresh, remoteMutationFetch])

  const connect = useCallback(
    (endpointId: string, options?: RemoteEndpointConnectOptions) => {
      const body: Record<string, unknown> = {}
      if (options?.takeoverStandalone) body.takeoverStandalone = true
      if (options?.password !== undefined) body.password = options.password
      if (options?.setupPasswordless) body.setupPasswordless = true
      return runEndpointAction(
        'ui.remote-endpoints.connect',
        endpointId,
        'connect',
        Object.keys(body).length > 0 ? body : undefined,
      )
    },
    [runEndpointAction],
  )
  const disconnect = useCallback((endpointId: string) => runEndpointAction('ui.remote-endpoints.disconnect', endpointId, 'disconnect'), [runEndpointAction])
  const clearPassword = useCallback(async (endpointId: string): Promise<RemoteEndpointStatus> => {
    commitError('')
    const response = await remoteMutationFetch(
      'ui.remote-endpoints.clear-password',
      `/api/remote-endpoints/${encodeURIComponent(endpointId)}/password`,
      { method: 'DELETE', headers: { accept: 'application/json' } },
    )
    const updated = extractEndpointStatus(await readJsonResponse(response))
    if (mountedRef.current) {
      invalidateInFlightRefresh(true)
      commitRawEndpoints(previous => upsertEndpoint(previous, updated))
    }
    return updated
  }, [commitError, commitRawEndpoints, invalidateInFlightRefresh, remoteMutationFetch])
  const syncVersion = useCallback((endpointId: string) => runEndpointAction('ui.remote-endpoints.sync-version', endpointId, 'sync-version'), [runEndpointAction])

  const listRemoteDirectory = useCallback(async (endpointId: string, path?: string): Promise<RemoteDirectoryListing> => {
    const query = path ? `?path=${encodeURIComponent(path)}` : ''
    const response = await observation.tracedFetch(
      'ui.remote-endpoints.fs.list',
      `/api/remote-endpoints/${encodeURIComponent(endpointId)}/fs/list${query}`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) },
    )
    const payload = await readJsonResponse<RemoteDirectoryListing>(response)
    if (typeof payload.path !== 'string' || !Array.isArray(payload.entries)) {
      throw new Error('远端目录清单格式无效')
    }
    return payload
  }, [observation])

  const activeEndpoint = useMemo(
    () => (activeEndpointId === LOCAL_ENDPOINT_ID ? undefined : endpoints.find(item => item.config.id === activeEndpointId)),
    [activeEndpointId, endpoints],
  )
  const isRemote = activeEndpointId !== LOCAL_ENDPOINT_ID
  const headerGetter = useCallback(() => activeEndpointHeader(activeEndpointId), [activeEndpointId])

  return {
    activeEndpointId,
    activeEndpoint,
    isRemote,
    endpoints,
    sshHosts,
    sshKeys,
    available,
    loading,
    sshHostsLoading,
    sshKeysLoading,
    busyEndpointId,
    error,
    sshHostsError,
    activeEndpointHeader: headerGetter,
    refreshEndpoints,
    loadSshHosts,
    loadSshKeys,
    selectEndpoint,
    connect,
    disconnect,
    clearPassword,
    syncVersion,
    createEndpoint,
    updateEndpoint,
    deleteEndpoint,
    listRemoteDirectory,
  }
}
