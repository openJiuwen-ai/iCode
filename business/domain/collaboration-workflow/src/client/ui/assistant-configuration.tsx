// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Alert, Button, Empty, Space, Tag, Tooltip } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import type { WorkflowAuthoringBasis, WorkflowDraft } from '../../../contracts/authoring.js'
import {
  ConfigurationSessionPanel,
  SessionDraftTray,
  readSessionSelection,
  sessionSelectionKey,
  subscribeSessionSelection,
  type ConfigurationSessionDraftSummary,
} from '@icode-teams/internal-collab-ui/assistant'
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { isValidDraftRequestId, type SyncedDraftRef } from './shared-workflow-drafts.js'

export type WorkflowConfigurationTarget = { scene: 'shared-template'; templateId: string } | { scene: 'project-template'; projectId: string; teamId: string; templateId: string }
export interface ConfigurationDraftReturn { configuration: true; target: WorkflowConfigurationTarget; requestId: string; draftRevision: number; operationId: string }
export interface PendingDraftConflict { requestId: string; basis: WorkflowAuthoringBasis; draft: WorkflowDraft }

function parseSyncedDraft(raw: unknown): SyncedDraftRef | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (!isValidDraftRequestId(value.requestId) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || typeof value.operationId !== 'string') return undefined
  return { requestId: value.requestId, revision: Number(value.revision), operationId: value.operationId }
}

