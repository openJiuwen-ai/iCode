// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, tableName } from './database.js'
import { canManageProjectTemplates } from '../../contracts/project-directory.js'
import { hasTemplateDirectoryQuery } from '../../contracts/shared-templates.js'
import { templateDirectory } from './template-directory.js'
import { checkedSharedAuthoringCommand } from '../../contracts/authoring.js'
import { sharedAuthoring } from './shared-authoring.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginCaller, PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { authorizeProject, authorizeTeam } from './authorization.js'
import { builtinDirectoryTemplates, builtinSharedTemplates, builtinTemplate, builtinTemplates, isBuiltinId } from './builtin-templates.js'
import { proposal, proposalDdl } from './proposals.js'
import { trialSnapshot, trialSnapshotDdl } from './trial-snapshots.js'
import { authoring, authoringDdl } from './authoring.js'
import { SharedTemplateStore, sharedTemplateDdl } from './shared-templates.js'
import { ProjectTemplateStore, projectTemplateDdl } from './project-templates.js'
import { checkedSharedTemplateCommand, mayCreateSharedDefinition, type SharedTemplateRead } from '../../contracts/shared-templates.js'
import { checkedAuthoringCommand, type WorkflowAuthoringCommand } from '../../contracts/authoring.js'
import { checkedCommand, type PublishedTemplate, type WorkflowCommand } from '../contract.js'
import { editDefinition, validateSource } from '../shared/validate.js'
const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(`${code}: ${message}`), { status, code }) }
export const ddl = [
  `CREATE TABLE IF NOT EXISTS templates (team_id text NOT NULL, id text NOT NULL, revision integer NOT NULL DEFAULT 0, PRIMARY KEY(team_id,id))`,
  `CREATE TABLE IF NOT EXISTS template_versions (team_id text NOT NULL, id text NOT NULL, version text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(team_id,id,version), FOREIGN KEY(team_id,id) REFERENCES templates(team_id,id))`,
  `CREATE TABLE IF NOT EXISTS standard_versions (team_id text NOT NULL, id text NOT NULL, version text NOT NULL, content jsonb NOT NULL, PRIMARY KEY(team_id,id,version))`,
  `CREATE TABLE IF NOT EXISTS operations (team_id text NOT NULL, operation_id text NOT NULL, digest text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(team_id,operation_id))`,
]
for (const statement of [...ddl]) ddl.push(statement.replace(/\btemplates\b/g, 'project_templates').replace(/\btemplate_versions\b/g, 'project_template_versions').replace(/\bstandard_versions\b/g, 'project_standard_versions').replace(/\boperations\b/g, 'project_operations').replace(/\bteam_id\b/g, 'project_id'))

ddl.push(...authoringDdl, ...trialSnapshotDdl, ...proposalDdl, ...sharedTemplateDdl, ...projectTemplateDdl)

async function authorizeProjectTemplate(call: CallBusinessPlugin, subject: string, projectId: string, teamId: string | undefined, write: boolean, management = false): Promise<boolean> {
  const value = await call('project-management-server', { action: 'project.access.resolve', projectId }) as Record<string, unknown>
  const permissions = value?.permissions as Record<string, unknown> | undefined
  if (!value || value.contractVersion !== 1 || value.subject !== subject || value.projectId !== projectId || typeof value.teamId !== 'string' || !value.teamId || typeof value.businessOwnerId !== 'string' || !['member', 'public'].includes(String(value.access)) || !permissions || permissions.read !== true || typeof permissions.manage !== 'boolean' || !Array.isArray(value.capabilities)) {
    return fail(403, 'FORBIDDEN', 'project authorization response does not match requested scope')
  }
  if (teamId !== undefined && value.teamId !== teamId) {
    return fail(403, 'FORBIDDEN', 'project does not belong to requested team')
  }
  if(value.access!=='member')return fail(403,'FORBIDDEN','project membership required')
  if(!write&&!management)return value.capabilities.includes('workflow.manage')
  const manage=await canManageProjectTemplates(call,{access:value.access,teamId:value.teamId as string,businessOwnerId:value.businessOwnerId as string,capabilities:value.capabilities,permissions:{manage:permissions.manage}},subject)
  if(write&&!manage)return fail(403,'FORBIDDEN','workflow.manage capability or team owner required')
  return manage
}

