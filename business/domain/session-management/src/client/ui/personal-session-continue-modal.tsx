// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, Button, Empty, Select, Space, Spin, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { PathInput, contextIdentity, isRecord, mountReact, readRequestIdentity } from '@icode-teams/plugin-sdk/ui/workspace'
import {
  SessionEnvironmentStrip,
  SessionFlowConnector,
  SessionLaunchModal,
  SessionProvenanceCard,
  SessionStatusBox,
} from '@icode-teams/internal-collab-ui/assistant'
import type {
  PersonalSessionInspectResult,
  PersonalSessionPresenceResult,
  PersonalSessionResumeResult,
} from '@icode-teams/internal-session-ui/session-sharing'
import { projectDataCall } from './session-management-call.js'
import {
  FORK_MAX_STAGE_POLLS,
  PersonalForkOperation,
} from './project-session-operation.js'
import {
  ForkModeRadioCards,
  ForkPendingFooter,
  ForkProgressFeedback,
  deriveForkModalState,
} from './project-session-fork-modal.js'

export interface PersonalSessionContinueTarget {
  sessionId: string
  recordKey?: string
  title?: string
  agentTool?: string
  sourceFormat?: string
  startedAt?: string
  objectSha256?: string
}

export interface PersonalSessionContinueController {
  open(target: PersonalSessionContinueTarget): void
  close(): void
  setContext(nextContext: UiMountContext): void
  dispose(): void
}

type ContinueMode = 'resume' | 'native' | 'qa'

interface ContinueStoreState {
  target?: PersonalSessionContinueTarget
  openToken: number
  context: UiMountContext
}

interface ContinueStore {
  read(): ContinueStoreState
  subscribe(listener: () => void): () => void
  close(): void
}

function formatSyncTime(iso?: string): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function isAbsolutePath(value: string): boolean {
  const trimmed = value.trim()
  return Boolean(trimmed) && /^(?:\/|[A-Za-z]:[\\/])/.test(trimmed)
}

export function fetchPersonalSessionPresence(
  context: UiMountContext,
  sessionIds: readonly string[],
  signal: AbortSignal,
): Promise<PersonalSessionPresenceResult> {
  return projectDataCall(
    context,
    { action: 'personal-session.presence', sessionIds: [...sessionIds], includeDerivations: true },
    signal,
  ) as Promise<PersonalSessionPresenceResult>
}

