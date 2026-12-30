// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName, authoringList } from './database.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { WorkflowAuthoring, WorkflowAuthoringCommand, WorkflowDraft } from '../../contracts/authoring.js'
import type { PublishedTemplate } from '../contract.js'
import { authorizeProject } from './authorization.js'
import { canonical, sha256 } from '../shared/source.js'
import { validateSource, validatePinnedSource } from '../shared/validate.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
export const authoringDdl = [
  `CREATE TABLE IF NOT EXISTS authoring_requests (project_id text NOT NULL, request_id text NOT NULL, created_by text NOT NULL, template_id text NOT NULL, digest text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(project_id,request_id))`,
  `CREATE INDEX IF NOT EXISTS authoring_owner_index ON authoring_requests(project_id,created_by,template_id)`,
  `CREATE TABLE IF NOT EXISTS authoring_drafts (project_id text NOT NULL, request_id text NOT NULL, revision integer NOT NULL, operation_id text NOT NULL, digest text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(project_id,request_id,revision), UNIQUE(project_id,request_id,operation_id), FOREIGN KEY(project_id,request_id) REFERENCES authoring_requests(project_id,request_id))`,
]
export async function authoring(database: PluginDatabase, command: WorkflowAuthoringCommand, subject: string, call: CallBusinessPlugin): Promise<unknown> {
  await authorizeProject(call, subject, command.teamId, command.projectId, true)
  if (command.action === 'authoring.list') {
    const result = await workflowQuery<{ request_id: string; created_at: string; instruction: string; draft_revision: number }>(database, authoringList(database,false), [command.projectId, subject, command.templateId])
    return { contractVersion: 1, requests: result.rows.map(row => ({ requestId: row.request_id, createdAt: row.created_at, instruction: row.instruction, draftRevision: row.draft_revision })) }
  }
  return database.transaction(async tx => {
    await workflowLock(tx, `workflow-authoring:${command.projectId}:${command.requestId}`)
    const result = await workflowQuery<{ record: WorkflowAuthoring; digest: string }>(tx, `SELECT record,digest FROM ${tableName(tx,'authoring_requests')} WHERE project_id=$1 AND request_id=$2 ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`, [command.projectId, command.requestId])
    const existing = result.rows[0]
    if (existing && (existing.record.createdBy !== subject || existing.record.teamId !== command.teamId || 'kind' in existing.record.basis)) return fail(403, 'authoring request belongs to another principal or team')
    if (command.action === 'authoring.reserve') {
      const digest = sha256(canonical({ command, subject }))
      if (existing) {
        if (digest !== existing.digest) return fail(409, 'authoring request ID has different fixed material')
        return existing.record
      }
      const validation = validatePinnedSource(command.basis.source, command.basis.manifest)
      if (!validation.valid) return fail(422, JSON.stringify(validation.diagnostics))
      const current = await workflowQuery<{ revision: number }>(tx, `SELECT revision FROM ${tableName(tx,'project_templates')} WHERE project_id=$1 AND id=$2`, [command.projectId, validation.manifest.id])
      if ((current.rows[0]?.revision ?? 0) !== command.basis.expectedRevision) return fail(409, 'template series revision changed before authoring')
      const template = command.basis.template
      if (template) {
        if (template.id !== validation.manifest.id) return fail(422, 'authoring source must retain the template ID')
        const published = await workflowQuery<{ record: PublishedTemplate }>(tx, `SELECT record FROM ${tableName(tx,'project_template_versions')} WHERE project_id=$1 AND id=$2 AND version=$3`, [command.projectId, template.id, template.version])
        const fixed = published.rows[0]?.record
        if (!fixed || fixed.teamId !== command.teamId || fixed.manifest.source.sha256 !== template.sourceSha256 || fixed.manifest.manifestSha256 !== template.manifestSha256) return fail(409, 'fixed authoring template version or digest differs')
      }
      const record: WorkflowAuthoring = { contractVersion: 1, projectId: command.projectId, teamId: command.teamId, requestId: command.requestId, createdBy: subject, createdAt: new Date().toISOString(), instruction: command.instruction, basis: command.basis, basisSha256: sha256(canonical(command.basis)), draft: null }
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'authoring_requests')}(project_id,request_id,created_by,template_id,digest,record) VALUES ($1,$2,$3,$4,$5,$6)`, [record.projectId, record.requestId, subject, record.basis.manifest.id, digest, JSON.stringify(record)])
      return record
    }
    if (!existing) return fail(404, 'authoring request not found')
    if (command.action === 'authoring.get') return existing.record
    const digest = sha256(canonical({ command, subject }))
    const prior = await workflowQuery<{ digest: string; record: WorkflowDraft }>(tx, `SELECT digest,record FROM ${tableName(tx,'authoring_drafts')} WHERE project_id=$1 AND request_id=$2 AND operation_id=$3`, [command.projectId, command.requestId, command.operationId])
    if (prior.rows[0]) {
      if (prior.rows[0].digest !== digest) return fail(409, 'draft operation ID has different content')
      return { contractVersion: 1, requestId: command.requestId, draft: prior.rows[0].record, replayed: true }
    }
    if ((existing.record.draft?.revision ?? 0) !== command.expectedDraftRevision) return fail(409, 'draft revision changed; read the original request')
    const validation = validateSource(command.source, command.manifest)
    if (!validation.valid) return fail(422, JSON.stringify(validation.diagnostics))
    if (validation.manifest.id !== existing.record.basis.manifest.id) return fail(422, 'draft must retain the template ID')
    const draft: WorkflowDraft = { revision: command.expectedDraftRevision + 1, source: command.source, manifest: validation.manifest, operationId: command.operationId, savedAt: new Date().toISOString() }
    await workflowQuery(tx, `INSERT INTO ${tableName(tx,'authoring_drafts')}(project_id,request_id,revision,operation_id,digest,record) VALUES ($1,$2,$3,$4,$5,$6)`, [command.projectId, command.requestId, draft.revision, command.operationId, digest, JSON.stringify(draft)])
    await workflowQuery(tx, `UPDATE ${tableName(tx,'authoring_requests')} SET record=$3 WHERE project_id=$1 AND request_id=$2`, [command.projectId, command.requestId, JSON.stringify({ ...existing.record, draft })])
    return { contractVersion: 1, requestId: command.requestId, draft, replayed: false }
  })
}
