// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, insertOnce, replayRow, arrayValues, clockSql, tableName, rowLock } from './portable.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { bad } from './task-kernel-common.js'
import { builtinTaskTypeVersions, defaultTaskTypes } from '../../contracts/default-task-types.js'

export interface ConfigurationTemplateRef { id: string; version: string; manifestSha256: string }
export interface ConfigurationEntry { typeId: string; typeRevision: number; template: ConfigurationTemplateRef }
export interface ConfigurationTypeVersion { id: string; revision: number; ownerId: string; name: string; description: string; template: ConfigurationTemplateRef }
export interface ConfigurationApplication { scopeKind: 'project'; scopeId: string; revision: number; entries: ConfigurationEntry[] }
export interface EffectiveConfiguration { source: 'project' | 'builtin'; projectRevision: number; entries: Array<ConfigurationEntry & { name: string; description: string; ownerId: string }> }
type Tx = PluginDatabaseTransaction
const builtinVersions = builtinTaskTypeVersions.map(item => ({ ...item, ownerId: 'builtin', description: '', template: { ...item.template } }))
const defaults = defaultTaskTypes.map(item => builtinVersions.find(version => version.id === item.id && version.revision === item.revision)!)
const equalType = (a: ConfigurationTypeVersion, b: ConfigurationTypeVersion) => a.id === b.id && a.revision === b.revision && a.ownerId === b.ownerId && a.name === b.name && a.description === b.description && a.template?.id === b.template.id && a.template.version === b.template.version && a.template.manifestSha256 === b.template.manifestSha256

export class TaskConfigurationStore {
  constructor(private readonly database: PluginDatabase) {}

  private async checkStoredBuiltins(query: Pick<PluginDatabase, 'query'|'dialect'|'schema'>, ids: string[]): Promise<void> {
    const rows = (await runSql<{id:string;current_revision:number;revision:number|null;owner_id:string;name:string;description:string;template_ref:ConfigurationTemplateRef}>(query, `SELECT t.id,t.revision AS current_revision,t.owner_id,v.revision,v.name,v.description,v.template_ref
      FROM ${tableName(query,'task_configuration_types')} t LEFT JOIN ${tableName(query,'task_configuration_type_versions')} v ON v.type_id=t.id WHERE t.id IN (${arrayValues(query,'$1')})`, [ids])).rows
    for (const row of rows) {
      const expected = builtinVersions.find(item => item.id === row.id && item.revision === row.revision)
      if (!expected || !equalType({ id:row.id, revision:row.revision!, ownerId:row.owner_id, name:row.name, description:row.description, template:row.template_ref }, expected)
        || !rows.some(value => value.id === row.id && value.revision === row.current_revision)) throw new Error('invalid stored built-in task type')
    }
  }

  async readType(id: string, revision?: number): Promise<ConfigurationTypeVersion> {
    if (defaults.some(item => item.id === id)) {
      const builtin = revision === undefined ? defaults.find(item => item.id === id) : builtinVersions.find(item => item.id === id && item.revision === revision)
      if (!builtin) return bad(404, 'not-found', 'built-in task type version not found')
      await this.checkStoredBuiltins(this.database, [id])
      return builtin
    }
    const row = (await runSql<{id: string; revision: number; owner_id: string; name: string; description: string; template_ref: ConfigurationTemplateRef}>(this.database, `SELECT t.id,v.revision,t.owner_id,v.name,v.description,v.template_ref FROM ${tableName(this.database,'task_configuration_types')} t LEFT JOIN ${tableName(this.database,'task_configuration_type_versions')} v ON v.type_id=t.id AND v.revision=COALESCE($2,t.revision) WHERE t.id=$1`, [id, revision ?? null])).rows[0]
    if (!row) return bad(404, 'not-found', 'task type version not found')
    const value = { id: row.id, revision: row.revision, ownerId: row.owner_id, name: row.name, description: row.description, template: row.template_ref }
    if (!value.template || !Number.isSafeInteger(value.revision) || value.revision < 1) {
      if (revision !== undefined) return bad(404, 'not-found', 'task type version not found')
      throw new Error('invalid stored task type')
    }
    return value
  }

