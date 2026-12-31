// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName } from './database.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { VersionRef, WorkflowManifest } from '../contract.js'
import type { SharedTemplateRead, SharedTemplateSummary, SharedTemplateVersion } from '../../contracts/shared-templates.js'
import { canonical } from '../shared/source.js'
import { validateSource } from '../shared/validate.js'

export const sharedTemplateDdl = [
  `CREATE TABLE IF NOT EXISTS shared_workflow_templates (id text PRIMARY KEY, owner_id text NOT NULL, revision integer NOT NULL CHECK(revision > 0))`,
  `CREATE TABLE IF NOT EXISTS shared_workflow_versions (id text NOT NULL REFERENCES shared_workflow_templates(id), version text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(id,version))`,
  `CREATE TABLE IF NOT EXISTS shared_workflow_standards (id text NOT NULL, version text NOT NULL, content jsonb NOT NULL, PRIMARY KEY(id,version))`,
  `CREATE TABLE IF NOT EXISTS shared_workflow_operations (actor_id text NOT NULL, operation_id text NOT NULL, request jsonb NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(actor_id,operation_id))`,
] as const

const reject = (status: number, code: string, message: string): never => { throw Object.assign(new Error(`${code}: ${message}`), { status, code }) }
type Tx = PluginDatabaseTransaction

export class SharedTemplateStore {
  constructor(private readonly database: PluginDatabase) {}

  async read(template: VersionRef): Promise<SharedTemplateRead> {
    const row = (await workflowQuery<{record: SharedTemplateVersion; series_revision: number}>(this.database, `SELECT v.record,t.revision AS series_revision FROM ${tableName(this.database,'shared_workflow_versions')} v JOIN ${tableName(this.database,'shared_workflow_templates')} t ON t.id=v.id WHERE v.id=$1 AND v.version=$2`, [template.id, template.version])).rows[0]
    if (!row) return reject(404, 'NOT_FOUND', 'shared template version not found')
    if (!Number.isSafeInteger(row.series_revision) || row.series_revision < row.record.revision) throw new Error('invalid stored shared template revision')
    return { ...row.record, seriesRevision: row.series_revision }
  }

  async list(): Promise<SharedTemplateSummary[]> {
    const result = await workflowQuery<{record: SharedTemplateVersion;series_revision:number}>(this.database, `SELECT v.record,t.revision AS series_revision FROM ${tableName(this.database,'shared_workflow_versions')} v JOIN ${tableName(this.database,'shared_workflow_templates')} t ON t.id=v.id ORDER BY v.id,v.version LIMIT 1001`)
    if (result.rows.length > 1000) return reject(422, 'CAPACITY_EXCEEDED', 'shared template listing exceeds the supported limit')
    return result.rows.map(({record,series_revision}) => ({template:record.template,revision:record.revision,seriesRevision:series_revision,ownerId:record.ownerId,title:record.manifest.title,manifestSha256:record.manifest.manifestSha256}))
  }

  async publish(actor: string, operationId: string, input: { template: VersionRef; expectedRevision: number; source: string; manifest: WorkflowManifest }): Promise<SharedTemplateVersion> {
    if (input.template.id.startsWith('builtin.')) return reject(403, 'BUILTIN_IMMUTABLE', 'built-in identities cannot be overwritten')
    const validation = validateSource(input.source, input.manifest)
    if (!validation.valid || validation.manifest.id !== input.template.id) return reject(400, 'INVALID_DEFINITION', 'source and manifest must describe the requested template')
    const request = { action: 'shared.template.publish', ...input }
    return this.database.transaction(async (tx: Tx) => {
      await workflowLock(tx, JSON.stringify(['shared-workflow-operation', actor, operationId]))
      const prior = (await workflowQuery<{request: unknown; receipt: SharedTemplateVersion}>(tx, `SELECT request,receipt FROM ${tableName(tx,'shared_workflow_operations')} WHERE actor_id=$1 AND operation_id=$2`, [actor, operationId])).rows[0]
      if (prior) {
        if (canonical(prior.request) !== canonical(request)) return reject(409, 'OPERATION_CONFLICT', 'operation ID was used for another request')
        return prior.receipt
      }
      await workflowLock(tx, 'shared-workflow-publication')
      const existing = (await workflowQuery<{owner_id: string; revision: number}>(tx, `SELECT owner_id,revision FROM ${tableName(tx,'shared_workflow_templates')} WHERE id=$1 ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`, [input.template.id])).rows[0]
      if (existing && existing.owner_id !== actor) return reject(403, 'FORBIDDEN', 'only the definition owner may publish a version')
      if ((existing?.revision ?? 0) !== input.expectedRevision) return reject(409, 'REVISION_CONFLICT', 'template revision changed')
      const duplicate = await workflowQuery(tx, `SELECT version FROM ${tableName(tx,'shared_workflow_versions')} WHERE id=$1 AND version=$2`, [input.template.id, input.template.version])
      if (duplicate.rows.length) return reject(409, 'VERSION_EXISTS', 'template versions are immutable')
      for (const standard of validation.manifest.standards) {
        const priorStandard = (await workflowQuery<{content: unknown}>(tx, `SELECT content FROM ${tableName(tx,'shared_workflow_standards')} WHERE id=$1 AND version=$2`, [standard.id, standard.version])).rows[0]
        if (priorStandard && canonical(priorStandard.content) !== canonical(standard)) return reject(409, 'STANDARD_VERSION_EXISTS', 'standard content requires a new version')
        if (!priorStandard) await workflowQuery(tx, `INSERT INTO ${tableName(tx,'shared_workflow_standards')}(id,version,content) VALUES($1,$2,$3)`, [standard.id, standard.version, JSON.stringify(standard)])
      }
      const revision = input.expectedRevision + 1
      const record: SharedTemplateVersion = { contractVersion: 1, template: input.template, revision, ownerId: actor, source: input.source, manifest: validation.manifest, publishedAt: new Date().toISOString() }
      if (existing) await workflowQuery(tx, `UPDATE ${tableName(tx,'shared_workflow_templates')} SET revision=$2 WHERE id=$1`, [input.template.id, revision])
      else await workflowQuery(tx, `INSERT INTO ${tableName(tx,'shared_workflow_templates')}(id,owner_id,revision) VALUES($1,$2,$3)`, [input.template.id, actor, revision])
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'shared_workflow_versions')}(id,version,record) VALUES($1,$2,$3)`, [input.template.id, input.template.version, JSON.stringify(record)])
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'shared_workflow_operations')}(actor_id,operation_id,request,receipt) VALUES($1,$2,$3,$4)`, [actor, operationId, JSON.stringify(request), JSON.stringify(record)])
      return record
    })
  }
}
