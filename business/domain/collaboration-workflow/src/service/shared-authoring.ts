// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName, authoringList } from './database.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { SharedAuthoringBasis, SharedAuthoringCommand, SharedWorkflowAuthoring } from '../../contracts/authoring.js'
import type { WorkflowDraft } from '../../contracts/authoring.js'
import type { SharedTemplateVersion } from '../../contracts/shared-templates.js'
import { mayCreateSharedDefinition } from '../../contracts/shared-templates.js'
import { authorizeProject } from './authorization.js'
import { canonical, sha256 } from '../shared/source.js'
import { validateSource, validatePinnedSource } from '../shared/validate.js'

const fail=(status:number,message:string):never=>{throw Object.assign(new Error(message),{status})}
async function authority(db:Pick<PluginDatabase,'query'|'dialect'|'schema'>,id:string,subject:string,call:CallBusinessPlugin) {
  if(typeof id!=='string'||!id)return fail(422,'shared template identity is required')
  if(id.startsWith('builtin.'))return fail(403,'built-in definitions are read-only; create a shared copy first')
  const head=(await workflowQuery<{owner_id:string;revision:number}>(db, `SELECT owner_id,revision FROM ${tableName(db,'shared_workflow_templates')} WHERE id=$1`,[id])).rows[0]
  if(head) { if(head.owner_id!==subject)return fail(403,'only the shared definition owner may author a version') }
  else if(!await mayCreateSharedDefinition(call,subject))return fail(403,'current shared definition creation eligibility is required')
}
async function basis(tx:PluginDatabaseTransaction,value:SharedAuthoringBasis,subject:string) {
  const validation=validatePinnedSource(value.source,value.manifest)
  if(!validation.valid)return fail(422,JSON.stringify(validation.diagnostics))
  const id=validation.manifest.id
  if(id.startsWith('builtin.'))return fail(403,'built-in definitions are immutable')
  await workflowLock(tx, 'shared-workflow-publication')
  const head=(await workflowQuery<{owner_id:string;revision:number}>(tx, `SELECT owner_id,revision FROM ${tableName(tx,'shared_workflow_templates')} WHERE id=$1 ${tx.dialect === 'sqlite' ? '' : 'FOR SHARE'}`,[id])).rows[0]
  if(head&&head.owner_id!==subject)return fail(403,'only the shared definition owner may author a version')
  if((head?.revision??0)!==value.expectedRevision)return fail(409,'shared template series revision changed')
  if(head&&!value.template)return fail(422,'editing a published shared definition requires its fixed version')
  if(!head&&value.template)return fail(409,'the shared authoring version is not published')
  if(value.template) {
    if(value.template.id!==id)return fail(422,'shared authoring must retain the template identity')
    const fixed=(await workflowQuery<{record:SharedTemplateVersion}>(tx, `SELECT record FROM ${tableName(tx,'shared_workflow_versions')} WHERE id=$1 AND version=$2`,[id,value.template.version])).rows[0]?.record
    if(!fixed||fixed.ownerId!==subject||fixed.template.id!==id||fixed.template.version!==value.template.version||fixed.manifest.source.sha256!==value.template.sourceSha256||fixed.manifest.manifestSha256!==value.template.manifestSha256)return fail(409,'fixed shared authoring version or digest differs')
  }
  return validation.manifest
}

