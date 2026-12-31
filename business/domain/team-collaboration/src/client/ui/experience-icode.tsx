// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { WorkSessionScope, ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace'
import type {
  ICodeAssociatedSessions,
  ICodeEntryCommand,
  ICodeEntryNewPreview,
  ICodeEntryPreview,
  ICodeEntryRecentPreview,
  ICodeEntryResult,
} from '../../../contracts/icode-entry.js'
import { contextIdentity, ownerCall, ProjectRequestError, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { readSessionSelection, rememberSessionSelection, sessionSelectionKey } from '@icode-teams/internal-collab-ui/assistant'
import { appendEntryFact, deliverEntryFacts, entryReceipt, type EntryFact } from '../entry-measurement.js'
import { publishTaskSessionChanges } from './experience-events.js'
import { ScopedICodeView } from './experience-icode-view.js'

export const ICODE_ENTRY_POLL_INTERVAL_MS = 1500
export const ICODE_ENTRY_MAX_FOLLOWUPS = 240

export interface ICodeSessionOpenedDetail {
  result: ICodeEntryResult
  mode: 'default' | 'new'
  instanceName?: string
  scope: WorkSessionScope
}

export function formatSessionOpenedNotice(detail: ICodeSessionOpenedDetail): string {
  const message = detail.result.message.trim()
  if (message.includes('未启用会话管理插件')) return message
  if (detail.mode === 'default') {
    if (message.startsWith('已回到')) return message.replace(/。$/, '')
    return '已恢复原会话'
  }
  const rawName = (detail.instanceName ?? detail.result.instanceName)?.trim()
  const toolName = rawName ? rawName.split(/\s+·\s+/)[0]?.trim() || rawName : undefined
  return toolName ? `已在终端打开 ${toolName} 会话` : '已在终端打开协作会话'
}

export function ScopedICode(props: Parameters<typeof ScopedICodeBody>[0]) {
  const key = JSON.stringify([contextIdentity(props.context), props.input.project.id, props.scope, props.mode, props.recentRequestId])
  return <ScopedICodeBody key={key} {...props} />
}

function ScopedICodeBody({
  context,
  input,
  scope,
  knownTarget,
  mode: initialMode = 'default',
  recentRequestId,
  pollIntervalMs = ICODE_ENTRY_POLL_INTERVAL_MS,
  onOpened,
  close,
}: {
  context: UiMountContext
  input: Pick<ProjectExperienceInput, 'access'> & { project: Pick<ProjectExperienceInput['project'], 'id' | 'name'> }
  scope: WorkSessionScope
  knownTarget?: { taskKey?: string; taskTitle?: string; nodeTitle?: string }
  mode?: 'default' | 'new'
  recentRequestId?: string
  pollIntervalMs?: number
  onOpened?(detail: ICodeSessionOpenedDetail): void
  close(): void
}) {
  const [target] = useState(() => ({
    projectId: input.project.id,
    ...(scope.kind === 'project' ? {} : { taskId: scope.taskId, ...(scope.kind === 'node' ? { nodeId: scope.nodeId } : {}) }),
  }))
  const selectionKey = sessionSelectionKey(contextIdentity(context), 'team-collaboration.icode-entry', target)
  const [selectedRequestId, setSelectedRequestId] = useState(recentRequestId)
  const [sessions, setSessions] = useState<ICodeAssociatedSessions>()
  const [sessionOffset, setSessionOffset] = useState(0)
  const [sessionsError, setSessionsError] = useState<string>()
  const preferred = useRef<string | undefined>(undefined)
  const selectionTouched = useRef(false)
  const [preview, setPreview] = useState<Partial<ICodeEntryPreview>>()
  const [mode, setMode] = useState<'default' | 'new'>(recentRequestId ? 'default' : 'new')
  const [newLoading, setNewLoading] = useState(!recentRequestId)
  const [recentLoading, setRecentLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<ICodeEntryResult>()
  const [agentSetup, setAgentSetup] = useState(false)
  const [directorySetup, setDirectorySetup] = useState(false)
  const [newError, setNewError] = useState<string>()
  const [recentError, setRecentError] = useState<string>()
  const [recoverable, setRecoverable] = useState(false)
  const [uncertainExhausted, setUncertainExhausted] = useState(false)
  const [activeOperationId, setActiveOperationId] = useState<string>()
  const [userChosen, setUserChosen] = useState(initialMode !== 'default' || Boolean(recentRequestId))

  const loading = mode === 'new' ? newLoading : recentLoading
  const generation = useRef({ new: 0, recent: 0 })
  const request = useRef<Partial<Record<'new' | 'recent', AbortController>>>({})
  const alive = useRef(true)
  const activeCommand = useRef<AbortController | undefined>(undefined)
  const chosen = useRef(initialMode !== 'default' || Boolean(recentRequestId))
  const operation = useRef<ICodeEntryCommand | undefined>(undefined)
  const adoptedOperationId = useRef<string | undefined>(undefined)
  const explicitNew = useRef(initialMode === 'new' && !recentRequestId)
  const followups = useRef(0)
  const followupStart = useRef(0)
  const verifications = useRef(0)
  const identityKey = JSON.stringify(contextIdentity(context))
  const contextSignal = context.signal
  const callContext = useMemo(
    () => ({ signal: contextSignal, observation: context.observation, regionInput: { requestIdentity: JSON.parse(identityKey) } }) as UiMountContext,
    [contextSignal, context.observation, identityKey],
  )
  const lastFact = useRef<EntryFact | undefined>(undefined)
  const journalKey = `teams.icode-entry.v1:${identityKey}`
  const sendEntryFacts = useCallback(async () => {
    const observation = callContext.observation
    if (!observation || !target.taskId) return
    try {
      let csrf: string | undefined
      await deliverEntryFacts(sessionStorage, journalKey, async fact => {
        if (!csrf) {
          const session = await observation.tracedFetch('collab.icode.measurement.session', '/api/browser-session', {
            method: 'POST', keepalive: true, quietWhenOk: true, signal: AbortSignal.timeout(7_000),
          })
          if (!session.ok) throw new Error('会话入口计量未取得浏览器会话')
          const token: unknown = (await session.json())?.csrfToken
          if (typeof token !== 'string' || !token) throw new Error('会话入口计量缺少浏览器会话凭据')
          csrf = token
        }
        const response = await observation.tracedFetch('collab.icode.measurement.send', '/api/observability/entry-facts', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-icode-csrf': csrf }, body: JSON.stringify(fact),
          keepalive: true, quietWhenOk: true, signal: AbortSignal.timeout(7_000),
        })
        if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
          || (await response.json())?.accepted !== true) throw new Error('会话入口计量未确认')
      })
    } catch {
      void observation.observeBrowserOperation('collab.icode.measurement', {}, async receipt => {
        receipt.event('collab.icode.measurement.failed', {}, new Error('会话入口计量投递失败'))
      })
    }
  }, [callContext, journalKey, target.taskId])
  useEffect(() => {
    void sendEntryFacts()
    window.addEventListener('online', sendEntryFacts)
    return () => window.removeEventListener('online', sendEntryFacts)
  }, [sendEntryFacts])
  const interruptMeasurement = useRef<(() => void) | undefined>(undefined)
  const measure = useCallback(function recordFact(operationId: string, event: EntryFact['event']): void {
    if (!target.taskId || (event !== 'retry' && lastFact.current?.operationId === operationId && lastFact.current.event === event)) return
    const fact = { operationId, event, atMs: Math.round(performance.timeOrigin + performance.now()) }
    lastFact.current = fact
    interruptMeasurement.current = event === 'intent' || event === 'pending' || event === 'retry'
      ? () => recordFact(operationId, 'unknown') : undefined
    try {
      appendEntryFact(sessionStorage, journalKey, fact)
      void sendEntryFacts()
    } catch {
      const attributes = { event, 'operation.id': operationId }
      void callContext.observation?.observeBrowserOperation('collab.icode.measurement', attributes, async receipt => {
        receipt.event('collab.icode.measurement.failed', attributes, new Error('无法保存会话入口计量记录'))
      })
    }
  }, [callContext, journalKey, sendEntryFacts, target.taskId])
  useEffect(() => {
    const interrupt = () => interruptMeasurement.current?.()
    contextSignal.addEventListener('abort', interrupt)
    window.addEventListener('pagehide', interrupt)
    return () => {
      contextSignal.removeEventListener('abort', interrupt)
      window.removeEventListener('pagehide', interrupt)
    }
  }, [contextSignal])
  const selectedRequest = useRef(selectedRequestId)
  useEffect(() => {
    selectedRequest.current = selectedRequestId
  }, [selectedRequestId])
  const previousSelection = useRef(selectedRequestId)
  const recentPreview = useRef<ICodeEntryRecentPreview['recent'] | undefined>(undefined)

  const load = useCallback(async (keepError = false, recentOnly = false) => {
    if (!keepError) setError(undefined)
    let selectedOperationId = operation.current?.operationId
    let adoptedPending = false
    const readPart = async (part: 'new' | 'recent') => {
      request.current[part]?.abort()
      const abort = new AbortController()
      request.current[part] = abort
      const current = ++generation.current[part]
      const currentRequest = () => alive.current && current === generation.current[part] && !abort.signal.aborted && !contextSignal.aborted
      const operationMatches = () =>
        operation.current?.operationId === selectedOperationId ||
        (selectedOperationId === undefined && adoptedOperationId.current !== undefined && operation.current?.operationId === adoptedOperationId.current)
      const currentSelectedId = selectedRequest.current
      if (part === 'new') {
        setNewLoading(true)
        setNewError(undefined)
        setPreview(previous => ({ ...previous, newSession: undefined }))
      } else {
        recentPreview.current = undefined
        setRecentLoading(true)
        setRecentError(undefined)
        setPreview(previous => ({ ...previous, recent: undefined }))
      }
      try {
        if (input.access === 'public') throw new Error('公开访问不能启动成员工作上下文')
        const value = record(
          await ownerCall(
            callContext,
            'team-collaboration',
            { action: 'icode.entry.preview', scope: target, part, ...(part === 'recent' && currentSelectedId ? { sourceRequestId: currentSelectedId } : {}) },
            AbortSignal.any([contextSignal, abort.signal]),
          ),
        )
        if (typeof value.projectName !== 'string' || !(part === 'new' ? value.newSession : value.recent)) throw new Error('会话预览响应无效')
        if (part === 'recent' && recentRequestId && (record(value.recent).sourceRequestId !== recentRequestId || !record(value.recent).available)) {
          throw new Error('原会话已变化或不可用，请刷新工作台后重新选择。')
        }
        if (!currentRequest() || !operationMatches()) return
        const next = value as unknown as ICodeEntryNewPreview | ICodeEntryRecentPreview
        if (part === 'recent') recentPreview.current = (next as ICodeEntryRecentPreview).recent
        setPreview(previous => ({ ...previous, ...next }))
        if (part === 'recent' && (currentSelectedId || (next as ICodeEntryRecentPreview).recent.sourceRequestId && selectedRequest.current === (next as ICodeEntryRecentPreview).recent.sourceRequestId) && !chosen.current && !selectionTouched.current && !operation.current) {
          setMode('default')
        }
        if (!explicitNew.current && !adoptedPending && next.pendingOperation && next.pendingOperation.operationId !== operation.current?.operationId && !recentRequestId) {
          adoptedPending = true
          selectedOperationId = next.pendingOperation.operationId
          adoptedOperationId.current = next.pendingOperation.operationId
          chosen.current = true
          setUserChosen(true)
          operation.current = next.pendingOperation
          setActiveOperationId(next.pendingOperation.operationId)
          setRecoverable(true)
          setUncertainExhausted(false)
          setMode(next.pendingOperation.mode)
          verifications.current = 0
          setResult({ status: 'attention', recovery: 'verify', message: '正在确认会话状态' })
        }
      } catch (failure) {
        if (!currentRequest() || !operationMatches()) return
        const message =
          input.access === 'public'
            ? '公开访问不能启动成员工作上下文'
            : recentRequestId && failure instanceof Error
              ? failure.message
              : failure instanceof ProjectRequestError && [401, 403].includes(failure.status)
                ? '当前账号无权读取该项目的会话信息。'
                : failure instanceof ProjectRequestError && failure.status === 404
                  ? '项目、任务或节点已不可用，请刷新页面。'
                  : failure instanceof ProjectRequestError && failure.status === 409
                    ? '账号或项目状态已变化，请刷新后重试。'
                    : part === 'new'
                      ? '暂时无法检查新建配置，请重试。'
                      : '暂时无法读取所选会话。'
        if (part === 'new') setNewError(message)
        else setRecentError(message)
      } finally {
        if (currentRequest()) {
          if (part === 'new') setNewLoading(false)
          else setRecentLoading(false)
        }
      }
    }
    await Promise.allSettled([...(recentRequestId || recentOnly ? [] : [readPart('new')]), readPart('recent')])
  }, [callContext, contextSignal, input.access, target, recentRequestId])

  useEffect(() => {
    if (recentRequestId || input.access === 'public') return
    const controller = new AbortController()
    const signal = AbortSignal.any([contextSignal, controller.signal])
    void (async () => {
      if (!selectionTouched.current) {
        try {
          preferred.current = readSessionSelection(selectionKey)
        } catch (cause) {
          setSessionsError(failureMessage(cause))
        }
      }
      const value = record(await ownerCall(callContext, 'team-collaboration', { action: 'icode.entry.sessions', scope: target, offset: sessionOffset }, signal)) as unknown as ICodeAssociatedSessions
      if (!Array.isArray(value.sessions) || typeof value.hasMore !== 'boolean') throw new Error('关联会话目录无效')
      if (signal.aborted) return
      setSessions(previous => ({
        ...value,
        sessions: sessionOffset ? [...(previous?.sessions ?? []).filter(item => !value.sessions.some(next => next.requestId === item.requestId)), ...value.sessions] : value.sessions,
      }))
      if (!selectionTouched.current && !chosen.current && !operation.current) {
        const selected = value.sessions.find(item => item.requestId === preferred.current) ?? (!sessionOffset && !preferred.current && value.sessions.length === 1 && !value.hasMore ? value.sessions[0] : undefined)
        const alreadyLoaded = Boolean(selected && recentPreview.current?.sourceRequestId === selected.requestId)
        if (selected && selected.requestId !== selectedRequest.current && !alreadyLoaded) setRecentLoading(true)
        if (selected || !sessionOffset) setSelectedRequestId(selected?.requestId)
        if (alreadyLoaded) setMode('default')
        if (!sessionOffset && !value.sessions.length && !value.hasMore) setMode('new')
      }
    })().catch(cause => {
      if (!signal.aborted) setSessionsError(failureMessage(cause))
    })
    return () => controller.abort()
  }, [callContext, contextSignal, input.access, target, recentRequestId, selectionKey, sessionOffset])

  const stop = useCallback(() => {
    interruptMeasurement.current?.()
    alive.current = false
    ++generation.current.new
    ++generation.current.recent
    request.current.new?.abort()
    request.current.recent?.abort()
    activeCommand.current?.abort()
  }, [])
  useEffect(() => {
    alive.current = true
    return stop
  }, [stop])
  useEffect(() => {
    if (!operation.current) void load()
  }, [load])
  useEffect(() => {
    if (previousSelection.current === selectedRequestId) return
    previousSelection.current = selectedRequestId
    if (selectedRequestId && recentPreview.current?.sourceRequestId === selectedRequestId) {
      setRecentLoading(false)
      if (!chosen.current && !selectionTouched.current && !operation.current) setMode('default')
      return
    }
    if (!operation.current) void load(false, true)
  }, [selectedRequestId, load])

  const dismiss = useCallback(() => {
    stop()
    close()
  }, [stop, close])

  const option = mode === 'new' ? preview?.newSession : selectedRequestId && preview?.recent?.sourceRequestId === selectedRequestId ? preview.recent : undefined
  const selectedError = mode === 'new' ? newError : recentError
  const pending = result?.status === 'pending'
  const verifying = result?.status === 'attention' && result.recovery === 'verify'
  const isUnknown = result?.status !== 'opened' && result?.reason !== 'request-ended' && !verifying && !pending && (uncertainExhausted || Boolean(recoverable && result?.status === 'attention' && !result.recovery))
  const directoryLocked = busy || pending || verifying || isUnknown || result?.status === 'opened'
  const directoryRequired = option?.setup === 'directory' || result?.setup === 'directory'
  const directoryEditing = mode !== 'default' && !directoryLocked && (directoryRequired || directorySetup)
  const awaitingSessionsList = !recentRequestId && !userChosen && !sessionsError && sessions === undefined

  const submit = useCallback(async (check = false, poll = false, restartFresh = false) => {
    const ended = result?.reason === 'request-ended'
    const freshOption = restartFresh ? preview?.newSession : option
    if (
      !alive.current
      || activeCommand.current
      || (restartFresh ? newLoading : loading)
      || (!check && !restartFresh && awaitingSessionsList)
      || (restartFresh
        ? directoryEditing || !freshOption?.available
        : check
          ? !operation.current
          : directoryEditing || !option?.available || (result?.status === 'attention' && !ended) || result?.status === 'pending')
    ) return
    chosen.current = true
    setUserChosen(true)
    if (restartFresh) {
      explicitNew.current = true
      setMode('new')
      operation.current = undefined
      adoptedOperationId.current = undefined
      setActiveOperationId(undefined)
      setRecoverable(false)
      setUncertainExhausted(false)
      setResult(undefined)
      followups.current = 0
      verifications.current = 0
    }
    const abort = new AbortController()
    activeCommand.current = abort
    setBusy(true)
    setError(undefined)
    if (!operation.current && ended) setResult(undefined)
    const submitMode = restartFresh ? 'new' : mode
    const command: ICodeEntryCommand = operation.current ?? {
      action: 'icode.entry.open',
      scope: target,
      mode: submitMode,
      operationId: crypto.randomUUID(),
      previewProof: freshOption!.proof,
      ...(submitMode === 'default' && selectedRequestId ? { sourceRequestId: selectedRequestId } : {}),
    }
    if (!poll) measure(command.operationId, operation.current ? 'retry' : 'intent')
    if (!operation.current) adoptedOperationId.current = undefined
    operation.current = command
    setActiveOperationId(command.operationId)
    setRecoverable(true)
    try {
      const action = poll ? 'icode.entry.status' : !restartFresh && check && result?.recovery !== 'retry-open' ? 'icode.entry.check' : 'icode.entry.open'
      const value = record(await ownerCall(callContext, 'team-collaboration', {
        ...command, action, ...(poll && target.taskId && result?.status === 'pending' ? { waitForUpdate: true } : {}),
      }, abort.signal))
      if (!['opened', 'pending', 'attention', 'setup'].includes(String(value.status)) || typeof value.message !== 'string') throw new Error('会话启动响应无效')
      if (!alive.current || abort.signal.aborted || contextSignal.aborted) return
      measure(command.operationId, entryReceipt(value as unknown as ICodeEntryResult))
      setUncertainExhausted(false)
      if (value.status === 'opened') {
        const openedResult = value as unknown as ICodeEntryResult
        const resolvedMode = command.mode
        const openedInstanceName =
          (typeof openedResult.instanceName === 'string' && openedResult.instanceName.trim() ? openedResult.instanceName.trim() : undefined)
          ?? freshOption?.instanceName
          ?? (resolvedMode === 'new' ? preview?.newSession?.instanceName : preview?.recent?.instanceName)
        if (target.taskId) {
          publishTaskSessionChanges(JSON.parse(identityKey), target.projectId, target.taskId)
        }
        if (typeof value.requestId === 'string') {
          try {
            rememberSessionSelection(selectionKey, value.requestId)
          } catch (cause) {
            operation.current = undefined
            adoptedOperationId.current = undefined
            setActiveOperationId(undefined)
            setRecoverable(false)
            setResult(openedResult)
            setError(`会话已打开，但无法保存选择：${failureMessage(cause)}`)
            return
          }
        }
        onOpened?.({ result: openedResult, mode: resolvedMode, ...(openedInstanceName ? { instanceName: openedInstanceName } : {}), scope })
        dismiss()
      } else {
        if (value.reason === 'preview-changed') {
          operation.current = undefined
          adoptedOperationId.current = undefined
          setRecoverable(false)
          setResult(undefined)
          setError(String(value.message))
        } else if (value.reason === 'request-ended') {
          operation.current = undefined
          adoptedOperationId.current = undefined
          setRecoverable(false)
          setResult(value as unknown as ICodeEntryResult)
        } else {
          setResult(value as unknown as ICodeEntryResult)
        }
        if (value.reason === 'preview-changed' || value.reason === 'request-ended' || (!poll && value.status !== 'pending')) void load(value.reason === 'preview-changed')
      }
    } catch {
      if (alive.current && !abort.signal.aborted && !contextSignal.aborted) {
        measure(command.operationId, 'unknown')
        setUncertainExhausted(false)
        setResult({ status: 'attention', recovery: 'verify', message: '正在确认会话状态' })
      }
    } finally {
      activeCommand.current = undefined
      if (alive.current && !abort.signal.aborted && !contextSignal.aborted) setBusy(false)
    }
  }, [loading, newLoading, awaitingSessionsList, directoryEditing, option, preview?.newSession, preview?.recent?.instanceName, result, callContext, contextSignal, target, scope, mode, identityKey, onOpened, dismiss, load, selectedRequestId, selectionKey, measure])

  const latestSubmit = useRef(submit)
  useEffect(() => {
    latestSubmit.current = submit
  }, [submit])
  useEffect(() => {
    if ((!pending && !verifying) || busy || loading) return
    if (followups.current === 0) followupStart.current = performance.now()
    if (followups.current >= ICODE_ENTRY_MAX_FOLLOWUPS || (verifying && verifications.current >= 3)
      || (target.taskId && performance.now() - followupStart.current >= ICODE_ENTRY_MAX_FOLLOWUPS * ICODE_ENTRY_POLL_INTERVAL_MS)) {
      interruptMeasurement.current?.()
      setUncertainExhausted(true)
      setResult({ status: 'attention', recovery: 'retry', message: '暂时无法确认会话状态，请稍后重试。' })
      return
    }
    const timer = setTimeout(() => {
      followups.current++
      if (verifying) verifications.current++
      void latestSubmit.current(true, true)
    }, pollIntervalMs)
    return () => clearTimeout(timer)
  }, [pending, verifying, result, busy, loading, pollIntervalMs, target.taskId])

  const choose = (value: 'default' | 'new', explicitId?: string) => {
    if (uncertainExhausted || (value === 'new' && mode === 'new' && result?.status === 'attention' && !result.recovery)) return
    selectionTouched.current = true
    const refresh = value === 'new' && Boolean(operation.current)
    explicitNew.current = value === 'new'
    setError(undefined)
    chosen.current = true
    setUserChosen(true)
    followups.current = 0
    setMode(value)
    if (value === 'default' && !explicitId && sessions?.sessions.length) {
      const currentUnavailable = Boolean(
        selectedRequestId
          && recentPreview.current?.sourceRequestId === selectedRequestId
          && !recentPreview.current.available,
      )
      if (!selectedRequestId || currentUnavailable) {
        const candidate = sessions.sessions.find(item => item.available) ?? (!selectedRequestId ? sessions.sessions[0] : undefined)
        if (candidate && candidate.requestId !== selectedRequestId) {
          setRecentLoading(true)
          setSelectedRequestId(candidate.requestId)
        }
      }
    }
    setDirectorySetup(false)
    setResult(undefined)
    operation.current = undefined
    adoptedOperationId.current = undefined
    setActiveOperationId(undefined)
    setRecoverable(false)
    setUncertainExhausted(false)
    if (refresh) void load()
  }

  const selectSession = (id: string) => {
    if (busy || pending || verifying || uncertainExhausted || recoverable) return
    choose('default', id)
    if (id !== selectedRequestId) {
      setSelectedRequestId(id)
    }
    try {
      rememberSessionSelection(selectionKey, id)
      preferred.current = id
    } catch (cause) {
      setSessionsError(failureMessage(cause))
    }
  }

  const handleAction = () => {
    followups.current = 0
    verifications.current = 0
    if (result?.status === 'opened') dismiss()
    else if (recoverable) void submit(true)
    else if (error || selectedError || !option?.available) void load()
    else void submit()
  }

  const handleRestartFresh = () => {
    void submit(false, false, true)
  }

  return (
    <ScopedICodeView
      context={context}
      projectName={input.project.name}
      access={input.access}
      scope={scope}
      target={target}
      knownTarget={knownTarget}
      recentRequestId={recentRequestId}
      selectedRequestId={selectedRequestId}
      sessions={sessions}
      sessionsError={sessionsError}
      preview={preview}
      option={option}
      mode={mode}
      userChosen={userChosen}
      loading={loading}
      newLoading={newLoading}
      recentLoading={recentLoading}
      newError={newError}
      recentError={recentError}
      busy={busy}
      pending={pending}
      verifying={verifying}
      recoverable={recoverable}
      uncertainExhausted={uncertainExhausted}
      directoryEditing={directoryEditing}
      directorySetup={directorySetup}
      directoryRequired={directoryRequired}
      agentSetup={agentSetup}
      error={error}
      result={result}
      operationId={activeOperationId}
      onChoose={choose}
      onSelectSession={selectSession}
      onLoadMoreSessions={() => { if (sessions?.nextOffset !== undefined) setSessionOffset(sessions.nextOffset) }}
      onAction={handleAction}
      onRestartFresh={handleRestartFresh}
      onReload={() => void load()}
      onOpenDirectorySetup={() => setDirectorySetup(true)}
      onCancelDirectorySetup={() => setDirectorySetup(false)}
      onDirectoryConfigured={() => {
        chosen.current = true
        setUserChosen(true)
        setDirectorySetup(false)
        setError(undefined)
        setResult(undefined)
        operation.current = undefined
        adoptedOperationId.current = undefined
        setActiveOperationId(undefined)
        setRecoverable(false)
        setUncertainExhausted(false)
        void load()
      }}
      onOpenAgentSetup={() => setAgentSetup(true)}
      onDismiss={dismiss}
    />
  )
}
