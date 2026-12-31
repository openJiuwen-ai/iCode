// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { restartCoreRecovery } from './client-management/recovery.js'
import { hasDirtyEditors } from './edit-state.js'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { App as AntdApp } from 'antd'
import { resumableUpdatePlan, savedUpdateErrors } from './client-management/update-status.js'
import { applyConfirmedUpdate, requestUpdateRestart, requestUpdateRetry, waitForRestartResult, type UpdateRestartStage } from './client-management/apply-updates.js'
import type { PlatformUpdateState } from '../../../shared/installation-contracts/platform-update-state.js'
import { normalizeLocalState, type LocalState } from '../../shared/local-state/local-state.js'
import { useBrowserObservation } from './browser-observation.js'
import type { BrowserObservation } from './contracts/browser-observation.js'
import { currentUiSlots, currentUiBundles, syncUiBundles, subscribeUiFailures, type OwnedSlot, type UiBundle } from './extension-runtime.js'
import type { UiApiVersion } from './contracts/ui.js'
import type { AppView, CustomPage } from './types.js'
import { useClientRecovery, useConnectionNotice } from './use-client-recovery.js'
import type { ExtensionPageContribution } from '../../shared/extension-contracts/extension-manifest.js'
import { admitPageContributions, registeredPages, parseRoute, routeHash, type PageRoute, type ClientContext } from './page-registry.js'
import { uiStateRuntime } from './ui-state-runtime.js'
import { commandSearchContributionPoint, type CommandSearchItem, type CommandSearchSnapshot } from './contracts/command-search.js'
import type { UiStateRef } from './contracts/ui-state.js'
import { installBrowserUiNavigation, navigationLocation } from './ui-navigation.js'
import { subscribeSharedClientEvents } from './shared-client-events.js'
import type { DevelopmentUiPreview } from './contracts/development-ui.js'
import { developmentUiBundles, developmentUiMode, selectDevelopmentUiPreview } from './development-ui.js'
import { LOCAL_ENDPOINT_ID } from './contracts/remote-endpoints.js'
import { formatClientServiceError } from './client-service-error.js'
import { formatBusinessFailureSummary } from '../../../shared/plugin-contracts/calls.js'

const CLIENT_REQUEST_TIMEOUT_MS = 8_000
const TRANSIENT_STATE_RETRY_MS = 3_000

class DevelopmentUiLoadError extends Error {}

const sameJson = (left: unknown, right: unknown): boolean =>
  left === right || JSON.stringify(left) === JSON.stringify(right)

const sameStringList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item === right[index])

const samePageSnapshot = (
  left: { slots: OwnedSlot[]; customPages: CustomPage[] },
  right: { slots: OwnedSlot[]; customPages: CustomPage[] },
): boolean =>
  left.slots.length === right.slots.length
  && left.slots.every((slot, index) => slot === right.slots[index])
  && sameJson(left.customPages, right.customPages)

export function resolveRemoteUiBundles(
  remoteBundles: readonly UiBundle[],
  localBundles: readonly UiBundle[],
): UiBundle[] {
  const localById = new Map<string, UiBundle>()
  for (const bundle of localBundles) localById.set(bundle.id, bundle)
  const resolved: UiBundle[] = []
  const seen = new Set<string>()
  for (const remote of remoteBundles) {
    if (seen.has(remote.id)) continue
    const local = localById.get(remote.id)
    if (!local) continue
    seen.add(remote.id)
    resolved.push(local)
  }
  return resolved
}

