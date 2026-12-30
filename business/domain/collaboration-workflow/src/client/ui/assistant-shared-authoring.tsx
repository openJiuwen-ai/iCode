// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { WorkflowConfigurationPanel, type ConfigurationDraftReturn } from './assistant-configuration.js'
import type { SyncedDraftRef } from './shared-workflow-drafts.js'
import { useState } from 'react'
import { Button, Collapse, Empty, Select, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import { workflowAssistantPage } from '@icode-teams/plugin-sdk/foundation/assistant'
import type { SharedAuthoringBasis } from '../../../contracts/authoring.js'
import type { WorkflowAuthoring, WorkflowAuthoringWorkResult } from '../../../contracts/authoring.js'
import { contextIdentity, ownerCall, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact, s } from '@icode-teams/plugin-sdk/ui/workspace'

export interface SharedAuthoringCapture { basis:SharedAuthoringBasis; projects:Array<{id:string;teamId:string;name:string}>; initialProjectId?:string }
interface LegacySharedAuthoringReturn { projectId:string;teamId:string;requestId:string;draftRevision:number;operationId:string }

export type SharedAuthoringReturn = LegacySharedAuthoringReturn | ConfigurationDraftReturn

export function mountAssistantSharedAuthoring(container:HTMLElement,context:UiMountContext) {
  const input=record(context.regionInput) as unknown as AssistantRegionInput
  if(input.schema!=='teams-assistant-view-v1'||input.object.region!=='assistant.shared-authoring'||input.object.kind!=='template'||!['launch','sessions','records'].includes(input.view))throw new Error('共享模板助手对象无效')
  const templateId=record(input.object.input).templateId
  if(typeof templateId!=='string')throw new Error('共享模板助手缺少业务对象')
  if(input.view!=='launch')return mountReact(container,context,<SharedConfigurationArchive context={context} templateId={templateId} input={input}/>)
  if(!context.state)throw new Error('共享模板助手缺少公开状态能力')
  const state=context.state,objectKey=input.object.key,target={scene:'shared-template' as const,templateId}
  return mountReact(container,context,<WorkflowConfigurationPanel context={context} target={target} title={input.object.title} request={{...input,object:{...input.object,input:{...input.object.input,target}}}} basis={async()=>{const captured=await state.request<unknown,unknown,SharedAuthoringCapture>(workflowAssistantPage,{type:'authoring.prepare',objectKey},context.signal);return captured.basis}} onCopy={input.object.input.canCopy===true?async()=>{await state.request(workflowAssistantPage,{type:'authoring.copy',objectKey},context.signal);context.emitIntent?.({type:'assistant.close'})}:undefined} onApply={input.object.access.modify?async(_draft,_basis,value)=>{await state.request(workflowAssistantPage,{type:'authoring.apply',objectKey,value},context.signal);context.emitIntent?.({type:'assistant.close'})}:undefined}/> )
}

type RunningProject={id:string;teamId:string;name:string}
interface AuthoringHistoryEntry {requestId:string;createdAt:string;instruction:string;draftRevision:number}
const environmentKey=(context:UiMountContext,templateId:string)=>{const identity=contextIdentity(context);return `shared-authoring-environment:${JSON.stringify([identity.serviceBindingId,identity.subject,templateId])}`}

export function LegacySharedAuthoringReadOnly({context,templateId,input}:{context:UiMountContext;templateId:string;input:AssistantRegionInput}) {
  const identity=contextIdentity(context),key=environmentKey(context,templateId),refresh=(input as AssistantRegionInput&{refresh?:number}).refresh??0
  const [projectId,setProjectId]=useState(()=>sessionStorage.getItem(key)??undefined)
  const directory=useRead(context,`shared-authoring-projects:${templateId}:${refresh}`,async signal=>{
    const result=versioned(await ownerCall(context,'project-management',{action:'project.list'},signal))
    if(!Array.isArray(result.projects))throw new Error('运行项目目录无效')
    return result.projects.map(raw=>{const item=record(raw),project=record(item.project),permissions=record(item.permissions);if(item.contractVersion!==1||item.subject!==identity.subject||typeof project.projectId!=='string'||typeof project.teamId!=='string'||typeof project.name!=='string'||permissions.read!==true)throw new Error('运行项目目录身份或字段无效');return {id:project.projectId,teamId:project.teamId,name:project.name}})
  })
  return <section aria-label={input.view==='sessions'?'模板生成会话':'模板生成记录'} style={s.stack}>
    <Typography.Text type="secondary">仅显示本人在所选运行项目中的最近 50 次生成请求。</Typography.Text>
    <ReadView state={directory.state} retry={directory.reload}>{projects=>{const project=projects.find(item=>item.id===projectId);return <>
      <label>运行项目<Select aria-label="模板运行项目" style={{width:'100%'}} value={project?.id} placeholder="选择生成请求使用的运行项目" options={projects.map(item=>({value:item.id,label:item.name}))} onChange={value=>{sessionStorage.setItem(key,value);setProjectId(value)}}/></label>
      {project?<SharedAuthoringHistory key={project.id} context={context} project={project} templateId={templateId} input={input} refresh={refresh}/>:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={projectId?'原运行项目当前不可见，请重新选择':'选择运行项目后读取生成记录'}/>}
    </>}}</ReadView>
  </section>
}

function SharedAuthoringHistory({context,project,templateId,input,refresh}:{context:UiMountContext;project:RunningProject;templateId:string;input:AssistantRegionInput;refresh:number}) {
  const identity=contextIdentity(context),key=`shared-authoring-view-request:${JSON.stringify([identity.serviceBindingId,identity.subject,project.id,templateId])}`
  const [requestId,setRequestId]=useState(()=>sessionStorage.getItem(key)??undefined),[revision,setRevision]=useState(0)
  const history=useRead(context,`shared-authoring-history:${project.id}:${templateId}:${refresh}`,async signal=>{
    const access=versioned(await ownerCall(context,'project-management',{action:'project.access.resolve',projectId:project.id},signal))
    if(access.subject!==identity.subject||access.projectId!==project.id||access.teamId!==project.teamId||access.access!=='member'||record(access.permissions).read!==true)throw new Error('读取生成请求需要运行项目的当前成员权限')
    const result=versioned(await ownerCall(context,'collaboration-workflow',{action:'shared.authoring.list',projectId:project.id,teamId:project.teamId,templateId},signal))
    if(!Array.isArray(result.requests)||result.requests.length>50)throw new Error('生成请求目录无效')
    const requests=result.requests.map(raw=>{const item=record(raw);if(typeof item.requestId!=='string'||typeof item.createdAt!=='string'||!Number.isFinite(Date.parse(item.createdAt))||typeof item.instruction!=='string'||!Number.isSafeInteger(item.draftRevision)||Number(item.draftRevision)<0)throw new Error('生成请求目录字段无效');return item as unknown as AuthoringHistoryEntry})
    if(new Set(requests.map(item=>item.requestId)).size!==requests.length)throw new Error('生成请求目录存在重复编号')
    return requests
  })
  const query=input.query.trim().toLowerCase()
  return <ReadView state={history.state} retry={history.reload}>{requests=>{const visible=requests.filter(item=>`${item.requestId} ${item.instruction} ${item.createdAt}`.toLowerCase().includes(query)),selected=visible.find(item=>item.requestId===requestId);return <>
    <Button onClick={()=>{history.reload();setRevision(value=>value+1)}}>刷新记录</Button>
    {!visible.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query?'没有匹配的生成请求':'暂无生成请求'}/>}
    {visible.map(item=><Button key={item.requestId} block type={item.requestId===requestId?'primary':'default'} style={{height:'auto',whiteSpace:'normal',textAlign:'left'}} onClick={()=>{sessionStorage.setItem(key,item.requestId);setRequestId(item.requestId)}}><span>{item.instruction.slice(0,120)}{item.instruction.length>120?'…':''}<br/><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time> · 草稿 {item.draftRevision}</span></Button>)}
    {selected&&<SharedAuthoringRecord key={`${project.id}:${selected.requestId}`} context={context} project={project} templateId={templateId} requestId={selected.requestId} refresh={`${refresh}:${revision}`} view={input.view}/>}
  </>}}</ReadView>
}

