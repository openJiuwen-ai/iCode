// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lockOperationKey, rows, tables, writeConnection } from './persistence.js'
import { createHash } from 'node:crypto'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ConnectionCheck, ConnectionList, ConnectionOperationReceipt, EnterpriseCommand, EnterpriseConnection, EnterpriseProvider, EnterpriseSystem } from '../contract.js'
import { fail } from './errors.js'
import { scmAdoptCredential, scmDeleteCredential, scmOperationDigest, scmStoreCredential, scmSystems, scmVerify } from './scm-peer.js'
import { TeamConnectionAccess } from './team-access.js'

export const teamConnectionDdl = [
  `CREATE TABLE IF NOT EXISTS team_connections (connection_id text PRIMARY KEY, team_id text NOT NULL, provider text NOT NULL, name text NOT NULL, project_ids jsonb NOT NULL, maintained_by text NOT NULL, updated_at text NOT NULL, instance text NOT NULL, account_id text NOT NULL, login text NOT NULL, revision integer NOT NULL, ciphertext text NOT NULL, last_check jsonb, UNIQUE(team_id,provider,name))`,
  `CREATE TABLE IF NOT EXISTS team_connection_operations (team_id text NOT NULL, subject text NOT NULL, operation_id text NOT NULL, request_digest text NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(team_id,subject,operation_id))`,
  `ALTER TABLE team_connections ALTER COLUMN ciphertext DROP NOT NULL`,
  `ALTER TABLE team_connections ADD COLUMN IF NOT EXISTS credential_id text`,
  `ALTER TABLE team_connection_operations ADD COLUMN IF NOT EXISTS provider text`,
  `CREATE TABLE IF NOT EXISTS team_credential_cleanups (credential_id text PRIMARY KEY, connection_id text NOT NULL, provider text NOT NULL, maintained_by text NOT NULL, attempts integer NOT NULL DEFAULT 0, last_error text, created_at timestamptz NOT NULL DEFAULT now())`,
]
export interface ConnectionRow { connection_id: string; team_id: string; provider: EnterpriseProvider; name: string; project_ids: string[]; maintained_by: string; updated_at: string; instance: string; account_id: string; login: string; revision: number; ciphertext: string | null; credential_id?: string | null; last_check?: ConnectionCheck | null }
export const credentialKeyOf = (row: Pick<ConnectionRow, 'connection_id' | 'credential_id'>): string => row.credential_id ?? row.connection_id
export const publicConnection = (row: ConnectionRow, canManage: boolean): EnterpriseConnection => ({ connectionId: row.connection_id, teamId: row.team_id, provider: row.provider, name: row.name, projectIds: row.project_ids, maintainedBy: row.maintained_by, updatedAt: row.updated_at, canManage, instance: row.instance, accountId: row.account_id, login: row.login, revision: row.revision, ...(row.last_check ? { lastCheck: row.last_check } : {}) })
const passedCheck = (): ConnectionCheck => ({ checkedAt: new Date().toISOString(), outcome: 'passed' })
export function canonical(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`; return JSON.stringify(value) }
const settle = (receipt: ConnectionOperationReceipt): ConnectionOperationReceipt => receipt.state === 'rejected' ? fail(
  receipt.code === 'connection-not-found' ? 404
  : receipt.code === 'connection-instance-invalid' ? 400
  : receipt.code === 'connection-instance-not-allowed' ? 403
  : receipt.code === 'connection-system-unavailable' ? 503
  : /^(team-member-required|connection-project-(owner-required|access-denied)|[a-z][a-z0-9-]{0,63}-access-denied)/.test(receipt.code) ? 403
  : /^[a-z][a-z0-9-]{0,63}-rate-limited/.test(receipt.code) ? 503
  : receipt.code.startsWith('connection-') ? 409 : 502, receipt.code) : receipt

export async function deployedSystems(call: CallBusinessPlugin): Promise<EnterpriseSystem[]> {
  return (await scmSystems(call)).map(system => ({ ...system, componentId: 'enterprise-connections-server' }))
}

const uuidDigest = (parts: unknown[]): string => {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return [digest.slice(0, 8), digest.slice(8, 12), `4${digest.slice(13, 16)}`, `${'89ab'[Number.parseInt(digest[16]!, 16) % 4]}${digest.slice(17, 20)}`, digest.slice(20, 32)].join('-')
}

const connectionIdOf = (teamId: string, subject: string, operationId: string): string =>
  uuidDigest([teamId, subject, operationId])

const stagedCredentialIdOf = (teamId: string, subject: string, operationId: string): string =>
  uuidDigest(['credential', teamId, subject, operationId])

async function drainCredentialCleanups(db: PluginDatabase, call: CallBusinessPlugin): Promise<void> {
  const pending = (await rows<{ credential_id: string; connection_id: string; provider: EnterpriseProvider; maintained_by: string }>(db, `SELECT credential_id,connection_id,provider,maintained_by FROM ${tables(db).cleanups} ORDER BY created_at LIMIT 50`,
  )).rows
  for (const item of pending) {
    try {
      await scmDeleteCredential(call, { connectionId: item.connection_id, credentialId: item.credential_id, provider: item.provider, maintainedBy: item.maintained_by })
      await rows(db, `DELETE FROM ${tables(db).cleanups} WHERE credential_id=$1`, [item.credential_id])
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
      await rows(db, `UPDATE ${tables(db).cleanups} SET attempts=attempts+1, last_error=$2 WHERE credential_id=$1`, [item.credential_id, reason])
    }
  }
}

export async function ensureCredentialAdopted(db: PluginDatabase, call: CallBusinessPlugin, row: Pick<ConnectionRow, 'connection_id'>): Promise<void> {
  const unlocked = (await rows<{ provider: EnterpriseProvider; instance: string; ciphertext: string | null; maintained_by: string; credential_id: string | null }>(db, `SELECT provider,instance,ciphertext,maintained_by,credential_id FROM ${tables(db).connections} WHERE connection_id=$1`,
    [row.connection_id],
  )).rows[0]
  if (!unlocked?.ciphertext) return
  const adoptedCredentialId = credentialKeyOf({ connection_id: row.connection_id, credential_id: unlocked.credential_id })
  try {
    await scmAdoptCredential(call, { connectionId: row.connection_id, credentialId: adoptedCredentialId, provider: unlocked.provider, instance: unlocked.instance, ciphertext: unlocked.ciphertext, maintainedBy: unlocked.maintained_by })
  } catch (cause) {
    if (cause instanceof Error && cause.message === 'connection-credential-invalid') fail(503, `${unlocked.provider}-credential-corrupt`)
    throw cause
  }
  const cleared = await rows<{ connection_id: string }>(db, `UPDATE ${tables(db).connections} SET ciphertext=NULL WHERE connection_id=$1 AND ciphertext=$2`, [row.connection_id, unlocked.ciphertext])
  if (!cleared.rowCount) {
    const latest = (await rows<{ credential_id: string | null }>(db, `SELECT credential_id FROM ${tables(db).connections} WHERE connection_id=$1`, [row.connection_id])).rows[0]
    if (!latest || credentialKeyOf({ connection_id: row.connection_id, credential_id: latest.credential_id }) !== adoptedCredentialId) {
      await rows(db, `INSERT INTO ${tables(db).cleanups}(credential_id,connection_id,provider,maintained_by) VALUES($1,$2,$3,$4) ${db.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE credential_id=credential_id' : 'ON CONFLICT (credential_id) DO NOTHING'}`,
        [adoptedCredentialId, row.connection_id, unlocked.provider, unlocked.maintained_by],
      )
      await drainCredentialCleanups(db, call)
    }
  }
}

