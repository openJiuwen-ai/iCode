// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { Alert, Button, Card, Empty, Radio, Select, Space, Tag, Typography } from 'antd'
import { createVisibilityAwarePoller } from '@icode-teams/plugin-sdk/ui'
import {
  SessionEnvironmentStrip,
  SessionFlowConnector,
  SessionLaunchModal,
  SessionProvenanceCard,
  SessionStatusBox,
  SessionTargetBar,
  localizeSessionLaunchError,
} from '@icode-teams/internal-collab-ui/assistant'
import { forkSteps, isTaskContextComplete, resolveForkProgress, type ForkOperation, type ProjectForkOperation } from './project-session-operation.js'

export interface ForkSourceSummary {
  sessionId: string
  title: string
  ownerName: string
  syncedAt?: string
  snapshot?: { snapshotId: string; sourceRevision: number }
  qaUnavailable?: string
  nativeUnavailable?: string
}

export interface ForkEnvironmentOptions {
  bindings: Array<{ bindingId: string; revision: number; root: string }>
  instances: Array<{
    instanceId: string
    name: string
    selected?: boolean
    disabledReason?: string
    configuration?: { role: string; model: string; roleLabel?: string; modelLabel?: string }
  }>
}

export interface ForkModalDerivedState {
  stage: string
  native?: Record<string, unknown>
  savedCfg?: Record<string, unknown>
  handoff?: Record<string, unknown>
  isContextPackage: boolean
  isFailed: boolean
  progress: ReturnType<typeof resolveForkProgress>
  isUnknown: boolean
  isCreating: boolean
  localizedPreStartError: ReturnType<typeof localizeSessionLaunchError>
  localizedUnknownError: ReturnType<typeof localizeSessionLaunchError>
  localizedFailedError: ReturnType<typeof localizeSessionLaunchError>
}

export function deriveForkModalState(input: {
  pending?: ForkOperation
  receipt?: Record<string, unknown>
  taskContext?: Record<string, unknown>
  done: boolean
  taskBlocked: boolean
  error: string
  activeFlow: boolean
  pollExhausted: boolean
}): ForkModalDerivedState {
  const { pending, receipt, taskContext, done, taskBlocked, error, activeFlow, pollExhausted } = input
  const stage = String(receipt?.stage ?? '')
  const native = receipt?.native && typeof receipt.native === 'object' ? (receipt.native as Record<string, unknown>) : undefined
  const savedCfg = pending?.command.configuration && typeof pending.command.configuration === 'object'
    ? (pending.command.configuration as Record<string, unknown>)
    : undefined
  const nativeImport = receipt?.nativeImport && typeof receipt.nativeImport === 'object'
    ? (receipt.nativeImport as Record<string, unknown>)
    : undefined
  const nativeTerminal = nativeImport?.terminal && typeof nativeImport.terminal === 'object'
    ? (nativeImport.terminal as Record<string, unknown>)
    : undefined
  const terminalStatus = typeof nativeTerminal?.status === 'string' ? nativeTerminal.status : undefined
  const taskHandoff = taskContext?.handoff && typeof taskContext.handoff === 'object'
    ? (taskContext.handoff as Record<string, unknown>)
    : undefined
  const receiptHandoff = receipt?.handoff && typeof receipt.handoff === 'object'
    ? (receipt.handoff as Record<string, unknown>)
    : undefined
  const manualTerminalHandoff = terminalStatus === 'manual-required'
    ? {
        message: typeof nativeTerminal?.message === 'string' && nativeTerminal.message ? nativeTerminal.message : '请在终端手动启动会话。',
        ...(typeof nativeTerminal?.instructions === 'string' && nativeTerminal.instructions ? { instructions: nativeTerminal.instructions } : {}),
      }
    : undefined
  const handoff = taskHandoff ?? receiptHandoff ?? manualTerminalHandoff
  const isContextPackage = receipt?.forkMode === 'context-package'
  const isFailed = stage === 'failed' || taskContext?.preparation === 'failed' || taskContext?.start === 'failed'
  const progress = resolveForkProgress({
    hasPending: Boolean(pending),
    stage,
    done,
    isFailed,
    taskBlocked,
    error,
    activeFlow,
    pollExhausted,
    terminalStatus,
    hasHandoff: Boolean(handoff),
  })
  return {
    stage,
    native,
    savedCfg,
    handoff,
    isContextPackage,
    isFailed,
    progress,
    isUnknown: progress.mode === 'unknown',
    isCreating: progress.mode === 'creating',
    localizedPreStartError: localizeSessionLaunchError(error),
    localizedUnknownError: localizeSessionLaunchError(
      error
      || (typeof taskContext?.diagnostic === 'string' ? taskContext.diagnostic : undefined)
      || (typeof receipt?.diagnostic === 'string' ? receipt.diagnostic : undefined)
      || (typeof handoff?.message === 'string' && handoff.message ? handoff.message : undefined),
    ),
    localizedFailedError: localizeSessionLaunchError(
      (typeof taskContext?.diagnostic === 'string' ? taskContext.diagnostic : undefined)
      || (typeof receipt?.diagnostic === 'string' ? receipt.diagnostic : undefined)
      || error,
    ),
  }
}

