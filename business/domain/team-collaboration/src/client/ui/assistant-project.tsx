// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, useState } from 'react'
import { Alert, Button, Collapse, Empty, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import type { ICodeEntryPreview } from '../../../contracts/icode-entry.js'
import type { ProjectWork } from '../../../contracts/work.js'
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact, Region } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ReadView, record, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import { collaborationAssistant } from './assistant-page.js'
import type { TaskSessionLink } from '../../../contracts/task-session.js'
import { LiveExperienceController } from './experience-live.js'
import { ScopedICode } from './experience-icode.js'
import { CompactReading, ReadingDrawer, compactRecordTime, firstMeaningfulSentence, formatSessionDisplayTitle, type ReadingDetail } from './experience-reading.js'

interface Scope { projectId: string; taskId?: string; nodeId?: string }
interface Row { key: string; source: string; title: string; text: string; author: string; at: string; nodeId?: string }
type SessionLink = TaskSessionLink
function ReferenceInfo({ items }: { items: Array<{ label: string; value: string }> }) {
  return <Collapse ghost size="small" items={[{ key: 'references', label: '引用信息', children: <Space orientation="vertical">{items.map(item => <div key={item.label}><Typography.Text type="secondary">{item.label} </Typography.Text><Typography.Text code copyable>{item.value}</Typography.Text></div>)}</Space> }]} />
}
function visiblePerson(request: AssistantRegionInput, id: string, role: string) {
  if (id === request.requestIdentity.subject) return '我'
  const input = record(request.object.input.experience), members = Array.isArray(input.members) ? input.members : []
  const name = members.map(record).find(member => member.id === id)?.name
  return typeof name === 'string' && name.trim() && name !== id ? name : role
}
function checkedInput(context: UiMountContext) {
  const value = record(context.regionInput), object = record(value.object), input = record(object.input)
  contextIdentity(context)
  if (value.schema !== 'teams-assistant-view-v1' || !['launch', 'sessions', 'records'].includes(String(value.view)) || typeof object.key !== 'string' || typeof input.projectId !== 'string' || input.taskId !== undefined && typeof input.taskId !== 'string' || input.nodeId !== undefined && (typeof input.nodeId !== 'string' || !input.taskId)) throw new Error('助手项目引用无效')
  return value as unknown as AssistantRegionInput
}
function AssistantProject({ context, request }: { context: UiMountContext; request: AssistantRegionInput }) {
  const input = request.object.input
  const scope: Scope = useMemo(() => ({ projectId: input.projectId as string, ...(input.taskId ? { taskId: input.taskId as string, ...(input.nodeId ? { nodeId: input.nodeId as string } : {}) } : {}) }), [input])
  const launchContext = useMemo(() => ({ ...context, emitIntent(intent: unknown) {
    if ((intent as { type?: string }).type !== 'experience.configure-path') throw new Error('未知目录准备意图')
    context.emitIntent?.({ type: 'assistant.directory' })
  } }), [context])
  const knownTarget = useMemo(() => {
    const taskKey = typeof input.taskKey === 'string' ? input.taskKey : undefined
    const taskTitle = typeof input.taskTitle === 'string' ? input.taskTitle : undefined
    const nodeTitle = typeof input.nodeTitle === 'string' ? input.nodeTitle : undefined
    return taskKey || taskTitle || nodeTitle ? { taskKey, taskTitle, nodeTitle } : undefined
  }, [input])
  if (request.view === 'launch') return <ScopedICode context={launchContext} input={{ project: { id: scope.projectId, name: String(input.projectName ?? request.object.title) }, access: input.access === 'public' ? 'public' : 'member' }} scope={scope.taskId ? scope.nodeId ? { kind: 'node', taskId: scope.taskId, nodeId: scope.nodeId } : { kind: 'task', taskId: scope.taskId } : { kind: 'project' }} knownTarget={knownTarget} mode={request.mode} close={() => context.emitIntent?.({ type: 'assistant.close' })} />
  return <AuthorizedProject context={context} request={request} scope={scope} />
}
function AuthorizedProject({ context, request, scope }: { context: UiMountContext; request: AssistantRegionInput; scope: Scope }) {
  const access = useRead(context, `assistant-access:${JSON.stringify(scope)}`, async signal => {
    const value = record(await ownerCall(context, scope.taskId ? 'team-collaboration' : 'project-management', scope.taskId ? { contractVersion: 1, action: 'task.view.get', scope: { projectId: scope.projectId, taskId: scope.taskId } } : { action: 'project.access.resolve', projectId: scope.projectId }, signal))
    if (value.subject !== request.requestIdentity.subject || !['public', 'member'].includes(String(value.access))) throw new Error('助手读取范围与当前身份不一致')
    if (scope.taskId) { const task = record(value.task); if (task.projectId !== scope.projectId || task.taskId !== scope.taskId || !Array.isArray(value.nodes) || scope.nodeId && !value.nodes.some(node => record(node).nodeId === scope.nodeId)) throw new Error('任务或节点已不属于当前读取范围') }
    else if (value.projectId !== scope.projectId) throw new Error('项目读取范围已变化')
    return value.access as 'member' | 'public'
  })
  return <ReadView state={access.state} retry={access.reload}>{permission => request.view === 'sessions' ? permission === 'public' ? <Alert type="info" title="公开只读不开放原生会话或共享会话" /> : <Space orientation="vertical" style={{ width: '100%' }} size="middle"><RecentSession context={context} request={request} scope={scope} />{scope.taskId ? <SharedSessions context={context} request={request} scope={scope as Scope & { taskId: string }} /> : <Region context={context} target="project.sessions" input={{ projectId: scope.projectId, embedded: true, filter: {query: request.query, mine: request.mine}, members: (request.object.input.experience as ProjectExperienceInput | undefined)?.members ?? request.object.input.members ?? [], requestIdentity: request.requestIdentity }} />}</Space> : scope.taskId ? <TaskRecords context={context} request={request} scope={scope as Scope & { taskId: string }} /> : permission === 'public' ? <Alert type="info" title="公开访问不开放本人项目会话记录" /> : <ProjectRecords context={context} request={request} scope={scope} />}</ReadView>
}
function RecentSession({ context, request, scope }: { context: UiMountContext; request: AssistantRegionInput; scope: Scope }) {
  const [detail, setDetail] = useState<ReadingDetail>()
  const query = useRead(context, `assistant-recent:${JSON.stringify(scope)}`, async signal => {
    const result = record(await ownerCall(context, 'team-collaboration', { action: 'icode.entry.preview', scope }, signal))
    if (!result.recent || !result.newSession || typeof result.projectName !== 'string') throw new Error('会话检查响应无效')
    return result as unknown as ICodeEntryPreview
  })
  return <ReadView state={query.state} retry={query.reload}>{value => {
    const recent = value.recent, session = recent.session
    const displayTitle = session ? formatSessionDisplayTitle(session.title, { nodeTitle: value.nodeTitle, cwd: recent.cwd, timestamp: session.successfulAt, idHint: recent.sourceRequestId, includeTime: false }) : ''
    if (!session) return <Empty description={recent.exists ? recent.reason ?? '最近会话尚不可核验' : '暂无本机 Teams 关联会话'} image={Empty.PRESENTED_IMAGE_SIMPLE} />
    if (request.query && !`${displayTitle} ${session.title} ${recent.reason ?? ''}`.toLowerCase().includes(request.query.toLowerCase())) return <Empty description="暂无匹配的本机最近会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />
    const status = session.state === 'open' ? '原终端已打开' : session.state === 'restorable' ? '可恢复' : '状态待核对'
    return <>
      <strong>本机最近会话</strong>
      <CompactReading title={displayTitle} identity="recent-session" meta={session.successfulAt ? compactRecordTime(session.successfulAt) : undefined} status={<Tag>{status}</Tag>} onOpen={() => setDetail({ key: 'recent', title: displayTitle, content: <Space orientation="vertical"><Typography.Text>{status}</Typography.Text>{recent.cwd && <Typography.Text copyable>{recent.cwd}</Typography.Text>}{recent.reason && <Alert type="warning" title={recent.reason} />}</Space> })} />
      <Button disabled={!recent.available || !request.object.access.launch} onClick={() => context.emitIntent?.({ type: 'assistant.launch', mode: 'default' })}>继续最近会话</Button>
      <ReadingDrawer onPresent={context.globalPanel?.suspend} detail={detail} onClose={() => setDetail(undefined)} />
    </>
  }}</ReadView>
}
function SharedSessions({ context, request, scope }: { context: UiMountContext; request: AssistantRegionInput; scope: Scope & { taskId: string } }) {
  const [after, setAfter] = useState(''), [detail, setDetail] = useState<ReadingDetail>()
  const query = useRead(context, `assistant-linked:${JSON.stringify(scope)}:${after}`, async signal => {
    const value = record(await ownerCall(context, 'team-collaboration', { action: 'task.session.list', scope, after }, signal))
    if (!Array.isArray(value.sessions) || value.sessions.some(raw => { const link = record(raw), target = record(link.scope); return target.projectId !== scope.projectId || target.taskId !== scope.taskId || target.nodeId !== scope.nodeId || typeof target.linkId !== 'string' || typeof link.sessionOwnerId !== 'string' || typeof link.projectSessionId !== 'string' || typeof link.title !== 'string' || !link.title.trim() })) throw new Error('共享会话引用与当前范围不一致')
    return { sessions: value.sessions as SessionLink[], next: typeof value.nextCursor === 'string' ? value.nextCursor : undefined }
  })
  return <ReadView state={query.state} retry={query.reload}>{value => {
    const nodeTitle = typeof request.object.input.nodeTitle === 'string' ? request.object.input.nodeTitle : undefined
    const items = value.sessions.map(link => ({
      link,
      displayTitle: formatSessionDisplayTitle(link.title, {
        nodeTitle,
        cwd: link.latestReady?.snapshotRef?.descriptor?.source?.cwd ?? link.latestSnapshot?.descriptor?.source?.cwd,
        timestamp: link.latestReady?.syncedAt ?? link.createdAt,
        idHint: link.nativeIdentity?.nativeSessionId,
      }),
    }))
    const visible = items.filter(({ link, displayTitle }) => (!request.mine || link.sessionOwnerId === request.requestIdentity.subject) && (!request.query || `${displayTitle} ${link.title} ${visiblePerson(request, link.sessionOwnerId, '会话作者')}`.toLowerCase().includes(request.query.toLowerCase())))
    return <><strong>关联会话</strong>{visible.length ? visible.map(({ link, displayTitle }) => <CompactReading key={link.scope.linkId} identity={`shared:${link.scope.linkId}`} title={displayTitle} meta={visiblePerson(request, link.sessionOwnerId, '会话作者')} status={<Tag>{link.latestReady ? '已同步' : '尚无完整快照'}</Tag>} onOpen={() => setDetail({ key: link.scope.linkId, title: displayTitle, content: <Region context={context} target="project.sessions" input={{ projectId: scope.projectId, embedded: true, sessionId: link.projectSessionId, targetScope: scope, members: (request.object.input.experience as ProjectExperienceInput | undefined)?.members ?? [], requestIdentity: request.requestIdentity }} /> })} />) : <Empty description="暂无匹配的关联会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />}{value.next && <Button onClick={() => setAfter(value.next!)}>下一批关联会话</Button>}<ReadingDrawer onPresent={context.globalPanel?.suspend} detail={detail} onClose={() => setDetail(undefined)} /></>
  }}</ReadView>
}
function TaskRecords({ context, request, scope }: { context: UiMountContext; request: AssistantRegionInput; scope: Scope & { taskId: string } }) {
  const query = useRead(context, `assistant-task-records:${JSON.stringify(scope)}`, async signal => {
    const input = request.object.input.experience as ProjectExperienceInput | undefined
    if (!input || input.project.id !== scope.projectId || input.actor.id !== request.requestIdentity.subject) throw new Error('任务记录缺少原提供方的读取上下文')
    const controller = new LiveExperienceController(input, command => ownerCall(context, 'team-collaboration', command, signal))
    await controller.select(scope.taskId, scope.nodeId)
    const task = controller.getSnapshot().tasks.find(item => item.id === scope.taskId)!
    const rows: Row[] = task.events.map(event => ({ key: `${event.kind === '成果提交' ? 'result' : 'progress'}:${event.id}`, source: `task:${scope.taskId}/${event.kind === '成果提交' ? 'result' : 'progress'}:${event.id}@1`, title: event.title || firstMeaningfulSentence(event.text) || event.kind || '操作记录', text: event.text, author: event.author, at: event.at, nodeId: event.nodeId }))
    for (const node of task.nodes) for (const result of node.submissions) rows.push({ key: `result:${result.id}`, source: `task:${scope.taskId}/node:${node.id}/result:${result.id}`, title: firstMeaningfulSentence(result.text) || '成果提交', text: result.text, author: result.author, at: result.at, nodeId: node.id })
    return rows.filter(row => !scope.nodeId || !row.nodeId || row.nodeId === scope.nodeId).sort((a, b) => b.at.localeCompare(a.at))
  })
  return <ReadView state={query.state} retry={query.reload}>{rows => <RecordRows context={context} request={request} rows={rows} />}</ReadView>
}
function ProjectRecords({ context, request, scope }: { context: UiMountContext; request: AssistantRegionInput; scope: Scope }) {
  const [after, setAfter] = useState('')
  const query = useRead(context, `assistant-project-records:${scope.projectId}:${after}`, async signal => {
    const value = record(await ownerCall(context, 'team-collaboration', { action: 'project.work.list', projectId: scope.projectId, limit: 20, ...(after ? { after } : {}) }, signal))
    if (value.subject !== request.requestIdentity.subject || !Array.isArray(value.items) || value.items.some(raw => { const item = record(raw); return item.projectId !== scope.projectId || item.actorId !== request.requestIdentity.subject || typeof item.workId !== 'string' })) throw new Error('项目工作记录与当前身份不一致')
    return { rows: (value.items as ProjectWork[]).map(work => ({ key: `work:${work.workId}`, source: `project:${scope.projectId}/work:${work.workId}`, title: work.purpose, text: work.continuation, author: work.actorId, at: work.updatedAt })), next: typeof value.nextAfter === 'string' ? value.nextAfter : undefined }
  })
  return <ReadView state={query.state} retry={query.reload}>{value => <><RecordRows context={context} request={request} rows={value.rows} />{value.next && <Button onClick={() => setAfter(value.next!)}>下一批操作记录</Button>}</>}</ReadView>
}
function RecordRows({ context, request, rows }: { context: UiMountContext; request: AssistantRegionInput; rows: Row[] }) {
  const [detail, setDetail] = useState<ReadingDetail>()
  const visible = rows.filter(row => (!request.mine || row.author === request.requestIdentity.subject) && (!request.query || `${row.title} ${row.text} ${row.author} ${row.source}`.toLowerCase().includes(request.query.toLowerCase())))
  return <>{visible.length ? visible.map(row => <CompactReading key={row.key} identity={row.key} title={row.title || '操作记录'} meta={`${visiblePerson(request, row.author, '更新者')} · ${compactRecordTime(row.at)}`} onOpen={() => setDetail({ key: row.key, title: row.title || '操作记录', content: <><p>{visiblePerson(request, row.author, '更新者')} · <time dateTime={row.at}>{new Date(row.at).toLocaleString('zh-CN', { hour12: false })}</time></p><p>{row.text}</p><ReferenceInfo items={[{ label: '作者标识', value: row.author }, { label: '记录引用', value: row.source }]} /></> })} />) : <Empty description="暂无匹配的操作记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />}<ReadingDrawer onPresent={context.globalPanel?.suspend} detail={detail} onClose={() => setDetail(undefined)} /></>
}
export function mountAssistantProject(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <AssistantProject context={context} request={checkedInput(context)} />, { surface: 'inherit' }) }

function ProjectSessionAssistant({ context }: { context: UiMountContext }) {
  const input = record(context.regionInput)
  if (typeof input.projectId !== 'string' || typeof input.projectName !== 'string' || !['member', 'owner', 'public'].includes(String(input.access))) throw new Error('项目会话助手范围无效')
  const member = input.access !== 'public'
  collaborationAssistant.usePage(context, {
    capability: 'team-collaboration.task-work', key: JSON.stringify(['project', input.projectId, null, null]), title: input.projectName, kind: 'project', region: 'assistant.project', input,
    access: { view: true, modify: member, sessions: member, records: member, launch: member && !context.preview },
    reason: member ? undefined : '公开只读不开放原生会话或执行',
  })
  return null
}
export function mountProjectSessionAssistant(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <ProjectSessionAssistant context={context} />) }
