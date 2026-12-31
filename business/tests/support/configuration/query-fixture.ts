// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { Pool } from '../../../../framework/service/business-host/src/database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { ddl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import { TaskConfigurationService } from '../../../domain/team-collaboration/src/service/task-configuration.js'
import { taskConfigurationMigration, projectTemplateAdoptionMigration } from '../../../domain/team-collaboration/src/service/task-configuration-migration.js'

export async function configurationQueryFixture() {
  const url = testPgOptions().url, admin = new Pool({ connectionString: url, max: 1 }), suffix = randomUUID().replaceAll('-', ''), componentId = `query-${suffix}`, schema = `query_${suffix}`
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, url), target = await gateway.provision(componentId, schema)
  let sequence = 0, member = true
  const sql: string[] = [], calls: string[] = [], peers: string[] = []
  const request = (method: string, args: unknown[]) => target.handle(++sequence, method, args)
  const database: PluginDatabase = { dialect: 'postgres', schema, query: async <Row>(text: string, params?: unknown[]) => { sql.push(text); return request('db.query', [text, params]) as Promise<PluginQueryResult<Row>> }, transaction: async body => {
    const token = await request('db.transaction.begin', [])
    try { const result = await body({ dialect: 'postgres', schema, query: async <Row>(text: string, params?: unknown[]) => { sql.push(text); return request('db.transaction.query', [token, text, params]) as Promise<PluginQueryResult<Row>> } }); await request('db.transaction.commit', [token]); return result }
    catch (error) { await request('db.transaction.rollback', [token]); throw error }
  } }
  for (const statement of [...ddl, ...projectTemplateAdoptionMigration.statements, ...taskConfigurationMigration.statements.filter(statement => statement.trimStart().startsWith('CREATE TABLE'))]) await database.query(statement)
  const observed = observedTestContext('configuration-query'), configuration = new TaskConfigurationService(database)
  const peer: CallBusinessPlugin = async (component, raw) => {
    const command = raw as { action: string; projectId?: string }; peers.push(command.action)
    if (component === 'collaboration-workflow-server') return invokeWorkflow(observed.context.observe, 'test', database, raw, { subject: 'owner' }, peer)
    if (component === 'team-groups-server' && command.action === 'visible-groups') return { revision: 1, groups: member ? [{ id: 'team-a', myRole: 'owner' }] : [] }
    if (component === 'team-groups-server' && command.action === 'can-write') return { revision: 1, allowed: member, role: member ? 'owner' : 'member', capabilities: [] }
    if (component !== 'project-management-server' || command.action !== 'project.access.resolve') throw new Error('unexpected query peer')
    return { contractVersion: 1, subject: 'owner', projectId: command.projectId, teamId: 'team-a', projectRevision: 1, membershipRevision: 1, businessOwnerId: 'owner', access: member ? 'member' : 'none', visibility: 'team', rolesRevision: 0, roleIds: member ? ['owner'] : [], capabilities: member ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : [], permissions: { read: member, contribute: member, manage: member, loadContext: member } }
  }
  const workflow = (command: unknown) => { calls.push((command as { action: string }).action); return invokeWorkflow(observed.context.observe, 'test', database, command, { subject: 'owner' }, peer) }
  const config = (command: unknown) => { calls.push((command as { action: string }).action); return configuration.call(command, 'owner', peer) }
  const effective = (command: unknown) => { calls.push('task.configuration.effective'); return configuration.effective(command, 'owner', peer) }
  return { database, observed, workflow, config, effective, calls, peers, sql, revoke() { member = false }, resetCounts() { calls.length = 0; peers.length = 0; sql.length = 0 }, async close() { await observed.context.fiber.dispose(); await gateway.release(target, 5000); await gateway.close(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() } }
}