export function ForkModeRadioCards<T extends string>({
  value,
  onChange,
  items,
  gridTemplateColumns = 'repeat(auto-fit, minmax(190px, 1fr))',
}: {
  value: T
  onChange(next: T): void
  items: ReadonlyArray<{ value: T; title: string; description: string; reason?: string }>
  gridTemplateColumns?: string
}) {
  return (
    <Radio.Group
      aria-label="接续方式"
      value={value}
      onChange={event => onChange(event.target.value as T)}
      style={{ display: 'grid', gap: 10, gridTemplateColumns }}
    >
      {items.map(item => (
        <Radio
          key={item.value}
          value={item.value}
          disabled={Boolean(item.reason)}
          style={{
            margin: 0,
            alignItems: 'flex-start',
            padding: 12,
            borderRadius: 'var(--ui-radius)',
            border: '1px solid ' + (value === item.value && !item.reason ? 'var(--ui-color-primary)' : 'var(--ui-color-border)'),
          }}
        >
          <Space orientation="vertical" size={4}>
            <strong>{item.title}</strong>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{item.description}</Typography.Text>
            {item.reason && <Typography.Text type="warning" style={{ fontSize: 12 }}>{item.reason}</Typography.Text>}
          </Space>
        </Radio>
      ))}
    </Radio.Group>
  )
}

export function ForkPendingFooter({
  done,
  isCreating,
  isFailed,
  stage,
  historyLoaded,
  busy,
  onFinish,
  onClose,
  onObserve,
  onContinuePrepare,
  onDiscardFailed,
}: {
  done: boolean
  isCreating: boolean
  isFailed: boolean
  stage: string
  historyLoaded: boolean
  busy: boolean
  onFinish(): void
  onClose(): void
  onObserve(step: 'get' | 'load' | 'open'): void
  onContinuePrepare(): void
  onDiscardFailed?(): void
}) {
  if (done) return <Button type="primary" onClick={onFinish}>完成</Button>
  if (isCreating) {
    const caption = stage === 'loaded' || stage === 'open-unknown' ? '正在打开…' : '正在创建…'
    return (
      <>
        <Button onClick={onClose}>收起窗口</Button>
        <Button type="primary" aria-label={caption} loading disabled>{caption}</Button>
      </>
    )
  }
  if (isFailed) {
    return (
      <>
        <Button onClick={onClose}>关闭</Button>
        <Button loading={busy} onClick={() => onObserve('get')}>刷新启动状态</Button>
        {onDiscardFailed && <Button type="primary" disabled={busy} onClick={onDiscardFailed}>重新创建</Button>}
      </>
    )
  }
  if (stage === 'materializing') {
    return (
      <>
        <Button onClick={onClose}>关闭</Button>
        <Button type="primary" loading={busy} onClick={onContinuePrepare}>继续准备</Button>
      </>
    )
  }
  if (stage === 'prepared') {
    return (
      <>
        <Button onClick={onClose}>关闭</Button>
        <Button disabled={busy} onClick={() => onObserve('get')}>刷新启动状态</Button>
        <Button type="primary" loading={busy} onClick={() => onObserve('load')}>加载历史</Button>
      </>
    )
  }
  if (historyLoaded) {
    return (
      <>
        <Button onClick={onClose}>关闭</Button>
        <Button disabled={busy} onClick={() => onObserve('get')}>刷新启动状态</Button>
        <Button type="primary" loading={busy} onClick={() => onObserve('open')}>打开新会话</Button>
      </>
    )
  }
  return (
    <>
      <Button onClick={onClose}>关闭</Button>
      <Button loading={busy} type="primary" onClick={() => onObserve('get')}>刷新启动状态</Button>
    </>
  )
}

