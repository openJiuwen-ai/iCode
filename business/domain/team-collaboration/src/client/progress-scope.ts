// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkReportScope } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'

export function progressScope(command: unknown): (WorkReportScope & { operationId: string }) | undefined {
  const c = command as Record<string, unknown>
  if (!c || typeof c.projectId !== 'string' || typeof c.operationId !== 'string') return undefined
  const componentId = 'team-collaboration'
  let purpose: string, objects: Array<{ type: string; id: string }>
  if (['progress.add', 'question.add', 'result.submit'].includes(String(c.action)) && typeof c.taskId === 'string' && typeof c.nodeId === 'string') {
    purpose = 'task-node'; objects = [{ type: 'task', id: c.taskId }, { type: 'node', id: c.nodeId }]
  } else if (['mission.progress.add', 'mission.resource.save'].includes(String(c.action)) && typeof c.missionId === 'string') {
    purpose = 'mission-work'; objects = [{ type: 'mission', id: c.missionId }, ...(typeof c.nodeId === 'string' ? [{ type: 'node', id: c.nodeId }] : [])]
  } else if (c.action === 'project.work.update' && typeof c.workId === 'string') {
    purpose = 'project-stage'; objects = [{ type: 'project-work', id: c.workId }]
  } else if (['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.issue', 'release.confirm'].includes(String(c.action)) && typeof c.versionId === 'string') {
    purpose = c.action === 'release.plan' ? 'plan-version' : c.action === 'release.confirm' ? 'verify-feature' : c.action === 'release.record' ? 'prepare-release' : 'track-release'
    objects = [{ type: 'version', id: c.versionId }, ...(typeof c.featureId === 'string' ? [{ type: 'feature', id: c.featureId }] : []), ...(typeof c.releaseId === 'string' ? [{ type: 'release', id: c.releaseId }] : [])]
  } else return undefined
  return { projectId: c.projectId, operationId: c.operationId, business: { componentId, purpose, objects } }
}
