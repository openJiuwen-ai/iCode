// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionReportOption } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedMissionCommand, type MissionCommand } from '../../contracts/mission.js'

const reads = ['works','origins','origin.get','list','overview','work','resources','required','relations','changes','releases','search','resource.get','type.get','operation.get','discussion.tasks'] as const
const writes = new Set(['create','discussion.adopt','plan.set','progress.add','resource.save','lifecycle.set','type.set','type.publish'])
const resourceSaveExample = { projectId: 'project-id', missionId: '00000000-0000-4000-8000-000000000001', resourceId: '00000000-0000-4000-8000-000000000002', expectedRevision: 0,
  type: { provider: 'team-collaboration', kind: 'resource-type', id: 'design', version: '1.0.0', digest: '0'.repeat(64) }, title: 'Process notes', summary: 'Actual observations',
  sections: [{ id: 'overview', title: 'Overview', content: 'Actual evidence and remaining issues' }], basedOn: [] }
const referenceHelp = 'Published reference = {provider,kind,id,version,digest}; resource version = {resourceId,version,digest}. Copy exact returned references, not the example identities.'
const inputHelp: Record<string, string> = {
  read: 'Strict JSON without action. --kind discussion.tasks: {projectId,discussionId,limit:1..20,after?}, follow nextAfter until complete. --kind operation.get: {projectId,operationId}. --kind type.get: {projectId,reference:{provider,kind,id,version,digest}}. --kind search: {projectId,missionId,query,resources:[{resourceId,version,digest}],limit,cursor?}.',
  'resource.get': 'JSON {projectId,missionId,resource:{resourceId,version,digest},sectionIds?:string[]}. The resource reference is nested; no top-level resourceId/version/digest.',
  'origin.get': 'JSON {projectId,missionId,origin:{provider,kind,id,revision:number,digest}}. Copy an entire item returned by mission origins, not a context input reference. Discussion origin revisions are numbers.',
  'type.get': 'JSON {projectId,reference:{provider,kind,id,version,digest}}. No missionId or typeId.',
  'search': 'JSON {projectId,missionId,query,resources:[{resourceId,version,digest}],limit,cursor?}. Explicit resources scope is required; this does not search every Mission object.',
  'required': 'JSON {projectId,missionId,nodeId,limit,adoptionId?,cursor?}. Copy nextCursor until complete; limit is 1..100.',
  'changes': 'JSON {projectId,missionId,limit,nodeId?,cursor?}. Pass overview.changeCursor as cursor unchanged; never add an after field or construct/decode cursors.',
  'write': 'Strict JSON without action. For --kind resource.save use flat projectId,missionId,resourceId,expectedRevision,title,type,summary,sections,basedOn and optional nodeId; do not wrap in resource. sections=[{id,title,content}], basedOn=[{resourceId,version,digest}] (empty only when no resource versions were used). expectedRevision=0 creates, otherwise use the resource head revision. --operation-id is separate. ' + referenceHelp + ' For --kind discussion.adopt: {projectId,discussionId,expectedRevision,missionId,expectedMissionRevision,adoptionId,conclusion:{candidateId,version},title,adoptedScope,decision,ownerId,participantIds}; expectedMissionRevision=0 creates, positive associates existing. --kind plan.set: {projectId,missionId,expectedRevision,ownerId,participantIds,dueAt:ISO|null,reason}. --kind progress.add: {projectId,missionId,expectedRevision,summary,questions,nextSteps}. Example resource.save JSON: ' + JSON.stringify(resourceSaveExample),
}
const inputOption = (name: string) => ({name:'input',type:'string' as const,required:true,description:inputHelp[name] ?? 'Strict JSON without action; use exact Mission references. Read mission work view without nodeId for invocation standards and examples.'})
type DocSchema = Record<string, unknown>
const missionId = '00000000-0000-4000-8000-000000000001'
const sampleReference = { provider: 'team-collaboration', kind: 'mission-type', id: 'design', version: '1.0.0', digest: '0'.repeat(64) }
const missionFields: Record<string, { schema: DocSchema; example: unknown }> = {
  projectId: { schema: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$' }, example: 'project-id' },
  missionId: { schema: { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' }, example: missionId },
  limit: { schema: { type: 'integer', minimum: 1, maximum: 100 }, example: 20 },
  cursor: { schema: { type: 'string', minLength: 1, maxLength: 2048 }, example: 'opaque-cursor' },
  nodeId: { schema: { type: 'string', maxLength: 128 }, example: 'node-1' },
  discussionId: { schema: { type: 'string', maxLength: 128 }, example: 'discussion-1' },
  after: { schema: { type: 'string', maxLength: 128 }, example: 'adoption-1' },
  versionId: { schema: { type: 'string', maxLength: 128 }, example: 'version-1' }, withoutVersion: { schema: { type: 'boolean' }, example: true },
  operationId: { schema: { type: 'string', maxLength: 128 }, example: 'mission-op-1' },
  origin: { schema: { type: 'object', description: 'Exact returned origin: provider, kind, id, numeric revision and digest.', required: ['provider', 'kind', 'id', 'revision', 'digest'], additionalProperties: false, properties: { provider: { type: 'string' }, kind: { type: 'string' }, id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, digest: { type: 'string', pattern: '^[a-f0-9]{64}$' } } }, example: { provider: 'team-collaboration', kind: 'input', id: 'origin-1', revision: 1, digest: '0'.repeat(64) } },
  reference: { schema: { type: 'object', description: 'Exact published reference: provider, kind, id, version, digest.' }, example: sampleReference },
  resource: { schema: { type: 'object', description: 'Exact immutable resource version: resourceId, version, digest.' }, example: { resourceId: '00000000-0000-4000-8000-000000000002', version: 1, digest: '0'.repeat(64) } },
  resources: { schema: { type: 'array', maxItems: 16, description: 'Explicit immutable resource versions, each {resourceId,version,digest}.' }, example: [] },
  sectionIds: { schema: { type: 'array', maxItems: 64, uniqueItems: true, items: { type: 'string' } }, example: ['overview'] },
  query: { schema: { type: 'string', minLength: 1, maxLength: 256 }, example: 'review' },
  adoptionId: { schema: { type: 'string', description: 'Lowercase UUID.' }, example: '00000000-0000-4000-8000-000000000003' },
  expectedRevision: { schema: { type: 'integer', minimum: 1 }, example: 1 }, expectedMissionRevision: { schema: { type: 'integer', minimum: 0 }, example: 0 },
  ownerId: { schema: { type: 'string', maxLength: 128 }, example: 'member-1' }, participantIds: { schema: { type: 'array', maxItems: 128, uniqueItems: true, items: { type: 'string' } }, example: [] },
  title: { schema: { type: 'string', minLength: 1, maxLength: 240 }, example: 'Mission title' }, goal: { schema: { type: 'string', maxLength: 4000 }, example: 'Complete the agreed goal' }, sources: { schema: { type: 'array', maxItems: 128, description: 'Exact InputReference objects.' }, example: [] },
  conclusion: { schema: { type: 'object', required: ['candidateId', 'version'], additionalProperties: false, properties: { candidateId: { type: 'string' }, version: { type: 'integer', minimum: 1 } } }, example: { candidateId: 'candidate-1', version: 1 } },
  adoptedScope: { schema: { type: 'string', maxLength: 8000 }, example: 'Agreed scope' }, decision: { schema: { type: 'string', maxLength: 4000 }, example: 'Adopt the conclusion' },
  dueAt: { schema: { type: ['string', 'null'], description: 'Parseable date-time or null.' }, example: null }, reason: { schema: { type: 'string', maxLength: 4000 }, example: 'Reviewed' },
  summary: { schema: { type: 'string', maxLength: 8000 }, example: 'Progress recorded' }, questions: { schema: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 2000 } }, example: [] }, nextSteps: { schema: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 2000 } }, example: [] },
  resourceId: { schema: { type: 'string', description: 'Lowercase UUID.' }, example: '00000000-0000-4000-8000-000000000002' }, type: { schema: { type: 'object', description: 'Exact published reference: provider, kind, id, version, digest.' }, example: sampleReference },
  sections: { schema: { type: 'array', maxItems: 64, description: 'Unique section ids; each item {id,title,content}.' }, example: [{ id: 'overview', title: 'Overview', content: 'Evidence' }] }, basedOn: { schema: { type: 'array', maxItems: 128, description: 'Exact resource versions {resourceId,version,digest}.' }, example: [] },
  lifecycle: { schema: { enum: ['open', 'closed'] }, example: 'closed' }, definition: { schema: { type: 'object', description: 'kind (mission or resource), id, version, title, sections, requiredSections, instructions; completion {delivery,release,observation} is optional only for mission.' }, example: { kind: 'mission', id: 'definition-1', version: '1.0.0', title: 'Mission definition', sections: [], requiredSections: [], instructions: [] } },
}
const missionShapes: Record<string, [string, string, string]> = {
  works: ['projectId missionId limit', 'cursor', 'items, complete, nextCursor'], origins: ['projectId missionId limit', 'cursor', 'items, complete, nextCursor, approval'],
  'origin.get': ['projectId missionId origin', '', 'origin, snapshot, approval, deliveryAdoption'], list: ['projectId limit', 'cursor versionId withoutVersion', 'items, complete, nextCursor'],
  overview: ['projectId missionId', 'nodeId', 'contractVersion, subject, mission, delivery, guidance, views, changesAfter, changeCursor, resourceBodies, optional nodeId, formalAgreement'],
  work: ['projectId missionId', 'nodeId', 'Without nodeId: the overview fields with full guidance. With nodeId: missionId, node, definition, agreement, required, adoption, allowedActions, resourceBodies, resultBodies.'],
  resources: ['projectId missionId limit', 'cursor nodeId', 'items, complete, nextCursor, metadata, content'], required: ['projectId missionId nodeId limit', 'cursor adoptionId', 'items, complete, nextCursor, basisDigest, total, agreementRevision, workflowRevision, specification, optional adoptionId, adoption'],
  relations: ['projectId missionId limit', 'cursor nodeId', 'items, complete, nextCursor, changeCursor, relationAuthority, scope'], changes: ['projectId missionId limit', 'cursor nodeId', 'items, complete, nextCursor, changeCursor, relationAuthority, scope'],
  releases: ['projectId missionId limit', 'cursor nodeId', 'items, complete, nextCursor'], search: ['projectId missionId query resources limit', 'cursor', 'items, complete, nextCursor, coverage'],
  'resource.get': ['projectId missionId resource', 'sectionIds', 'resource, summary, type, sections, complete, notReturned, reading, adoption'], 'type.get': ['projectId reference', '', 'definition'],
  'operation.get': ['projectId operationId', '', 'Original write receipt: contractVersion, operationId, state and action-dependent result.'], 'discussion.tasks': ['projectId discussionId limit', 'after', 'items, optional nextAfter, complete'],
  create: ['projectId missionId title goal ownerId participantIds sources', 'type', 'Mission'], 'discussion.adopt': ['projectId discussionId expectedRevision missionId expectedMissionRevision adoptionId conclusion title adoptedScope decision ownerId participantIds', '', '{missionId, mission, discussion, approval, deliveryAgreement}'],
  'plan.set': ['projectId missionId expectedRevision ownerId participantIds dueAt reason', '', 'Mission'], 'progress.add': ['projectId missionId expectedRevision summary questions nextSteps', '', 'Mission'],
  'resource.save': ['projectId missionId resourceId expectedRevision title type summary sections basedOn', 'nodeId', '{missionId, resource}'], 'lifecycle.set': ['projectId missionId expectedRevision lifecycle reason', '', 'Mission'],
  'type.set': ['projectId missionId expectedRevision type reason', '', 'Mission'], 'type.publish': ['projectId definition', '', '{reference}'],
}
function missionDocumentation(kind: string, write: boolean, generic: boolean) {
  const [requiredText, optionalText, output] = missionShapes[kind]
  const required = requiredText.split(' ').filter(Boolean), optional = optionalText.split(' ').filter(Boolean)
  const properties = Object.fromEntries([...required, ...optional].map(key => [key, missionFields[key].schema]))
  if (kind === 'discussion.tasks') properties.limit = { type: 'integer', minimum: 1, maximum: 20 }
  if (kind === 'resource.save') { properties.expectedRevision = { type: 'integer', minimum: 0 }; properties.summary = { type: 'string', maxLength: 2000 } }
  const body = Object.fromEntries(required.map(key => [key, missionFields[key].example]))
  if (kind === 'resource.save') body.type = resourceSaveExample.type
  const values = { ...(generic ? { kind } : {}), input: JSON.stringify(body), ...(write ? { 'operation-id': 'mission-op-1' } : {}) }
  return { summary: 'Mission ' + kind, inputSchema: { type: 'object', properties, required, additionalProperties: false, description: 'Strict --input JSON, omitting action and write operationId. Text and IDs must be nonblank and contain no NUL; --operation-id is supplied separately for writes.' },
    outputSchema: { type: 'object', required: ['status'], properties: { status: { enum: ['ok','rejected','unknown'] }, value: { description: write ? 'Write receipt: contractVersion, operationId, state and result containing ' + output : output }, error: { type: 'object', description: 'code and message' } } }, examples: [{ description: 'Mission ' + kind, values }],
    errors: { 'invalid-input': 'Invalid JSON, fields, references or bounds.', 'permission-denied': 'The current actor lacks access.', 'not-found': 'The specified Mission, resource or operation does not exist.', 'revision-conflict': 'The original operation or expected revision conflicts.', unsupported: 'A required provider is unavailable.', 'result-unknown': 'Query the original operationId before retrying the identical payload.' } }
}
export const missionCliContributions: PluginCliContribution[] = [
  ...reads.filter(name=>!['type.get','search','operation.get','discussion.tasks'].includes(name)).map(name=>({
    documentation: missionDocumentation(name, false, false),
    id:'mission-'+name.replaceAll('.','-'),
    definition:{path:['collaboration','mission',...(name==='work'?['work','view']:name.split('.'))],description:'Mission '+name,options:[inputOption(name)]},
    action:'mission.'+name,effect:'read' as const,
    inputContract:'team-collaboration.mission.'+name+'.input.v1',outputContract:'team-collaboration.mission.'+name+'.output.v1',
  })),
  {documentation: { ...missionDocumentation('type.get', false, true), actions: Object.fromEntries(['type.get','search','operation.get','discussion.tasks'].map(kind => [kind, missionDocumentation(kind, false, true)])) }, id:'mission-read',definition:{path:['collaboration','mission','read'],description:'Read a declared Mission projection',options:[{name:'kind',type:'string',required:true,description:'type.get, search, operation.get, discussion.tasks'},inputOption('read')]},action:'mission.cli.read',effect:'read',inputContract:'team-collaboration.mission.read.input.v1',outputContract:'team-collaboration.mission.read.output.v1'},
  {documentation: { ...missionDocumentation('create', true, true), actions: Object.fromEntries([...writes].map(kind => [kind, missionDocumentation(kind, true, true)])) }, id:'mission-write',definition:{path:['collaboration','mission','write'],description:'Write one declared Mission object',options:[
    {name:'kind',type:'string',required:true,description:[...writes].join(', ')},inputOption('write'),
    {name:'operation-id',type:'string',required:true,description:'Original write operation identity'}, sessionReportOption,
  ]},action:'mission.cli.write',effect:'write',inputContract:'team-collaboration.mission.write.input.v1',outputContract:'team-collaboration.mission.write.output.v1'},
]
interface MissionCliInput {action:string;values:{input:string;'operation-id'?:string;kind?:string}}
export function isMissionCli(input:unknown):input is MissionCliInput {
  return !!input&&typeof input==='object'&&Object.keys(input).sort().join(',')==='action,values'&&missionCliContributions.some(c=>c.action===(input as any).action)
}
export async function executeMissionCli(input:MissionCliInput,forward:(command:MissionCommand)=>Promise<unknown>):Promise<PluginCliResult>{
  let command:MissionCommand
  try {
    const write=input.action==='mission.cli.write',genericRead=input.action==='mission.cli.read'
    const allowed=write?['input','kind','operation-id']:genericRead?['input','kind']:['input']
    if(!input.values||Object.keys(input.values).some(key=>!allowed.includes(key))||typeof input.values.input!=='string'||input.values.input.length>128000)throw new Error('invalid arguments')
    const body=JSON.parse(input.values.input)
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.hasOwn(body,'action'))throw new Error('input must omit action')
    let action=input.action
    if(write){
      if(!writes.has(input.values.kind??''))throw new Error('undeclared Mission write kind')
      if(typeof input.values['operation-id']!=='string'||body.operationId!==undefined&&body.operationId!==input.values['operation-id'])throw new Error('write requires its original --operation-id')
      body.operationId=input.values['operation-id'];action='mission.'+input.values.kind
    }else if(genericRead){if(!['type.get','search','operation.get','discussion.tasks'].includes(input.values.kind??''))throw new Error('undeclared Mission read kind');action='mission.'+input.values.kind}else if(!reads.some(name=>'mission.'+name===action))throw new Error('undeclared Mission read')
    command=checkedMissionCommand({action,...body})
  }catch(error){return {status:'rejected',error:{code:'invalid-input',message:error instanceof Error?error.message:'invalid Mission input'}}}
  try{return {status:'ok',value:await forward(command)}}
  catch(error){
    const status=(error as {status?:number}).status
    const codes:Record<number,'permission-denied'|'not-found'|'revision-conflict'|'invalid-input'|'unsupported'>={400:'invalid-input',401:'permission-denied',403:'permission-denied',404:'not-found',409:'revision-conflict',422:'invalid-input',503:'unsupported'}
    return status&&codes[status]?{status:'rejected',error:{code:codes[status],message:error instanceof Error?error.message:'Mission request rejected'}}:{status:'unknown',error:{code:'result-unknown',message:'Mission result is unknown; query the original operationId and preserve its exact payload'}}
  }
}