  async listTypes(): Promise<ConfigurationTypeVersion[]> {
    const rows = (await runSql<{id: string; revision: number; owner_id: string; name: string; description: string; template_ref: ConfigurationTemplateRef}>(this.database, `SELECT t.id,t.revision,t.owner_id,v.name,v.description,v.template_ref FROM ${tableName(this.database,'task_configuration_types')} t LEFT JOIN ${tableName(this.database,'task_configuration_type_versions')} v ON v.type_id=t.id AND v.revision=t.revision ORDER BY t.id LIMIT 1001`)).rows
    if (rows.length > 1000) return bad(422, 'capacity-exceeded', 'task type listing exceeds the supported limit')
    const values = rows.map(row => ({ id: row.id, revision: row.revision, ownerId: row.owner_id, name: row.name, description: row.description, template: row.template_ref }))
    for (const value of values) { const builtin = defaults.some(item => item.id === value.id); const expected = builtinVersions.find(item => item.id === value.id && item.revision === value.revision); if (!value.template || builtin && (!expected || !equalType(value, expected))) throw new Error('invalid stored task type') }
    await this.checkStoredBuiltins(this.database, defaults.map(item => item.id))
    const result = [...values.filter(value => !defaults.some(item => item.id === value.id)), ...defaults]
    if (result.length > 1000) return bad(422, 'capacity-exceeded', 'task type listing exceeds the supported limit')
    return result.sort((a, b) => a.id.localeCompare(b.id))
  }

  async searchTypes(input: { query?: string; offset?: number; limit?: number }): Promise<{ types: ConfigurationTypeVersion[]; offset: number; limit: number; hasMore: boolean; nextOffset?: number }> {
    await this.checkStoredBuiltins(this.database, defaults.map(item => item.id))
    const offset = input.offset ?? 0, limit = input.limit ?? 20
    const broken = await runSql(this.database, `SELECT t.id FROM ${tableName(this.database,'task_configuration_types')} t LEFT JOIN ${tableName(this.database,'task_configuration_type_versions')} v ON v.type_id=t.id AND v.revision=t.revision WHERE v.type_id IS NULL OR v.template_ref IS NULL LIMIT 1`)
    if (broken.rows.length) throw new Error('invalid stored task type head')
    const needle = input.query?.toLowerCase()
    const rows = (await this.listTypes()).filter(type=>!needle || type.name.toLowerCase().includes(needle) || type.description.toLowerCase().includes(needle))
      .sort((a,b)=>Buffer.compare(Buffer.from(a.id),Buffer.from(b.id))).slice(offset,offset+limit+1)
    const types = rows.slice(0,limit)
    if (types.some(value => !value.template || !Number.isSafeInteger(value.revision) || value.revision < 1)) throw new Error('invalid stored task type')
    const hasMore = rows.length > limit
    return { types, offset, limit, hasMore, ...(hasMore ? { nextOffset: offset + limit } : {}) }
  }

  async application(scopeKind: 'team' | 'project', scopeId: string): Promise<ConfigurationApplication | null> {
    const rows = (await runSql<{revision:number; inherited:boolean; type_id:string|null; type_revision:number; template_ref:ConfigurationTemplateRef}>(this.database,
      `SELECT a.revision,a.inherited,e.type_id,e.type_revision,e.template_ref FROM ${tableName(this.database,'task_configuration_applications')} a
       LEFT JOIN ${tableName(this.database,'task_configuration_application_entries')} e ON e.scope_kind=a.scope_kind AND e.scope_id=a.scope_id
       WHERE a.scope_kind=$1 AND a.scope_id=$2 ORDER BY e.type_id`,[scopeKind,scopeId])).rows
    const row = rows.length ? {...rows[0],entries:rows.flatMap(e=>e.type_id===null ? [] : [{typeId:e.type_id,typeRevision:e.type_revision,template:e.template_ref}])} : undefined
    if (!row) return null
    if (!Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.inherited !== 'boolean' || !Array.isArray(row.entries)) throw new Error('invalid stored configuration application')
    if (scopeKind !== 'project') return bad(400, 'invalid-input', 'only project applications are supported')
    if (row.inherited && row.entries.length) throw new Error('invalid stored inherited configuration')
    const entries = row.inherited ? defaults.map(item => ({ typeId:item.id, typeRevision:item.revision, template:item.template })) : row.entries
    return { scopeKind:'project', scopeId, revision:row.revision, entries }
  }