export async function dispatch(database: PluginDatabase, command: WorkflowCommand | WorkflowAuthoringCommand, subject: string, call: CallBusinessPlugin): Promise<unknown> {
  if (command.action.startsWith('authoring.') || command.action === 'draft.save') return authoring(database, command as WorkflowAuthoringCommand, subject, call)
  const workflow = command as WorkflowCommand
  return dispatchDefinition(database, workflow, subject, call)
}
async function dispatchDefinition(database: PluginDatabase, command: WorkflowCommand, subject: string, call: CallBusinessPlugin): Promise<unknown> {
  if (command.action === 'proposal.submit' || command.action === 'proposal.list' || command.action === 'proposal.read') return proposal(database, command, subject, call)
  if (command.action === 'definition.validate') return validateSource(command.source, command.manifest)
  if (command.action === 'definition.edit') return editDefinition(command.baseRevision, command.before, command.source)
  if (command.action === 'project.template.list') {
    const manage=await authorizeProjectTemplate(call, subject, command.projectId, command.teamId, false, true)
    return {...await new ProjectTemplateStore(database).list(command.projectId, subject, { includeDeleted: command.includeDeleted, query: command.query }),permissions:{manage}}
  }
  if (command.action === 'project.template.read') {
    await authorizeProjectTemplate(call, subject, command.projectId, command.teamId, false)
    return new ProjectTemplateStore(database).read(command.projectId, subject, command.templateId, command.revision)
  }
  if (command.action === 'project.template.publish') {
    await authorizeProjectTemplate(call, subject, command.projectId, command.teamId, true)
    return new ProjectTemplateStore(database).publish(command.projectId, subject, {
      source: command.source,
      expectedRevision: command.expectedRevision,
      operationId: command.operationId,
      setDefault: command.setDefault,
      category: command.category,
    })
  }
  if (command.action === 'project.template.delete') {
    await authorizeProjectTemplate(call, subject, command.projectId, command.teamId, true)
    return new ProjectTemplateStore(database).softDelete(command.projectId, subject, {
      templateId: command.templateId,
      expectedRevision: command.expectedRevision,
      clearDefault: command.clearDefault,
      operationId: command.operationId,
    })
  }
  if (command.action === 'project.template.set-default') {
    await authorizeProjectTemplate(call, subject, command.projectId, command.teamId, true)
    return new ProjectTemplateStore(database).setDefault(command.projectId, subject, command.templateId, command.operationId)
  }
  if (command.action === 'trial.snapshot.create' || command.action === 'trial.snapshot.read') return trialSnapshot(database, command, subject, call)
  if (command.action === 'template.authoring-access') {
    const access = await authorizeProject(call, subject, command.teamId, command.projectId, 'member')
    const head = (await workflowQuery<{ revision: number }>(database, `SELECT revision FROM ${tableName(database,'project_templates')} WHERE project_id=$1 AND id=$2`, [command.projectId, command.templateId])).rows[0]
    return { contractVersion: 1, templateId: command.templateId, revision: head?.revision ?? 0, canView: true, canModify: access.owner && !isBuiltinId(command.templateId) }
  }
  if (command.projectId) await authorizeProject(call, subject, command.teamId, command.projectId, command.action === 'template.publish')
  else await authorizeTeam(call, command.teamId, command.action === 'template.publish')
  const scopeId = command.projectId ?? command.teamId
  const scopeColumn = command.projectId ? 'project_id' : 'team_id'
  const table = (name: string) => tableName(database,`${command.projectId ? 'project_' : ''}${name}`)
  if (command.action === 'operation.get') {
    const prior = await workflowQuery<{ record: PublishedTemplate }>(database, `SELECT record FROM ${table("operations")} WHERE ${scopeColumn} = $1 AND operation_id = $2`, [scopeId, command.operationId])
    if (!prior.rows.length) return fail(404, 'NOT_FOUND', 'publication operation has no committed record')
    return { contractVersion: 1, template: prior.rows[0].record }
  }
  if (command.action === 'template.list') {
    if (hasTemplateDirectoryQuery(command)) return templateDirectory(database, command, command.projectId ? builtinDirectoryTemplates(command.teamId, command.projectId) : [], command)
    const result = await workflowQuery<{ record: PublishedTemplate; series_revision: number }>(database, `SELECT v.record,t.revision AS series_revision FROM ${table("template_versions")} v JOIN ${table("templates")} t ON t.${scopeColumn} = v.${scopeColumn} AND t.id = v.id WHERE v.${scopeColumn} = $1 ORDER BY v.id,v.version`, [scopeId])
    if (command.projectId && result.rows.some(row => isBuiltinId(row.record.template.id))) return fail(409, 'BUILTIN_ID_CONFLICT', 'project template uses a reserved built-in identity')
    const builtins = command.projectId ? builtinTemplates(command.teamId, command.projectId).map(record => ({ record, series_revision: record.revision })) : []
    return { contractVersion: 1, templates: [...builtins, ...result.rows].map(row => ({ teamId: row.record.teamId, ...(row.record.projectId ? { projectId: row.record.projectId } : {}), template: row.record.template, revision: row.record.revision, seriesRevision: row.series_revision, title: row.record.manifest.title, sourceSha256: row.record.manifest.source.sha256, ...(row.record.builtin ? { builtin: true } : {}) })) }
  }
  if (command.action === 'template.read' || command.action === 'standard.read') {
    const result = await workflowQuery<{ record: PublishedTemplate }>(database, `SELECT record FROM ${table("template_versions")} WHERE ${scopeColumn} = $1 AND id = $2 AND version = $3`, [scopeId, command.template.id, command.template.version])
    if (command.projectId && isBuiltinId(command.template.id) && result.rows.length) return fail(409, 'BUILTIN_ID_CONFLICT', 'project template uses a reserved built-in identity')
    const published = command.projectId && isBuiltinId(command.template.id) ? builtinTemplate(command.teamId, command.projectId, command.template.id, command.template.version) : result.rows[0]?.record
    if (!published) return fail(404, 'NOT_FOUND', 'fixed template version not found')
    if (command.action === 'template.read') return published
    const standard = published.manifest.standards.find(s => s.id === command.standard.id && s.version === command.standard.version)
    if (!standard) return fail(404, 'NOT_FOUND', 'fixed standard version not found in template')
    return { contractVersion: 1, teamId: command.teamId, ...(command.projectId ? { projectId: command.projectId } : {}), template: command.template, standard }
  }
  return fail(400, 'SCOPED_PUBLICATION_RETIRED', 'publish definitions through shared.template.publish; fixed scoped versions remain readable')
}
export async function invokeWorkflow(observe: Context['observe'], version: string, database: PluginDatabase, value: unknown, principal: BusinessPrincipal | undefined, call: CallBusinessPlugin | undefined, caller?: PluginCaller): Promise<unknown> {
  if (!principal?.subject || !call) return fail(401, 'UNAUTHENTICATED', 'authenticated host identity is required')
  if (typeof (value as {action?: unknown})?.action === 'string' && ((value as {action: string}).action.startsWith('shared.template.'))) {
    let command
    try { command = checkedSharedTemplateCommand(value) } catch (error) { return fail(400, 'INVALID_COMMAND', error instanceof Error ? error.message : 'invalid shared template command') }
    if (command.action === 'shared.template.digest' && caller?.componentId !== 'team-collaboration-server') return fail(403, 'FORBIDDEN', 'template basis verification requires the collaboration service')
    return observe.run(`collaboration-workflow.${command.action}`, { componentId: 'collaboration-workflow-server', version, 'business.scope': 'collaboration-workflow' }, async operation => {
      if (command.scope.projectId) await authorizeProject(call, principal.subject, command.scope.teamId!, command.scope.projectId, command.action === 'shared.template.digest' ? false : 'member')
      else if (command.scope.teamId) await authorizeTeam(call, command.scope.teamId, false)
      if (command.action === 'shared.template.publish' && command.expectedRevision === 0 && !await mayCreateSharedDefinition(call, principal.subject)) return fail(403, 'FORBIDDEN', 'team owner or project business owner is required to create a definition')
      const store = new SharedTemplateStore(database)
      const builtin = (record: PublishedTemplate): SharedTemplateRead => ({ contractVersion: 1, template: record.template, revision: record.revision, seriesRevision: Math.max(record.revision, ...builtinDirectoryTemplates(command.scope.teamId ?? 'shared', command.scope.projectId ?? 'shared').filter(item => item.template.id === record.template.id).map(item => item.revision)), ownerId: 'builtin', source: record.source, manifest: record.manifest, publishedAt: record.publishedAt })
      let result: unknown
      if (command.action === 'shared.template.authoring-access') {
        const head = (await workflowQuery<{ owner_id: string; revision: number }>(database, `SELECT owner_id,revision FROM ${tableName(database,'shared_workflow_templates')} WHERE id=$1`, [command.templateId])).rows[0]
        result = { contractVersion: 1, templateId: command.templateId, revision: head?.revision ?? 0, canView: true, canModify: !command.templateId.startsWith('builtin.') && (head ? head.owner_id === principal.subject : await mayCreateSharedDefinition(call, principal.subject)) }
      }
      else if (command.action === 'shared.template.publish') result = await store.publish(principal.subject, command.operationId, command)
      else if (command.action === 'shared.template.list' && hasTemplateDirectoryQuery(command)) result = await templateDirectory(database, command, builtinDirectoryTemplates(command.scope.teamId ?? 'shared', command.scope.projectId ?? 'shared'))
      else if (command.action === 'shared.template.list') result = { contractVersion: 1, templates: [...builtinSharedTemplates(command.scope.teamId ?? 'shared', command.scope.projectId ?? 'shared').map(record => ({ template: record.template, revision: record.revision, seriesRevision: record.revision, ownerId: 'builtin', title: record.manifest.title, manifestSha256: record.manifest.manifestSha256, builtin: true })), ...await store.list()] }
      else {
        const fixed = isBuiltinId(command.template.id) ? builtinTemplate(command.scope.teamId ?? 'shared', command.scope.projectId ?? 'shared', command.template.id, command.template.version) : undefined
        const version = fixed ? builtin(fixed) : await store.read(command.template)
        result = command.action === 'shared.template.digest' ? { contractVersion: 1, template: version.template, manifestSha256: version.manifest.manifestSha256 } : version
      }
      operation.result({ action: command.action, outcome: 'returned' })
      return result
    })
  }
  if (typeof (value as {action?:unknown})?.action === 'string' && ((value as {action:string}).action.startsWith('shared.authoring.') || (value as {action:string}).action === 'shared.draft.save')) {
    let command
    try { command=checkedSharedAuthoringCommand(value) } catch(error) { return fail(400,'INVALID_COMMAND',error instanceof Error?error.message:'invalid shared authoring command') }
    return observe.run(`collaboration-workflow.${command.action}`,{componentId:'collaboration-workflow-server',version,'business.scope':'collaboration-workflow'},async operation=>{const result=await sharedAuthoring(database,command,principal.subject,call);operation.result({action:command.action,outcome:'returned'});return result})
  }
  let command: WorkflowCommand | WorkflowAuthoringCommand
  try { const action = (value as {action?: string})?.action; command = typeof action === 'string' && (action.startsWith('authoring.') || action === 'draft.save') ? checkedAuthoringCommand(value) : checkedCommand(value) } catch (error) { return fail(400, 'INVALID_COMMAND', error instanceof Error ? error.message : 'invalid command') }
  return observe.run(`collaboration-workflow.${command.action}`, { componentId: 'collaboration-workflow-server', version, 'business.scope': 'collaboration-workflow' }, async operation => {
    const result = await dispatch(database, command, principal.subject, call)
    operation.result({ action: command.action, outcome: 'returned' })
    return result
  })
}