export async function sharedAuthoring(database:PluginDatabase,command:SharedAuthoringCommand,subject:string,call:CallBusinessPlugin):Promise<unknown> {
  await authorizeProject(call,subject,command.teamId,command.projectId,'member')
  if(command.action==='shared.authoring.list') {
    await authority(database,command.templateId,subject,call)
    const result=await workflowQuery<{request_id:string;created_at:string;instruction:string;draft_revision:number}>(database, authoringList(database,true),[command.projectId,subject,command.templateId])
    return {contractVersion:1,requests:result.rows.map(row=>({requestId:row.request_id,createdAt:row.created_at,instruction:row.instruction,draftRevision:row.draft_revision}))}
  }
  const original=(await workflowQuery<{record:SharedWorkflowAuthoring}>(database, `SELECT record FROM ${tableName(database,'authoring_requests')} WHERE project_id=$1 AND request_id=$2`,[command.projectId,command.requestId])).rows[0]?.record
  if(original&&(original.createdBy!==subject||original.teamId!==command.teamId||original.basis.kind!=='shared'))return fail(403,'shared authoring request belongs to another owner or kind')
  if(command.action!=='shared.authoring.reserve'&&!original)return fail(404,'shared authoring request not found')
  await authority(database,command.action==='shared.authoring.reserve'?command.basis.manifest.id:original!.basis.manifest.id,subject,call)
  return database.transaction(async tx=>{
    await workflowLock(tx, `workflow-authoring:${command.projectId}:${command.requestId}`)
    const existing=(await workflowQuery<{record:SharedWorkflowAuthoring;digest:string}>(tx, `SELECT record,digest FROM ${tableName(tx,'authoring_requests')} WHERE project_id=$1 AND request_id=$2 ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`,[command.projectId,command.requestId])).rows[0]
    if(existing&&(existing.record.createdBy!==subject||existing.record.teamId!==command.teamId||existing.record.basis.kind!=='shared'))return fail(403,'shared authoring request belongs to another owner or kind')
    if(command.action==='shared.authoring.reserve') {
      const digest=sha256(canonical({command,subject}))
      if(existing) {if(existing.digest!==digest)return fail(409,'shared authoring request ID has different fixed material');return existing.record}
      await basis(tx,command.basis,subject)
      const record:SharedWorkflowAuthoring={contractVersion:1,projectId:command.projectId,teamId:command.teamId,requestId:command.requestId,createdBy:subject,createdAt:new Date().toISOString(),instruction:command.instruction,basis:command.basis,basisSha256:sha256(canonical(command.basis)),draft:null}
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'authoring_requests')}(project_id,request_id,created_by,template_id,digest,record) VALUES($1,$2,$3,$4,$5,$6)`,[record.projectId,record.requestId,subject,record.basis.manifest.id,digest,JSON.stringify(record)])
      return record
    }
    if(!existing)return fail(404,'shared authoring request not found')
    if(command.action==='shared.authoring.get')return existing.record
    const digest=sha256(canonical({command,subject}))
    const prior=(await workflowQuery<{digest:string;record:WorkflowDraft}>(tx, `SELECT digest,record FROM ${tableName(tx,'authoring_drafts')} WHERE project_id=$1 AND request_id=$2 AND operation_id=$3`,[command.projectId,command.requestId,command.operationId])).rows[0]
    if(prior) {if(prior.digest!==digest)return fail(409,'shared draft operation ID has different content');return {contractVersion:1,requestId:command.requestId,draft:prior.record,replayed:true}}
    await basis(tx,existing.record.basis,subject)
    if((existing.record.draft?.revision??0)!==command.expectedDraftRevision)return fail(409,'shared draft revision changed; read the original request')
    const validation=validateSource(command.source,command.manifest)
    if(!validation.valid)return fail(422,JSON.stringify(validation.diagnostics))
    if(validation.manifest.id!==existing.record.basis.manifest.id)return fail(422,'shared draft must retain the template identity')
    const draft:WorkflowDraft={revision:command.expectedDraftRevision+1,source:command.source,manifest:validation.manifest,operationId:command.operationId,savedAt:new Date().toISOString()}
    await workflowQuery(tx, `INSERT INTO ${tableName(tx,'authoring_drafts')}(project_id,request_id,revision,operation_id,digest,record) VALUES($1,$2,$3,$4,$5,$6)`,[command.projectId,command.requestId,draft.revision,command.operationId,digest,JSON.stringify(draft)])
    await workflowQuery(tx, `UPDATE ${tableName(tx,'authoring_requests')} SET record=$3 WHERE project_id=$1 AND request_id=$2`,[command.projectId,command.requestId,JSON.stringify({...existing.record,draft})])
    return {contractVersion:1,requestId:command.requestId,draft,replayed:false}
  })
}
