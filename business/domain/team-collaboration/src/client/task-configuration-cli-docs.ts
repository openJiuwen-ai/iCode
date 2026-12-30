// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliActionDocumentation, PluginCliDocumentation } from '@icode-teams/plugin-sdk/host'
const id={type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'}
const revision={type:'integer',minimum:0},digest={type:'string',pattern:'^[a-f0-9]{64}$'}
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false})
const scope=object({teamId:id,projectId:id})
const template=object({id,version:{type:'string',pattern:'^[1-9]\\d*$'},manifestSha256:digest})
const entry=object({typeId:id,typeRevision:{type:'integer',minimum:1},template,name:{type:'string'},description:{type:'string'},ownerId:id,templateTitle:{type:'string'}},['typeId','typeRevision','template','name','description','ownerId'])
const flow=object({nodes:{type:'array',items:object({id,title:{type:'string',minLength:1}})},edges:{type:'array',items:object({from:id,to:id,kind:{enum:['dependency','information','conditional','rework']},label:{type:'string'}},['from','to','kind'])}})
const summary=object({projectId:id,id,title:{type:'string',minLength:1},category:{type:'string'},isDefault:{type:'boolean'},latestRevision:{type:'integer',minimum:1},manifestSha256:digest,flow,deletedAt:{type:['string','null']},updatedBy:id,updatedAt:{type:'string'}},['projectId','id','title','isDefault','latestRevision','manifestSha256','deletedAt','updatedBy','updatedAt'])
const errorSchema=object({code:{enum:['invalid-input','permission-denied','not-found','revision-conflict','unsupported','result-unknown']},message:{type:'string'}})
const wrapped=(value:Record<string,unknown>)=>({oneOf:[object({status:{const:'ok'},value}),object({status:{enum:['rejected','unknown']},error:errorSchema})]})
const errors={'invalid-input':'输入无效或旧配置入口已退出','permission-denied':'无权限','revision-conflict':'目录或旧配置已变化','not-found':'项目或模板不存在','unsupported':'必要依赖不可用','result-unknown':'保留原操作和完整请求核对结果'}
const action=(kind:string,summary:string,payload:Record<string,unknown>,input:unknown,output:Record<string,unknown>,write=false):PluginCliActionDocumentation=>({summary,inputSchema:object({context:{type:'string'},kind:{const:kind},input:{type:'string',contentMediaType:'application/json',contentSchema:payload},...(write?{'operation-id':id}:{})},write?['kind','input','operation-id']:['kind','input']),outputSchema:wrapped(output),errors,examples:[{description:summary,values:{kind,input:JSON.stringify(input),...(write?{'operation-id':'adopt-project-templates'}:{})}}]})
const effective=object({contractVersion:{const:1},projectId:id,teamId:id,permissions:object({manage:{type:'boolean'}}),model:{const:'project-templates'},templates:{type:'array',maxItems:1000,items:summary},defaultTemplateId:{type:['string','null']},catalogDigest:digest,legacyRevision:revision,migrationRequired:{type:'boolean'},source:{const:'project-template'},projectRevision:{const:0},entries:{type:'array',items:entry}},['contractVersion','projectId','teamId','permissions','model','templates','defaultTemplateId','source','projectRevision','entries'])
const historicalTemplate=object({id,version:{type:'string',pattern:'^\\d+\\.\\d+\\.\\d+$'},manifestSha256:digest})
const historicalEntry=object({typeId:id,typeRevision:{type:'integer',minimum:1},template:historicalTemplate})
const application=object({scopeKind:{const:'project'},scopeId:id,revision:{type:'integer',minimum:1},entries:{type:'array',items:historicalEntry}})
const read={
  'task.configuration.effective':action('task.configuration.effective','读取同一项目模板目录与默认项；entries 只是模板分类的只读投影。',object({projectId:id},[]),{projectId:'project-example'},effective),
  'task.configuration.application.get':action('task.configuration.application.get','只读查看已退出的历史项目应用，不能再保存。',object({scope}),{scope:{teamId:'team-example',projectId:'project-example'}},object({contractVersion:{const:1},application:{anyOf:[application,{type:'null'}]},retired:{const:true}})),
}
const write={
  'task.configuration.project.adopt':action('task.configuration.project.adopt','核对项目模板目录后明确采用；只记录切换回执，保留旧应用和所有任务快照。',object({scope,input:object({expectedRevision:revision,catalogDigest:digest})}),{scope:{teamId:'team-example',projectId:'project-example'},input:{expectedRevision:1,catalogDigest:'a'.repeat(64)}},object({contractVersion:{const:1},projectId:id,legacyRevision:revision,catalogDigest:digest,adopted:{const:true}}),true),
}
export function configurationDocumentation(effect:'read'|'write'):PluginCliDocumentation {
  const actions=effect==='read'?read:write
  return {summary:'项目模板是任务配置唯一权威。模板增改删和默认项使用 business workflow。',inputSchema:object({context:{type:'string'},kind:{enum:Object.keys(actions)},input:{type:'string',contentMediaType:'application/json'},...(effect==='write'?{'operation-id':id}:{})},effect==='write'?['kind','input','operation-id']:['kind','input']),outputSchema:wrapped({type:'object'}),examples:Object.values(actions).flatMap(item=>item.examples),errors,actions}
}
