// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Flex, Modal, Spin, Steps, Typography } from 'antd'
import type { PlatformUpdateExecution, PlatformUpdateState } from '../../../../../shared/installation-contracts/platform-update-state.js'
import { clientNotifications } from '../../notifications.js'
import type { UpdateRestartStage } from '../apply-updates.js'

function errorRevision(error: string) {
  let hash = 0x811c9dc5
  for (let i = 0; i < error.length; i++) hash = Math.imul(hash ^ error.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16)
}

export function UpdateNotifications({ updates, applying, retrying, error, resumePlanId, refreshRequired, onApply, onRetry, diagnostics }: {
  updates?: PlatformUpdateState; applying: boolean; retrying?: boolean; error: string; resumePlanId?: string; refreshRequired: boolean; onApply: () => Promise<void>; onRetry?: () => Promise<void>; diagnostics: boolean
}) {
  const restart = updates?.restartTarget
  const restartMode = Boolean(restart)
  const failed = !!error || (restart ? restart.phase === 'failed' : updates?.execution?.status === 'failed')
  const pending = restart ? restart.phase === 'activating' : updates?.execution?.status === 'applying'
  const ready = restart ? restart.phase === 'prepared' : updates?.requiresConfirmation
  const status = !restart && resumePlanId ? 'unconfirmed' : failed ? 'failed' : applying || pending ? 'applying' : ready ? 'ready' : refreshRequired && !restart ? 'refresh' : undefined
  const retryable = Boolean(status === 'failed' && restart?.phase === 'failed' && restart.retryable && onRetry)
  const productVersion = updates?.productVersion
  const planId = restart?.id ?? updates?.planId, revision = `${planId}:${status}`
  const noticeRevision = status === 'failed' ? `${revision}:${retryable}:${retrying ? 'retrying' : 'idle'}:${errorRevision(error)}` : revision
  const readyCount = status === 'ready' ? updates!.items.length : 0
  const completed = !status && (!restart || restart.phase === 'applied') && updates?.execution?.status === 'completed' ? updates.execution : undefined
  const completedPlanId = completed?.planId, completedCount = completed?.items.length
  const actionRevision = `${revision}:${resumePlanId ?? ''}:${diagnostics}:${retryable}`
  const latestApply = useRef({ revision: actionRevision, onApply })
  const latestRetry = useRef({ revision: actionRevision, onRetry })
  useLayoutEffect(() => {
    latestApply.current = { revision: actionRevision, onApply }
    latestRetry.current = { revision: actionRevision, onRetry }
  }, [actionRevision, onApply, onRetry])
  const invoke = useCallback(() => {
    const current = latestApply.current
    if (current.revision === actionRevision) return current.onApply()
  }, [actionRevision])
  const invokeRetry = useCallback(() => {
    const current = latestRetry.current
    if (current.revision === actionRevision) return current.onRetry?.()
  }, [actionRevision])
  useEffect(() => {
    const notices = clientNotifications().scope('framework-updates', () => true)
    const failureMessage = error.length > 1000 ? '错误信息过长，请在系统状态页查看详情。' : error
    if (status) notices.attention({
      id: 'current-update', revision: noticeRevision, level: status === 'failed' ? 'error' : status === 'applying' ? 'info' : 'warning',
      title: (status === 'failed' ? (retryable ? '更新未完成' : '更新未完成，请查看详情') : status === 'unconfirmed' ? '更新结果尚未确认' : status === 'applying' ? '正在更新客户端' : status === 'refresh' ? '插件界面有更新，请先保存编辑内容' : restartMode ? '更新已准备，待重启' : '客户端更新已就绪') + (productVersion ? ` · ${productVersion}` : ''),
      message: status === 'failed' ? (failureMessage || (retryable ? '可重试本次更新。' : '请在系统状态页查看进度和可用操作。')) : status === 'ready' && restartMode ? '重启客户端后生效。' : status === 'ready' ? `涉及 ${readyCount} 项组件，确认后服务将短暂中断。` : '请在系统状态页查看进度和可用操作。',
      action: !diagnostics && retryable
        ? { label: retrying ? '正在重试…' : '重试更新', onInvoke: invokeRetry }
        : !diagnostics && ['ready', 'refresh', 'unconfirmed'].includes(status)
          ? { label: restartMode ? '重启并更新' : '刷新并更新', onInvoke: invoke }
          : { label: '查看详情', href: '#diagnostics' },
    })
    else notices.resolveAttention('current-update')
    if (completedPlanId !== undefined && (completedCount ?? 0) > 0) notices.notify({
      id: `update:${completedPlanId}`, revision: 'completed', level: 'success', title: '客户端更新完成',
      message: `${completedCount} 项组件已完成更新，详细记录可在系统状态页查看。`,
    })
  }, [productVersion, planId, noticeRevision, status, retryable, retrying, error, readyCount, completedPlanId, completedCount, diagnostics, invoke, invokeRetry, restartMode])
  return null
}