export function DraftSyncTag({ revision }: { revision: number }) {
  return (
    <Tag style={{ margin: 0, background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)', borderColor: 'transparent' }}>
      已同步草稿 v{revision}
    </Tag>
  )
}

export function DraftConflictBanner({ revision, busy, onAdopt, onKeep }: { revision: number; busy: boolean; onAdopt(): void; onKeep(): void }) {
  return (
    <Alert
      type="warning"
      showIcon
      banner
      title={`iCode 已更新草稿 v${revision}`}
      action={
        <Space size={6}>
          <Button size="small" type="primary" loading={busy} onClick={onAdopt}>采用草稿 v{revision}</Button>
          <Button size="small" disabled={busy} onClick={onKeep}>保留当前修改</Button>
        </Space>
      }
    />
  )
}

export function useWorkflowDraftSync({
  context,
  enabled,
  target,
  capability,
  returnedRequestId,
  returnedDraft,
  onDraftCandidate,
}: {
  context: UiMountContext
  enabled: boolean
  target: WorkflowConfigurationTarget | undefined
  capability: 'collaboration-workflow.shared-authoring' | 'collaboration-workflow.project-authoring'
  returnedRequestId: string | undefined
  returnedDraft: WorkflowDraft | undefined
  onDraftCandidate: (requestId: string, summary: ConfigurationSessionDraftSummary, signal: AbortSignal) => Promise<'applied' | 'conflict' | 'unchanged' | 'stale' | 'retry'>
}): { syncError: string } {
  const identity = contextIdentity(context)
  const targetKey = target ? JSON.stringify(target) : ''
  const selectionKey = target ? sessionSelectionKey(identity, capability, target) : ''
  const [selectionEvent, setSelectionEvent] = useState<{ key: string; requestId: string | undefined }>()
  const [errorState, setErrorState] = useState<{ scope: string; message: string }>()

  useEffect(() => {
    if (!selectionKey) return
    return subscribeSessionSelection(selectionKey, requestId => {
      setSelectionEvent({ key: selectionKey, requestId })
    })
  }, [selectionKey])

  let rememberedRequestId: string | undefined
  let selectionReadError = ''
  if (selectionKey) {
    if (selectionEvent?.key === selectionKey) {
      rememberedRequestId = selectionEvent.requestId
    } else {
      try { rememberedRequestId = readSessionSelection(selectionKey) }
      catch (cause) { selectionReadError = failureMessage(cause) }
    }
  }
  const trackedRequestId = rememberedRequestId ?? returnedRequestId
  const scope = `${targetKey}:${trackedRequestId ?? ''}:${enabled}`

  const latest = useRef({ onDraftCandidate, returnedRequestId, returnedDraft })
  useLayoutEffect(() => {
    latest.current = { onDraftCandidate, returnedRequestId, returnedDraft }
  })

  useEffect(() => {
    if (!enabled || !targetKey || !trackedRequestId) return
    const parsedTarget = JSON.parse(targetKey) as WorkflowConfigurationTarget
    const lifecycle = new AbortController()
    const rootSignal = AbortSignal.any([context.signal, lifecycle.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    let requestAbort: AbortController | null = null
    let inFlight = false
    let rerun = false
    let stopped = false

    const clearTimer = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    }
    const abortInFlight = () => {
      requestAbort?.abort()
      requestAbort = null
    }
    const schedule = () => {
      clearTimer()
      if (stopped || rootSignal.aborted || document.visibilityState !== 'visible') return
      timer = setTimeout(() => { timer = undefined; void poll() }, 2500)
    }
    const poll = async () => {
      if (stopped || rootSignal.aborted || document.visibilityState !== 'visible') return
      if (inFlight) { rerun = true; return }
      clearTimer()
      inFlight = true
      rerun = false
      const controller = new AbortController()
      requestAbort = controller
      const signal = AbortSignal.any([rootSignal, controller.signal])
      try {
        const raw = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.session.list', target: parsedTarget, offset: 0 }, signal))
        signal.throwIfAborted()
        if (!Array.isArray(raw.sessions) || typeof raw.hasMore !== 'boolean') throw new Error('配置会话目录无效')
        const matched = (raw.sessions as unknown[]).find(entry => record(entry).requestId === trackedRequestId)
        if (!matched) {
          stopped = true
          if (!signal.aborted) setErrorState(previous => previous?.scope === scope ? undefined : previous)
          return
        }
        const item = record(matched)
        const rawDraft = item.draft
        let summary: ConfigurationSessionDraftSummary | undefined
        if (rawDraft !== undefined) {
          const parsed = record(rawDraft)
          if (!Number.isSafeInteger(parsed.revision) || Number(parsed.revision) < 1 || typeof parsed.operationId !== 'string' || typeof parsed.savedAt !== 'string') {
            throw new Error('配置会话草稿摘要无效')
          }
          summary = { revision: Number(parsed.revision), operationId: parsed.operationId, savedAt: parsed.savedAt }
        }
        if (summary) {
          const { returnedRequestId: loadedReq, returnedDraft: loadedDraft } = latest.current
          const alreadyLoaded = loadedReq === trackedRequestId && loadedDraft !== undefined
            && (loadedDraft.revision > summary.revision
              || loadedDraft.revision === summary.revision && loadedDraft.operationId === summary.operationId)
          if (!alreadyLoaded) {
            const outcome = await latest.current.onDraftCandidate(trackedRequestId, summary, signal)
            signal.throwIfAborted()
            if (outcome === 'stale') stopped = true
            else if (outcome === 'retry') rerun = true
          }
        } else if (item.preparation === 'failed' || item.start === 'failed') {
          stopped = true
        }
        if (!signal.aborted) setErrorState(previous => previous?.scope === scope ? undefined : previous)
      } catch (cause) {
        if (!signal.aborted) setErrorState({ scope, message: `草稿同步检查失败：${failureMessage(cause)}` })
      } finally {
        if (requestAbort === controller) requestAbort = null
        inFlight = false
        if (!stopped && !rootSignal.aborted && document.visibilityState === 'visible') {
          if (rerun) { rerun = false; void poll() }
          else schedule()
        }
      }
    }
    const onFocus = () => {
      if (stopped || rootSignal.aborted || document.visibilityState !== 'visible') return
      void poll()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (!stopped && !rootSignal.aborted) void poll()
      } else {
        clearTimer()
        abortInFlight()
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (document.visibilityState === 'visible') void poll()
    return () => {
      stopped = true
      clearTimer()
      abortInFlight()
      lifecycle.abort()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [context, enabled, scope, targetKey, trackedRequestId])

  return { syncError: selectionReadError || (errorState?.scope === scope ? errorState.message : '') }
}

export function WorkflowConfigurationPanel({ context, target, title, request, basis, syncedDraft, onApply, onCopy, presentation }: { context: UiMountContext; target: WorkflowConfigurationTarget; title: string; request?: AssistantRegionInput; basis?: () => Promise<WorkflowAuthoringBasis>; syncedDraft?: SyncedDraftRef; onApply?: (draft: WorkflowDraft, basis: WorkflowAuthoringBasis, result: ConfigurationDraftReturn) => Promise<void>; onCopy?: () => Promise<void>; presentation?: 'dialog' | 'inline' }) {
  const shared = target.scene === 'shared-template'
  const baseInput: AssistantRegionInput = request ?? { schema: 'teams-assistant-view-v1', requestIdentity: contextIdentity(context), view: 'launch', query: '', mine: true, object: { capability: `collaboration-workflow.${shared ? 'shared' : 'project'}-authoring`, key: JSON.stringify(target), kind: 'template', title, region: shared ? 'assistant.shared-authoring' : 'assistant.workflow', input: { target }, access: { view: true, modify: true, launch: true, records: true, sessions: true } } }
  const resolvedSyncedDraft = syncedDraft ?? parseSyncedDraft(request?.object.input.syncedDraft)
  const needsDefaultResolution = baseInput.view === 'launch' && baseInput.mode !== 'new' && baseInput.object.access.launch
  const targetKey = JSON.stringify(target)
  const selectionKey = sessionSelectionKey(baseInput.requestIdentity, baseInput.object.capability, baseInput.object.input.target)
  const contextRef = useRef(context)
  useLayoutEffect(() => { contextRef.current = context })
  const preflightCache = useRef<{ key: string; promise: Promise<unknown> } | null>(null)
  const [resolved, setResolved] = useState<{ key: string; mode: 'default' | 'new' }>()
  useEffect(() => {
    if (!needsDefaultResolution) return
    const controller = new AbortController()
    const signal = AbortSignal.any([contextRef.current.signal, controller.signal])
    let remembered: string | undefined
    try { remembered = readSessionSelection(selectionKey) }
    catch { setResolved({ key: targetKey, mode: 'default' }); return }
    const promise = ownerCall(contextRef.current, 'collaboration-workflow', { action: 'assistant.session.list', target: JSON.parse(targetKey), offset: 0 }, signal)
    preflightCache.current = { key: targetKey, promise }
    void promise.then(raw => {
      if (signal.aborted) return
      const value = record(raw)
      const sessions = Array.isArray(value.sessions) ? value.sessions.map(record) : []
      const activeSessions = sessions.filter(item => item.abandoned !== true)
      const matchedRemembered = remembered !== undefined && activeSessions.some(item => item.requestId === remembered)
      const singleAutoSelected = remembered === undefined && activeSessions.length === 1 && value.hasMore !== true
      setResolved({ key: targetKey, mode: matchedRemembered || singleAutoSelected ? 'default' : 'new' })
    }).catch(() => {
      if (!signal.aborted) setResolved({ key: targetKey, mode: 'default' })
    })
    return () => {
      controller.abort()
      if (preflightCache.current?.promise === promise) preflightCache.current = null
    }
  }, [context.signal, needsDefaultResolution, selectionKey, targetKey])
  const execute = useCallback((value: Record<string, unknown>, signal: AbortSignal) => {
    if (value.action === 'assistant.session.list' && value.offset === 0 && preflightCache.current?.key === targetKey) {
      const cached = preflightCache.current.promise
      preflightCache.current = null
      return cached
    }
    return ownerCall(contextRef.current, 'collaboration-workflow', value, signal)
  }, [targetKey])
  if (needsDefaultResolution && resolved?.key !== targetKey) return null
  const input: AssistantRegionInput = needsDefaultResolution && resolved?.key === targetKey ? { ...baseInput, mode: resolved.mode } : baseInput
  return <ConfigurationSessionPanel context={context} request={input} execute={execute} initial={basis ? async () => ({ basis: await basis() }) : undefined} presentation={presentation} actions={!input.object.access.modify && onCopy ? <CopyTemplate onCopy={onCopy} /> : undefined}>{input.object.access.modify ? requestId => <ConfigurationDraft key={requestId} context={context} target={target} requestId={requestId} syncedDraft={resolvedSyncedDraft} onApply={onApply} /> : undefined}</ConfigurationSessionPanel>
}
function CopyTemplate({onCopy}:{onCopy:()=>Promise<void>}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),running=useRef(false)
  return <>{error&&<Alert type="error" title={error}/>}<Button type="primary" loading={busy} onClick={()=>{if(running.current)return;running.current=true;setBusy(true);setError('');void onCopy().catch(cause=>setError(failureMessage(cause))).finally(()=>{running.current=false;setBusy(false)})}}>创建副本并调整</Button></>
}
function ConfigurationDraft({ context, target, requestId, syncedDraft, onApply }: { context: UiMountContext; target: WorkflowConfigurationTarget; requestId: string; syncedDraft?: SyncedDraftRef; onApply?: (draft: WorkflowDraft, basis: WorkflowAuthoringBasis, result: ConfigurationDraftReturn) => Promise<void> }) {
  type DraftView = { draft: WorkflowDraft | null; basis: WorkflowAuthoringBasis; canApply: boolean }
  const [value, setValue] = useState<DraftView>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const lifetime = useRef<AbortController | null>(null), autoController = useRef<AbortController | null>(null), running = useRef(false)
  const targetKey = JSON.stringify(target)
  useLayoutEffect(() => { const controller = new AbortController(); lifetime.current = controller; return () => controller.abort() }, [context.signal, targetKey, requestId])
  const readDraft = async (signal: AbortSignal): Promise<DraftView> => {
    const parsedTarget = JSON.parse(targetKey) as WorkflowConfigurationTarget
    const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.configuration.draft.get', target: parsedTarget, requestId }, signal))
    signal.throwIfAborted()
    if (result.contractVersion !== 1 || result.requestId !== requestId || typeof result.canApply !== 'boolean' || record(record(result.basis).manifest).id !== parsedTarget.templateId || result.draft && record(record(result.draft).manifest).id !== parsedTarget.templateId) throw new Error('原配置草稿与模板不一致')
    return result as unknown as DraftView
  }
  useEffect(() => {
    const controller = new AbortController()
    autoController.current = controller
    const signal = AbortSignal.any([context.signal, controller.signal])
    void readDraft(signal)
      .then(next => {
        if (!signal.aborted) { setValue(next); setError('') }
      })
      .catch(cause => {
        if (!signal.aborted) setError(failureMessage(cause))
      })
    return () => {
      controller.abort()
      if (autoController.current === controller) autoController.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context, targetKey, requestId])
  const begin = () => {
    if (running.current || !lifetime.current || lifetime.current.signal.aborted || context.signal.aborted) return
    autoController.current?.abort()
    running.current = true; setBusy(true); setError('')
    return AbortSignal.any([context.signal, lifetime.current.signal])
  }
  const finish = (signal: AbortSignal) => { running.current = false; if (!signal.aborted) setBusy(false) }
  const read = async () => {
    const signal = begin(); if (!signal) return
    try { setValue(await readDraft(signal)) }
    catch (cause) { if (!signal.aborted) setError(failureMessage(cause)) }
    finally { finish(signal) }
  }
  const apply = async () => {
    if (!onApply || !value?.draft || !value.canApply) return
    const signal = begin(); if (!signal) return
    try {
      const current = await readDraft(signal), draft = current.draft
      setValue(current)
      if (!current.canApply) throw new Error('原模板依据或修改权限已变化，草稿仍可查看')
      if (!draft || draft.revision !== value.draft.revision || draft.operationId !== value.draft.operationId || draft.source !== value.draft.source || draft.manifest.manifestSha256 !== value.draft.manifest.manifestSha256 || JSON.stringify(current.basis) !== JSON.stringify(value.basis)) throw new Error('原返回稿已变化，请核对后重新载入')
      await onApply(draft, current.basis, { configuration: true, target, requestId, draftRevision: draft.revision, operationId: draft.operationId }); signal.throwIfAborted()
    } catch (cause) { if (!signal.aborted) setError(failureMessage(cause)) }
    finally { finish(signal) }
  }
  const isSynced = Boolean(
    value?.draft && syncedDraft
    && syncedDraft.requestId === requestId
    && syncedDraft.revision === value.draft.revision
    && syncedDraft.operationId === value.draft.operationId,
  )
  return (
    <SessionDraftTray
      title="原会话返回草稿"
      badge={
        value?.draft ? (
          <Space size={4} wrap>
            <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>v{value.draft.revision} · 待审阅草稿</Tag>
            {isSynced && <Tag style={{ margin: 0, background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)', borderColor: 'transparent' }}>已同步画布</Tag>}
          </Space>
        ) : undefined
      }
      subtitle={value?.draft ? value.draft.manifest.title : undefined}
      actions={
        <>
          <Button size="small" loading={busy} onClick={() => void read()}>读取返回草稿</Button>
          {value?.draft && onApply && !isSynced && (
            <Tooltip title={!value.canApply ? '原模板依据或修改权限已变化' : undefined}>
              <Button size="small" type="primary" disabled={busy || !value.canApply} onClick={() => void apply()}>载入画布审阅</Button>
            </Tooltip>
          )}
        </>
      }
      extra={
        <>
          {error && <Alert type="error" title={error} />}
          {value?.draft ? (
            <details style={{ fontSize: 'var(--ui-font-size-caption)' }}>
              <summary style={{ cursor: 'pointer', color: 'var(--ui-color-muted)' }}>查看源码</summary>
              <pre style={{ maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '6px 0 0', padding: 8, background: 'var(--ui-color-surface)', borderRadius: 'var(--ui-radius)' }}>{value.draft.source}</pre>
            </details>
          ) : (
            value && <Empty description="尚无返回草稿" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          )}
        </>
      }
    />
  )
}
