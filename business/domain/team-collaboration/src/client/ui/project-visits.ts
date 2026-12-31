// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiRequestIdentity } from '@icode-teams/plugin-sdk/ui/workspace'

export interface ProjectVisit { projectId: string; visitedAt: string }
const key = (identity: UiRequestIdentity, teamId: string) => `teams.project-visits.v1:${JSON.stringify([identity.subject, identity.serviceBindingId, teamId])}`

export function readProjectVisits(identity: UiRequestIdentity, teamId: string, storage: Pick<Storage, 'getItem'> = localStorage): ProjectVisit[] {
  const raw = storage.getItem(key(identity, teamId))
  if (raw === null) return []
  const value = JSON.parse(raw) as { schema?: unknown; visits?: ProjectVisit[] }
  if (!value || value.schema !== 1 || !Array.isArray(value.visits) || value.visits.length > 12 || new Set(value.visits.map(visit => visit?.projectId)).size !== value.visits.length || value.visits.some(visit => !visit || typeof visit.projectId !== 'string' || !visit.projectId || typeof visit.visitedAt !== 'string' || !Number.isFinite(Date.parse(visit.visitedAt)))) throw new Error('项目访问记录损坏')
  return value.visits.toSorted((a, b) => Date.parse(b.visitedAt) - Date.parse(a.visitedAt))
}

export function recordProjectVisit(identity: UiRequestIdentity, teamId: string, projectId: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage, now = new Date().toISOString()) {
  const visits = readProjectVisits(identity, teamId, storage)
  if (!projectId || !Number.isFinite(Date.parse(now))) throw new Error('项目访问记录无效')
  storage.setItem(key(identity, teamId), JSON.stringify({ schema: 1, visits: [{ projectId, visitedAt: now }, ...visits.filter(visit => visit.projectId !== projectId)].slice(0, 12) }))
}