export function UpdateHistory({ execution }: { execution?: PlatformUpdateExecution }) {
  if (!execution) return null
  return <section className="panel" aria-label="更新记录"><h2>更新记录</h2>
    <p>最近确认的更新：{execution.status === 'completed' ? '已完成' : execution.status === 'failed' ? '失败' : '正在执行'}</p>
    <details><summary>查看 {execution.items.length} 项组件详情</summary><ul>{execution.items.map(item => <li key={item.componentId}>
      {item.componentId}：{item.previous?.version ?? '旧版本未记录'} → {item.version}
      {item.previous?.source && `（原 ${item.previous.source.ref}@${item.previous.source.commit.slice(0, 12)}）`}
      {item.source && `（目标 ${item.source.ref}@${item.source.commit.slice(0, 12)}）`}
      {` · ${item.phase === 'completed' ? '已完成' : item.phase === 'failed' ? `失败：${item.error ?? '原因未记录'}` : '执行中'}`}
    </li>)}</ul></details>
  </section>
}

const restartStageMeta: Record<UpdateRestartStage, { step: number; status: string }> = {
  submitting: { step: 0, status: '正在提交重启请求…' },
  restarting: { step: 1, status: '正在重启客户端服务…' },
  reconnecting: { step: 1, status: '服务重启中，等待恢复连接…' },
  verifying: { step: 2, status: '服务已启动，等待新版本就绪…' },
  reloading: { step: 3, status: '更新完成，正在刷新页面…' },
}

export function UpdateRestartModal({ stage, productVersion }: { stage?: UpdateRestartStage; productVersion?: string }) {
  const current = stage ? restartStageMeta[stage] : undefined
  const open = Boolean(current)
  const [host] = useState<HTMLDivElement | null>(() => {
    if (typeof document === 'undefined') return null
    const container = document.createElement('div')
    container.className = 'update-restart-host'
    return container
  })
  useLayoutEffect(() => {
    if (!open || !host) return
    document.body.append(host)
    document.documentElement.dataset.updateRestarting = 'true'
    return () => {
      delete document.documentElement.dataset.updateRestarting
      host.remove()
    }
  }, [open, host])
  if (!open || !host || !current) return null
  return <Modal
    open
    getContainer={() => host}
    zIndex={3000}
    centered
    closable={false}
    keyboard={false}
    mask={{ closable: false }}
    styles={{ mask: { background: 'var(--ui-color-bg)' } }}
    footer={null}
    width={420}
    title={productVersion ? `正在重启并更新 · ${productVersion}` : '正在重启并更新'}
  >
    <Flex vertical gap="middle">
      <Flex align="center" gap="middle" role="status" aria-live="polite">
        <Spin size="small" />
        <Typography.Text strong>{current.status}</Typography.Text>
      </Flex>
      <Steps
        size="small"
        orientation="vertical"
        current={current.step}
        items={[
          { title: '提交重启请求' },
          { title: '重启客户端服务' },
          { title: '校验并恢复服务' },
          { title: '刷新工作台' },
        ]}
      />
    </Flex>
  </Modal>
}
