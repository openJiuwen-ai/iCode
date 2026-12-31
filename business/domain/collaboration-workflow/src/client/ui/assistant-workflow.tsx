// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { WorkflowConfigurationPanel } from './assistant-configuration.js'
import { useState } from 'react'
import { Alert, Button, Collapse, Empty, Modal, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/host/assistant'
import { workflowAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'
import type { WorkflowAuthoring, WorkflowAuthoringBasis } from '../../../contracts/authoring.js'
import type { WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ReadView, record, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import type { WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

interface Prepared { input: WorkflowLibraryInput; templateId: string; basis: WorkflowAuthoringBasis }
function ReferenceInfo({ requestId, authorId, sessionId }: { requestId: string; authorId?: string; sessionId?: string }) {
  return <Collapse ghost size="small" items={[{ key: 'references', label: '引用信息', children: <Space orientation="vertical"><Typography.Text>请求标识 <Typography.Text code copyable>{requestId}</Typography.Text></Typography.Text>{authorId && <Typography.Text>作者标识 <Typography.Text code copyable>{authorId}</Typography.Text></Typography.Text>}{sessionId && <Typography.Text>原生会话标识 <Typography.Text code copyable>{sessionId}</Typography.Text></Typography.Text>}</Space> }]} />
}
function AuthoringLaunch({ context, request }: { context: UiMountContext; request: AssistantRegionInput }) {
  const state = requireUiState(context)
  const close = () => context.emitIntent?.({ type: 'assistant.close' })
  const target={scene:'project-template' as const,projectId:String(request.object.input.projectId),teamId:String(request.object.input.teamId),templateId:String(request.object.input.templateId)}
  return <WorkflowConfigurationPanel context={context} target={target} title={request.object.title} request={{...request,object:{...request.object,input:{...request.object.input,target}}}} basis={async()=>{const value=await state.request<unknown,unknown,Prepared>(workflowAssistantPage,{type:'authoring.prepare',objectKey:request.object.key},context.signal);return value.basis}} onCopy={request.object.input.canCopy===true?async()=>{await state.request(workflowAssistantPage,{type:'authoring.copy',objectKey:request.object.key},context.signal);close()}:undefined} onApply={request.object.access.modify?async(_draft,_basis,value)=>{await state.request(workflowAssistantPage,{type:'authoring.apply',objectKey:request.object.key,value},context.signal);close()}:undefined}/>

}
function AuthoringRecords({ context, request }: { context: UiMountContext; request: AssistantRegionInput }) {
  const input = request.object.input
  const [selected, setSelected] = useState<string>()
  const query = useRead(context, `assistant-authoring-history:${request.object.key}`, async signal => {
    if (typeof input.projectId !== 'string' || typeof input.teamId !== 'string' || typeof input.templateId !== 'string') throw new Error('模板 authoring 引用不完整')
    const value = record(await ownerCall(context, 'collaboration-workflow', { action: 'authoring.list', projectId: input.projectId, teamId: input.teamId, templateId: input.templateId }, signal))
    if (!Array.isArray(value.requests)) throw new Error('模板处理记录无效')
    return value.requests.map(raw => { const row = record(raw); if (typeof row.requestId !== 'string' || typeof row.createdAt !== 'string' || typeof row.instruction !== 'string') throw new Error('模板处理记录字段无效'); return row })
  })
  return <ReadView state={query.state} retry={query.reload}>{rows => {
    const visible = rows.filter(row => !request.query || `${row.instruction} ${row.requestId}`.toLowerCase().includes(request.query.toLowerCase()))
    return <>{visible.length ? <Space orientation="vertical" style={{ width: '100%' }}>{visible.map(row => <Space key={String(row.requestId)} orientation="vertical" style={{ borderBottom: '1px solid var(--ui-color-divider)', paddingBottom: 12, width: '100%' }}><Typography.Text strong>{String(row.instruction)}</Typography.Text><Typography.Text type="secondary">{new Date(String(row.createdAt)).toLocaleString('zh-CN', { hour12: false })}</Typography.Text><Button onClick={() => setSelected(String(row.requestId))}>查看处理请求</Button></Space>)}</Space> : <Empty description="暂无匹配的模板处理记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />}{selected && <AuthoringDetail context={context} request={request} requestId={selected} close={() => setSelected(undefined)} />}</>
  }}</ReadView>
}
function AuthoringSessions({ context, request }: { context: UiMountContext; request: AssistantRegionInput }) {
  const input = request.object.input, [page, setPage] = useState(0)
  const query = useRead(context, `project-authoring-sessions:${request.object.key}:${page}`, async signal => {
    const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'authoring.list', projectId: input.projectId, teamId: input.teamId, templateId: input.templateId }, signal))
    if (!Array.isArray(result.requests)) throw new Error('模板处理记录无效')
    const requests = result.requests.map(record), start = page * 20
    const values = await Promise.allSettled(requests.slice(start, start + 20).map(async row => {
      const value = record(await ownerCall(context, 'collaboration-workflow', { action: 'authoring.work.get', projectId: input.projectId, teamId: input.teamId, requestId: row.requestId }, signal))
      const authoring = value.authoring as WorkflowAuthoring, receipt = value.receipt as WorkLaunchReceipt
      if (authoring.createdBy !== request.requestIdentity.subject || authoring.projectId !== input.projectId || authoring.basis.manifest.id !== input.templateId || receipt.contractVersion !== 1 || receipt.requestId !== row.requestId || !['not-started', 'unknown', 'confirmed', 'failed'].includes(receipt.launch)) throw new Error('模板会话回执与原处理请求不一致')
      return { authoring, receipt }
    }))
    return { sessions: values.flatMap(value => value.status === 'fulfilled' && value.value.receipt.native ? [value.value] : []), errors: values.flatMap((value, index) => value.status === 'rejected' ? [{ requestId: String(requests[start + index].requestId), message: failureMessage(value.reason) }] : []), hasMore: start + 20 < requests.length }
  })
  return <ReadView state={query.state} retry={query.reload}>{value => {
    const visible = value.sessions.filter(row => !request.query || `${row.authoring.instruction} ${row.receipt.native!.sessionId}`.toLowerCase().includes(request.query.toLowerCase()))
    return <Space orientation="vertical" style={{ width: '100%' }}>{visible.map(row => <Space orientation="vertical" key={row.receipt.requestId}><Typography.Text strong>{row.authoring.instruction}</Typography.Text><Typography.Text type="secondary">我 · {new Date(row.authoring.createdAt).toLocaleString('zh-CN', { hour12: false })}</Typography.Text><Tag>{row.receipt.launch === 'confirmed' ? '启动已确认' : row.receipt.launch === 'unknown' ? '启动结果待核对' : row.receipt.launch === 'failed' ? '启动失败' : '尚未启动'}</Tag><ReferenceInfo requestId={row.receipt.requestId} authorId={row.authoring.createdBy} sessionId={row.receipt.native!.sessionId} /></Space>)}{!visible.length && !value.errors.length && <Empty description="暂无原生会话回执" image={Empty.PRESENTED_IMAGE_SIMPLE} />}{value.errors.map(row => <Alert key={row.requestId} type="warning" title="本机工作回执不可读取" description={<>{row.message}<ReferenceInfo requestId={row.requestId} /></>} />)}<Space>{page > 0 && <Button onClick={() => setPage(page - 1)}>上一批</Button>}{value.hasMore && <Button onClick={() => setPage(page + 1)}>下一批</Button>}</Space></Space>
  }}</ReadView>
}
function AuthoringDetail({ context, request, requestId, close }: { context: UiMountContext; request: AssistantRegionInput; requestId: string; close(): void }) {
  const input = request.object.input
  const query = useRead(context, `authoring-detail:${requestId}`, async signal => {
    const value = await ownerCall(context, 'collaboration-workflow', { action: 'authoring.get', projectId: input.projectId, teamId: input.teamId, requestId }, signal) as WorkflowAuthoring
    if (value.createdBy !== request.requestIdentity.subject || value.projectId !== input.projectId || value.requestId !== requestId || value.basis.manifest.id !== input.templateId) throw new Error('模板请求与原引用不一致')
    return value
  })
  return <Modal open title="模板处理请求" footer={null} onCancel={close} destroyOnHidden><ReadView state={query.state} retry={query.reload}>{value => <Space orientation="vertical"><Typography.Text type="secondary">我 · <time dateTime={value.createdAt}>{new Date(value.createdAt).toLocaleString('zh-CN', { hour12: false })}</time></Typography.Text><Typography.Text>{value.instruction}</Typography.Text><Typography.Text>{value.draft ? `已返回生成稿 · v${value.draft.revision}` : '尚未返回生成稿'}</Typography.Text><ReferenceInfo requestId={value.requestId} authorId={value.createdBy} /></Space>}</ReadView></Modal>
}
export function mountAssistantWorkflow(container: HTMLElement, context: UiMountContext) {
  contextIdentity(context)
  const request = record(context.regionInput)
  if (request.schema !== 'teams-assistant-view-v1' || !['launch', 'sessions', 'records'].includes(String(request.view))) throw new Error('模板助手请求无效')
  const input = request as unknown as AssistantRegionInput
  return mountReact(container, context, <AssistantWorkflowView context={context} request={input} />, { surface: 'inherit' })
}

function AssistantWorkflowView({context,request}:{context:UiMountContext;request:AssistantRegionInput}) {
  const [legacy,setLegacy]=useState(false)
  if(request.view==='launch')return <AuthoringLaunch context={context} request={request}/>
  const target={scene:'project-template' as const,projectId:String(request.object.input.projectId),teamId:String(request.object.input.teamId),templateId:String(request.object.input.templateId)}
  return <Space orientation="vertical" style={{width:'100%'}}><WorkflowConfigurationPanel context={context} target={target} title={request.object.title} request={{...request,object:{...request.object,input:{...request.object.input,target}}}}/><Button onClick={()=>setLegacy(value=>!value)}>原项目生成记录</Button>{legacy&&(request.view==='sessions'?<AuthoringSessions context={context} request={request}/>:<AuthoringRecords context={context} request={request}/>)}</Space>
}
