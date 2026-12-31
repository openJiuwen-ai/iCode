// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, tableName, jsonField } from '../portable.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { ReleaseAssociationCommand, ReleaseAssociationTarget, ReleaseSessionAssociation, ReleaseVersion, VersionPlan } from '../../shared/releases/contract.js'
import { reject } from '../../shared/releases/validation.js'

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value) ?? reject(400, 'invalid-json', 'association requires JSON')
}
async function version(db: PluginDatabaseTransaction, projectId: string, versionId: string): Promise<ReleaseVersion> {
  const rows = await runSql<{ body: ReleaseVersion }>(db, `SELECT body FROM ${tableName(db,'release_versions')} WHERE project_id=$1 AND version_id=$2`, [projectId, versionId])
  return rows.rows[0]?.body ?? reject(404, 'version-not-found', 'version not found')
}
function scope(current: ReleaseVersion, target: ReleaseAssociationTarget) {
  const release = target.releaseId ? current.releases.find(item => item.releaseId === target.releaseId) ?? reject(404, 'release-not-found', 'release not found') : undefined
  if ((target.jobKind === 'track-release' || target.jobKind === 'verify-feature') && !release) reject(400, 'release-target-required', 'tracking requires an exact published release')
  if ((target.jobKind === 'plan-version' || target.jobKind === 'prepare-release') && (release || target.featureId)) reject(400, 'version-target-required', 'planning and preparation target the version')
  if (target.jobKind === 'verify-feature' && !target.featureId) reject(400, 'feature-target-required', 'feature verification requires an exact feature')
  const plan = release?.plan ?? current.plan
  const feature = target.featureId ? plan.features.find(item => item.featureId === target.featureId) ?? reject(404, 'feature-not-found', 'feature not in selected scope') : undefined
  return { plan, release, feature }
}
function responsible(current: ReleaseVersion, target: ReleaseAssociationTarget, subject: string): boolean {
  const { plan, feature } = scope(current, target)
  const assigned = (value: Pick<VersionPlan, 'ownerId' | 'participantIds'>) => value.ownerId === subject || value.participantIds?.includes(subject) === true
  return assigned(plan) || Boolean(feature && assigned(feature))
}
function authorize(current: ReleaseVersion, root: ReleaseSessionAssociation, subject: string) {
  if (root.actorId !== subject) reject(403, 'association-actor-required', 'local work association belongs to another account')
  if (!responsible(current, root.target, subject)) reject(403, 'work-responsibility-required', 'version or feature Owner or designated participant required')
}
async function historical(db: PluginDatabaseTransaction, current: ReleaseVersion, revision: number): Promise<ReleaseVersion> {
  if (revision === current.revision) return current
  const rows = await runSql<{ result: { version: ReleaseVersion } }>(db, `SELECT result FROM ${tableName(db,'release_operations')} WHERE project_id=$1 AND ${jsonField(db,'result','version.versionId')}=$2 AND (${jsonField(db,'result','version.revision')})${db.dialect==='postgres' ? '::integer' : ''}=$3`, [current.projectId, current.versionId, revision])
  return rows.rows[0]?.result.version ?? reject(409, 'context-revision-unavailable', 'the exact historical version context is unavailable')
}
async function load(db: PluginDatabaseTransaction, command: { projectId: string; versionId: string; associationId: string }): Promise<ReleaseSessionAssociation | undefined> {
  const rows = await runSql<{ body: ReleaseSessionAssociation }>(db, `SELECT body FROM ${tableName(db,'release_session_associations')} WHERE project_id=$1 AND version_id=$2 AND association_id=$3`, [command.projectId, command.versionId, command.associationId])
  return rows.rows[0]?.body
}
export async function callReleaseAssociation(database: PluginDatabase, command: ReleaseAssociationCommand, subject: string): Promise<unknown> {
  return database.transaction(async tx => {
    await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtext($1), 18743)', [command.projectId])
    const current = await version(tx, command.projectId, command.versionId)
    if (command.action === 'release.association.list') {
      const rows = await runSql<{ association_id: string; target: ReleaseAssociationTarget; revision: number; updated_at: string; attempt_count: number }>(tx, `SELECT association_id,target,revision,updated_at,attempt_count FROM ${tableName(tx,'release_session_associations')} WHERE project_id=$1 AND version_id=$2 AND actor_id=$3 ORDER BY updated_at DESC,association_id`, [command.projectId, command.versionId, subject])
      const visible = rows.rows.filter(row => responsible(current, row.target, subject))
      const offset = command.offset ?? 0, limit = command.limit ?? 20
      return { contractVersion: 1, total: visible.length, offset, limit, associations: visible.slice(offset, offset + limit).map(row => ({ associationId: row.association_id, revision: row.revision, target: row.target, updatedAt: row.updated_at, attemptCount: row.attempt_count, evidence: 'client-reported' })) }
    }
    let root = await load(tx, command)
    if (root) authorize(current, root, subject)
    if (command.action === 'release.association.get') return root ?? reject(404, 'association-not-found', 'work association not found')
    if (!root && command.action === 'release.association.reconcile') reject(404, 'association-not-found', 'work association not found')
    if (command.action === 'release.association.record') {
      if (!responsible(current, command.target, subject)) reject(403, 'work-responsibility-required', 'version or feature Owner or designated participant required')
      if (root && canonical(root.target) !== canonical(command.target)) reject(409, 'association-target-conflict', 'a stable work target cannot be changed')
      if (command.receipt.receiptSubject !== subject) reject(403, 'receipt-subject-conflict', 'reported receipt account differs from authenticated account')
    }
    const existing = await runSql<{ request: unknown; result: ReleaseSessionAssociation }>(tx, `SELECT request,result FROM ${tableName(tx,'release_operations')} WHERE project_id=$1 AND actor_id=$2 AND operation_id=$3`, [command.projectId, subject, command.operationId])
    if (existing.rowCount) {
      if (canonical(existing.rows[0].request) !== canonical(command)) reject(409, 'operation-content-conflict', 'operation identity already used with different content')
      return existing.rows[0].result
    }
    if ((root?.revision ?? 0) !== command.expectedRevision) reject(409, 'revision-conflict', 'work association revision changed')
    const at = new Date().toISOString()
    if (command.action === 'release.association.record') {
      const receipt = command.receipt
      if (receipt.localReference.requestId !== receipt.requestId) reject(409, 'receipt-request-conflict', 'local handle and reported request differ')
      if (root) {
        if (root.clientNodeId !== receipt.localReference.clientNodeId) reject(409, 'client-reference-conflict', 'reported local client reference cannot be rebound')
        if (receipt.mode.kind !== 'continue' || receipt.mode.associationId !== root.associationId || !root.attempts.some(attempt => attempt.requestId === (receipt.mode as { receiptId: string }).receiptId)) reject(409, 'continuation-conflict', 'continuation must reference this association and an original receipt')
      } else {
        if (receipt.mode.kind !== 'new') reject(409, 'continuation-association-missing', 'continuation requires the original stable association')
        const count = await runSql<{ total: number }>(tx, `SELECT count(*)${tx.dialect==='postgres' ? '::integer' : ''} AS total FROM ${tableName(tx,'release_session_associations')} WHERE project_id=$1 AND version_id=$2 AND actor_id=$3`, [command.projectId, command.versionId, subject])
        if (count.rows[0].total >= 200) reject(409, 'association-capacity', 'version work association capacity reached')
        root = { contractVersion: 1, projectId: command.projectId, versionId: command.versionId, associationId: command.associationId, actorId: subject, clientNodeId: receipt.localReference.clientNodeId,
          purpose: 'release-tracking', target: command.target, revision: 0, attempts: [], reports: [], createdAt: at, updatedAt: at,
          verification: { nativeSession: 'unverified', release: 'unverified', featureUsage: 'unverified' } }
      }
      if (root.attempts.length >= 100) reject(409, 'attempt-capacity', 'work attempt capacity reached')
      const duplicate = await runSql(tx, `SELECT 1 FROM ${tableName(tx,'release_session_requests')} WHERE project_id=$1 AND actor_id=$2 AND request_id=$3`, [command.projectId, subject, receipt.requestId])
      if (duplicate.rowCount) reject(409, 'request-already-associated', 'local request already belongs to a work attempt; replay its operation or reconcile it')
      const previous = await historical(tx, current, receipt.context.versionRevision)
      scope(previous, command.target)
      root.attempts.push({ ...receipt, createdAt: at, evidence: 'client-reported', snapshot: { version: previous } })
      await runSql(tx, `INSERT INTO ${tableName(tx,'release_session_requests')} (project_id,actor_id,request_id,association_id) VALUES ($1,$2,$3,$4)`, [command.projectId, subject, receipt.requestId, command.associationId])
    } else {
      const value = root ?? reject(404, 'association-not-found', 'work association not found')
      const report = command.report
      const attempt = value.attempts.find(attempt => attempt.requestId === report.requestId) ?? reject(404, 'attempt-not-found', 'original work attempt not found')
      if (attempt.requestDigest !== report.requestDigest || attempt.materialsDigest !== report.materialsDigest) reject(409, 'receipt-digest-conflict', 'reconciliation must refer to the original request and material')
      if (value.reports.some(item => item.reportId === report.reportId)) reject(409, 'report-exists', 'immutable report identity already exists')
      if (value.reports.length >= 200) reject(409, 'report-capacity', 'work report capacity reached')
      value.reports.push({ ...report, createdAt: at, evidence: 'client-reported' })
    }
    const result = root ?? reject(404, 'association-not-found', 'work association not found')
    result.revision += 1; result.updatedAt = at
    if (Buffer.byteLength(JSON.stringify(result)) > 500_000) reject(409, 'association-size-capacity', 'work association size capacity reached')
    await runSql(tx, `INSERT INTO ${tableName(tx,'release_session_associations')} (project_id,version_id,association_id,actor_id,target,revision,attempt_count,body,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ${tx.dialect==='mysql' ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT(project_id,version_id,association_id) DO UPDATE SET'} revision=${tx.dialect==='mysql' ? 'VALUES(revision)' : 'EXCLUDED.revision'},attempt_count=${tx.dialect==='mysql' ? 'VALUES(attempt_count)' : 'EXCLUDED.attempt_count'},body=${tx.dialect==='mysql' ? 'VALUES(body)' : 'EXCLUDED.body'},updated_at=${tx.dialect==='mysql' ? 'VALUES(updated_at)' : 'EXCLUDED.updated_at'}`, [result.projectId, result.versionId, result.associationId, subject, JSON.stringify(result.target), result.revision, result.attempts.length, JSON.stringify(result), at])
    await runSql(tx, `INSERT INTO ${tableName(tx,'release_operations')} (project_id,actor_id,operation_id,request,result) VALUES ($1,$2,$3,$4,$5)`, [command.projectId, subject, command.operationId, JSON.stringify(command), JSON.stringify(result)])
    return JSON.parse(JSON.stringify(result)) as ReleaseSessionAssociation
  })
}