export async function listConnections(db: PluginDatabase, call: CallBusinessPlugin, command: Extract<EnterpriseCommand, { action: 'connection.list' }>, access: TeamConnectionAccess): Promise<ConnectionList> {
  const systems = (await deployedSystems(call)).filter(system => !command.provider || system.provider === command.provider)
  return db.transaction(async tx => {
    await access.fence(tx)
    const grant = await access.member(), projects = await access.projects()
    if (command.projectId) await access.project(command.projectId)
    const filtered = command.query !== undefined || command.offset !== undefined || command.limit !== undefined
    const providerValues: Array<EnterpriseProvider | null> = systems.length > 0 ? systems.map(system => system.provider) : [null]
    const providerPlaceholders = providerValues.map((_, index) => `$${index + 2}`).join(',')
    const queryParam = `$${providerValues.length + 2}`
    const projectParam = `$${providerValues.length + 3}`
    const limitParam = `$${providerValues.length + 4}`
    const offsetParam = `$${providerValues.length + 5}`
    const result = await rows<ConnectionRow>(tx, `SELECT connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,last_check FROM ${tables(tx).connections} WHERE team_id=$1 AND provider IN (${providerPlaceholders}) AND (CAST(${queryParam} AS ${tx.dialect === 'mysql' ? 'CHAR' : 'TEXT'}) IS NULL OR ${tx.dialect === 'postgres' ? 'strpos' : 'instr'}(lower(name),lower(${queryParam}))>0 OR ${tx.dialect === 'postgres' ? 'strpos' : 'instr'}(lower(login),lower(${queryParam}))>0 OR ${tx.dialect === 'postgres' ? 'strpos' : 'instr'}(lower(instance),lower(${queryParam}))>0 OR ${tx.dialect === 'postgres' ? 'strpos' : 'instr'}(lower(provider),lower(${queryParam}))>0) AND (CAST(${projectParam} AS ${tx.dialect === 'mysql' ? 'CHAR' : 'TEXT'}) IS NULL OR ${tx.dialect === 'postgres' ? `project_ids ? ${projectParam}` : tx.dialect === 'mysql' ? `JSON_CONTAINS(project_ids, JSON_QUOTE(${projectParam}))` : `EXISTS (SELECT 1 FROM json_each(project_ids) WHERE value=${projectParam})`}) ORDER BY provider,name,connection_id${filtered ? ` LIMIT ${limitParam} OFFSET ${offsetParam}` : ''}`, [command.teamId, ...providerValues, command.query ?? null, command.projectId ?? null, ...(filtered ? [(command.limit ?? 20) + 1, command.offset ?? 0] : [])])
    await access.member()
    const limit = command.limit ?? 20, hasMore = filtered && result.rows.length > limit
    const owned = new Set(projects.filter(project => project.canManage).map(project => project.projectId))
    return { contractVersion: 2, teamId: command.teamId, systems, projects: projects.map(project => ({ ...project, canManage: grant.allowed || project.canManage })), canManage: grant.allowed || owned.size > 0, connections: (filtered ? result.rows.slice(0, limit) : result.rows).map(row => publicConnection(row, grant.allowed || row.project_ids.every(id => owned.has(id)))), ...(filtered ? { hasMore, ...(hasMore ? { nextOffset: (command.offset ?? 0) + limit } : {}) } : {}) }
  })
}
export async function loadConnection(db: PluginDatabaseTransaction, access: TeamConnectionAccess, connectionId: string, lock = false) {
  const row = (await rows<ConnectionRow>(db, `SELECT * FROM ${tables(db).connections} WHERE connection_id=$1 AND team_id=$2${lock && db.dialect !== 'sqlite' ? ' FOR UPDATE' : ''}`, [connectionId, access.teamId])).rows[0]
  return row ?? fail(404, 'connection-not-found')
}
export async function connectionReceipt(db: PluginDatabase, operationId: string, access: TeamConnectionAccess) {
  await access.member()
  const result = await rows<{receipt: ConnectionOperationReceipt}>(db, `SELECT receipt FROM ${tables(db).operations} WHERE team_id=$1 AND subject=$2 AND operation_id=$3`, [access.teamId, access.principal.subject, operationId])
  await access.member()
  return result.rows[0]?.receipt ?? fail(404, 'connection-operation-not-found')
}
type Mutation = Extract<EnterpriseCommand, { action: 'connection.connect-once' | 'connection.disconnect-once' }>
const MISSING_PROVIDER = '__missing__'
const knownRejection = /^(connection-(revision-conflict|not-found|account-mismatch|instance-changed|instance-invalid|instance-not-allowed|name-conflict|system-unavailable|project-owner-required|project-access-denied)|team-member-required|[a-z][a-z0-9-]{0,63}-(?:access-denied|rate-limited|unavailable|account-mismatch|credential-corrupt)(?::.*)?)$/
export async function mutateConnection(db: PluginDatabase, call: CallBusinessPlugin, command: Mutation, access: TeamConnectionAccess) {
  await access.member()
  const subject = access.principal.subject
  const loadOperation = async (tx: PluginDatabaseTransaction) =>
    (await rows<{ provider: string | null; request_digest: string; receipt: ConnectionOperationReceipt }>(tx, `SELECT provider,request_digest,receipt FROM ${tables(tx).operations} WHERE team_id=$1 AND subject=$2 AND operation_id=$3`,
      [access.teamId, subject, command.operationId],
    )).rows[0]
  const digestFor = async (operationProvider: string): Promise<string> =>
    operationProvider === MISSING_PROVIDER
      ? createHash('sha256').update(canonical(command)).digest('hex')
      : scmOperationDigest(call, operationProvider as EnterpriseProvider, canonical(command))
  const lockOperation = async (tx: PluginDatabaseTransaction) =>
    lockOperationKey(tx, JSON.stringify(['team-connection-operation', access.teamId, subject, command.operationId]))

  const savedOp = await loadOperation(db)
  if (savedOp) {
    const savedProvider = savedOp.provider ?? 'github'
    if (savedOp.request_digest !== await digestFor(savedProvider)) fail(409, 'connection-operation-conflict')
    if (savedOp.receipt.state !== 'pending') {
      await drainCredentialCleanups(db, call)
      return settle(savedOp.receipt)
    }
  }

  let provider: EnterpriseProvider
  if (command.action === 'connection.connect-once') {
    provider = command.provider
  } else if (savedOp) {
    provider = (savedOp.provider ?? 'github') as EnterpriseProvider
  } else {
    const existing = (await rows<{ provider: EnterpriseProvider }>(db, `SELECT provider FROM ${tables(db).connections} WHERE connection_id=$1 AND team_id=$2`, [command.connectionId, access.teamId])).rows[0]
    if (!existing) {
      const missingDigest = await digestFor(MISSING_PROVIDER)
      const outcome = await db.transaction(async tx => {
        await access.fence(tx); await lockOperation(tx)
        await access.member()
        const concurrent = await loadOperation(tx)
        if (concurrent) return { concurrent }
        const rejected: ConnectionOperationReceipt = { contractVersion: 2, teamId: access.teamId, operationId: command.operationId, state: 'rejected', code: 'connection-not-found' }
        await rows(tx, `INSERT INTO ${tables(tx).operations}(team_id,subject,operation_id,provider,request_digest,receipt) VALUES($1,$2,$3,$4,$5,$6)`,
          [access.teamId, subject, command.operationId, MISSING_PROVIDER, missingDigest, JSON.stringify(rejected)],
        )
        return { rejected }
      })
      if ('concurrent' in outcome && outcome.concurrent) {
        const concurrentProvider = outcome.concurrent.provider ?? 'github'
        if (outcome.concurrent.request_digest !== await digestFor(concurrentProvider)) fail(409, 'connection-operation-conflict')
        if (outcome.concurrent.receipt.state !== 'pending') {
          await drainCredentialCleanups(db, call)
          return settle(outcome.concurrent.receipt)
        }
        provider = concurrentProvider as EnterpriseProvider
      } else {
        return settle(outcome.rejected!)
      }
    } else {
      provider = existing.provider
    }
  }

  const system = (await deployedSystems(call)).find(item => item.provider === provider) ?? fail(503, 'connection-system-unavailable')
  const requestDigest = await digestFor(provider)
  const prior = async (tx: PluginDatabaseTransaction) => {
    const row = await loadOperation(tx)
    if (!row) return undefined
    const rowProvider = row.provider ?? 'github'
    if (rowProvider !== provider || row.request_digest !== requestDigest) fail(409, 'connection-operation-conflict')
    return row.receipt
  }
  const scope = async (tx: PluginDatabaseTransaction, lock = false) => {
    const target = command.connectionId ? await loadConnection(tx, access, command.connectionId, lock) : undefined
    if (target) {
      if (target.revision !== command.expectedRevision) fail(409, 'connection-revision-conflict')
      await access.manage(target.project_ids)
      if (target.provider !== provider) fail(409, 'connection-instance-changed')
    }
    if (command.action === 'connection.connect-once') {
      await access.manage(command.projectIds)
      if (!target && system.userConfigurableInstance === true && command.expectedInstance === undefined) fail(400, 'invalid-input: expectedInstance')
      if (target && !system.userConfigurableInstance && target.instance !== system.instance) fail(409, 'connection-instance-changed')
      if (command.expectedInstance !== undefined && (target ? command.expectedInstance !== target.instance : !system.userConfigurableInstance && command.expectedInstance !== system.instance)) fail(409, 'connection-instance-changed')
    }
    return target
  }
  const reserved = await db.transaction(async tx => {
    await access.fence(tx); await lockOperation(tx)
    await access.member()
    const previous = await prior(tx)
    if (previous) return previous
    const pending: ConnectionOperationReceipt = { contractVersion: 2, teamId: access.teamId, operationId: command.operationId, state: 'pending' }
    await rows(tx, `INSERT INTO ${tables(tx).operations}(team_id,subject,operation_id,provider,request_digest,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [access.teamId, subject, command.operationId, provider, requestDigest, JSON.stringify(pending)])
    return pending
  })
  if (reserved.state !== 'pending') {
    await drainCredentialCleanups(db, call)
    return settle(reserved)
  }
  let staged: { connectionId: string; credentialId: string } | undefined
  try {
    const target = await scope(db)
    let identity: { instance: string; accountId: string; login: string } | undefined
    if (command.action === 'connection.connect-once') {
      identity = await scmVerify(call, provider, target ? target.instance : command.expectedInstance, command.token)
      if (target && identity.instance !== target.instance) fail(409, 'connection-instance-changed')
      if (target && target.account_id !== identity.accountId) fail(409, 'connection-account-mismatch')
      const connectionId = target ? target.connection_id : connectionIdOf(access.teamId, subject, command.operationId)
      const credentialId = target ? stagedCredentialIdOf(access.teamId, subject, command.operationId) : connectionId
      await scmStoreCredential(call, { connectionId, credentialId, provider, instance: identity.instance, token: command.token, maintainedBy: subject })
      staged = { connectionId, credentialId }
    }
    const receipt = await db.transaction(async tx => {
      await access.fence(tx); await lockOperation(tx)
      const previous = await prior(tx)
      if (previous && previous.state !== 'pending') return previous
      const locked = await scope(tx, true)
      let receipt: ConnectionOperationReceipt
      if (command.action === 'connection.connect-once') {
        if (locked && locked.account_id !== identity!.accountId) fail(409, 'connection-account-mismatch')
        if (locked && locked.instance !== identity!.instance) fail(409, 'connection-instance-changed')
        const current = locked
        await lockOperationKey(tx, JSON.stringify(['team-connection-name', access.teamId, provider, command.name]))
        const named = (await rows<{connection_id: string}>(tx, `SELECT connection_id FROM ${tables(tx).connections} WHERE team_id=$1 AND provider=$2 AND name=$3`, [access.teamId, provider, command.name])).rows[0]
        if (named && named.connection_id !== current?.connection_id) fail(409, 'connection-name-conflict')
        const now = new Date().toISOString()
        const result = current
          ? await writeConnection<ConnectionRow>(tx, `UPDATE ${tables(tx).connections} SET name=$3,project_ids=$4,maintained_by=$5,updated_at=$6,login=$7,revision=revision+1,ciphertext=NULL,credential_id=$8,last_check=$9 WHERE connection_id=$1 AND team_id=$2`, [current.connection_id, access.teamId, command.name, JSON.stringify(command.projectIds), subject, now, identity!.login, staged!.credentialId, JSON.stringify(passedCheck())])
          : await writeConnection<ConnectionRow>(tx, `INSERT INTO ${tables(tx).connections}(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext,credential_id,last_check) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,NULL,$11,$12)`, [staged!.connectionId, access.teamId, provider, command.name, JSON.stringify(command.projectIds), subject, now, identity!.instance, identity!.accountId, identity!.login, staged!.credentialId, JSON.stringify(passedCheck())])
        if (current) {
          const retiredCredentialId = credentialKeyOf(current)
          if (retiredCredentialId !== staged!.credentialId) {
            await rows(tx, `INSERT INTO ${tables(tx).cleanups}(credential_id,connection_id,provider,maintained_by) VALUES($1,$2,$3,$4) ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE credential_id=credential_id' : 'ON CONFLICT (credential_id) DO NOTHING'}`, [retiredCredentialId, current.connection_id, current.provider, subject])
          }
        }
        receipt = { contractVersion: 2, teamId: access.teamId, operationId: command.operationId, state: 'committed', connection: publicConnection(result.rows[0]!, true) }
      } else {
        const lockedRow = locked!
        await rows(tx, `DELETE FROM ${tables(tx).connections} WHERE connection_id=$1 AND team_id=$2`, [lockedRow.connection_id, access.teamId])
        await rows(tx, `INSERT INTO ${tables(tx).cleanups}(credential_id,connection_id,provider,maintained_by) VALUES($1,$2,$3,$4) ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE credential_id=credential_id' : 'ON CONFLICT (credential_id) DO NOTHING'}`, [credentialKeyOf(lockedRow), lockedRow.connection_id, lockedRow.provider, subject])
        receipt = { contractVersion: 2, teamId: access.teamId, operationId: command.operationId, state: 'committed', connectionId: lockedRow.connection_id, disconnected: true }
      }
      await rows(tx, `UPDATE ${tables(tx).operations} SET receipt=$4 WHERE team_id=$1 AND subject=$2 AND operation_id=$3`, [access.teamId, subject, command.operationId, JSON.stringify(receipt)])
      return receipt
    })
    await drainCredentialCleanups(db, call)
    return settle(receipt)
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    if (!knownRejection.test(code)) throw cause
    let needsCleanupDrain = false
    const receipt = await db.transaction(async tx => {
      await lockOperation(tx)
      const previous = await prior(tx)
      if (previous && previous.state !== 'pending') return previous
      const rejected: ConnectionOperationReceipt = { contractVersion: 2, teamId: access.teamId, operationId: command.operationId, state: 'rejected', code }
      await rows(tx, `UPDATE ${tables(tx).operations} SET receipt=$4 WHERE team_id=$1 AND subject=$2 AND operation_id=$3`, [access.teamId, subject, command.operationId, JSON.stringify(rejected)])
      if (staged) {
        const active = await rows<{ connection_id: string }>(tx, `SELECT connection_id FROM ${tables(tx).connections} WHERE connection_id=$1 AND COALESCE(credential_id, connection_id)=$2`, [staged.connectionId, staged.credentialId])
        if (!active.rowCount) {
          await rows(tx, `INSERT INTO ${tables(tx).cleanups}(credential_id,connection_id,provider,maintained_by) VALUES($1,$2,$3,$4) ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE credential_id=credential_id' : 'ON CONFLICT (credential_id) DO NOTHING'}`, [staged.credentialId, staged.connectionId, provider, subject])
          needsCleanupDrain = true
        }
      }
      return rejected
    })
    if (needsCleanupDrain) await drainCredentialCleanups(db, call)
    return settle(receipt)
  }
}
