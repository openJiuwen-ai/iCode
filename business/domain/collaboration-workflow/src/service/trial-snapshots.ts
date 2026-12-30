// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName } from './database.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { DraftTrialSnapshot, WorkflowCommand } from '../contract.js'
import { authorizeProject } from './authorization.js'
import { canonical, sha256 } from '../shared/source.js'
import { validateSource } from '../shared/validate.js'

export const trialSnapshotDdl = [`CREATE TABLE IF NOT EXISTS trial_snapshots (
  project_id text NOT NULL, snapshot_id text NOT NULL, operation_id text NOT NULL,
  digest text NOT NULL, record jsonb NOT NULL, PRIMARY KEY(project_id,snapshot_id), UNIQUE(project_id,operation_id))`]
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
export async function trialSnapshot(database: PluginDatabase, command: Extract<WorkflowCommand, { action: 'trial.snapshot.create' | 'trial.snapshot.read' }>, subject: string, call: CallBusinessPlugin): Promise<DraftTrialSnapshot> {
  await authorizeProject(call, subject, command.teamId, command.projectId, 'member')
  if (command.action === 'trial.snapshot.read') {
    const result = await workflowQuery<{ record: DraftTrialSnapshot }>(database, `SELECT record FROM ${tableName(database,'trial_snapshots')} WHERE project_id=$1 AND snapshot_id=$2`, [command.projectId, command.snapshotId])
    if (!result.rows[0] || result.rows[0].record.teamId !== command.teamId) return fail(404, 'draft trial snapshot not found')
    return result.rows[0].record
  }
  const checked = validateSource(command.source, command.manifest)
  if (!checked.valid) return fail(422, 'draft source and manifest validation failed')
  const digest = sha256(canonical({ ...command, subject }))
  return database.transaction(async tx => {
    await workflowLock(tx, `workflow-trial:${command.projectId}`)
    const prior = await workflowQuery<{ digest: string; record: DraftTrialSnapshot }>(tx, `SELECT digest,record FROM ${tableName(tx,'trial_snapshots')} WHERE project_id=$1 AND (snapshot_id=$2 OR operation_id=$3)`, [command.projectId, command.snapshotId, command.operationId])
    if (prior.rows.length) {
      if (prior.rows.length !== 1 || prior.rows[0].digest !== digest) return fail(409, 'draft trial snapshot or operation already has different immutable content')
      return prior.rows[0].record
    }
    const record: DraftTrialSnapshot = { contractVersion: 1, projectId: command.projectId, teamId: command.teamId, snapshotId: command.snapshotId, operationId: command.operationId, source: command.source, manifest: checked.manifest, createdBy: subject, createdAt: new Date().toISOString() }
    await workflowQuery(tx, `INSERT INTO ${tableName(tx,'trial_snapshots')}(project_id,snapshot_id,operation_id,digest,record) VALUES ($1,$2,$3,$4,$5)`, [command.projectId, command.snapshotId, command.operationId, digest, JSON.stringify(record)])
    return record
  })
}
