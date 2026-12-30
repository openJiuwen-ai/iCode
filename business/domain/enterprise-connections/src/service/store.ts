// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tables, rows, writeConnection } from './persistence.js'
import { createHash, randomUUID } from 'node:crypto'
import type { BusinessPrincipal, PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedCommand, checkedObservation, isValidConnectorId, observationDigestPayload, type ConnectionCheck, type EnterpriseCommand, type ProviderCheckCode, type SourceObservation } from '../contract.js'
import { fail } from './errors.js'
import { scmAssertRepository, scmCheckCredential, scmCurrentSource, scmRepositories, scmResolveRepository, scmSources, scmSyncSources, scmVerify, type ScmConfiguredRepository } from './scm-peer.js'
import type { ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import { TeamConnectionAccess } from './team-access.js'
import { canonical, connectionReceipt, credentialKeyOf, ensureCredentialAdopted, listConnections, loadConnection, mutateConnection, publicConnection, teamConnectionDdl } from './team-configurations.js'
export { canonical } from './team-configurations.js'
export const ddl = [
  ...teamConnectionDdl,
  `CREATE TABLE IF NOT EXISTS team_source_observations (observation_id text PRIMARY KEY, team_id text NOT NULL, subject text NOT NULL, project_id text NOT NULL, operation_id text NOT NULL, request_digest text NOT NULL, body jsonb NOT NULL, UNIQUE(team_id, subject, project_id, operation_id))`,
]
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
async function projectAccess(call: CallBusinessPlugin, principal: BusinessPrincipal, teamId: string, projectId: string): Promise<void> {
  const value = await call('project-management-server', { action: 'project.access.resolve', projectId }) as Record<string, unknown>
  const permissions = value?.permissions as Record<string, unknown> | undefined
  if (!value || value.contractVersion !== 1 || value.subject !== principal.subject || value.teamId !== teamId || value.projectId !== projectId || value.access !== 'member' || !permissions || permissions.read !== true || permissions.contribute !== true) fail(403, 'project-member-contribution-required')
}
async function testConnection(call: CallBusinessPlugin, command: Extract<EnterpriseCommand, { action: 'connection.test' }>, access: TeamConnectionAccess) {
  const grant = await access.member()
  if (!grant.allowed) {
    const projects = await access.projects()
    if (!projects.some(project => project.canManage)) fail(403, 'connection-project-owner-required')
  }
  const identity = await scmVerify(call, command.provider, command.instance, command.token)
  return { contractVersion: 2 as const, provider: command.provider, instance: identity.instance, accountId: identity.accountId, login: identity.login, checkedAt: new Date().toISOString() }
}
const CHECK_FAILURE_SUFFIXES = new Set(['access-denied', 'rate-limited', 'unavailable', 'account-mismatch', 'credential-corrupt'])
const providerCheckFailure = (provider: string, message: string): ProviderCheckCode | undefined => {
  if (!isValidConnectorId(provider)) return undefined
  const prefix = `${provider}-`
  if (!message.startsWith(prefix)) return undefined
  const suffix = message.slice(prefix.length).split(':', 1)[0] ?? ''
  return CHECK_FAILURE_SUFFIXES.has(suffix) ? `${provider}-${suffix}` as ProviderCheckCode : undefined
}
export async function dispatch(database: PluginDatabase, call: CallBusinessPlugin | undefined, command: EnterpriseCommand, principal: BusinessPrincipal): Promise<unknown> {
  if (!call) fail(503, 'team-authorization-unavailable')
  const access = new TeamConnectionAccess(call, principal, command.teamId)
  await access.member()
  if (command.action === 'connection.list') return listConnections(database, call, command, access)
  if (command.action === 'connection.operation.get') return connectionReceipt(database, command.operationId, access)
  if (command.action === 'connection.connect-once' || command.action === 'connection.disconnect-once') return mutateConnection(database, call, command, access)
  if (command.action === 'connection.test') return testConnection(call, command, access)
  if ('projectId' in command) await projectAccess(call, principal, command.teamId, command.projectId)
  if (command.action === 'source.observation.get') {
    const result = await rows<{ body: SourceObservation }>(database, `SELECT body FROM ${tables(database).observations} WHERE observation_id=$1 AND team_id=$2 AND project_id=$3`, [command.observationId, command.teamId, command.projectId])
    await projectAccess(call, principal, command.teamId, command.projectId)
    return result.rows[0]?.body ?? fail(404, 'source-observation-not-found')
  }
  const connection = await loadConnection(database, access, command.connectionId)
  const custody = { connectionId: connection.connection_id, credentialId: credentialKeyOf(connection), provider: connection.provider, instance: connection.instance }
  if (command.action === 'connection.check') {
    await access.manage(connection.project_ids)
    if (connection.revision !== command.expectedRevision) fail(409, 'connection-revision-conflict')
    let check: ConnectionCheck
    try {
      await ensureCredentialAdopted(database, call, connection)
      const result = await scmCheckCredential(call, { ...custody, expectedAccountId: connection.account_id })
      check = result.outcome === 'passed' ? { checkedAt: result.checkedAt, outcome: 'passed' } : { checkedAt: result.checkedAt, outcome: 'failed', code: result.code! }
    } catch (cause) {
      const code = providerCheckFailure(connection.provider, cause instanceof Error ? cause.message : '')
      if (!code) throw cause
      check = { checkedAt: new Date().toISOString(), outcome: 'failed', code }
    }
    return database.transaction(async tx => {
      await access.fence(tx)
      const latest = await loadConnection(tx, access, command.connectionId, true)
      if (latest.revision !== connection.revision) fail(409, 'connection-changed-during-request')
      await access.manage(latest.project_ids)
      const result = await writeConnection<import('./team-configurations.js').ConnectionRow>(tx, `UPDATE ${tables(tx).connections} SET last_check=$3 WHERE connection_id=$1 AND team_id=$2`, [command.connectionId, command.teamId, JSON.stringify(check)])
      return publicConnection(result.rows[0]!, true)
    })
  }
  await access.use(command.projectId, connection.project_ids)
  await ensureCredentialAdopted(database, call, connection)
  const recheck = async (manage = false) => database.transaction(async tx => { await access.fence(tx); const latest = await loadConnection(tx, access, command.connectionId, true); if (latest.revision !== connection.revision) fail(409, 'connection-changed-during-request'); if (manage) await access.manage(latest.project_ids); else await access.use(command.projectId, latest.project_ids) })
  const readProjectRepository = async (projectId: string) => {
    const result = await call('project-management-server', { action: 'project.get', projectId }) as ProjectRead
    if (result?.contractVersion !== 1 || result.subject !== principal.subject || result.project?.projectId !== projectId || result.project.teamId !== command.teamId || result.permissions?.read !== true || !Array.isArray(result.project.repositories)) fail(502, 'project-repository-response-invalid')
    const repositories = result.project.repositories
    const selected = 'projectRepositoryId' in command ? command.projectRepositoryId : undefined
    return (selected ? repositories.find(r => r.repositoryId === selected) : repositories.length === 1 ? repositories[0] : undefined) ?? fail(409, '请选择当前项目的一个仓库')
  }
  let sourceRepositories: string | undefined
  let sourceRepositoryList: readonly ScmConfiguredRepository[] | undefined
  const recheckSourceRepositories = async () => {
    if (sourceRepositories !== undefined && canonical((await access.project(command.projectId)).project.repositories) !== sourceRepositories) fail(409, 'project-repository-changed-during-request')
  }
  if (command.action === 'source.list' || command.action === 'source.current' || command.action === 'source.observe') {
    const repositories = (await access.project(command.projectId)).project.repositories
    if (!Array.isArray(repositories)) fail(502, 'project-repository-response-invalid')
    sourceRepositories = canonical(repositories)
    sourceRepositoryList = repositories as readonly ScmConfiguredRepository[]
    const expected = command.action === 'source.list' ? command.repositoryId : command.sourceRef.repositoryId
    await scmAssertRepository(call, { ...custody, repositoryId: expected, repositories: sourceRepositoryList })
  }
  if (command.action === 'repository.list') { await access.manage(connection.project_ids); const result = await scmRepositories(call, { ...custody, page: command.page }); await recheck(true); return result }
  if (command.action === 'repository.resolve') {
    const configured = await readProjectRepository(command.projectId)
    const result = await scmResolveRepository(call, { ...custody, configured })
    await recheck(); await projectAccess(call, principal, command.teamId, command.projectId)
    if (canonical(await readProjectRepository(command.projectId)) !== canonical(configured)) fail(409, '项目仓库已变更，请重新读取')
    return result
  }
  if (command.action === 'source.list') { const result = await scmSources(call, { ...custody, repositoryId: command.repositoryId, page: command.page, repositories: sourceRepositoryList }); await recheck(); await recheckSourceRepositories(); await projectAccess(call, principal, command.teamId, command.projectId); return result }
  if (command.action === 'source.sync-list') {
    if (connection.revision !== command.connectionRevision) fail(409, 'connection-changed-during-sync')
    const configured = await readProjectRepository(command.projectId)
    const repository = await scmResolveRepository(call, { ...custody, configured })
    if (repository.repositoryId !== command.repositoryId) fail(409, 'project-repository-changed-during-sync')
    const result = await scmSyncSources(call, { ...custody, repositoryId: repository.repositoryId, page: command.page, repositoryPath: repository.fullName })
    await recheck(); await projectAccess(call, principal, command.teamId, command.projectId)
    if (canonical(await readProjectRepository(command.projectId)) !== canonical(configured)) fail(409, 'project-repository-changed-during-sync')
    return result
  }
  let syncRepository: ProjectRead['project']['repositories'][number] | undefined
  let syncRepositoryPath: string | undefined
  if (command.action === 'source.sync-observe') {
    if (connection.revision !== command.connectionRevision) fail(409, 'connection-changed-during-sync')
    syncRepository = await readProjectRepository(command.projectId)
    const repository = await scmResolveRepository(call, { ...custody, configured: syncRepository })
    if (repository.repositoryId !== command.sourceRef.repositoryId) fail(409, 'project-repository-changed-during-sync')
    syncRepositoryPath = repository.fullName
  }
  const current = await scmCurrentSource(call, {
    ...custody,
    sourceRef: command.sourceRef,
    ...(syncRepositoryPath !== undefined ? { repositoryPath: syncRepositoryPath } : {}),
    ...(sourceRepositoryList !== undefined ? { repositories: sourceRepositoryList } : {}),
  })
  await recheck(); await projectAccess(call, principal, command.teamId, command.projectId)
  await recheckSourceRepositories()
  if (syncRepository && canonical(await readProjectRepository(command.projectId)) !== canonical(syncRepository)) fail(409, 'project-repository-changed-during-sync')
  if (command.action === 'source.current') return current
  const requestDigest = digest({ sourceRef: command.sourceRef, connectionId: command.connectionId, shareScope: command.shareScope, ...(command.action === 'source.sync-observe' ? { action: command.action, connectionRevision: command.connectionRevision } : {}) })
  const observation: SourceObservation = { ...current, observationId: randomUUID(), digest: createHash('sha256').update(observationDigestPayload(current)).digest('hex'), observedAt: current.checkedAt, sharing: { projectId: command.projectId, scope: 'project-members', authorizedBy: principal.subject } }
  checkedObservation(observation)
  return database.transaction(async tx => {
    await access.fence(tx); const locked = await loadConnection(tx, access, command.connectionId, true); if (locked.revision !== connection.revision) fail(409, 'connection-changed-during-request'); await access.use(command.projectId, locked.project_ids); await recheckSourceRepositories()
    if (syncRepository && canonical(await readProjectRepository(command.projectId)) !== canonical(syncRepository)) fail(409, 'project-repository-changed-during-sync')
    await rows(tx, `INSERT INTO ${tables(tx).observations} (observation_id, subject, project_id, operation_id, request_digest, body, team_id) VALUES ($1,$2,$3,$4,$5,$6,$7) ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE observation_id=observation_id' : 'ON CONFLICT (team_id, subject, project_id, operation_id) DO NOTHING'}`, [observation.observationId, principal.subject, command.projectId, command.operationId, requestDigest, JSON.stringify(observation), command.teamId])
    const saved = await rows<{ request_digest: string; body: SourceObservation }>(tx, `SELECT request_digest, body FROM ${tables(tx).observations} WHERE subject = $1 AND project_id = $2 AND operation_id = $3 AND team_id=$4`, [principal.subject, command.projectId, command.operationId, command.teamId])
    if (saved.rows[0]?.request_digest !== requestDigest) fail(409, 'operation-id-reused')
    return saved.rows[0].body
  })
}
export function invokeEnterprise(observe: { run<T>(name: string, attributes: Record<string, string>, body: (operation: { result(value: Record<string, string>): void }) => Promise<T>): Promise<T> }, version: string, database: PluginDatabase, value: unknown, principal?: BusinessPrincipal, call?: CallBusinessPlugin): Promise<unknown> {
  const command = checkedCommand(value)
  if (!principal?.subject) fail(401, 'authentication-required')
  return observe.run(`enterprise-connections.${command.action}`, { componentId: 'enterprise-connections-server', version, 'business.scope': 'enterprise-connections' }, async operation => { const result = await dispatch(database, call ?? fail(503, 'team-authorization-unavailable'), command, principal!); operation.result({ action: command.action, outcome: 'returned' }); return result })
}
