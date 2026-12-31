// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { Assertions, Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError, type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { ProjectTemplateStore } from '../../../domain/collaboration-workflow/src/service/project-templates.js'
import { ddl as workflowDdl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { builtinSkillGuidance } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { TaskConfigurationStore } from '../../../domain/team-collaboration/src/service/task-configuration-store.js'
import { observationDigestPayload } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { loadPackedReleaseGuidance } from './release-guidance-pack.js'

export async function taskTypeChangeFixture(flow: Flow) {
  const schema = 'task_type_' + randomUUID().replaceAll('-', ''), admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 4, options: `-c search_path=${schema},public` })
  let failedReceipt: string | undefined, afterConfiguration: (() => Promise<void>) | undefined
  const database: PluginDatabase = { dialect: 'postgres', schema,
    async query<Row>(sql: string, params?: unknown[]) {
      const result = await pool.query(sql, params)
      if (sql.includes('WITH project AS') && afterConfiguration) { const hook = afterConfiguration; afterConfiguration = undefined; await hook() }
      return { rows: result.rows as Row[], rowCount: result.rowCount }
    },
    async transaction<T>(body: (tx: PluginDatabaseTransaction) => Promise<T>) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const value = await body({ dialect: 'postgres', schema, async query<Row>(sql: string, params?: unknown[]) {
          if (sql.startsWith('INSERT INTO task_kernel_operations') && params?.[1] === failedReceipt) throw new Error('injected receipt commit failure')
          const result = await client.query(sql, params); return { rows: result.rows as Row[], rowCount: result.rowCount }
        } })
        await client.query('COMMIT'); return value
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
  }
  const directory = await mkdtemp(join(tmpdir(), 'task-type-change-')), carrier = observedTestContext('task-type-change')
  const gateway = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { test: { provider: 'fs', root: join(directory, 'objects'), basePrefix: 'task-types/' } }, bindings: { 'team-collaboration-server': { store: 'test', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } } })
  const target = await gateway.provision('team-collaboration-server', { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 })
  let storageSequence = 0
  const storageCall = async <T>(method: string, input: unknown): Promise<T> => { const result = await target.handle(++storageSequence, method, [input]); if (result.ok === false) throw new ObjectStorageError(result.error.code, result.error.message); return result.value as T }
  const objectStorage: PluginObjectStorage = { limits: target.limits, createUploadAccess: input => storageCall('storage.createUploadAccess', input), createDownloadAccess: input => storageCall('storage.createDownloadAccess', input), stat: input => storageCall('storage.stat', input), delete: input => storageCall('storage.delete', input) }
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0', TASK_DELIVERY_GUIDANCE: await builtinSkillGuidance('teams-collaboration'), RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0') })
  const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context, { database, dataDir: directory, objectStorage })
  for (const statement of workflowDdl) await database.query(statement)
  const service = carrier.context.get('team-collaboration-server') as { call(input: unknown, principal: unknown, peer: CallBusinessPlugin): Promise<unknown> }
  const projectId = 'type-project-' + randomUUID(), teamId = 'type-team-' + randomUUID(), members = new Set(['type-owner', 'type-member'])
  const templates = new ProjectTemplateStore(database)
  for (const item of initialTaskTemplates) {
    const current = await templates.read(projectId,'type-owner',item.typeKey), source=JSON.parse(current.source);source.title=item.typeName
    await templates.publish(projectId,'type-owner',{source:JSON.stringify(source),expectedRevision:current.revision})
  }
  const sessionReferences = new Map<string, { referenceId: string; projectId: string; sessionId: string; taskId: string; nodeId: string | null; roundId: string | null; linkId: string; createdBy: string; createdAt: string; removedAt?: string }>()
  const peer = (subject: string): CallBusinessPlugin => async (component, raw) => {
    const request = raw as any
    if(component==='team-groups-server'&&request.action==='can-write')return {revision:1,allowed:subject==='type-owner',role:subject==='type-owner'?'owner':'member',capabilities:[]}
    if (component === 'account-access-server' && request.action === 'lookup-employees') return request.userIds.map((id: string) => ({ id, username: id }))
    if(component==='session-management-server' && request.action==='project-session.get')return {scope:{kind:'project-session',projectId:request.projectId},sessionId:(request as any).sessionId,title:'Existing project session',ownerId:'source-author',identity:{adapterId:'agent-adapter-icode',instanceId:'source-device',nativeSessionId:'native-source',workspaceId:'source-workspace'}}
    if(component==='session-management-server' && request.action==='project-session.references.for-task') {
      if (typeof request.linkId === 'string') {
        const hit = sessionReferences.get(request.linkId)
        return { projectId: request.projectId, taskId: request.taskId, references: hit && (request.includeRemoved || !hit.removedAt) ? [hit] : [] }
      }
      return { projectId: request.projectId, taskId: request.taskId, references: [...sessionReferences.values()].filter(r => r.projectId === request.projectId && r.taskId === request.taskId && !r.removedAt) }
    }
    if(component==='session-management-server' && request.action==='project-session.reference.add') {
      const linkId = typeof request.linkId === 'string' ? request.linkId : request.referenceId
      const existing = sessionReferences.get(linkId)
      if (existing) {
        if (existing.projectId !== request.projectId || existing.taskId !== (request.taskId ?? '') || existing.nodeId !== (request.nodeId ?? null)) throw Object.assign(new Error('session association belongs to another task scope'), { status: 409 })
        if (existing.removedAt || existing.sessionId !== request.sessionId || existing.roundId !== (request.roundId ?? null)) throw Object.assign(new Error('session association identity changed'), { status: 409 })
        return { referenceId: existing.referenceId, outcome: 'existing', sessionId: existing.sessionId, roundId: existing.roundId, linkId, createdAt: existing.createdAt }
      }
      const createdAt = new Date().toISOString()
      const rec = { referenceId: request.referenceId, projectId: request.projectId, sessionId: request.sessionId, taskId: request.taskId ?? '', nodeId: request.nodeId ?? null, roundId: request.roundId ?? null, linkId, createdBy: request.createdBy ?? subject, createdAt }
      sessionReferences.set(linkId, rec)
      return { referenceId: request.referenceId, outcome: 'registered', sessionId: rec.sessionId, roundId: rec.roundId, linkId, createdAt }
    }
    if(component==='session-management-server' && request.action==='project-session.reference.remove') {
      if (typeof request.linkId === 'string') {
        const existing = sessionReferences.get(request.linkId)
        if (!existing) throw Object.assign(new Error('project session association not found'), { status: 404 })
        if (existing.projectId !== request.projectId || existing.taskId !== (request.taskId ?? '') || existing.nodeId !== (request.nodeId ?? null)) throw Object.assign(new Error('session association belongs to another task scope'), { status: 409 })
        existing.removedAt = new Date().toISOString()
        return { referenceId: existing.referenceId, sessionId: existing.sessionId, roundId: existing.roundId, linkId: existing.linkId, createdAt: existing.createdAt, outcome: 'removed' }
      }
      for (const r of sessionReferences.values()) { if (r.referenceId === request.referenceId) r.removedAt = new Date().toISOString() }
      return { referenceId: request.referenceId, outcome: 'removed' }
    }
    if(component==='session-management-server' && request.action==='project-session.reference.update-task-meta')return {projectId:request.projectId,taskId:request.taskId,updatedCount:0}
    if (component === 'project-management-server' && request.action === 'project.access.resolve') {
      const member = members.has(subject)
      return { contractVersion: 1, subject, projectId: request.projectId, teamId, projectRevision: 1, membershipRevision: member ? 1 : 0, businessOwnerId: 'type-owner', visibility: 'public', access: member ? 'member' : 'public', rolesRevision: 0, roleIds: !member ? [] : subject === 'type-owner' ? ['owner'] : ['member'], capabilities: !member ? [] : subject === 'type-owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, contribute: member, manage: member && subject === 'type-owner', loadContext: member } }
    }
    if (component === 'project-management-server' && request.action === 'project.members.check') return { contractVersion: 1, subject, projectId: request.projectId, projectRevision: 1, membershipRevision: 1, members: request.memberIds.map((userId: string) => ({ userId, eligible: members.has(userId) })) }
    if (component === 'project-blueprint-server' && request.action === 'project.blueprint.get') return { contractVersion: 1, subject, projectId: request.projectId, blueprint: null, permissions: { read: true, publish: false } }
    if (component === 'collaboration-workflow-server') return invokeWorkflow(carrier.context.observe,'test',database,raw,{subject},peer(subject))
    if (component === 'enterprise-connections-server' && request.action === 'source.observe') {
      const value = { sourceRef: request.sourceRef, externalVersion: 'issue-version-1', evidence: { title: 'Original issue', text: 'Keep this source', url: 'https://example.org/issues/1', state: 'open' as const, capture: 'issue-body' as const } }
      return { ...value, observationId: 'type-source', digest: createHash('sha256').update(observationDigestPayload(value)).digest('hex'), checkedAt: '2026-11-07T00:00:00Z', observedAt: '2026-11-07T00:00:00Z', sharing: { projectId: request.projectId, scope: 'project-members', authorizedBy: subject } }
    }
    throw new Error(`unexpected fixture provider ${component}:${request.action}`)
  }
  const invoke = async <T>(action: string, command: Record<string, unknown>, inspect: (a: Assertions, run: () => Promise<T>) => Promise<void>, subject = 'type-owner', terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => carrier.records, { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal }, a => inspect(a, () => service.call({ ...((action.startsWith('task.session.') || action.startsWith('task.continuation.')) ? {} : { contractVersion: 1 }), action, ...command }, { subject }, peer(subject)) as Promise<T>))
  return { database, pool, projectId, teamId, templates, members, peer, invoke, service, store: new TaskConfigurationStore(database),
    failReceipt(id?: string) { failedReceipt = id }, afterConfigurationRead(hook: () => Promise<void>) { afterConfiguration = hook },
    async close() { await carrier.context.fiber.dispose(); await gateway.close(); await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); await rm(directory, { recursive: true, force: true }) },
  }
}