function SharedAuthoringRecord({context,project,templateId,requestId,refresh,view}:{context:UiMountContext;project:RunningProject;templateId:string;requestId:string;refresh:string;view:AssistantRegionInput['view']}) {
  const identity=contextIdentity(context),scope={projectId:project.id,teamId:project.teamId,requestId}
  const checked=(raw:unknown):WorkflowAuthoring=>{const value=record(raw) as unknown as WorkflowAuthoring;if(value.contractVersion!==1||value.createdBy!==identity.subject||value.projectId!==project.id||value.teamId!==project.teamId||value.requestId!==requestId||!value.basis||!('kind' in value.basis)||value.basis.kind!=='shared'||value.basis.manifest?.id!==templateId)throw new Error('生成记录与当前身份、项目或模板不一致');return value}
  const authoring=useRead(context,`shared-authoring-record:${project.id}:${requestId}:${refresh}`,async signal=>checked(record(await ownerCall(context,'collaboration-workflow',{action:'shared.authoring.read',...scope},signal)).authoring))
  const work=useRead(context,`shared-authoring-receipt:${project.id}:${requestId}:${refresh}`,async signal=>{
    const result=record(await ownerCall(context,'collaboration-workflow',{action:'shared.authoring.work.get',...scope},signal)) as unknown as WorkflowAuthoringWorkResult
    checked(result.authoring)
    if(result.receipt?.requestId!==requestId||!['not-started','unknown','confirmed','failed'].includes(result.receipt.launch)||result.receipt.native&&(typeof result.receipt.native.sessionId!=='string'||!result.receipt.native.sessionId))throw new Error('生成请求的启动回执无效')
    return result.receipt
  })
  return <section aria-label={view==='sessions'?'生成请求会话详情':'生成请求记录详情'} style={s.stack}>
    <ReadView state={authoring.state} retry={authoring.reload}>{value=><><Typography.Text type="secondary">我 · <time dateTime={value.createdAt}>{new Date(value.createdAt).toLocaleString('zh-CN',{hour12:false})}</time></Typography.Text><Typography.Paragraph>{value.instruction}</Typography.Paragraph><Typography.Text>{value.basis.template?`原模板版本 ${value.basis.template.version}`:'新建共享模板'}</Typography.Text>{value.draft?<><Tag>返回草稿 v{value.draft.revision} · {value.draft.manifest.title}</Tag><details><summary>查看返回源码</summary><pre style={{maxHeight:240,overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{value.draft.source}</pre></details></>:<Typography.Text type="secondary">尚无返回草稿</Typography.Text>}</>}</ReadView>
    <ReadView state={work.state} retry={work.reload}>{receipt=><><Space wrap><Tag>{receipt.launch==='confirmed'?(receipt.native?'已观察到原生会话':'启动已确认，会话引用待核对'):{'not-started':'未启动',unknown:'启动结果待核对',failed:'启动失败'}[receipt.launch]}</Tag></Space>{!receipt.native&&<Typography.Text type="secondary">尚无已确认的原生会话。</Typography.Text>}{receipt.handoff&&<div style={s.stack}><Typography.Paragraph style={{marginBottom:0}}>{receipt.handoff.message}</Typography.Paragraph>{receipt.handoff.instructions&&<Typography.Text code copyable={{text:receipt.handoff.instructions}} style={{fontFamily:'var(--ui-font-family-mono)',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{receipt.handoff.instructions}</Typography.Text>}</div>}</>}</ReadView>
    <Collapse ghost size="small" items={[{key:'references',label:'引用信息',children:<Space orientation="vertical"><Typography.Text>请求标识 <Typography.Text code copyable>{requestId}</Typography.Text></Typography.Text>{authoring.state.status==='ready'&&<Typography.Text>作者标识 <Typography.Text code copyable>{authoring.state.value.createdBy}</Typography.Text></Typography.Text>}{work.state.status==='ready'&&work.state.value.native&&<Typography.Text>原生会话标识 <Typography.Text code copyable>{work.state.value.native.sessionId}</Typography.Text></Typography.Text>}</Space>}]} />
  </section>
}

export function SharedAuthoringDialog({context,templateId,title='任务模板',syncedDraft,capture,onApply,onClose}:{context:UiMountContext;templateId:string;title?:string;syncedDraft?:SyncedDraftRef;capture(signal:AbortSignal):Promise<SharedAuthoringCapture>;onApply(value:SharedAuthoringReturn,signal:AbortSignal):Promise<void>;onClose():void}) {
  const localContext={...context,emitIntent(value:unknown){if(record(value).type==='assistant.close')onClose();else context.emitIntent?.(value)}}
  return <WorkflowConfigurationPanel context={localContext} target={{scene:'shared-template',templateId}} title={title} syncedDraft={syncedDraft} basis={async()=>{const captured=await capture(context.signal);return captured.basis}} onApply={async(_draft,_basis,value)=>{await onApply(value,context.signal);context.signal.throwIfAborted();onClose()}}/>
}

function SharedConfigurationArchive({context,templateId,input}:{context:UiMountContext;templateId:string;input:AssistantRegionInput}) {
  const [legacy,setLegacy]=useState(false),target={scene:'shared-template' as const,templateId}
  return <Space orientation="vertical" style={{width:'100%'}}><WorkflowConfigurationPanel context={context} target={target} title={input.object.title} request={{...input,object:{...input.object,input:{...input.object.input,target}}}}/><Button onClick={()=>setLegacy(value=>!value)}>原项目生成记录</Button>{legacy&&<LegacySharedAuthoringReadOnly context={context} templateId={templateId} input={input}/>}</Space>
}
