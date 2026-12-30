// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, Button, Empty, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import { readSessionSelection, rememberSessionSelection, sessionSelectionKey } from './session-selection.js'
import {
  ConfigurationLaunchView,
  configurationStatusLabel,
  type ConfigurationOptionsView,
  type ConfigurationSessionItem,
} from './configuration-session-view.js'
import {
  SessionEnvironmentStrip,
  SessionInfoHint,
  SessionLaunchModal,
  SessionModeCard,
  SessionTargetBar,
  middleTruncatePath,
} from './session-launch-shell.js'
import {
  SessionDraftTray,
  SessionFlowConnector,
  SessionProvenanceCard,
  SessionStatusBox,
  localizeSessionLaunchError,
  type SessionStepItem,
} from './session-launch-feedback.js'

export { readSessionSelection, rememberSessionSelection, sessionSelectionKey, subscribeSessionSelection } from './session-selection.js'
export type { ConfigurationSessionDraftSummary, ConfigurationSessionItem } from './configuration-session-view.js'
export {
  SessionDraftTray,
  SessionEnvironmentStrip,
  SessionFlowConnector,
  SessionInfoHint,
  SessionLaunchModal,
  SessionModeCard,
  SessionProvenanceCard,
  SessionStatusBox,
  SessionTargetBar,
  localizeSessionLaunchError,
  middleTruncatePath,
  type SessionStepItem,
}

interface Page { sessions: ConfigurationSessionItem[]; hasMore: boolean; nextOffset?: number }
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置会话响应无效')
  return value as Record<string, unknown>
}
const parseSession = (value: unknown): ConfigurationSessionItem => {
  const result = record(value)
  if (typeof result.requestId !== 'string' || typeof result.title !== 'string' || !['not-started', 'unknown', 'started', 'failed'].includes(String(result.start))) {
    throw new Error('配置会话回执无效')
  }
  if (result.draft !== undefined) {
    const draft = record(result.draft)
    if (!Number.isSafeInteger(draft.revision) || Number(draft.revision) < 1 || typeof draft.operationId !== 'string' || typeof draft.savedAt !== 'string') {
      throw new Error('配置会话草稿摘要无效')
    }
  }
  if (result.handoff !== undefined) {
    const handoff = record(result.handoff)
    if (typeof handoff.message !== 'string' || (handoff.instructions !== undefined && typeof handoff.instructions !== 'string')) {
      throw new Error('配置会话交接指引无效')
    }
  }
  return result as unknown as ConfigurationSessionItem
}
const unresolved = (item: ConfigurationSessionItem) => !item.abandoned && (item.start === 'unknown' || item.context === 'unknown')

const httpStatus = (cause: unknown): number | undefined => {
  const status = (cause as { status?: unknown } | null)?.status
  return typeof status === 'number' && Number.isSafeInteger(status) ? status : undefined
}

export function ConfigurationSessionPanel(props: Parameters<typeof ConfigurationSessionBody>[0]) {
  const key = JSON.stringify([props.request.requestIdentity, props.request.object.capability, props.request.object.key, props.request.object.input.target, props.request.mode])
  return <ConfigurationSessionBody key={key} {...props} />
}