  private async operation<T>(actor: string, operationId: string, request: unknown, scope: string, write: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.transaction(async tx => {
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-configuration-operation', actor, operationId])])
      const prior = (await replayRow<{same: boolean; receipt: T}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_configuration_operations')} WHERE actor_id=$1 AND operation_id=$2`, [actor, operationId, JSON.stringify(request)])).rows[0]
      if (prior) {
        if (!prior.same) return bad(409, 'operation-conflict', 'operation ID was used for a different configuration command')
        return prior.receipt
      }
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-configuration-scope', scope])])
      const receipt = await write(tx)
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_operations')}(actor_id,operation_id,request,receipt) VALUES($1,$2,$3,$4)`, [actor, operationId, JSON.stringify(request), JSON.stringify(receipt)])
      return receipt
    })
  }

  async publishType(actor: string, operationId: string, input: { id: string; expectedRevision: number; name: string; description: string; template: ConfigurationTemplateRef }): Promise<ConfigurationTypeVersion> {
    return this.operation(actor, operationId, { action: 'type.publish', ...input }, `type:${input.id}`, async tx => {
      const current = (await runSql<{owner_id: string; revision: number}>(tx, `SELECT owner_id,revision FROM ${tableName(tx,'task_configuration_types')} WHERE id=$1${rowLock(tx,'UPDATE')}`, [input.id])).rows[0]
      if (current && current.owner_id !== actor) return bad(403, 'permission-denied', 'only the definition owner may publish a version')
      if ((current?.revision ?? 0) !== input.expectedRevision) return bad(409, 'revision-conflict', 'type revision changed')
      const revision = input.expectedRevision + 1
      if (current) await runSql(tx, `UPDATE ${tableName(tx,'task_configuration_types')} SET revision=$2 WHERE id=$1`, [input.id, revision])
      else await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_types')}(id,owner_id,revision) VALUES($1,$2,$3)`, [input.id, actor, revision])
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_type_versions')}(type_id,revision,name,description,template_ref,actor_id) VALUES($1,$2,$3,$4,$5,$6)`, [input.id, revision, input.name, input.description, JSON.stringify(input.template), actor])
      return { id: input.id, revision, ownerId: actor, name: input.name, description: input.description, template: input.template }
    })
  }

  async replaceApplication(actor: string, operationId: string, input: { scopeKind: 'team' | 'project'; scopeId: string; expectedRevision: number; inherited: boolean; entries: ConfigurationEntry[] }): Promise<ConfigurationApplication> {
    if (input.scopeKind !== 'project' || input.inherited) return bad(400, 'invalid-input', 'only project applications are supported')
    if (new Set(input.entries.map(entry => entry.typeId)).size !== input.entries.length) return bad(400, 'invalid-input', 'a type can be applied only once per scope')
    return this.operation(actor, operationId, { action: 'application.replace', ...input }, `${input.scopeKind}:${input.scopeId}`, async tx => {
      const current = (await runSql<{revision: number}>(tx, `SELECT revision FROM ${tableName(tx,'task_configuration_applications')} WHERE scope_kind=$1 AND scope_id=$2${rowLock(tx,'UPDATE')}`, [input.scopeKind, input.scopeId])).rows[0]
      if ((current?.revision ?? 0) !== input.expectedRevision) return bad(409, 'revision-conflict', 'application revision changed')
      const revision = input.expectedRevision + 1
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['task-configuration-builtins'])
      for (const entry of input.entries) {
        const item = defaults.find(value => value.id === entry.typeId)
        if (!item) continue
        if (!builtinVersions.some(value => value.id === entry.typeId && value.revision === entry.typeRevision)) return bad(404, 'not-found', 'built-in task type version not found')
        await this.checkStoredBuiltins(tx, [item.id])
        await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_configuration_types')}(id,owner_id,revision) VALUES($1,'builtin',$2)${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [item.id, item.revision])
        for (const version of builtinVersions.filter(value => value.id === item.id)) {
          await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_configuration_type_versions')}(type_id,revision,name,description,template_ref,actor_id) VALUES($1,$2,$3,'',$4,'builtin')${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [version.id, version.revision, version.name, JSON.stringify(version.template)])
        }
        await this.checkStoredBuiltins(tx, [item.id])
        await runSql(tx, `UPDATE ${tableName(tx,'task_configuration_types')} SET revision=$2 WHERE id=$1`, [item.id, item.revision])
      }
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_applications')}(scope_kind,scope_id,revision,inherited,actor_id) VALUES($1,$2,$3,$4,$5)
        ${tx.dialect==='mysql' ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT(scope_kind,scope_id) DO UPDATE SET'} revision=${tx.dialect==='mysql' ? 'VALUES(revision)' : 'EXCLUDED.revision'},inherited=${tx.dialect==='mysql' ? 'VALUES(inherited)' : 'EXCLUDED.inherited'},actor_id=${tx.dialect==='mysql' ? 'VALUES(actor_id)' : 'EXCLUDED.actor_id'},updated_at=${clockSql(tx)}`, [input.scopeKind, input.scopeId, revision, input.inherited, actor])
      await runSql(tx, `DELETE FROM ${tableName(tx,'task_configuration_application_entries')} WHERE scope_kind=$1 AND scope_id=$2`, [input.scopeKind, input.scopeId])
      for (const entry of input.entries) await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_application_entries')}(scope_kind,scope_id,type_id,type_revision,template_ref) VALUES($1,$2,$3,$4,$5)`, [input.scopeKind, input.scopeId, entry.typeId, entry.typeRevision, JSON.stringify(entry.template)])
      return { scopeKind:'project' as const, scopeId:input.scopeId, revision, entries:input.entries }
    })
  }

  async effective(_teamId: string, projectId: string, query: Pick<PluginDatabase, 'query'|'dialect'|'schema'> = this.database): Promise<EffectiveConfiguration> {
    const rows = (await runSql<{revision:number; inherited:boolean; type_id:string|null; type_revision:number; template_ref:ConfigurationTemplateRef; name:string; description:string; owner_id:string}>(query,
      `SELECT a.revision,a.inherited,e.type_id,e.type_revision,e.template_ref,v.name,v.description,t.owner_id
       FROM ${tableName(query,'task_configuration_applications')} a
       LEFT JOIN ${tableName(query,'task_configuration_application_entries')} e ON e.scope_kind=a.scope_kind AND e.scope_id=a.scope_id
       LEFT JOIN ${tableName(query,'task_configuration_type_versions')} v ON v.type_id=e.type_id AND v.revision=e.type_revision
       LEFT JOIN ${tableName(query,'task_configuration_types')} t ON t.id=e.type_id
       WHERE a.scope_kind='project' AND a.scope_id=$1 ORDER BY e.type_id`,[projectId])).rows
    const source: EffectiveConfiguration['source'] = !rows.length || rows[0].inherited ? 'builtin' : 'project'
    const row = {
      source, project_revision: rows[0]?.revision ?? 0,
      invalid_inherited: source==='builtin' && rows.some(r=>r.type_id!==null),
      entries: rows.flatMap(r=>r.type_id===null ? [] : [{typeId:r.type_id,typeRevision:r.type_revision,template:r.template_ref,name:r.name,description:r.description,ownerId:r.owner_id}]),
    }
    if (!row || !['project', 'builtin'].includes(row.source) || !Array.isArray(row.entries)) throw new Error('invalid stored task configuration')
    if (row.invalid_inherited) throw new Error('invalid stored inherited configuration')
    await this.checkStoredBuiltins(query, row.source === 'builtin' ? defaults.map(item => item.id) : row.entries.filter(entry => defaults.some(item => item.id === entry.typeId)).map(entry => entry.typeId))
    return { source: row.source, projectRevision: row.project_revision, entries: row.source === 'builtin' ? defaults.map(item => ({ typeId:item.id, typeRevision:item.revision, name:item.name, description:item.description, ownerId:item.ownerId, template:item.template })) : row.entries }
  }
}
