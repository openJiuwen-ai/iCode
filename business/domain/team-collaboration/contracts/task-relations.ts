// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface TaskRelationScope { projectId: string; taskId: string }
export interface TaskRelation { relatedTaskId: string; title: string; descriptionSummary?: string; status: 'not-started' | 'in-progress' | 'completed' | 'cancelled'; createdBy: string; createdAt: string }
export type TaskRelationCommand =
  | { contractVersion: 1; action: 'task.relation.add' | 'task.relation.remove'; scope: TaskRelationScope; input: { relatedTaskId: string }; operationId: string }
  | { contractVersion: 1; action: 'task.relation.list'; scope: TaskRelationScope; input: { limit: number; cursor?: string; query?: string; status?: TaskRelation['status']; createdBy?: string } }
export interface TaskRelationReceipt {
  contractVersion: 1; operationId: string; state: 'committed'; relatedTaskId: string
  effect: 'added' | 'removed' | 'unchanged'; changeSequences: Array<{ taskId: string; sequence: number }>
}
export interface TaskRelationPage { contractVersion: 1; relations: TaskRelation[]; nextCursor: string | null; hasMore: boolean }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v)
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(key => keys.includes(key))
export function checkedTaskRelationCommand(value: unknown): TaskRelationCommand {
  if (!object(value) || !exact(value,['contractVersion','action','scope','input','operationId']) || value.contractVersion !== 1 || !object(value.scope) || !exact(value.scope,['projectId','taskId']) || !id(value.scope.projectId) || !id(value.scope.taskId) || !object(value.input)) throw new Error('Invalid Task relation command')
  if (value.action === 'task.relation.list') {
    if (value.operationId !== undefined || !exact(value.input,['limit','cursor','query','status','createdBy']) || !Number.isSafeInteger(value.input.limit) || (value.input.limit as number) < 1 || (value.input.limit as number) > 100 || value.input.cursor !== undefined && (typeof value.input.cursor !== 'string' || value.input.cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value.input.cursor)) || value.input.query !== undefined && (typeof value.input.query !== 'string' || !value.input.query.trim() || value.input.query.length>240 || value.input.query.includes('\0')) || value.input.status !== undefined && !['not-started','in-progress','completed','cancelled'].includes(String(value.input.status)) || value.input.createdBy !== undefined && !id(value.input.createdBy)) throw new Error('Invalid Task relation page')
  } else if (!['task.relation.add','task.relation.remove'].includes(String(value.action)) || !id(value.operationId) || !exact(value.input,['relatedTaskId']) || !id(value.input.relatedTaskId) || value.input.relatedTaskId === value.scope.taskId) throw new Error('Select a different Task and an operation identity')
  return value as unknown as TaskRelationCommand
}