function PersonalSessionContinuePanel({
  context,
  input,
  onClose,
}: {
  context: UiMountContext
  input: PersonalSessionContinueTarget
  onClose(): void
}) {
  const call = useCallback(
    (command: Record<string, unknown>) => projectDataCall(context, command, context.signal),
    [context],
  )
  const operation = useMemo(
    () => new PersonalForkOperation(
      `personal-fork:${JSON.stringify([contextIdentity(context), input.sessionId])}`,
      localStorage,
      call,
      input.sessionId,
    ),
    [context, input.sessionId, call],
  )

  const [inspect, setInspect] = useState<PersonalSessionInspectResult>()
  const [inspectLoading, setInspectLoading] = useState(true)
  const [inspectError, setInspectError] = useState('')
  const [requestedMode, setRequestedMode] = useState<ContinueMode>('resume')
  const [directoryPath, setDirectoryPath] = useState('')
  const [instanceId, setInstanceId] = useState('')
  const [receipt, setReceipt] = useState<Record<string, unknown> | undefined>(operation.value?.receipt)
  const [resumeResult, setResumeResult] = useState<PersonalSessionResumeResult>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [activeFlow, setActiveFlow] = useState(false)
  const [pollExhausted, setPollExhausted] = useState(false)
  const running = useRef(false)
  const pollCounts = useRef<{ stage: string; count: number }>({ stage: '', count: 0 })

  const run = useCallback(async (body: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      await body()
    } catch (cause) {
      if (context.signal.aborted) return
      if (!operation.value) {
        setReceipt(undefined)
        setActiveFlow(false)
        setPollExhausted(false)
      }
      setError(failureMessage(cause))
    } finally {
      running.current = false
      if (!context.signal.aborted) setBusy(false)
    }
  }, [context.signal, operation])

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    const signal = AbortSignal.any([context.signal, controller.signal])
    void (async () => {
      try {
        const result = await projectDataCall(
          context,
          { action: 'personal-session.inspect', sessionId: input.sessionId },
          signal,
        ) as PersonalSessionInspectResult
        if (cancelled || context.signal.aborted) return
        setInspect(result)
        setInspectError('')
        const selectedInst = result.instances.find(item => item.selected && !item.disabledReason)
          ?? result.instances.find(item => !item.disabledReason)
          ?? result.instances[0]
        if (operation.value) {
          const savedOwner = operation.value.command.owner as { instanceId?: string } | undefined
          if (savedOwner?.instanceId) setInstanceId(savedOwner.instanceId)
          else if (selectedInst) setInstanceId(selectedInst.owner.instanceId)
          if (typeof operation.value.command.directoryPath === 'string') {
            setDirectoryPath(operation.value.command.directoryPath)
          }
          setRequestedMode(operation.value.command.mode === 'qa' ? 'qa' : 'native')
        } else {
          if (selectedInst) setInstanceId(selectedInst.owner.instanceId)
          setDirectoryPath(result.directories[0]?.path ?? result.localResume.cwd ?? '')
          const nativeFormat = result.cloud.nativeFormat
          const canNative = Boolean(
            result.cloud.snapshot
            && selectedInst
            && !selectedInst.disabledReason
            && nativeFormat
            && selectedInst.nativeFormats?.includes(nativeFormat),
          )
          if (result.localResume.available) setRequestedMode('resume')
          else if (canNative) setRequestedMode('native')
          else if (result.cloud.hasTextIndex) setRequestedMode('qa')
          else setRequestedMode('resume')
        }
      } catch (cause) {
        if (!cancelled && !context.signal.aborted) setInspectError(failureMessage(cause))
      } finally {
        if (!cancelled && !context.signal.aborted) setInspectLoading(false)
      }
    })()
    return () => { cancelled = true; controller.abort() }
  }, [context, input.sessionId, operation])

  const pending = operation.value
  const mode: ContinueMode = pending ? (pending.command.mode === 'qa' ? 'qa' : 'native') : requestedMode
  const selected = inspect?.instances.find(item => item.owner.instanceId === instanceId)
  const nativeFormat = inspect?.cloud.nativeFormat

  const resumeUnavailable = !inspect ? undefined
    : inspect.localResume.available ? undefined : inspect.localResume.reason ?? '本机未找到原会话，可能来自其他设备'
  const nativeUnavailable = !inspect ? undefined
    : !inspect.cloud.snapshot ? '云端原生快照尚未就绪'
      : selected && !selected.disabledReason && (!nativeFormat || !selected.nativeFormats?.includes(nativeFormat))
        ? '所选 Agent 不支持导入此原生记录' : undefined
  const qaUnavailable = !inspect ? undefined
    : !inspect.cloud.hasTextIndex || !inspect.cloud.textVersion ? '历史对话尚未就绪' : undefined

  const stage = String(receipt?.stage ?? '')
  const done = stage === 'opened'
  const [prevStage, setPrevStage] = useState(stage)
  if (stage !== prevStage) {
    setPrevStage(stage)
    setPollExhausted(false)
  }
  useEffect(() => {
    if (pollCounts.current.stage !== stage) pollCounts.current = { stage, count: 0 }
  }, [stage])

  const derived = deriveForkModalState({ pending, receipt, done, taskBlocked: false, error, activeFlow, pollExhausted })

  useEffect(() => {
    const autoStep = derived.progress.autoStep
    if (!pending || busy || !autoStep) return
    const timer = setTimeout(() => {
      if (autoStep.kind === 'observe' && autoStep.step === 'get') {
        if (pollCounts.current.count >= FORK_MAX_STAGE_POLLS) {
          setPollExhausted(true)
          return
        }
        pollCounts.current.count++
      }
      void run(async () => {
        setReceipt(await (autoStep.kind === 'prepare' ? operation.prepare() : operation.observe(autoStep.step)))
      })
    }, autoStep.delayMs)
    return () => clearTimeout(timer)
  }, [pending, busy, derived.progress.autoStep, run, operation])

  const handleClose = () => {
    if (pending && done) {
      operation.finish()
      setReceipt(undefined)
      setActiveFlow(false)
      setPollExhausted(false)
    }
    onClose()
  }

  const handleStartResume = () => {
    if (!inspect?.localResume.available || !inspect.localResume.owner || !inspect.localResume.cwd) return
    void run(async () => {
      setResumeResult(await call({
        action: 'personal-session.resume',
        sessionId: input.sessionId,
        owner: inspect.localResume.owner,
        cwd: inspect.localResume.cwd,
      }) as PersonalSessionResumeResult)
    })
  }

  const handleStartFork = () => {
    if (!inspect || !selected?.configuration || selected.disabledReason) return
    const trimmedDir = directoryPath.trim()
    if (!isAbsolutePath(trimmedDir)) {
      setError('请输入有效的本机绝对目录路径')
      return
    }
    if (mode === 'native' && (nativeUnavailable || !inspect.cloud.snapshot)) return
    if (mode === 'qa' && (qaUnavailable || !inspect.cloud.textVersion)) return
    setActiveFlow(true)
    setPollExhausted(false)
    pollCounts.current = { stage: '', count: 0 }
    void run(async () => {
      setReceipt(await operation.prepare({
        mode: mode === 'native' ? 'native' : 'qa',
        ...(mode === 'native'
          ? { snapshotId: inspect.cloud.snapshot!.snapshotId }
          : { textVersion: inspect.cloud.textVersion }),
        owner: selected.owner,
        directoryPath: trimmedDir,
        configuration: { role: selected.configuration!.role, model: selected.configuration!.model },
      }))
    })
  }

  const handleObserve = (step: 'get' | 'load' | 'open') => {
    setActiveFlow(true)
    setPollExhausted(false)
    pollCounts.current = { stage, count: 0 }
    void run(async () => { setReceipt(await operation.observe(step)) })
  }

  const handleContinuePrepare = () => {
    setActiveFlow(true)
    setPollExhausted(false)
    pollCounts.current = { stage, count: 0 }
    void run(async () => { setReceipt(await operation.prepare()) })
  }

  const handleDiscardFailed = () => {
    operation.discardFailed()
    setReceipt(undefined)
    setActiveFlow(false)
    setPollExhausted(false)
    setError('')
  }

  const canFork = Boolean(
    inspect
    && selected?.configuration
    && !selected.disabledReason
    && isAbsolutePath(directoryPath)
    && (mode === 'native' ? !nativeUnavailable : !qaUnavailable),
  )

  const resumeDone = Boolean(resumeResult)
  const footer = pending ? (
    <ForkPendingFooter
      done={done}
      isCreating={derived.isCreating}
      isFailed={derived.isFailed}
      stage={derived.stage}
      historyLoaded={receipt?.historyLoaded === true}
      busy={busy}
      onFinish={handleClose}
      onClose={handleClose}
      onObserve={handleObserve}
      onContinuePrepare={handleContinuePrepare}
      onDiscardFailed={handleDiscardFailed}
    />
  ) : resumeDone ? (
    <Button type="primary" onClick={handleClose}>完成</Button>
  ) : mode === 'resume' ? (
    <>
      <Button onClick={handleClose}>取消</Button>
      <Button type="primary" loading={busy} disabled={inspectLoading || Boolean(resumeUnavailable)} onClick={handleStartResume}>
        恢复原会话
      </Button>
    </>
  ) : (
    <>
      <Button onClick={handleClose}>取消</Button>
      <Button type="primary" loading={busy} disabled={inspectLoading || !canFork} onClick={handleStartFork}>
        创建独立会话
      </Button>
    </>
  )

  const displayTitle = inspect?.title || input.title || input.sessionId
  const started = formatSyncTime(input.startedAt)
  const synced = formatSyncTime(mode === 'qa' ? inspect?.cloud.textSyncedAt : inspect?.cloud.syncedAt)
  const metaItems = [
    input.agentTool,
    started && `开始于 ${started}`,
    synced && `${mode === 'qa' ? '问答' : '快照'}同步于 ${synced}`,
  ].filter(Boolean)

  const directoryOptions = (inspect?.directories ?? []).map(item => ({
    value: item.path,
    label: (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)' }}>
          {item.path}
        </span>
        <Tag style={{ margin: 0, flex: 'none' }}>{item.source === 'original' ? '原目录' : '本机仓库'}</Tag>
      </div>
    ),
  }))

  return (
    <SessionLaunchModal title="继续会话" onClose={handleClose} footer={footer}>
      <SessionProvenanceCard
        badge={<Tag>个人会话</Tag>}
        title={displayTitle}
        rightTag={inspect?.cloud.snapshot ? <Tag>云端快照 #{inspect.cloud.snapshot.sourceRevision}</Tag> : undefined}
        meta={<span>{metaItems.join(' · ') || input.sessionId}</span>}
      />

      {inspectLoading && !pending && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 0' }}>
          <Spin size="small" />
          <Typography.Text type="secondary">正在检测本机原会话与云端可用方式…</Typography.Text>
        </div>
      )}

      {inspectError && !pending && (
        <Alert type="error" title="无法检查会话状态" description={inspectError} />
      )}

      {!inspectLoading && !pending && !resumeDone && inspect && (
        <ForkModeRadioCards
          value={mode}
          onChange={next => { setRequestedMode(next); setError('') }}
          gridTemplateColumns="1fr"
          items={[
            { value: 'resume', title: '恢复原会话', description: '原目录直接打开本机原会话', reason: resumeUnavailable },
            { value: 'native', title: '原生接续', description: '导入云端原生快照生成独立会话，保留工具记录', reason: nativeUnavailable },
            { value: 'qa', title: '带入历史对话', description: '带入历史问答上下文，支持跨 Agent 新开', reason: qaUnavailable },
          ]}
        />
      )}

      {pending && derived.isCreating && <SessionFlowConnector text="本机独立会话处理中" />}

      {!inspectLoading && !pending && mode === 'resume' && inspect?.localResume.available && (
        <SessionEnvironmentStrip
          cwd={inspect.localResume.cwd}
          cwdLockedText="原目录"
          instanceName={inspect.localResume.instanceName ?? inspect.localResume.owner?.adapterId}
        />
      )}

      {!inspectLoading && !pending && mode !== 'resume' && inspect && (
        <SessionEnvironmentStrip
          cwdControl={
            <PathInput
              pathPicker={context.pathPicker}
              mode="directory"
              pickerTitle="选择接续工作目录"
              size="small"
              ariaLabel="接续工作目录"
              placeholder="选择建议目录或输入本机绝对路径"
              style={{ flex: 1, minWidth: 180 }}
              value={directoryPath}
              onChange={setDirectoryPath}
              autoCompleteOptions={directoryOptions}
              suggestedPaths={directoryOptions.map(item => ({ path: item.value }))}
            />
          }
          instanceControl={
            <Space size={8} wrap style={{ flex: 1 }}>
              <Select
                size="small"
                aria-label="接续 Agent 实例"
                placeholder="选择 Agent 实例"
                style={{ minWidth: 150 }}
                value={instanceId || undefined}
                onChange={setInstanceId}
                options={inspect.instances.map(item => ({
                  value: item.owner.instanceId,
                  label: item.name,
                  disabled: Boolean(item.disabledReason),
                }))}
              />
              {selected?.configuration && (
                <span>{selected.configuration.roleLabel || selected.configuration.role} · {selected.configuration.modelLabel || selected.configuration.model}</span>
              )}
            </Space>
          }
        />
      )}

      {pending && (
        <SessionEnvironmentStrip
          cwd={typeof derived.native?.cwd === 'string' ? derived.native.cwd : directoryPath}
          cwdLockedText="已锁定"
          instanceName={selected?.name ?? '本机 Agent'}
          roleName={selected?.configuration?.roleLabel ?? (typeof derived.savedCfg?.role === 'string' ? derived.savedCfg.role : selected?.configuration?.role)}
          modelName={selected?.configuration?.modelLabel ?? (typeof derived.savedCfg?.model === 'string' ? derived.savedCfg.model : selected?.configuration?.model)}
        />
      )}

      {!inspectLoading && !pending && mode !== 'resume' && selected?.disabledReason && (
        <Alert type="warning" title={selected.disabledReason} />
      )}
      {!inspectLoading && !pending && mode !== 'resume' && inspect && !inspect.instances.length && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本机没有可用的 Agent 实例" />
      )}

      {!pending && resumeResult && (
        resumeResult.status === 'manual-required' ? (
          <Alert
            type="info"
            title={resumeResult.message || '请在终端手动恢复原会话'}
            description={
              resumeResult.instructions ? (
                <Typography.Text
                  code
                  copyable={{ text: resumeResult.instructions }}
                  style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                >
                  {resumeResult.instructions}
                </Typography.Text>
              ) : undefined
            }
          />
        ) : (
          <SessionStatusBox
            tone="creating"
            title={resumeResult.status === 'already-open' ? '原会话已在终端打开' : '已发送恢复原会话请求'}
            description={resumeResult.message || `原目录：${resumeResult.cwd}`}
          />
        )
      )}

      <ForkProgressFeedback
        pending={pending}
        receipt={receipt}
        derived={derived}
        done={done}
        error={error}
        preStartErrorTitle={mode === 'resume' ? '未能恢复原会话' : '未能发起创建'}
        hasSnapshot={mode === 'native'}
      />
    </SessionLaunchModal>
  )
}