function ForkWaiting({ step }: { step: string }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const start = performance.now()
    const poller = createVisibilityAwarePoller({
      intervalMs: 1_000,
      refreshOnFocus: true,
      tick: () => setSeconds(Math.floor((performance.now() - start) / 1_000)),
    })
    return () => poller.stop()
  }, [])
  return <>正在{step}{seconds > 0 && `，已等待 ${seconds} 秒`}。收起窗口后可继续查看进度。</>
}

export function ForkProgressFeedback({
  pending,
  receipt,
  derived,
  done,
  error,
  preStartErrorTitle = '未能发起创建',
  hasTaskScope = false,
  taskBlocked = false,
  hasSnapshot,
}: {
  pending?: ForkOperation
  receipt?: Record<string, unknown>
  derived: ForkModalDerivedState
  done: boolean
  error: string
  preStartErrorTitle?: string
  hasTaskScope?: boolean
  taskBlocked?: boolean
  hasSnapshot: boolean
}) {
  const { stage, handoff, isContextPackage, isFailed, isUnknown, isCreating, localizedPreStartError, localizedUnknownError, localizedFailedError } = derived
  const steps = forkSteps(stage, receipt?.historyLoaded === true, done, hasTaskScope, isContextPackage, hasSnapshot)
  const step = steps.find(item => item.state === 'active')?.label ?? '确认启动状态'
  return (
    <>
      {!pending && error && (
        <SessionStatusBox
          tone="failed"
          title={preStartErrorTitle}
          description={localizedPreStartError.summary ?? error}
          detailNote={localizedPreStartError.detail}
        />
      )}

      {pending && (isCreating || done) && (
        <SessionStatusBox
          tone="creating"
          steps={steps}
          description={done ? '独立新会话已准备完成并打开。' : <ForkWaiting key={`${pending.requestId}:${step}`} step={step} />}
        />
      )}

      {pending && isUnknown && (
        <SessionStatusBox
          tone="unknown"
          title={isContextPackage && stage === 'load-unknown' ? '等待目标 Agent 确认上下文' : taskBlocked ? '任务上下文需要处理' : '暂未收到启动确认'}
          description={
            localizedUnknownError.summary
            || '会话可能已在后台创建或仍在准备。请先刷新启动状态，避免重复创建独立会话。'
          }
          detailId={pending.requestId}
          detailNote={localizedUnknownError.detail}
        />
      )}

      {pending && isFailed && (
        <SessionStatusBox
          tone="failed"
          title="未能创建独立会话"
          description={localizedFailedError.summary || '独立会话准备失败。'}
          detailId={pending.requestId}
          detailNote={localizedFailedError.detail}
        />
      )}

      {handoff && (!(pending && isUnknown) || (typeof handoff.instructions === 'string' && handoff.instructions)) && (
        <Alert
          type="info"
          title={pending && isUnknown ? '终端接续指令' : String(handoff.message)}
          description={
            typeof handoff.instructions === 'string' && handoff.instructions ? (
              <Typography.Text
                code
                copyable={{ text: handoff.instructions }}
                style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {handoff.instructions}
              </Typography.Text>
            ) : undefined
          }
        />
      )}
      {pending && isUnknown && isContextPackage && stage === 'load-unknown' && !(typeof handoff?.instructions === 'string' && handoff.instructions) && (
        <Alert
          type="info"
          title="跨工具上下文包接续指引"
          description={
            <Typography.Text
              code
              copyable={{ text: `${typeof receipt?.cliCommand === 'string' && receipt.cliCommand ? receipt.cliCommand : 'icode-teams'} business agent-work context-package --json --operation-id '${pending.requestId}'` }}
              style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
            >
              {`在目标终端会话中完成上下文包 bind / read / confirm（请求标识：${pending.requestId}），完成后点击「刷新启动状态」。`}
            </Typography.Text>
          }
        />
      )}
    </>
  )
}

