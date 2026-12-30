// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Modal, Select, Space, Tag, Tooltip } from 'antd'
import { LiveExperienceController } from './experience-live.js'

type Connection = { connectionId: string; name: string; login: string; instance: string; revision: number }
type Status = { jobId: string; created: number; updated: number; unchanged: number; background: { state: string; failure?: string | null } }
const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('同步响应无效'); return value as Record<string, unknown> }

export function SyncRequirements({ controller, disabled }: { controller: LiveExperienceController; disabled: boolean }) {
  const projectId = controller.input.project.id
  const [jobId, setJobId] = useState(''), [status, setStatus] = useState<Status>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [connections, setConnections] = useState<Connection[]>(), [selected, setSelected] = useState('')
  const repositories = controller.input.project.repositories
  const [repositoryId, setRepositoryId] = useState('')
  const [retryStatus, setRetryStatus] = useState(0)
  const latestRequested = useRef(false)
  const call = useCallback(async (action: string, input: Record<string, unknown>) => record(await controller.call({ contractVersion: 1, action, scope: { projectId }, input })), [controller, projectId])
  useEffect(() => {
    if (disabled) return
    let active = true
    void call('task.sync.latest', {}).then(result => { if (active && !latestRequested.current && typeof result.jobId === 'string') setJobId(result.jobId) }).catch(cause => { if (active) setError(failureMessage(cause)) })
    return () => { active = false }
  }, [call, disabled])
  useEffect(() => {
    if (!jobId || disabled) return
    let active = true, timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const result = await call('task.sync.status', { jobId }) as unknown as Status
        if (!active) return
        if (result.jobId !== jobId || !result.background || typeof result.background.state !== 'string' || !Number.isSafeInteger(result.created) || !Number.isSafeInteger(result.updated) || !Number.isSafeInteger(result.unchanged)) throw new Error('同步结果无效')
        setStatus(result)
        if (result.background.state === 'queued' || result.background.state === 'running') timer = setTimeout(() => { void poll() }, 2000)
        else if (result.background.state === 'complete') await controller.list()
      } catch (cause) { if (active) setError(failureMessage(cause)) }
    }
    void poll()
    return () => { active = false; if (timer) clearTimeout(timer) }
  }, [call, controller, disabled, jobId, retryStatus])
  const start = async (connection: Connection) => {
    setBusy(true); setError(''); setConnections(undefined); setStatus(undefined); latestRequested.current = true
    try {
      const next = crypto.randomUUID()
      const result = await call('task.sync.start', { jobId: next, connectionId: connection.connectionId, connectionRevision: connection.revision, ...(repositories ? { projectRepositoryId: repositories.length === 1 ? repositories[0].repositoryId : repositoryId } : {}) })
      if (result.jobId !== next) throw new Error('同步回执无效')
      const background = record(result.background)
      if (typeof background.state !== 'string') throw new Error('同步回执无效')
      setStatus({ jobId: next, created: 0, updated: 0, unchanged: 0, background: { state: background.state } })
      setJobId(next)
    } catch (cause) { setError(failureMessage(cause)) } finally { setBusy(false) }
  }
  const choose = async () => {
    setBusy(true); setError('')
    try {
      const result = await call('task.sync.connections', {})
      if (!Array.isArray(result.connections)) throw new Error('连接列表无效')
      const list = result.connections as Connection[]
      if (!list.length) throw new Error('请联系业务 Owner，在“企业连接”下为本项目配置团队授权')
      if (repositories?.length === 0) throw new Error('项目未配置远端仓库')
      if (list.length === 1 && (!repositories || repositories.length === 1)) { await start(list[0]); return }
      setConnections(list); setSelected(list.length === 1 ? list[0].connectionId : ''); setRepositoryId('')
    } catch (cause) { setError(failureMessage(cause)) } finally { setBusy(false) }
  }
  const running = status?.background.state === 'running' || status?.background.state === 'queued'
  const retry = async () => {
    setBusy(true); setError('')
    try {
      const result = await call('task.sync.retry', { jobId }) as unknown as Status
      if (result.jobId !== jobId || !result.background || typeof result.background.state !== 'string') throw new Error('重试回执无效')
      setStatus(result); setRetryStatus(value => value + 1)
    } catch (cause) { setError(failureMessage(cause)) } finally { setBusy(false) }
  }
  return <Space wrap>
    <Tooltip title="同步后，来源正文对项目成员可见"><Button disabled={disabled || running} loading={busy || running} onClick={() => { void choose() }}>同步需求</Button></Tooltip>
    {status && <Tag color={status.background.state === 'failed' ? 'error' : undefined}>{running ? '同步中' : status.background.state === 'complete' ? '同步完成' : status.background.state === 'cancelled' ? '已取消' : status.created + status.updated + status.unchanged ? '部分完成' : '同步失败'} · 新增 {status.created} · 更新 {status.updated} · 失败 {status.background.state === 'failed' ? 1 : 0}{status.background.state === 'failed' && ({ 'authorization-revoked': ' · 会话或来源访问权限失效', 'basis-changed': ' · 连接、仓库或来源已变更', 'source-unavailable': ' · 来源读取失败', 'service-unavailable': ' · 来源服务暂不可用' } as Record<string, string>)[status.background.failure ?? '']}</Tag>}
    {error && <Tag color="error">{error}</Tag>}
    {status?.background.state === 'failed' && <Button size="small" disabled={busy} onClick={() => { void retry() }}>重试</Button>}
    {error && jobId && <Button size="small" onClick={() => { setError(''); setRetryStatus(value => value + 1) }}>重试状态</Button>}
    {running && <Button size="small" onClick={() => { void call('task.sync.cancel', { jobId }).then(() => setStatus(undefined)).catch(cause => setError(failureMessage(cause))) }}>取消</Button>}
    <Modal title="选择同步来源" open={!!connections} okText="同步需求" onCancel={() => setConnections(undefined)} onOk={() => { const connection = connections?.find(item => item.connectionId === selected); if (connection) void start(connection) }} okButtonProps={{ disabled: !selected || !!repositories && repositories.length > 1 && !repositoryId }}>{repositories && repositories.length > 1 && <Select aria-label="项目仓库" placeholder="选择项目仓库" value={repositoryId || undefined} options={repositories.map(r => ({ value: r.repositoryId, label: r.identity }))} onChange={setRepositoryId} style={{ width: '100%' }} />}<Select aria-label="团队授权配置" style={{ width: '100%' }} value={selected || undefined} options={connections?.map(connection => ({ value: connection.connectionId, label: `${connection.name} · ${connection.login}` }))} onChange={setSelected} /></Modal>
  </Space>
}