function ConfigurationSessionBody({
  context,
  request,
  execute,
  initial,
  onSession,
  children,
  actions,
  presentation = 'dialog',
}: {
  presentation?: 'dialog' | 'inline'
  context: UiMountContext
  request: AssistantRegionInput
  execute(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  initial?: () => Promise<unknown>
  onSession?(requestId: string): void
  children?: (requestId: string) => ReactNode
  actions?: ReactNode
}) {
  const [page, setPage] = useState<Page>()
  const [listLoading, setListLoading] = useState(true)
  const [options, setOptions] = useState<ConfigurationOptionsView>()
  const [optionsReady, setOptionsReady] = useState(false)
  const [error, setError] = useState('')
  const [offset, setOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [abandoning, setAbandoning] = useState(false)
  const [checking, setChecking] = useState(false)
  const [phase, setPhase] = useState('')
  const [needsReview, setNeedsReview] = useState(false)
  const [checkedUnresolvedId, setCheckedUnresolvedId] = useState<string>()
  const [current, setCurrent] = useState<ConfigurationSessionItem>()
  const [requestId, setRequestId] = useState<string>()
  const [mode, setMode] = useState<'default' | 'new'>(request.mode === 'new' ? 'new' : 'default')
  const [selectedId, setSelectedId] = useState<string>()

  const chosen = useRef(request.mode === 'new')
  const remembered = useRef<string | undefined>(undefined)
  const selectionKey = sessionSelectionKey(request.requestIdentity, request.object.capability, request.object.input.target)
  const operation = useRef<AbortController | null>(null)
  const inspection = useRef<AbortController | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const lastFailure = useRef<string | undefined>(undefined)
  const pending = useRef<string | undefined>(undefined)
  const captured = useRef<unknown>(undefined)

  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => {
      controller.abort()
      if (lifetime.current === controller) lifetime.current = null
    }
  }, [context.signal])

  useEffect(() => {
    try { remembered.current = readSessionSelection(selectionKey) }
    catch (cause) { setError(failureMessage(cause)) }
  }, [selectionKey])

  const target = record(request.object.input.target)
  const serialized = JSON.stringify(target)
  const close = () => context.emitIntent?.({ type: 'assistant.close' })

  useEffect(() => {
    if (request.view !== 'launch' || !request.object.access.launch) {
      setOptionsReady(true)
      return
    }
    setOptionsReady(false)
    const controller = new AbortController(), signal = AbortSignal.any([context.signal, controller.signal])
    void execute({ action: 'assistant.session.options', target: JSON.parse(serialized) }, signal)
      .then(raw => {
        const value = record(raw)
        if (typeof value.title !== 'string' || typeof value.canLaunch !== 'boolean') throw new Error('配置会话环境响应无效')
        if (!signal.aborted) { setOptions(value as unknown as ConfigurationOptionsView); setOptionsReady(true) }
      })
      .catch(cause => {
        if (!signal.aborted) { setError(failureMessage(cause)); setOptionsReady(true) }
      })
    return () => controller.abort()
  }, [context.signal, execute, request.object.access.launch, request.view, serialized])

  useEffect(() => {
    setListLoading(true)
    const controller = new AbortController(), signal = AbortSignal.any([context.signal, controller.signal])
    void execute({ action: 'assistant.session.list', target: JSON.parse(serialized), offset }, signal)
      .then(raw => {
        const value = record(raw)
        if (!Array.isArray(value.sessions) || typeof value.hasMore !== 'boolean') throw new Error('配置会话目录无效')
        if (signal.aborted) return
        const sessions = value.sessions.map(parseSession)
        setPage(previous => ({
          sessions: request.view === 'launch' && offset > 0
            ? [...(previous?.sessions ?? []).filter(item => !sessions.some(next => next.requestId === item.requestId)), ...sessions]
            : sessions,
          hasMore: value.hasMore === true,
          nextOffset: typeof value.nextOffset === 'number' ? value.nextOffset : undefined,
        }))
        if (!chosen.current) {
          const activeSessions = sessions.filter(item => !item.abandoned)
          const preferred = activeSessions.find(item => item.requestId === remembered.current)
          if (preferred) {
            setSelectedId(preferred.requestId); setMode('default')
          } else if (offset === 0) {
            setSelectedId(!remembered.current && activeSessions.length === 1 && !value.hasMore ? activeSessions[0].requestId : undefined)
            setMode(activeSessions.length || value.hasMore ? 'default' : 'new')
          }
        }
      })
      .catch(cause => { if (!signal.aborted) setError(failureMessage(cause)) })
      .finally(() => { if (!signal.aborted) setListLoading(false) })
    return () => controller.abort()
  }, [context.signal, execute, serialized, offset, refresh, request.view])

  const run = async (action: 'prepare' | 'get' | 'resume', original?: string) => {
    const active = lifetime.current, lane = action === 'get' ? inspection : operation
    if (lane.current || !active || active.signal.aborted || context.signal.aborted) return
    const controller = new AbortController(), signal = AbortSignal.any([context.signal, active.signal, controller.signal])
    lane.current = controller
    const valid = () => !signal.aborted && lane.current === controller
    const id = original ?? pending.current ?? crypto.randomUUID()
    chosen.current = true; pending.current = id; setRequestId(id); setError('')
    let dispatched = false
    let accepted = false
    if (action === 'get') setChecking(true)
    else { inspection.current?.abort('superseded'); setBusy(true); setPhase(action === 'resume' ? '正在打开原会话' : '正在准备配置会话') }
    const finish = () => {
      if (lane.current !== controller) return
      lane.current = null
      if (action === 'get') setChecking(false)
      else { setBusy(false); setPhase('') }
    }
    const aborted = () => {
      if (lifetime.current === active && signal.reason !== 'receipt-confirmed' && signal.reason !== 'superseded') {
        setNeedsReview(true); setError('等待已中止，结果待核对')
      }
      finish()
    }
    signal.addEventListener('abort', aborted, { once: true })
    const accept = (raw: unknown) => {
      signal.throwIfAborted()
      const value = parseSession(raw)
      if (value.requestId !== id) throw new Error('配置会话回执与原请求不一致')
      const failedPhase = value.preparation === 'failed' ? 'prepare' : value.start === 'failed' ? 'start' : undefined
      const phase = failedPhase ?? (unresolved(value) && value.diagnostic ? 'unconfirmed' : undefined)
      const failureKey = `${id}:${phase}`
      if (phase && !value.abandoned && !value.starting && lastFailure.current !== failureKey
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
        lastFailure.current = failureKey
        const attributes = { 'request.id': id, action, phase }
        void context.observation?.observeBrowserOperation('assistant.session.receipt', attributes, async receipt => {
          const reason = value.diagnostic || (phase === 'prepare' ? '配置会话准备失败' : '配置会话启动失败')
          receipt.event(phase === 'unconfirmed' ? 'assistant.session.unconfirmed' : 'assistant.session.failed', attributes, new Error(reason))
        })
      }
      accepted = true
      if (valid()) {
        if (action === 'get' && value.start === 'started' && value.context === 'loaded') operation.current?.abort('receipt-confirmed')
        if (action === 'get' && !value.starting && unresolved(value)) setCheckedUnresolvedId(id)
        if (value.start === 'started' && value.context === 'loaded') setCheckedUnresolvedId(undefined)
        setCurrent(value); setNeedsReview(!value.starting && unresolved(value))
      }
      return value
    }
    try {
      let value: ConfigurationSessionItem
      if (action !== 'get' && !request.object.access.launch) throw new Error('当前对象不允许启动配置会话')
      if (action === 'prepare') {
        if (captured.current === undefined && initial && !original) captured.current = await initial()
        signal.throwIfAborted()
        dispatched = true
        value = accept(await execute({ action: 'assistant.session.prepare', target, requestId: id, ...(captured.current !== undefined ? { initial: captured.current } : {}) }, signal))
        if (valid()) {
          try { rememberSessionSelection(selectionKey, id); remembered.current = id }
          catch (cause) { setError(`会话已准备，但无法保存选择：${failureMessage(cause)}`) }
        }
        if (!unresolved(value) && value.start !== 'started') {
          if (value.preparation === 'failed') {
            if (valid()) {
              setNeedsReview(true)
              setError(value.diagnostic ?? '配置会话尚未准备就绪，请核对原请求')
            }
            return
          }
          if (value.preparation !== 'prepared') throw new Error(value.diagnostic ?? '配置会话尚未准备就绪，请核对原请求')
          setPhase('准备完成，正在启动 iCode')
          value = accept(await execute({ action: 'assistant.session.start', target, requestId: id }, signal))
          while (value.starting) {
            setPhase('准备完成，正在启动 iCode 并等待初始上下文加载…')
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) { reject(signal.reason instanceof Error ? signal.reason : new Error('等待已中止')); return }
              const onAbort = () => { clearTimeout(timer); reject(signal.reason instanceof Error ? signal.reason : new Error('等待已中止')) }
              const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, 1000)
              signal.addEventListener('abort', onAbort, { once: true })
            })
            signal.throwIfAborted()
            value = accept(await execute({ action: 'assistant.session.get', target, requestId: id }, signal))
          }
        }
      } else {
        dispatched = true
        value = accept(await execute({ action: `assistant.session.${action}`, target, requestId: id }, signal))
      }
      if (!valid()) return
      try { rememberSessionSelection(selectionKey, id); remembered.current = id }
      catch (cause) { setError(`会话操作已完成，但无法保存选择：${failureMessage(cause)}`) }
      setSelectedId(id); chosen.current = true
      setRefresh(v => v + 1); onSession?.(id)
      if (action === 'resume' && value.opened && !value.handoff?.instructions) close()
    } catch (cause) {
      if (valid()) {
        const message = failureMessage(cause)
        const status = httpStatus(cause)
        const isPreCreationRefusal = action === 'prepare' && !original && !accepted && (!dispatched || (status !== undefined && status >= 400 && status < 500))
        if (isPreCreationRefusal) {
          pending.current = undefined
          setRequestId(undefined)
          setNeedsReview(false)
          setError(message)
          if (status === 409 && /unresolved/i.test(cause instanceof Error ? cause.message : String(cause))) setRefresh(v => v + 1)
        } else {
          setNeedsReview(true)
          setError(message)
        }
      }
    } finally {
      signal.removeEventListener('abort', aborted)
      finish()
    }
  }

  const abandon = async (targetId: string) => {
    const active = lifetime.current
    if (operation.current || !active || active.signal.aborted || context.signal.aborted) return
    const controller = new AbortController(), signal = AbortSignal.any([context.signal, active.signal, controller.signal])
    operation.current = controller
    const valid = () => !signal.aborted && operation.current === controller
    inspection.current?.abort('superseded')
    setAbandoning(true)
    setError('')
    let shouldCreateFresh = false
    try {
      if (!request.object.access.launch) throw new Error('当前对象不允许放弃配置会话请求')
      await execute({ action: 'assistant.session.abandon', target, requestId: targetId }, signal)
      if (!valid()) return
      chosen.current = true
      pending.current = undefined
      captured.current = undefined
      setCurrent(undefined)
      setRequestId(undefined)
      setCheckedUnresolvedId(undefined)
      setNeedsReview(false)
      setSelectedId(undefined)
      setMode('new')
      setError('')
      setRefresh(v => v + 1)
      shouldCreateFresh = options?.environment?.available !== false
    } catch (cause) {
      if (valid()) setError(failureMessage(cause))
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setAbandoning(false)
      }
    }
    if (shouldCreateFresh && lifetime.current === active && !active.signal.aborted && !context.signal.aborted) {
      await run('prepare')
    }
  }

  const selected = current ?? (mode === 'default' ? page?.sessions.find(item => item.requestId === selectedId) : undefined)
  const choose = (value: 'default' | 'new', id?: string) => {
    if (busy || abandoning || checking || needsReview) return
    chosen.current = true; setMode(value); setCurrent(undefined); setRequestId(undefined)
    setCheckedUnresolvedId(undefined); pending.current = undefined; captured.current = undefined; setError('')
    if (value === 'default' && !id && !selectedId && page?.sessions.length === 1 && !page.hasMore) {
      setSelectedId(page.sessions[0].requestId)
    }
    if (id) {
      setSelectedId(id)
      try { rememberSessionSelection(selectionKey, id); remembered.current = id }
      catch (cause) { setError(failureMessage(cause)) }
    }
  }

  if (request.view !== 'launch') {
    const visible = page?.sessions.filter(item => !request.query || `${item.title} ${configurationStatusLabel(item)}`.toLowerCase().includes(request.query.toLowerCase())) ?? []
    return (
      <Space orientation="vertical" style={{ width: '100%' }} size="middle">
        {error && <Alert type="error" title={error} />}
        {current?.handoff?.instructions && (
          <SessionStatusBox
            tone="guide"
            title={current.handoff.message || '请在终端手动恢复会话'}
            description={
              <div style={{ padding: '6px 8px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-divider)', overflowX: 'auto' }}>
                <Typography.Text code copyable={{ text: current.handoff.instructions }} style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {current.handoff.instructions}
                </Typography.Text>
              </div>
            }
          />
        )}
        {actions}
        {visible.length ? visible.map(item => (
          <Space key={item.requestId} orientation="vertical">
            <Typography.Text strong>{item.title}</Typography.Text>
            <Space wrap>
              <Tag>{configurationStatusLabel(item)}</Tag>
              <Typography.Text type="secondary">{new Date(item.createdAt).toLocaleString()}</Typography.Text>
              {children && <Button disabled={busy} onClick={() => { setRequestId(item.requestId); onSession?.(item.requestId) }}>查看草稿</Button>}
              {item.start === 'started' && request.object.access.launch && <Button disabled={busy} onClick={() => void run('resume', item.requestId)}>打开原会话</Button>}
            </Space>
          </Space>
        )) : page && <Empty description="暂无会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
        {requestId && children?.(requestId)}
        <Space>
          {offset > 0 && <Button disabled={busy} onClick={() => setOffset(v => Math.max(0, v - 20))}>上一批</Button>}
          {page?.hasMore && page.nextOffset !== undefined && <Button disabled={busy} onClick={() => setOffset(page.nextOffset!)}>下一批</Button>}
        </Space>
      </Space>
    )
  }

  const reviewOnly = needsReview || Boolean(selected && unresolved(selected))
  const draftRequest = !busy && selected?.preparation === 'prepared' && !selected.abandoned ? selected.requestId : undefined
  const activeId = requestId ?? selected?.requestId
  const blockingSession =
    (selected && !selected.starting && !selected.abandoned && (selected.canAbandon || unresolved(selected)) ? selected : undefined)
    ?? (mode === 'new' || reviewOnly || Boolean(error) ? page?.sessions.find(item => !item.starting && !item.abandoned && (item.canAbandon || unresolved(item))) : undefined)

  return (
    <ConfigurationLaunchView
      presentation={presentation}
      object={request.object}
      options={options}
      optionsReady={optionsReady}
      sessions={page?.sessions}
      hasMore={page?.hasMore}
      nextOffset={page?.nextOffset}
      listLoading={listLoading}
      busy={busy}
      abandoning={abandoning}
      checking={checking}
      phase={phase}
      mode={mode}
      selectedId={selectedId}
      error={error}
      requestId={requestId}
      selected={selected}
      reviewOnly={reviewOnly}
      canContinueUnresolved={Boolean(activeId && checkedUnresolvedId === activeId)}
      abandonTargetId={blockingSession?.requestId}
      actions={actions}
      draftSlot={draftRequest ? children?.(draftRequest) : undefined}
      onSelectMode={next => choose(next)}
      onSelectSession={id => choose('default', id)}
      onLoadMore={next => setOffset(next)}
      onRun={(action, orig) => void run(action, orig)}
      onAbandon={id => void abandon(id)}
      onClose={close}
    />
  )
}