export function SharedSessionForkModal({
  projectId,
  source,
  targetScope,
  targets,
  taskInfo,
  taskError,
  onRefreshTarget,
  targetKey,
  onTargetChange,
  mode,
  onModeChange,
  options,
  bindingId,
  instanceId,
  operation,
  receipt,
  busy,
  error,
  activeFlow = false,
  pollExhausted = false,
  dismissed,
  onDismissedChange,
  onBindingChange,
  onInstanceChange,
  onStartFork,
  onObserve,
  onContinuePrepare,
  onFinish,
  onDiscardFailed,
  onClose,
}: {
  projectId: string
  source?: ForkSourceSummary
  targets: Array<{ label: string; value: string }>
  taskInfo?: { label: string; updatedAt: string }
  taskError?: string
  onRefreshTarget(): void
  targetKey?: string
  onTargetChange(value: string): void
  mode: 'qa' | 'native'
  onModeChange(mode: 'qa' | 'native'): void
  targetScope?: { projectId: string; taskId: string; nodeId?: string }
  options?: ForkEnvironmentOptions
  bindingId: string
  instanceId: string
  operation: ProjectForkOperation
  receipt?: Record<string, unknown>
  busy: boolean
  error: string
  activeFlow?: boolean
  pollExhausted?: boolean
  dismissed: boolean
  onDismissedChange(value: boolean): void
  onBindingChange(value: string): void
  onInstanceChange(value: string): void
  onStartFork(): void
  onObserve(step: 'get' | 'load' | 'open'): void
  onContinuePrepare(): void
  onFinish(): void
  onDiscardFailed?(): void
  onClose(): void
}) {
  const pending = operation.value
  if (!source && !pending) return null

  const taskContext = receipt?.taskContext && typeof receipt.taskContext === 'object' ? (receipt.taskContext as Record<string, unknown>) : undefined
  const done = targetScope ? isTaskContextComplete(taskContext) : String(receipt?.stage ?? '') === 'opened'
  const taskBlocked = Boolean(
    taskContext &&
      (['failed', 'unknown', 'unsupported', 'awaiting-read'].includes(String(taskContext.context)) ||
        taskContext.preparation === 'failed' ||
        ['failed', 'unknown'].includes(String(taskContext.start))),
  )

  if (dismissed) {
    return (
      <Card size="small">
        <Space>
          <Typography.Text>{done ? '基于共享历史新建已完成' : '独立会话仍在后台准备或待确认'}</Typography.Text>
          <Button size="small" onClick={() => onDismissedChange(false)}>查看进度</Button>
        </Space>
      </Card>
    )
  }

  const binding = options?.bindings.find(item => item.bindingId === bindingId)
  const selected = options?.instances.find(item => item.instanceId === instanceId)
  const derived = deriveForkModalState({ pending, receipt, taskContext, done, taskBlocked, error, activeFlow, pollExhausted })

  const handleClose = () => {
    if (pending && done) {
      onFinish()
      return
    }
    if (pending && !done) onDismissedChange(true)
    onClose()
  }

  const selectedTarget = targets.find(item => item.value === targetKey)
  const canStartSource = source && !(mode === 'qa' ? source.qaUnavailable : source.nativeUnavailable) && (!targets.length || targetScope) && (!targetScope || taskInfo)
  const footer = pending ? (
    <ForkPendingFooter
      done={done}
      isCreating={derived.isCreating}
      isFailed={derived.isFailed}
      stage={derived.stage}
      historyLoaded={receipt?.historyLoaded === true}
      busy={busy}
      onFinish={onFinish}
      onClose={handleClose}
      onObserve={onObserve}
      onContinuePrepare={onContinuePrepare}
      onDiscardFailed={onDiscardFailed}
    />
  ) : (
    <>
      <Button onClick={onClose}>取消</Button>
      <Button
        type="primary"
        loading={busy}
        disabled={!binding || !selected?.configuration || Boolean(selected.disabledReason) || !canStartSource}
        onClick={onStartFork}
      >
        创建独立会话
      </Button>
    </>
  )

  return (
    <SessionLaunchModal title="从此会话继续" onClose={handleClose} footer={footer}>
      {targets.length > 1 && !pending
        ? <Select aria-label="选择接续目标" placeholder="选择任务 / 节点" value={targetKey} onChange={onTargetChange} options={targets} style={{ width: '100%' }} />
        : <SessionTargetBar kind={targetScope ? (targetScope.nodeId ? '任务节点' : '任务') : '项目会话'}>
            <strong>{targetScope ? taskInfo?.label ?? selectedTarget?.label ?? [targetScope.taskId, targetScope.nodeId].filter(Boolean).join(' / ') : '新建独立会话'}</strong>
          </SessionTargetBar>}
      {targetScope && !pending && (taskError
        ? <Alert type="error" title={taskError} action={<Button onClick={onRefreshTarget}>重试</Button>} />
        : <Typography.Text type="secondary">
            {taskInfo ? `任务更新于 ${taskInfo.updatedAt} · 加载最新任务上下文` : '正在核对接续目标…'}
          </Typography.Text>)}
      {source && (
        <SessionProvenanceCard
          badge={<Tag>来源会话</Tag>}
          title={source.title || '共享会话'}
          rightTag={mode === 'native' && source.snapshot ? <Tag>快照 #{source.snapshot.sourceRevision}</Tag> : undefined}
          meta={<span>{source.ownerName}{source.syncedAt && source.syncedAt !== '—' && ` · 会话同步于 ${source.syncedAt}`}</span>}
        />
      )}
      {source && !pending && (
        <ForkModeRadioCards
          value={mode}
          onChange={onModeChange}
          items={[
            { value: 'qa', title: '带入历史对话', description: '带入之前的问题和答复', reason: source.qaUnavailable },
            { value: 'native', title: '原生接续', description: '导入原生快照，保留工具记录', reason: source.nativeUnavailable },
          ]}
        />
      )}

      {pending && derived.isCreating && <SessionFlowConnector text="本机独立会话处理中" />}

      {pending ? (
        <SessionEnvironmentStrip
          cwd={typeof derived.native?.cwd === 'string' ? derived.native.cwd : binding?.root}
          cwdLockedText="已锁定"
          instanceName={selected?.name ?? '本机 Agent'}
          roleName={selected?.configuration?.roleLabel ?? (typeof derived.savedCfg?.role === 'string' ? derived.savedCfg.role : selected?.configuration?.role)}
          modelName={selected?.configuration?.modelLabel ?? (typeof derived.savedCfg?.model === 'string' ? derived.savedCfg.model : selected?.configuration?.model)}
        />
      ) : (
        <SessionEnvironmentStrip
          cwdControl={
            <Select
              size="small"
              aria-label="接续工作目录"
              placeholder={!options ? '正在加载工作目录…' : '选择工作目录'}
              loading={!options}
              disabled={!options}
              notFoundContent={!options ? '正在加载…' : '暂无可用工作目录'}
              style={{ flex: 1, minWidth: 160 }}
              value={bindingId || undefined}
              onChange={onBindingChange}
              options={options?.bindings.map(item => ({ value: item.bindingId, label: item.root }))}
            />
          }
          cwdAction={
            options && !options.bindings.length ? (
              <Button size="small" type="link" style={{ padding: 0, height: 'auto' }} href={`#projects?project=${encodeURIComponent(projectId)}&tab=settings`}>
                设置项目工作目录
              </Button>
            ) : undefined
          }
          instanceControl={
            <Space size={8} wrap style={{ flex: 1 }}>
              <Select
                size="small"
                aria-label="接续 Agent 实例"
                placeholder={!options ? '正在加载 Agent 实例…' : '选择 Agent 实例'}
                loading={!options}
                disabled={!options}
                notFoundContent={!options ? '正在加载…' : '暂无可用 Agent 实例'}
                style={{ minWidth: 150 }}
                value={instanceId || undefined}
                onChange={onInstanceChange}
                options={options?.instances.map(item => ({ value: item.instanceId, label: item.name, disabled: Boolean(item.disabledReason) }))}
              />
              {selected?.configuration && (
                <span>{selected.configuration.roleLabel || selected.configuration.role} · {selected.configuration.modelLabel || selected.configuration.model}</span>
              )}
            </Space>
          }
        />
      )}

      {!pending && selected?.disabledReason && <Alert type="warning" title={selected.disabledReason} />}
      {!pending && options && !options.instances.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本机没有可用的 Agent 实例" />}

      <ForkProgressFeedback
        pending={pending}
        receipt={receipt}
        derived={derived}
        done={done}
        error={error}
        hasTaskScope={Boolean(targetScope)}
        taskBlocked={taskBlocked}
        hasSnapshot={mode === 'native'}
      />
    </SessionLaunchModal>
  )
}
