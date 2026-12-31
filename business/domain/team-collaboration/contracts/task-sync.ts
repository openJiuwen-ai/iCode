// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type TaskSyncCommand = { contractVersion: 1 } & (
  | { action: 'task.sync.connections' | 'task.sync.latest'; scope: { projectId: string }; input: Record<string, never> }
  | { action: 'task.sync.start'; scope: { projectId: string }; input: { jobId: string; projectRepositoryId?: string; connectionId: string; connectionRevision: number } }
  | { action: 'task.sync.status' | 'task.sync.cancel' | 'task.sync.retry'; scope: { projectId: string }; input: { jobId: string } }
  | { action: 'task.sync-source.get'; scope: { projectId: string; taskId: string }; input: { includeBody: boolean } }
)
export interface TaskSyncConnection { connectionId: string; name: string; login: string; instance: string; revision: number }
export interface TaskSyncStatus {
  contractVersion: 1; jobId: string; projectId: string; state: 'running' | 'complete' | 'cancelled'; page: number
  created: number; updated: number; unchanged: number
  background: { jobId: string; state: 'queued' | 'running' | 'complete' | 'failed' | 'cancelled'; failure?: string | null }
}
const invalid = (): never => { throw new Error('invalid synchronization command') }
const object = (value: unknown): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? invalid() : value as Record<string, unknown>
const shape = (value: Record<string, unknown>, keys: string[]) => { if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) invalid() }
const id = (value: unknown) => { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) invalid() }
export function checkedTaskSyncCommand(value: unknown): TaskSyncCommand {
  const command = object(value); shape(command, ['contractVersion', 'action', 'scope', 'input'])
  if (command.contractVersion !== 1 || typeof command.action !== 'string') invalid()
  const scope = object(command.scope), input = object(command.input)
  if (command.action === 'task.sync-source.get') {
    shape(scope, ['projectId', 'taskId']); id(scope.projectId); id(scope.taskId); shape(input, ['includeBody']); if (typeof input.includeBody !== 'boolean') invalid()
  } else {
    shape(scope, ['projectId']); id(scope.projectId)
    if (command.action === 'task.sync.connections' || command.action === 'task.sync.latest') shape(input, [])
    else if (command.action === 'task.sync.start') { shape(input, ['jobId', 'connectionId', 'connectionRevision', ...(input.projectRepositoryId === undefined ? [] : ['projectRepositoryId'])]); if (input.projectRepositoryId !== undefined) id(input.projectRepositoryId); id(input.jobId); id(input.connectionId); if (!Number.isSafeInteger(input.connectionRevision) || Number(input.connectionRevision) < 1) invalid() }
    else if (command.action === 'task.sync.status' || command.action === 'task.sync.cancel' || command.action === 'task.sync.retry') { shape(input, ['jobId']); id(input.jobId) }
    else invalid()
  }
  return command as unknown as TaskSyncCommand
}
