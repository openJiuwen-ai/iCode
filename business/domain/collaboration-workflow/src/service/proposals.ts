// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName } from './database.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { PublishedTemplate, WorkflowCommand, WorkflowProposal } from '../contract.js'
import { authorizeProject } from './authorization.js'
import { isBuiltinId } from './builtin-templates.js'
import { canonical, sha256 } from '../shared/source.js'
import { validateSource } from '../shared/validate.js'

export const proposalDdl = [`CREATE TABLE IF NOT EXISTS project_template_proposals (project_id text NOT NULL, proposal_id text NOT NULL, template_id text NOT NULL, created_by text NOT NULL, digest text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(project_id,proposal_id))`]
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
export async function proposal(database: PluginDatabase, command: Extract<WorkflowCommand, {action: 'proposal.submit' | 'proposal.list' | 'proposal.read'}>, subject: string, call: CallBusinessPlugin): Promise<unknown> {
  const access = await authorizeProject(call, subject, command.teamId, command.projectId, 'member')
  if (command.action === 'proposal.list') {
    const rows = await workflowQuery<{record: WorkflowProposal}>(database, `SELECT record FROM ${tableName(database,'project_template_proposals')} WHERE project_id=$1 AND template_id=$2 AND ($3 OR created_by=$4) AND proposal_id>$5 ORDER BY proposal_id LIMIT 51`, [command.projectId, command.templateId, access.owner, subject, command.cursor ?? ''])
    const more = rows.rows.length > 50, page = rows.rows.slice(0, 50)
    return { contractVersion: 1, proposals: page.map(({record: {source: _source,manifest,...rest}}) => ({...rest,title:manifest.title})), hasMore: more, nextCursor: more ? page.at(-1)!.record.proposalId : null }
  }
  if (command.action === 'proposal.read') {
    const rows = await workflowQuery<{record: WorkflowProposal}>(database, `SELECT record FROM ${tableName(database,'project_template_proposals')} WHERE project_id=$1 AND proposal_id=$2 AND ($3 OR created_by=$4)`, [command.projectId, command.proposalId, access.owner, subject])
    if (!rows.rows[0] || rows.rows[0].record.teamId !== command.teamId) return fail(404, 'proposal not found')
    return rows.rows[0].record
  }
  if (isBuiltinId(command.template.id)) return fail(403, 'built-in templates require a project copy')
  const validation = validateSource(command.source, command.manifest)
  if (!validation.valid || validation.manifest.id !== command.template.id) return fail(422, 'invalid proposed definition')
  const digest = sha256(canonical({ command, subject }))
  return database.transaction(async tx => {
    await workflowLock(tx, `workflow-proposal:${command.projectId}:${command.proposalId}`)
    const prior = await workflowQuery<{digest:string;record:WorkflowProposal}>(tx, `SELECT digest,record FROM ${tableName(tx,'project_template_proposals')} WHERE project_id=$1 AND proposal_id=$2`, [command.projectId, command.proposalId])
    if (prior.rows[0]) { if (prior.rows[0].digest !== digest) return fail(409, 'proposal ID already used for different content'); return prior.rows[0].record }
    const fixed = await workflowQuery<{record:PublishedTemplate;revision:number}>(tx, `SELECT v.record,t.revision FROM ${tableName(tx,'project_template_versions')} v JOIN ${tableName(tx,'project_templates')} t ON t.project_id=v.project_id AND t.id=v.id WHERE v.project_id=$1 AND v.id=$2 AND v.version=$3`, [command.projectId, command.template.id, command.template.version])
    if (!fixed.rows[0] || fixed.rows[0].record.teamId !== command.teamId || fixed.rows[0].revision !== command.expectedRevision || fixed.rows[0].record.manifest.manifestSha256 !== command.basisSha256) return fail(409, 'template basis changed; refresh before submitting')
    const record: WorkflowProposal = { contractVersion: 1, projectId: command.projectId, teamId: command.teamId, proposalId: command.proposalId, createdBy: subject, createdAt: new Date().toISOString(), template: command.template, expectedRevision: command.expectedRevision, basisSha256: command.basisSha256, source: command.source, manifest: validation.manifest }
    await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_proposals')}(project_id,proposal_id,template_id,created_by,digest,record) VALUES ($1,$2,$3,$4,$5,$6)`, [command.projectId, command.proposalId, command.template.id, subject, digest, JSON.stringify(record)])
    return record
  })
}