export function PersonalSessionContinueModal({
  context,
  target,
  openToken,
  onClose,
}: {
  context: UiMountContext
  target?: PersonalSessionContinueTarget
  openToken: number
  onClose(): void
}) {
  const existingIdentity = isRecord(context.regionInput) ? context.regionInput.requestIdentity : undefined
  const [resolvedIdentity, setResolvedIdentity] = useState<unknown>(existingIdentity)
  const [identityError, setIdentityError] = useState('')
  const requestIdentity = existingIdentity ?? resolvedIdentity

  useEffect(() => {
    if (!target || requestIdentity !== undefined) return
    const controller = new AbortController()
    let cancelled = false
    const signal = AbortSignal.any([context.signal, controller.signal])
    void (async () => {
      try {
        const identity = await readRequestIdentity(context, signal)
        if (cancelled || context.signal.aborted) return
        setIdentityError('')
        setResolvedIdentity(identity)
      } catch (cause) {
        if (!cancelled && !context.signal.aborted) setIdentityError(failureMessage(cause))
      }
    })()
    return () => { cancelled = true; controller.abort() }
  }, [context, target, requestIdentity])

  const bound = useMemo(
    () => (requestIdentity !== undefined
      ? { ...context, regionInput: { ...(isRecord(context.regionInput) ? context.regionInput : {}), requestIdentity } }
      : undefined),
    [context, requestIdentity],
  )

  if (!target) return null

  if (!bound) {
    return (
      <SessionLaunchModal
        title="继续会话"
        onClose={onClose}
        footer={<Button onClick={onClose}>关闭</Button>}
      >
        {identityError
          ? <Alert type="error" title="无法读取当前账号状态" description={identityError} />
          : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 0' }}>
              <Spin size="small" />
              <Typography.Text type="secondary">正在初始化会话接续…</Typography.Text>
            </div>
          )}
      </SessionLaunchModal>
    )
  }

  return (
    <PersonalSessionContinuePanel
      key={`${target.sessionId}:${openToken}`}
      context={bound}
      input={target}
      onClose={onClose}
    />
  )
}

function PersonalSessionContinueModalHost({ store }: { store: ContinueStore }) {
  const state = useSyncExternalStore(store.subscribe, store.read)
  return (
    <PersonalSessionContinueModal
      context={state.context}
      target={state.target}
      openToken={state.openToken}
      onClose={store.close}
    />
  )
}

export function mountPersonalSessionContinue(
  container: HTMLElement,
  context: UiMountContext,
): PersonalSessionContinueController {
  const listeners = new Set<() => void>()
  let state: ContinueStoreState = { openToken: 0, context }
  let disposed = false
  const emit = () => {
    for (const listener of listeners) listener()
  }
  const store: ContinueStore = {
    read: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close() {
      if (disposed || !state.target) return
      state = { ...state, target: undefined }
      emit()
    },
  }
  const unmount = mountReact(container, context, <PersonalSessionContinueModalHost store={store} />)
  return {
    open(target) {
      if (disposed) return
      state = { ...state, target, openToken: state.openToken + 1 }
      emit()
    },
    close() {
      store.close()
    },
    setContext(nextContext) {
      if (disposed) return
      state = { ...state, context: nextContext }
      emit()
    },
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
      unmount()
    },
  }
}
