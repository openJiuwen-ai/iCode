// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, Button, Empty, Select, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd'
import { LinkOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountReact, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, readRequestIdentity, ReadView, record, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import type { SourcePickerInput, TaskExternalRecordsInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { teamSelectionState } from '@icode-teams/plugin-sdk/foundation/team-groups'
import { accountIdentityState, classifyBusinessFailure } from '@icode-teams/plugin-sdk/foundation/identity'
import { EnterpriseIdentityPanel } from './enterprise-identity.js'
import { connectionTeamId, providerLabel } from './connection-operations.js'
import { PageHeading } from '@icode-teams/plugin-sdk/ui/workspace'
import { ConnectionManagement, ConnectionPicker as Connections } from './connection-management.js'
import { TaskExternalRecordsPanel } from './external-records-panel.js'
import { checkedCurrentSource, sourceIdentityKey, type SourceSummary, type AccessibleRepository, type CurrentSource, type EnterpriseCommand, type EnterpriseConnection, type Page } from '../../contract.js'
const invoke = (context: UiMountContext, command: Omit<EnterpriseCommand, 'contractVersion' | 'teamId'>, signal: AbortSignal) => ownerCall(context, 'enterprise-connections', { ...command, contractVersion: 2, teamId: connectionTeamId(context) }, signal)
function page<T>(value: unknown): Page<T> { const row = record(value); if (!Array.isArray(row.items) || row.items.length > 50 || row.nextPage !== undefined && (!Number.isSafeInteger(row.nextPage) || Number(row.nextPage) < 2)) throw new Error('来源分页格式无效'); return row as unknown as Page<T> }
function IdentityGuard({ context, children, teamScoped = true }: { context: UiMountContext; children(context: UiMountContext): ReactNode; teamScoped?: boolean }) {
  const [changed, setChanged] = useState(false), [abort] = useState(() => new AbortController())
  const { subject, serviceBindingId } = contextIdentity(context), state = context.state, teamId = context.teamId
  useEffect(() => {
    const invalidate = () => { abort.abort(); setChanged(true) }
    window.addEventListener('teams-account-state-changed', invalidate)
    const stopAccount = state?.subscribe(accountIdentityState, () => { const account = state.read(accountIdentityState); if (account.status !== 'ready' || account.value.identity?.subject !== subject || account.value.identity?.serviceBindingId !== serviceBindingId) invalidate() })
    const unsubscribe = teamScoped ? state?.subscribe(teamSelectionState, () => { const team = state.read(teamSelectionState); if (team.status !== 'ready' || team.value.teamId !== teamId || team.value.identity?.subject !== subject || team.value.identity?.serviceBindingId !== serviceBindingId) invalidate() }) : undefined
    return () => { window.removeEventListener('teams-account-state-changed', invalidate); stopAccount?.(); unsubscribe?.(); abort.abort() }
  }, [abort, state, teamId, subject, serviceBindingId, teamScoped])
  const signal = useMemo(() => AbortSignal.any([context.signal, abort.signal]), [context.signal, abort])
  const bound = useMemo(() => ({ ...context, signal }), [context, signal])
  return changed ? <Alert type="warning" title="账号或团队已变化，请重新打开此区域" /> : children(bound)
}

function Repositories({ context, connection, choose }: { context: UiMountContext; connection: EnterpriseConnection; choose(repository: AccessibleRepository): void }) {
  const projectId = record(context.regionInput).projectId
  if (typeof projectId !== 'string' || !projectId) throw new Error('仓库选择缺少明确的项目范围')
  const [number, setNumber] = useState(1)
  const query = useRead(context, `repositories:${connection.connectionId}:${number}`, signal => invoke(context, { action: 'repository.list', connectionId: connection.connectionId, projectId, page: number } as EnterpriseCommand, signal).then(page<AccessibleRepository>))
  return <ReadView state={query.state} retry={query.reload}>{data => <div style={s.stack}><Table<AccessibleRepository> rowKey="repositoryId" size="small" pagination={false} dataSource={data.items} locale={{ emptyText: <Empty description="此连接当前没有可访问仓库" /> }} columns={[{ title: '可访问仓库', render: (_, repository) => <Button type="link" onClick={() => choose(repository)}>{repository.fullName}</Button> }, { title: '范围', render: (_, repository) => <Tag>{repository.private ? '私有' : '公开'}</Tag> }]} /><Space><Button disabled={number === 1} onClick={() => setNumber(n => n - 1)}>上一页</Button><span>第 {number} 页</span><Button disabled={!data.nextPage} onClick={() => setNumber(data.nextPage!)}>下一页</Button></Space></div>}</ReadView>
}
function Sources({ context, input, connection, repository }: { context: UiMountContext; input: SourcePickerInput; connection: EnterpriseConnection; repository: AccessibleRepository }) {
  const [number, setNumber] = useState(1), [selected, setSelected] = useState<Record<string, SourceSummary>>({}), [detail, setDetail] = useState<CurrentSource>(), [error, setError] = useState(''), [pending, setPending] = useState(false)
  const query = useRead(context, `sources:${connection.connectionId}:${repository.repositoryId}:${number}`, signal => invoke(context, { action: 'source.list', projectId: input.projectId, connectionId: connection.connectionId, repositoryId: repository.repositoryId, page: number } as EnterpriseCommand, signal).then(page<SourceSummary>))
  const emit = async () => { setPending(true); setError(''); try { const access = record(await ownerCall(context, 'project-management', { action: 'project.access.resolve', projectId: input.projectId }, context.signal)); if (access.projectId !== input.projectId || access.subject !== contextIdentity(context).subject || access.access !== 'member' || record(access.permissions).contribute !== true) throw new Error('当前项目不可采纳来源'); context.signal.throwIfAborted(); context.emitIntent?.({ type: 'source.selected', sources: Object.values(selected).map(item => ({ id: sourceIdentityKey(item.sourceRef), provider: providerLabel(connection.provider), kind: item.sourceRef.kind, title: item.evidence.title, state: item.evidence.state, url: item.evidence.url, body: '', enterprise: { connectionId: connection.connectionId, sourceRef: item.sourceRef } })) }) } catch (cause) { setError(failureMessage(cause)) } finally { setPending(false) } }
  const show = async (item: SourceSummary) => { setError(''); try { setDetail(checkedCurrentSource(await invoke(context, { action: 'source.current', projectId: input.projectId, connectionId: connection.connectionId, sourceRef: item.sourceRef } as EnterpriseCommand, context.signal))) } catch (cause) { setError(failureMessage(cause)) } }
  if (detail) return <div style={s.stack}><div style={s.between}><Typography.Title level={4} style={{ margin: 0 }}>{detail.evidence.title}</Typography.Title><Button onClick={() => setDetail(undefined)}>返回来源列表</Button></div><Space><Tag>{detail.evidence.state}</Tag><Typography.Link href={detail.evidence.url} target="_blank" rel="noopener noreferrer">打开原文</Typography.Link></Space><div style={{ ...s.panel, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{detail.evidence.text}</div></div>
  return <div style={s.stack}><div style={s.between}><Typography.Title level={4} style={{ margin: 0 }}>{repository.fullName}</Typography.Title><Button onClick={query.reload}>刷新来源</Button></div>{error && <Alert type="error" title={error} />}<ReadView state={query.state} retry={query.reload}>{data => <><Table<SourceSummary> rowKey={row => sourceIdentityKey(row.sourceRef)} size="small" pagination={false} dataSource={data.items} rowSelection={input.readonly ? undefined : { selectedRowKeys: Object.keys(selected), preserveSelectedRowKeys: true, onChange: keys => { const available = { ...selected, ...Object.fromEntries(data.items.map(item => [sourceIdentityKey(item.sourceRef), item])) }; if (keys.length > 50) { setError('一次最多选择 50 个来源'); return }; setSelected(Object.fromEntries(keys.map(String).map(key => [key, available[key]]))) } }} columns={[{ title: '来源事项', render: (_, item) => <Button type="link" onClick={() => void show(item)}>#{item.sourceRef.number} {item.evidence.title}</Button> }, { title: '原始状态', render: (_, item) => <Tag>{item.evidence.state}</Tag> }, { title: '已有任务', render: (_, item) => input.taskRefs.filter(ref => ref.sourceId === sourceIdentityKey(item.sourceRef)).map(ref => <Button key={ref.taskId} type="link" onClick={() => context.emitIntent?.({ type: 'source.open-task', taskId: ref.taskId })}>{ref.title}</Button>) }]} /><div style={s.between}><Space><Button disabled={number === 1} onClick={() => setNumber(n => n - 1)}>上一页</Button><span>第 {number} 页</span><Button disabled={!data.nextPage} onClick={() => setNumber(data.nextPage!)}>下一页</Button></Space>{!input.readonly && <Button type="primary" loading={pending} disabled={!Object.keys(selected).length} onClick={() => void emit()}>选择 {Object.keys(selected).length} 个来源</Button>}</div></>}</ReadView></div>
}
function ResolvedSources({ context, input, connection, projectRepositoryId }: { context: UiMountContext; input: SourcePickerInput; connection: EnterpriseConnection; projectRepositoryId?: string }) {
  const query = useRead(context, `project-repository:${projectRepositoryId}:${input.projectId}:${connection.connectionId}:${connection.revision}`, async signal => {
    const repository = record(await invoke(context, { action: 'repository.resolve', projectId: input.projectId, projectRepositoryId, connectionId: connection.connectionId } as EnterpriseCommand, signal))
    if (typeof repository.repositoryId !== 'string' || typeof repository.instance !== 'string' || typeof repository.fullName !== 'string' || typeof repository.url !== 'string' || typeof repository.private !== 'boolean') throw new Error('项目仓库响应格式无效')
    return repository as unknown as AccessibleRepository
  })
  if (query.state.status === 'forbidden' && /-access-denied/.test(query.state.error.message)) return <Alert type="warning" title="无法访问项目仓库" description="请联系配置维护人检查 Token 的仓库范围和读取权限。" action={<Button onClick={query.reload}>重新读取</Button>} />
  return <ReadView state={query.state} retry={query.reload}>{repository => <Sources key={`${connection.connectionId}:${repository.repositoryId}`} context={context} input={input} connection={connection} repository={repository} />}</ReadView>
}
function ProjectSources(props: { context: UiMountContext; input: SourcePickerInput; connection: EnterpriseConnection }) {
  const [selected, select] = useState('')
  const repositories = props.input.repositories
  if (repositories?.length === 0) return <Empty description="项目未配置远端仓库" />
  if (!repositories || repositories.length === 1) return <ResolvedSources {...props} projectRepositoryId={repositories?.[0].repositoryId} />
  return <div style={s.stack}><Select aria-label="项目仓库" placeholder="选择项目仓库" value={selected || undefined} options={repositories.map(r => ({ value: r.repositoryId, label: r.identity }))} onChange={select} />
    {repositories.some(r => r.repositoryId === selected) && <ResolvedSources key={selected} {...props} projectRepositoryId={selected} />}</div>
}
function SourceRegion({ context, input }: { context: UiMountContext; input: SourcePickerInput }) {
  const access = useRead(context, `source-access:${input.projectId}`, async signal => { const result = record(await ownerCall(context, 'project-management', { action: 'project.access.resolve', projectId: input.projectId }, signal)); if (result.subject !== contextIdentity(context).subject || result.projectId !== input.projectId || result.teamId !== input.teamId || result.access !== 'member' || record(result.permissions).contribute !== true) throw new Error('仅项目成员可查询并采纳外部来源'); return true })
  return <ReadView state={access.state} retry={access.reload}>{() => <Connections context={context}>{connection => <ProjectSources context={context} input={input} connection={connection} />}</Connections>}</ReadView>
}
function TeamConnections({ context }: { context: UiMountContext }) {
  const state = requireUiState(context), [team, setTeam] = useState(() => state.read(teamSelectionState))
  useEffect(() => { const update = () => setTeam(state.read(teamSelectionState)); update(); return state.subscribe(teamSelectionState, update) }, [state])
  const teamId = team.status === 'ready' ? team.value.teamId : undefined
  const bound = useMemo(() => ({ ...context, teamId }), [context, teamId])
  if (team.status !== 'ready') {
    if (team.status === 'pending') return <Alert type="info" title="正在读取团队…" />
    const retryTeam = <Button onClick={() => {
      void state.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
      })
    }}>重新读取</Button>
    const failure = classifyBusinessFailure(team)
    if (failure.kind === 'offline') {
      return <Alert type="warning" showIcon title="云端服务暂不可达" description={<Tooltip title={team.error}><span>暂无法读取团队连接信息，请恢复网络后重试。</span></Tooltip>} action={retryTeam} />
    }
    return <Alert type="error" title={team.error || '团队信息不可用'} action={retryTeam} />
  }
  if (!team.value.teamId) return <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', padding: '52px 24px', display: 'grid', justifyItems: 'center', textAlign: 'center', gap: 10 }}>
    <div aria-hidden="true" style={{ width: 48, height: 48, borderRadius: 14, display: 'grid', placeItems: 'center', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-border)', boxShadow: 'var(--ui-shadow-card)', color: 'var(--ui-color-primary)', outline: '1px dashed var(--ui-color-border-strong)', outlineOffset: 7, marginBottom: 4 }}>
      <LinkOutlined style={{ fontSize: 20 }} />
    </div>
    <div style={{ fontSize: 15, fontWeight: 650, color: 'var(--ui-color-text)' }}>请先选择团队</div>
  </div>
  const identity = contextIdentity(context), scope = team.value
  if (!scope.identity || identity.subject !== scope.identity.subject || identity.serviceBindingId !== scope.identity.serviceBindingId) return <Alert type="error" title="团队与账号身份不一致，请重新读取" />
  return <IdentityGuard key={`${scope.selectionRevision}:${scope.teamId}`} context={bound}>{bound => <ConnectionManagement context={bound} heading={false} />}</IdentityGuard>
}
function ConnectionTabs({ context }: { context: UiMountContext }) {
  const [active, setActive] = useState('business'), [dirty, setDirty] = useState(false)
  const markDirty = useCallback((value: boolean) => { setDirty(value); context.setDirty(value) }, [context])
  const scoped = useMemo(() => ({ ...context, setDirty: markDirty }), [context, markDirty])
  return <div style={s.stack}>
    <PageHeading title="企业连接" />
    <Tabs activeKey={active} onChange={setActive} destroyOnHidden items={[
      { key: 'business', label: '业务系统', disabled: dirty && active !== 'business', children: <TeamConnections context={scoped} /> },
      { key: 'identity', label: '企业身份', disabled: dirty && active !== 'identity', children: <IdentityGuard context={scoped} teamScoped={false}>{bound => <EnterpriseIdentityPanel context={bound} />}</IdentityGuard> },
    ]} />
  </div>
}
function ConnectionPage({ context }: { context: UiMountContext }) {
  const identity = useRead(context, 'enterprise-page-identity', signal => readRequestIdentity(context, signal))
  return <ReadView state={identity.state} retry={identity.reload}>{requestIdentity => <IdentityGuard context={{ ...context, teamId: undefined, regionInput: { requestIdentity } }} teamScoped={false}>{bound => <ConnectionTabs context={bound} />}</IdentityGuard>}</ReadView>
}

export function mountEnterpriseRegion(container: HTMLElement, context: UiMountContext) {
  if (context.preview) return mountReact(container, context, <Alert type="info" title="企业连接预览不访问真实平台" />)
  if (context.contributionId === 'enterprise-connections-page') return mountReact(container, context, <ConnectionPage context={context} />, { surface: 'inherit' })
  const input = record(context.regionInput)
  const teamId = typeof input.teamId === 'string' ? input.teamId : context.teamId
  if (!teamId || context.teamId && context.teamId !== teamId) throw new Error('企业连接的团队范围无效')
  context = { ...context, teamId }
  const body = (context: UiMountContext) => context.contributionId === 'repository-picker'
    ? <Connections context={context}>{connection => <Repositories context={context} connection={connection} choose={repository => context.emitIntent?.({ type: 'repository.selected', repository, connectionId: connection.connectionId })} />}</Connections>
    : context.contributionId === 'project-source-picker' && input.schema === 'project-source-picker-v1' && typeof input.projectId === 'string' && typeof input.teamId === 'string' && typeof input.readonly === 'boolean' && Array.isArray(input.taskRefs)
      ? <SourceRegion context={context} input={input as unknown as SourcePickerInput} />
      : context.contributionId === 'task-external-records' && input.schema === 'task-external-records-v1' && typeof input.projectId === 'string' && typeof input.teamId === 'string' && typeof input.taskId === 'string' && typeof input.readonly === 'boolean' && Array.isArray(input.links)
        ? <TaskExternalRecordsPanel context={context} input={input as unknown as TaskExternalRecordsInput} />
        : <Alert type="error" title="企业连接区域上下文不完整" />
  return mountReact(container, context, <IdentityGuard context={context}>{body}</IdentityGuard>)
}