export function useClientFramework(
  activeEndpointId: string = LOCAL_ENDPOINT_ID,
  localObservation?: BrowserObservation,
  activeEndpointName?: string,
) {
  const observation = useBrowserObservation()
  const { tracedJson } = observation
  const { modal } = AntdApp.useApp()
  const [state, setState] = useState<LocalState>()
  const stateRef = useRef<LocalState | undefined>(undefined)
  const commitState = useCallback((next: LocalState | undefined) => {
    if (sameJson(stateRef.current, next)) return
    stateRef.current = next
    setState(next)
  }, [])
  const [pageSnapshot, setPageContributions] = useState<{ slots: OwnedSlot[]; customPages: CustomPage[] }>({ slots: [], customPages: [] })
  const pageSnapshotRef = useRef(pageSnapshot)
  const { slots, customPages } = pageSnapshot
  const [bundlesReady, setBundlesReady] = useState(false)
  const bundlesReadyRef = useRef(false)
  const commitBundlesReady = useCallback((next: boolean) => {
    if (bundlesReadyRef.current === next) return
    bundlesReadyRef.current = next
    setBundlesReady(next)
  }, [])
  const [refreshSettled, setRefreshSettled] = useState(false)
  const refreshSettledRef = useRef(false)
  const commitRefreshSettled = useCallback((next: boolean) => {
    if (refreshSettledRef.current === next) return
    refreshSettledRef.current = next
    setRefreshSettled(next)
  }, [])
  const [updates, setUpdates] = useState<PlatformUpdateState>()
  const updatesRef = useRef<PlatformUpdateState | undefined>(undefined)
  const commitUpdates = useCallback((next: PlatformUpdateState | undefined) => {
    if (sameJson(updatesRef.current, next)) return
    updatesRef.current = next
    setUpdates(next)
  }, [])
  const [applyingUpdate, setApplyingUpdate] = useState(false)
  const [retryingUpdate, setRetryingUpdate] = useState(false)
  const [updateRestarting, setUpdateRestarting] = useState(false)
  const [updateRestartStage, setUpdateRestartStage] = useState<UpdateRestartStage>()
  const applyingUpdateRef = useRef(false)
  const retryingUpdateRef = useRef(false)
  const updateRestartingRef = useRef(false)
  const eventDisconnectedDuringRestartRef = useRef(false)
  const refreshDeferredDuringRestartRef = useRef(false)
  const restartBlocking = Boolean(updateRestartStage)
  const [updateError, setUpdateError] = useState('')
  const updateErrorRef = useRef('')
  const commitUpdateError = useCallback((next: string) => {
    if (updateErrorRef.current === next) return
    updateErrorRef.current = next
    setUpdateError(next)
  }, [])
  useEffect(() => { commitUpdateError('') }, [commitUpdateError, updates?.restartTarget?.id])
  const [uiRefreshRequired, setUiRefreshRequired] = useState(false)
  const uiRefreshRequiredRef = useRef(false)
  const commitUiRefreshRequired = useCallback((next: boolean) => {
    if (uiRefreshRequiredRef.current === next) return
    uiRefreshRequiredRef.current = next
    setUiRefreshRequired(next)
  }, [])
  const [removedPages, setRemovedPages] = useState<string[]>([])
  const removedPagesRef = useRef<string[]>([])
  const commitRemovedPages = useCallback((updater: (previous: string[]) => string[]) => {
    const next = updater(removedPagesRef.current)
    if (sameStringList(removedPagesRef.current, next)) return
    removedPagesRef.current = next
    setRemovedPages(next)
  }, [])
  const bundleVersions = useRef(new Map<string, string>())
  const [error, setError] = useState('')
  const errorRef = useRef('')
  const commitError = useCallback((next: string) => {
    if (errorRef.current === next) return
    errorRef.current = next
    setError(next)
  }, [])
  const [stateError, setStateError] = useState('')
  const stateErrorRef = useRef('')
  const commitStateError = useCallback((next: string) => {
    if (stateErrorRef.current === next) return
    stateErrorRef.current = next
    setStateError(next)
  }, [])
  const [eventError, setEventError] = useState('')
  const eventErrorRef = useRef('')
  const commitEventError = useCallback((next: string) => {
    if (eventErrorRef.current === next) return
    eventErrorRef.current = next
    setEventError(next)
  }, [])
  const [eventTerminal, setEventTerminal] = useState(false)
  const eventTerminalRef = useRef(false)
  const commitEventTerminal = useCallback((next: boolean) => {
    if (eventTerminalRef.current === next) return
    eventTerminalRef.current = next
    setEventTerminal(next)
  }, [])
  const [eventAttempt, setEventAttempt] = useState(0)
  const [eventReconnecting, setEventReconnecting] = useState(false)
  const eventReconnectingRef = useRef(false)
  const commitEventReconnecting = useCallback((next: boolean) => {
    if (eventReconnectingRef.current === next) return
    eventReconnectingRef.current = next
    setEventReconnecting(next)
  }, [])
  const reconnectEvents = () => { commitEventReconnecting(true); void refreshRecovery(true); setEventAttempt(value => value + 1) }
  const forceRecovery = new URLSearchParams(location.search).has('recovery')
  const { platform, coreError, coreAvailability, rescueError, refreshRecovery } = useClientRecovery(observation, (updateRestarting || restartBlocking) && !forceRecovery)
  const noticesSuspended = (updateRestarting || restartBlocking) && !forceRecovery
  const eventNotice = useConnectionNotice(noticesSuspended ? '' : eventError, noticesSuspended ? false : eventTerminal)
  const serviceNotice = useConnectionNotice(noticesSuspended ? '' : error || stateError, false)
  const connectionNotice = eventError ? '' : serviceNotice
  const visibleUpdateError = updateError || updates?.restartTarget?.error || savedUpdateErrors(updates)
  const resumePlanId = resumableUpdatePlan(updates)
  const [extensionError, setExtensionError] = useState('')
  const extensionErrorRef = useRef('')
  const commitExtensionError = useCallback((next: string) => {
    if (extensionErrorRef.current === next) return
    extensionErrorRef.current = next
    setExtensionError(next)
  }, [])
  const [navigationError, setNavigationError] = useState('')
  const [navigationErrorDetail, setNavigationErrorDetail] = useState('')
  const [developmentError, setDevelopmentError] = useState('')
  const developmentErrorRef = useRef('')
  const commitDevelopmentError = useCallback((next: string) => {
    if (developmentErrorRef.current === next) return
    developmentErrorRef.current = next
    setDevelopmentError(next)
  }, [])
  const [cloudReconnecting, setCloudReconnecting] = useState(false)
  useEffect(() => subscribeUiFailures(commitExtensionError), [commitExtensionError])
  const clearExtensionError = useCallback(() => commitExtensionError(''), [commitExtensionError])
  const clearNavigationError = useCallback(() => { setNavigationError(''); setNavigationErrorDetail('') }, [])
  const clearDevelopmentError = useCallback(() => commitDevelopmentError(''), [commitDevelopmentError])
  const [recovering, setRecovering] = useState(false)
  const [recoveryMessage, setRecoveryMessage] = useState('')
  const refreshing = useRef(false)
  const refreshPending = useRef(false)
  const refreshingState = useRef(false)
  const refreshStatePending = useRef(false)
  const [extensionRevision, setExtensionRevision] = useState(0)
  const [route, setRoute] = useState<PageRoute>(() => parseRoute(location.hash))
  const routeRef = useRef(route)
  routeRef.current = route
  const [previewId] = useState(() => new URLSearchParams(location.search).get('ui-preview'))
  const [developmentPreview, setDevelopmentPreview] = useState<DevelopmentUiPreview>()
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const previewAttemptRef = useRef(0)
  const [loadedPreviewMode, setLoadedPreviewMode] = useState<string | undefined>(previewId === null ? 'installed' : undefined)
  const loadedPreviewModeRef = useRef<string | undefined>(previewId === null ? 'installed' : undefined)
  const commitLoadedPreviewMode = useCallback((next: string | undefined) => {
    if (loadedPreviewModeRef.current === next) return
    loadedPreviewModeRef.current = next
    setLoadedPreviewMode(next)
  }, [])
  const previewMode = developmentUiMode(developmentPreview, route.path, previewAttempt)
  const preview = previewMode !== 'installed'
  const previewModeReady = previewId === null || !!developmentPreview && loadedPreviewMode === previewMode
  const retryDevelopmentPreview = async () => {
    if (hasDirtyEditors() && !await modal.confirm({ title: '放弃未保存的更改？', content: '重新加载将卸载当前页面，未保存的更改会丢失。', okText: '放弃并离开', cancelText: '继续编辑' })) return
    previewAttemptRef.current++
    setPreviewAttempt(previewAttemptRef.current)
    commitLoadedPreviewMode(undefined)
    void refreshRef.current()
  }
  const uiStateVersion = useSyncExternalStore(uiStateRuntime.subscribe, uiStateRuntime.version)
  const commandSearchItems = useMemo<readonly CommandSearchItem[]>(() => {
    void uiStateVersion
    const snapshot = uiStateRuntime.discover(commandSearchContributionPoint)
    const items: CommandSearchItem[] = []
    for (const entry of snapshot.entries) {
      if (entry.status !== 'ready') continue
      const snap = uiStateRuntime.read(entry.state as UiStateRef<CommandSearchSnapshot>)
      if (snap.status === 'ready' && Array.isArray(snap.value?.items)) items.push(...snap.value.items)
    }
    return items
  }, [uiStateVersion])
  const remoteEndpoint = activeEndpointId !== LOCAL_ENDPOINT_ID
    ? { id: activeEndpointId, name: activeEndpointName || activeEndpointId }
    : undefined
  const context: ClientContext = { ...uiStateRuntime.context(), route: navigationLocation(routeHash(route)), objectId: route.objectId, tab: route.tab, device: 'local', ...(remoteEndpoint ? { remoteEndpoint } : {}), preview }
  const view = route.path as AppView
  const publishPageContributions = useCallback((nextSlots: OwnedSlot[], nextContext: ClientContext, nextExternal = pageSnapshotRef.current.customPages, issues: string[] = []) => {
    const admitted = admitPageContributions(nextSlots, nextContext, nextExternal)
    const snapshot = { slots: admitted.slots, customPages: admitted.externalPages }
    if (!samePageSnapshot(pageSnapshotRef.current, snapshot)) {
      pageSnapshotRef.current = snapshot
      setPageContributions(snapshot)
    }
    const reported = [...issues, ...admitted.issues]
    if (reported.length) commitExtensionError(reported.join('\n'))
  }, [commitExtensionError])
  const pages = registeredPages(slots, context, customPages)
  const page = pages.find(item => item.route === (route.path === 'collaboration' ? 'account' : route.path))
  const extensionPage = page?.contribution
  const externalPage = page?.external
  const legacyBundleId = view.startsWith('bundle:') ? view.slice(7) : route.path.startsWith('bundle-') ? route.path.slice(7) : undefined
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('ui.sidebar.collapsed') === '1')
  const toggleSidebar = () => setSidebarCollapsed(collapsed => {
    const next = !collapsed
    localStorage.setItem('ui.sidebar.collapsed', next ? '1' : '0')
    return next
  })

  async function applyUpdates() {
    if (applyingUpdateRef.current || (!updates && !uiRefreshRequired)) return
    applyingUpdateRef.current = true
    let reloading = false
    const beginUpdateRestart = () => {
      updateRestartingRef.current = true
      eventDisconnectedDuringRestartRef.current = false
      refreshDeferredDuringRestartRef.current = false
      setApplyingUpdate(true)
      setUpdateRestarting(true)
      setUpdateRestartStage('submitting')
      commitUpdateError('')
      commitError('')
      commitStateError('')
      commitEventError('')
      commitEventTerminal(false)
    }
    const enterUpdateRestart = () => {
      setUpdateRestartStage('restarting')
    }
    const confirmedPlanId = resumePlanId ?? (updates?.requiresConfirmation ? updates.planId : undefined)
    try {
      const target = updates?.restartTarget
      if (target) {
        if (target.phase !== 'prepared') return
        if (!await modal.confirm({ title: '重启并更新', content: hasDirtyEditors() ? '重启会中断当前操作，未保存的更改会丢失。' : '重启会短暂中断当前业务。', okText: '重启并更新', cancelText: '稍后重启' })) return
        beginUpdateRestart()
        await requestUpdateRestart(target.id, observation)
        enterUpdateRestart()
        await waitForRestartResult(target.id, commitUpdates, observation, setUpdateRestartStage)
        reloading = true
        location.reload()
        return
      }
      if (!await modal.confirm({
        title: '确认刷新并更新',
        content: hasDirtyEditors() ? '本页有编辑操作。请确认已保存需要保留的内容；继续更新会短暂中断业务并刷新页面，未保存的内容会丢失。' : '继续更新会中断当前业务并重启客户端，请确认已保存需要保留的内容。',
        okText: '继续并刷新', cancelText: '返回编辑',
      })) return
      if (!confirmedPlanId) {
        if (uiRefreshRequired) { reloading = true; location.reload() }
        return
      }
      beginUpdateRestart()
      const result = await applyConfirmedUpdate(confirmedPlanId, commitUpdates, observation, enterUpdateRestart, setUpdateRestartStage)
      if (result.error) { commitUpdateError(result.error); return }
      if (result.complete) { reloading = true; location.reload() }
    } catch (cause) { commitUpdateError(cause instanceof Error ? cause.message : String(cause)) }
    finally {
      if (!reloading) {
        const reconnectEventsAfterRestart = eventDisconnectedDuringRestartRef.current
        const refreshDeferred = refreshDeferredDuringRestartRef.current
        eventDisconnectedDuringRestartRef.current = false
        refreshDeferredDuringRestartRef.current = false
        updateRestartingRef.current = false
        setUpdateRestarting(false)
        setUpdateRestartStage(undefined)
        setApplyingUpdate(false)
        applyingUpdateRef.current = false
        if (reconnectEventsAfterRestart) setEventAttempt(value => value + 1)
        else if (refreshDeferred) void refreshRef.current()
      }
    }
  }

  async function retryUpdates() {
    const target = updates?.restartTarget
    if (retryingUpdateRef.current || applyingUpdateRef.current || !target || target.phase !== 'failed' || !target.retryable) return
    retryingUpdateRef.current = true
    setRetryingUpdate(true)
    commitUpdateError('')
    try {
      await requestUpdateRetry(target.id, observation)
      await refreshState()
    } catch (cause) {
      commitUpdateError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRetryingUpdate(false)
      retryingUpdateRef.current = false
    }
  }

  async function restartCore() {
    if (recovering) return
    setRecovering(true)
    setRecoveryMessage('正在重启 Core…')
    try {
      const value = await restartCoreRecovery(observation)
      setRecoveryMessage(value.forced ? 'Core 未正常退出，已强制重启。请检查未完成操作的状态。' : 'Core 已重新启动。')
      await refresh()
    } catch (cause) {
      setRecoveryMessage(`恢复未完成：${formatClientServiceError(cause, '重启 Core 超时，请检查客户端状态后重试')}`)
    } finally { setRecovering(false) }
  }

  async function refreshState() {
    if (refreshingState.current) { refreshStatePending.current = true; return }
    refreshingState.current = true
    try {
      do {
        refreshStatePending.current = false
        const recoveryRefresh = refreshRecovery()
        try {
          const { response, value } = await tracedJson<any>('ui.refresh.state', '/api/local-state', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS) })
          if (!response.ok) throw new Error(value?.error ?? `Core request failed (${response.status})`)
          commitUpdates(value.updates)
          commitState(normalizeLocalState(value))
          commitStateError('')
        } catch (cause) {
          if (!updateRestartingRef.current) commitStateError(formatClientServiceError(cause))
        }
        await recoveryRefresh
      } while (refreshStatePending.current)
    } finally { refreshingState.current = false }
  }

  async function readDevelopmentPreview() {
    if (previewId === null) return undefined
    try {
      const response = await observation.tracedFetch('ui.development.previews', '/development-ui/previews.json', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`开发预览配置读取失败 (${response.status})`)
      return selectDevelopmentUiPreview(await response.json(), previewId)
    } catch (cause) { throw new DevelopmentUiLoadError(formatClientServiceError(cause, '读取开发预览配置超时，请检查网络或重试'), { cause }) }
  }

  async function refresh(includeState = true) {
    const stateRefresh = includeState ? refreshState() : undefined
    if (refreshing.current) { refreshPending.current = true; return }
    refreshing.current = true
    commitExtensionError('')
    commitDevelopmentError('')
    commitError('')
    try {
      const isRemoteView = activeEndpointId !== LOCAL_ENDPOINT_ID
      const [bundleResult, localBundleResult, extensionResult, development] = await Promise.all([
        tracedJson<any>('ui.refresh.bundles', '/api/bundles/contributions', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS) }),
        isRemoteView && localObservation
          ? localObservation.tracedJson<any>('ui.refresh.bundles.local', '/api/bundles/contributions', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS) })
          : Promise.resolve(undefined),
        tracedJson<any>('ui.refresh.extensions', '/api/extensions', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS) }),
        readDevelopmentPreview(),
      ])
      if (development) setDevelopmentPreview(development)
      const requestedMode = developmentUiMode(development, routeRef.current.path, previewAttemptRef.current)
      const nextContext = { ...context, preview: requestedMode !== 'installed' }
      const [{ response: bundleResponse, value: bundleValue }, { response: extensionResponse, value: extensionValue }] = [bundleResult, extensionResult]
      if (!bundleResponse.ok) throw new Error(bundleValue?.error ?? `Bundle request failed (${bundleResponse.status})`)
      if (extensionResponse.ok && !Array.isArray(extensionValue.extensions)) throw new Error('扩展清单格式错误')
      if (!Array.isArray(bundleValue.bundles)) throw new Error('插件贡献清单格式错误')
      let activeBundles: UiBundle[] = bundleValue.bundles
      if (localBundleResult) {
        const { response: localBundleResponse, value: localBundleValue } = localBundleResult
        if (!localBundleResponse.ok) throw new Error(localBundleValue?.error ?? `Local bundle request failed (${localBundleResponse.status})`)
        if (!Array.isArray(localBundleValue.bundles)) throw new Error('本机插件贡献清单格式错误')
        activeBundles = resolveRemoteUiBundles(bundleValue.bundles, localBundleValue.bundles)
      }
      const navigationIssues: string[] = []
      if (!extensionResponse.ok) navigationIssues.push(extensionValue?.error ?? `扩展清单读取失败 (${extensionResponse.status})`)
      let declaredPages: CustomPage[] | undefined
      if (extensionResponse.ok) {
        const externalDeclarations: CustomPage[] = extensionValue.extensions.flatMap((extension: { id: string; version: string; uiApi?: UiApiVersion; entry?: string; extensionType: string; enabled: boolean; contributions?: { pages?: ExtensionPageContribution[] } }) => {
          if (!extension.enabled || extension.extensionType === 'native') return []
          if (extension.extensionType !== 'h5' && extension.extensionType !== 'miniapp') throw new Error('未知外部页面承载类型')
          const type = extension.extensionType
          return (extension.contributions?.pages ?? []).map(page => ({ ...page, id: extension.id, pageId: page.id, version: extension.version, uiApi: extension.uiApi, type, entry: extension.entry }))
        })
        const admitted = admitPageContributions([], nextContext, externalDeclarations)
        declaredPages = admitted.externalPages
        navigationIssues.push(...admitted.issues)
      }
      try {
        const previousPages = currentUiSlots().filter(item => item.slot === 'page').map(item => item.bundleId)
        const previousVersions = bundleVersions.current
        const versions = new Map<string, string>((extensionValue.extensions ?? []).filter((item: { extensionType: string }) => item.extensionType === 'native').map((item: { id: string; version: string }) => [item.id, item.version]))
        const deferredBundles = new Set<string>()
        const selectedBundles: UiBundle[] = development && requestedMode !== 'installed' ? developmentUiBundles(activeBundles, development, previewAttemptRef.current) : activeBundles
        try { await syncUiBundles(selectedBundles, bundleId => {
          if (requestedMode !== developmentUiMode(development, routeRef.current.path, previewAttemptRef.current)) return true
          if (!hasDirtyEditors(bundleId)) return false
          deferredBundles.add(bundleId)
          return true
        }, observation) }
        catch (cause) { navigationIssues.push(cause instanceof Error ? cause.message : String(cause)) }
        finally {
          if (requestedMode !== developmentUiMode(development, routeRef.current.path, previewAttemptRef.current)) refreshPending.current = true
          else {
            commitUiRefreshRequired(deferredBundles.size > 0)
            if (previewId !== null) for (const id of deferredBundles) navigationIssues.push(`${id}: 开发预览切换等待当前编辑完成，请保存后重新尝试。`)
            if (selectedBundles.every(bundle => currentUiBundles().some(current => current.id === bundle.id && current.module === bundle.module && current.version === bundle.version))) commitLoadedPreviewMode(requestedMode)
            const current = currentUiSlots()
            const pages = new Set(current.filter(item => item.slot === 'page').map(item => item.bundleId))
            const externalPages = declaredPages ?? pageSnapshotRef.current.customPages
            const waiting = new Set(externalPages.filter(item => deferredBundles.has(item.id)).map(item => item.id))
            for (const id of waiting) navigationIssues.push(`${id}: 外部页面等待当前编辑完成并刷新。`)
            publishPageContributions(current, nextContext, externalPages.filter(item => !waiting.has(item.id)), navigationIssues)
            if (extensionResponse.ok) {
              const removed = previousPages.filter(id => versions.has(id) && previousVersions.has(id) && versions.get(id) !== previousVersions.get(id))
              commitRemovedPages(previous => [...new Set([...previous, ...removed])].filter(id => !pages.has(id)))
              bundleVersions.current = versions
            }
          }
        }
      } catch (cause) {
        if (!updateRestartingRef.current) commitExtensionError(cause instanceof Error ? cause.message : String(cause))
      } finally { commitBundlesReady(true) }
    } catch (cause) {
      if (cause instanceof DevelopmentUiLoadError) commitDevelopmentError(cause.message)
      else if (!updateRestartingRef.current) commitError(formatClientServiceError(cause))
    } finally {
      await stateRefresh
      commitRefreshSettled(true)
      refreshing.current = false
      if (refreshPending.current) {
        refreshPending.current = false
        void refreshRef.current(false)
      }
    }
  }

  const recheckClient = () => { void refreshRecovery(true); void refresh() }
  const reconnectCloud = () => {
    setCloudReconnecting(true)
    void Promise.allSettled([refreshRecovery(true), refresh()]).finally(() => setCloudReconnecting(false))
  }
  const refreshRef = useRef(refresh)
  const refreshStateRef = useRef(refreshState)
  useEffect(() => {
    refreshRef.current = refresh
    refreshStateRef.current = refreshState
  })
  const retryableLocalError = Boolean(stateError || (error && activeEndpointId === LOCAL_ENDPOINT_ID))
  useEffect(() => {
    if (noticesSuspended || coreAvailability === 'unavailable' || !retryableLocalError) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      clearTimeout(timer)
      if (cancelled || document.visibilityState === 'hidden') return
      timer = setTimeout(attempt, TRANSIENT_STATE_RETRY_MS)
    }
    const attempt = () => {
      clearTimeout(timer)
      if (cancelled || document.visibilityState === 'hidden') return
      const run = errorRef.current && activeEndpointId === LOCAL_ENDPOINT_ID
        ? refreshRef.current(true)
        : refreshStateRef.current()
      void run.finally(() => {
        if (!cancelled && (stateErrorRef.current || (errorRef.current && activeEndpointId === LOCAL_ENDPOINT_ID))) {
          schedule()
        }
      })
    }
    const onVisibility = () => {
      clearTimeout(timer)
      if (!cancelled && document.visibilityState !== 'hidden') attempt()
    }
    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      cancelled = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [retryableLocalError, noticesSuspended, coreAvailability, activeEndpointId])
  useEffect(() => {
    commitEventTerminal(false)
    commitEventError('')
    void refreshRef.current()
    let scheduled: ReturnType<typeof setTimeout> | undefined
    let scheduledState = false
    let observing = true
    const queue = (includeState: boolean) => {
      if (!observing) return
      scheduledState = scheduledState || includeState
      if (scheduled) return
      scheduled = setTimeout(() => {
        scheduled = undefined
        const next = scheduledState
        scheduledState = false
        void refreshRef.current(next)
      }, 0)
    }
    const pause = () => {
      observing = false
      if (scheduled) clearTimeout(scheduled)
      scheduled = undefined; scheduledState = false
    }
    try {
      return subscribeSharedClientEvents({
        event(event) {
          observing = true
          commitEventReconnecting(false)
          if (updateRestartingRef.current) {
            eventDisconnectedDuringRestartRef.current = false
            commitEventTerminal(false)
            commitEventError('')
            if (event.type === 'bundles' || event.type === 'extensions' || event.type === 'resync' || event.type === 'platform') {
              refreshDeferredDuringRestartRef.current = true
            }
            return
          }
          commitEventTerminal(event.core === 'closed' || event.daemon === 'closed')
          if (event.core === 'closed') commitEventError('Core 事件连接已终止，请检查访问权限和事件协议后重新连接。编辑内容已保留。')
          else if (event.core === 'unavailable') commitEventError('Core 事件连接暂不可用，正在等待恢复。编辑内容已保留。')
          else if (event.daemon === 'closed') commitEventError('Daemon 事件连接已终止，请检查访问权限和事件协议后重新连接。编辑内容已保留。')
          else if (event.daemon === 'unavailable') commitEventError('Daemon 事件连接不可用，请检查客户端状态。编辑内容已保留。')
          else if (event.core === 'ready' && event.daemon === 'ready') commitEventError('')
          else commitEventError('事件通知连接正在恢复。编辑内容已保留。')
          if (event.core !== 'ready' || event.daemon !== 'ready') void refreshRecovery()
          if (event.type === 'bundles' || event.type === 'extensions') { setExtensionRevision(value => value + 1); queue(false) }
          else if (event.type === 'resync' || event.type === 'platform') queue(true)
        },
        pause,
        error(cause, terminal) {
          pause()
          if (terminal) commitEventReconnecting(false)
          if (updateRestartingRef.current) {
            eventDisconnectedDuringRestartRef.current = true
            return
          }
          commitEventTerminal(terminal)
          commitEventError(cause instanceof Error ? cause.message : String(cause))
          void refreshRecovery()
        },
      }, { endpointId: activeEndpointId })
    } catch (cause) { pause(); commitEventReconnecting(false); commitEventTerminal(true); commitEventError(cause instanceof Error ? cause.message : String(cause)) }
  }, [observation, publishPageContributions, refreshRecovery, eventAttempt, activeEndpointId, commitEventError, commitEventReconnecting, commitEventTerminal])
  useEffect(() => {
    if (!previewModeReady) void refreshRef.current(false)
  }, [previewMode, previewModeReady])
  useEffect(() => {
    if (!bundlesReady) return
    return installBrowserUiNavigation({
      dirty: hasDirtyEditors,
      confirm: async signal => {
        if (!hasDirtyEditors()) return true
        const dialog = modal.confirm({ title: '放弃未保存的更改？', content: '离开将卸载当前页面，未保存的更改会丢失。', okText: '放弃并离开', cancelText: '继续编辑' })
        const cancel = () => dialog.destroy()
        signal.addEventListener('abort', cancel, { once: true })
        try { return !!await dialog && !signal.aborted }
        finally { signal.removeEventListener('abort', cancel) }
      },
      accept: location => {
        setNavigationError('')
        setNavigationErrorDetail('')
        setRoute(parseRoute(location.hash))
      },
      failed: (cause, meta) => {
        if (meta?.initial) return
        const formatted = formatBusinessFailureSummary(cause, { offlineLabel: '云端服务暂不可达，无法切换目标页面' })
        setNavigationError(formatted.summary)
        setNavigationErrorDetail(formatted.detail)
      },
    })
  }, [modal, bundlesReady])
  const localOnline = coreAvailability === 'available'
  const cloudOnline = state?.connected === true
  const cloudOffline = localOnline && state !== undefined && !cloudOnline
  const online = localOnline && cloudOnline


  return { commandSearchItems, developmentPreview, developmentError, previewModeReady, retryDevelopmentPreview, externalPage, extensionPage, sidebarCollapsed, online, localOnline, cloudOnline, cloudOffline, cloudReconnecting, reconnectCloud, pages, page, legacyBundleId, slots, bundlesReady, refreshSettled, route, view, context, preview, toggleSidebar, updates, uiRefreshRequired, applyingUpdate, retryingUpdate, updateRestarting, updateRestartStage, visibleUpdateError, resumePlanId, applyUpdates, retryUpdates, reconnectEvents, coreError, connectionNotice, eventNotice, eventTerminal, eventReconnecting, eventError, error, stateError, rescueError, recoveryMessage, platform, recovering, refresh, recheckClient, restartCore, extensionRevision, removedPages, setError: commitError, state, extensionError, clearExtensionError, navigationError, navigationErrorDetail, clearNavigationError, clearDevelopmentError }
}
