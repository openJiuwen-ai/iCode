// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedSourceRef, type SourceObservation, type SourceRef, type CurrentSource } from '@icode-teams/plugin-sdk/foundation/connection-vault'

export interface TaskSourceScope { projectId: string; taskId: string }
export interface TaskSourceLink {
  linkId: string; scope: TaskSourceScope; state: 'attached' | 'detached'
  adoptedScope: string; reason: string; requirementRevision: number; adoptedBy: string; adoptedAt: string
  observation: SourceObservation
  detached: { by: string; at: string; reason: string } | null
}
export interface TaskSourceSummary extends Omit<TaskSourceLink, 'observation'> {
  observation: Omit<SourceObservation, 'evidence'> & { evidence: Omit<SourceObservation['evidence'], 'text'> }
}
export type TaskSourceCommand =
  | { contractVersion: 1; action: 'task.source.attach'; scope: TaskSourceScope; operationId: string; input: { linkId: string; connectionId: string; sourceRef: SourceRef; shareScope: 'project-members'; adoptedScope: string; reason: string } }
  | { contractVersion: 1; action: 'task.source.detach'; scope: TaskSourceScope; operationId: string; input: { linkId: string; reason: string } }
  | { contractVersion: 1; action: 'task.source.get'; scope: TaskSourceScope; input: { linkId: string } }
  | { contractVersion: 1; action: 'task.source.current'; scope: TaskSourceScope; input: { linkId: string; connectionId: string } }
  | { contractVersion: 1; action: 'task.source.list'; scope: TaskSourceScope; input: { limit: number; cursor?: string } }
export interface TaskSourceReceipt { contractVersion: 1; operationId: string; state: 'committed'; linkId: string; effect: 'attached' | 'detached' | 'unchanged'; changeSequence: number | null }
export interface TaskSourcePage { contractVersion: 1; sources: TaskSourceSummary[]; hasMore: boolean; nextCursor: string | null }
export interface TaskSourceCurrent { contractVersion: 1; linkId: string; adoptedDigest: string; current: CurrentSource }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
const text = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).length <= max
export function checkedTaskSourceCommand(value: unknown): TaskSourceCommand {
  if (new TextEncoder().encode(JSON.stringify(value)).length > 32768) throw new Error('Task source command exceeds its fixed bound')
  if (!object(value) || !exact(value, ['contractVersion','action','scope','input','operationId']) || value.contractVersion !== 1 || !object(value.scope) || !exact(value.scope, ['projectId','taskId']) || !id(value.scope.projectId) || !id(value.scope.taskId) || !object(value.input)) throw new Error('Invalid Task source command')
  const input = value.input, write = value.action === 'task.source.attach' || value.action === 'task.source.detach'
  if (write ? !id(value.operationId) : value.operationId !== undefined) throw new Error('Task source writes require an original operation ID')
  if (value.action === 'task.source.attach') {
    if (!exact(input, ['linkId','connectionId','sourceRef','shareScope','adoptedScope','reason']) || !id(input.linkId) || !id(input.connectionId) || input.shareScope !== 'project-members' || !text(input.adoptedScope, 8192) || !text(input.reason, 4096)) throw new Error('Explicit source sharing, adoption scope and reason are required')
    checkedSourceRef(input.sourceRef)
  } else if (value.action === 'task.source.detach') {
    if (!exact(input, ['linkId','reason']) || !id(input.linkId) || !text(input.reason, 4096)) throw new Error('Invalid Task source detachment')
  } else if (value.action === 'task.source.get' || value.action === 'task.source.current') {
    if (!exact(input, value.action === 'task.source.current' ? ['linkId','connectionId'] : ['linkId']) || !id(input.linkId) || value.action === 'task.source.current' && !id(input.connectionId)) throw new Error('Invalid exact Task source read')
  } else if (value.action === 'task.source.list') {
    if (!exact(input, ['limit','cursor']) || !Number.isSafeInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 100 || input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(input.cursor))) throw new Error('Invalid bounded Task source page')
  } else throw new Error('Unsupported Task source action')
  return value as unknown as TaskSourceCommand
}
