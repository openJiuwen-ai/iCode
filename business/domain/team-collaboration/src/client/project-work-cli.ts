// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionReportOption } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedProjectWorkCommand, type ProjectWorkCommand } from '../../contracts/work.js'
import { checkedWorkInvocationContext, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
const projectWorkExamples: Record<string, object> = {
  context: { projectId: 'project-1', selection: { stage: 'content', inputs: [], sourceIds: [] } },
  get: { projectId: 'project-1', workId: '11111111-1111-4111-8111-111111111111' },
  list: { projectId: 'project-1', limit: 20 },
  update: { projectId: 'project-1', workId: '11111111-1111-4111-8111-111111111111', expectedRevision: 1, links: [], continuation: 'Next steps' },
}
const projectWorkDescriptions: Record<string, string> = {
  context: 'projectId and selection {stage, inputs, sourceIds, objects?}; stage is content, inputs, discussions, versions, delivery or release. Fixed inputs contain sourceId, inputId and SHA-256 digest. Selected objects contain kind, id and revision.',
  get: 'projectId and exact UUID workId.', list: 'projectId, limit (1–20), and optional after cursor.',
  update: 'projectId, UUID workId, positive expectedRevision, links [{kind: discussion|mission|task, id, revision}] and continuation (at most 8000 characters).',
}
const projectWorkOutputs: Record<string, string> = {
  context: 'contractVersion, subject, guidance and context {summary,sources,basis,guidance,skills,reads,returns}.',
  get: 'work plus contractVersion, subject, guidance and context {summary,sources,basis,guidance,skills,reads,returns}.',
  list: 'contractVersion, subject, items and optional nextAfter; each work contains its authorized saved selection, links and latest attempt.',
  update: 'contractVersion, operationId and result containing the updated ProjectWork record.',
}
function workDocumentation(kind: string, write: boolean) {
  return {
    summary: `Project work ${kind}`,
    inputSchema: { type: 'object', properties: { kind: { const: kind }, input: { type: 'string', description: `JSON object with ${projectWorkDescriptions[kind]} Do not include action or operationId.` }, ...(write ? { 'operation-id': { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }, session: { type: 'string', description: sessionReportOption.description } } : {}) }, required: ['kind', 'input', ...(write ? ['operation-id'] : [])], additionalProperties: false },
    outputSchema: { type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { description: projectWorkOutputs[kind] }, error: { type: 'object', description: 'Error code and message.' } }, required: ['status'] },
    examples: [{ description: `Example ${kind}`, values: { kind, input: JSON.stringify(projectWorkExamples[kind]), ...(write ? { 'operation-id': 'work-op-1' } : {}) } }],
    errors: { 'invalid-input': 'The action input is invalid.', 'permission-denied': 'The current account lacks access.', 'not-found': 'The work object was not found.', 'revision-conflict': 'The work revision or operation identity conflicts.', 'result-unknown': 'Retain the original operation identity and reconcile before changing it.' },
  }
}
export const projectWorkCliContributions:PluginCliContribution[]=['read','write'].map(effect=>({
  output: effect === 'read' ? { kind: 'record', actions: { list: { kind: 'table', path: 'items', columns: ['workId', 'revision', 'purpose', 'selection.stage', 'continuation'], metadata: ['nextAfter'] } } } : { kind: 'record' },
  documentation:{ ...workDocumentation(effect === 'read' ? 'context' : 'update', effect === 'write'), inputSchema: { ...workDocumentation(effect === 'read' ? 'context' : 'update', effect === 'write').inputSchema, properties: { ...workDocumentation(effect === 'read' ? 'context' : 'update', effect === 'write').inputSchema.properties, kind: { enum: effect === 'read' ? ['context','get','list'] : ['update'] }, input: { type: 'string', description: 'Action JSON; select --kind with --help --json for its fields and example.' } } }, actions: Object.fromEntries((effect === 'read' ? ['context','get','list'] : ['update']).map(kind => [kind, workDocumentation(kind, effect === 'write')])) },
  id:`project-work-${effect}`,action:`project-work.cli.${effect}`,effect:effect as 'read'|'write',inputContract:'ProjectWorkCommand@1',outputContract:'ProjectWorkResult@1',
  definition:{path:['collaboration','project-work',effect],description:effect==='read'?'Read authorized project work context, get or list':'Save project work associations and continuation (business contents stay with their Owners)',options:[{name:'kind',type:'string',required:true,description:effect==='read'?'context, get, list':'update'},
    {name:'context',type:'string',description:'Original native invocation; defaults project/work focus and preserves account/service identity.'},
    {name:'input',type:'string',required:true,description:'Strict JSON without action; projectId, workId for get/update; selection:{stage,inputs,sourceIds} for context; limit and after? for list; expectedRevision,links:[{kind:discussion|mission,id,revision}],continuation for update'},
    ...(effect==='write'?[sessionReportOption,{name:'operation-id',type:'string' as const,required:true,description:'Stable original operation identity'}]:[])]}
}))
export const isProjectWorkCli=(v:unknown):v is {action:string;values:Record<string,string>}=>!!v&&typeof v==='object'&&['project-work.cli.read','project-work.cli.write'].includes((v as any).action)
export async function executeProjectWorkCli(input:{action:string;values:Record<string,string>},forward:(c:ProjectWorkCommand,context?:WorkInvocationContext)=>Promise<unknown>):Promise<PluginCliResult>{
  let c:ProjectWorkCommand
  let context:WorkInvocationContext|undefined
  try{
    const write=input.action==='project-work.cli.write',v=input.values
    if(Object.keys(input).sort().join(',')!=='action,values'||!v||Object.keys(v).some(k=>!['kind','input','context',...(write?['operation-id']:[])].includes(k))||typeof v.input!=='string'||v.input.length>128000||!(write?['update']:['context','get','list']).includes(v.kind))throw new Error('Invalid project work CLI input')
    const body=JSON.parse(v.input)
    if(!body||typeof body!=='object'||Array.isArray(body)||'action'in body||'operationId'in body)throw new Error('Project work CLI cannot override action or operation identity')
    if(v.context!==undefined){context=checkedWorkInvocationContext(v.context);if(context.componentId!=='team-collaboration')throw new Error('Project work requires its collaboration invocation');const sameProject=body.projectId===undefined||body.projectId===context.scope.projectId;body.projectId??=context.scope.projectId;if(sameProject&&['get','update'].includes(v.kind)&&context.workId!==undefined)body.workId??=context.workId}
    c=checkedProjectWorkCommand({...body,action:`project.work.${v.kind}`,...(write?{operationId:v['operation-id']}:{})})
  }catch(error){return {status:'rejected',error:{code:'invalid-input',message:error instanceof Error?error.message:String(error)}}}
  try{return {status:'ok',value:await forward(c,context)}}catch(error){const status=(error as {status?:number}).status;return {status:status&&[400,401,403,404,409,413,422].includes(status)?'rejected':'unknown',error:{code:status===403||status===401?'permission-denied':status===404?'not-found':status===409?'revision-conflict':status===400||status===413||status===422?'invalid-input':'result-unknown',message:error instanceof Error?error.message:String(error)}}}
}
