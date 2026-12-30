// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { PublishedTemplate, WorkflowCommand } from '../../../domain/collaboration-workflow/contracts/contract.js'

export async function seedLegacyWorkflow(database: PluginDatabase, input: Extract<WorkflowCommand, { action: 'template.publish' }>, subject: string): Promise<PublishedTemplate> {
  const record: PublishedTemplate = { contractVersion: 1, teamId: input.teamId, ...(input.projectId ? { projectId: input.projectId } : {}), template: input.template, revision: input.expectedRevision + 1, source: input.source, manifest: input.manifest, publishedBy: subject, publishedAt: '2026-11-07T00:00:00.000Z' }
  const prefix = input.projectId ? 'project_' : '', column = input.projectId ? 'project_id' : 'team_id', scope = input.projectId ?? input.teamId
  await database.transaction(async tx => {
    await tx.query(`INSERT INTO ${prefix}templates(${column},id,revision) VALUES($1,$2,$3) ON CONFLICT(${column},id) DO UPDATE SET revision=GREATEST(${prefix}templates.revision,EXCLUDED.revision)`, [scope, record.template.id, record.revision])
    await tx.query(`INSERT INTO ${prefix}template_versions(${column},id,version,record) VALUES($1,$2,$3,$4::jsonb)`, [scope, record.template.id, record.template.version, JSON.stringify(record)])
    await tx.query(`INSERT INTO ${prefix}operations(${column},operation_id,digest,record) VALUES($1,$2,'historical-fixture',$3::jsonb)`, [scope, input.operationId, JSON.stringify(record)])
  })
  return record
}
