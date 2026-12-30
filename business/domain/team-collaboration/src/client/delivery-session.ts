// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { DeliveryCommand } from '../../contracts/commands.js'
import { checkedDeliveryCommand } from '../../contracts/commands.js'
import type { OperationReceipt, TaskSessionAssociation } from '../../contracts/contract.js'
import type { WorkLaunchAuthority, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { workServiceBinding, workAuthority, requireReceiptAuthority } from './work-authority.js'

export interface AttachDeliverySession { action: 'delivery.session.attach'; projectId: string; taskId: string; nodeId: string; requestId: string; operationId: string }
export type DeliverySessionSelection = Pick<AttachDeliverySession, 'projectId' | 'taskId' | 'nodeId'>
type Forward = (command: DeliveryCommand) => Promise<unknown>
const taskRef = (value: DeliverySessionSelection) => ({ projectId: value.projectId, taskId: value.taskId, nodeId: value.nodeId })
export const sessionOperationId = (kind: string, value: unknown) => `${kind}-${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
export function requireTaskReceipt(receipt: WorkLaunchReceipt, selection: DeliverySessionSelection & { requestId: string }) {
  if (receipt?.contractVersion !== 1 || receipt.requestId !== selection.requestId || receipt.localReference?.requestId !== selection.requestId
    || receipt.intent?.projectId !== selection.projectId || receipt.intent.business?.componentId !== 'team-collaboration'
    || !Array.isArray(receipt.intent.business.objects) || receipt.intent.business.objects.length !== 2
    || !receipt.intent.business.objects.some(object => object.type === 'task' && object.id === selection.taskId)
    || !receipt.intent.business.objects.some(object => object.type === 'node' && object.id === selection.nodeId)) throw Object.assign(new Error('E receipt does not identify this exact task/node selection'), { status: 409 })
}
export async function deliverySessionAuthority(selection: DeliverySessionSelection, forward: Forward, serviceBinding: string): Promise<WorkLaunchAuthority> {
  const authority = await forward(checkedDeliveryCommand({ action: 'delivery.session.authority', ...taskRef(selection) })) as { subject: string; projectId: string; taskId: string; nodeId: string }
  if (authority?.projectId !== selection.projectId || authority.taskId !== selection.taskId || authority.nodeId !== selection.nodeId) throw new Error('invalid authorized task session selection')
  return workAuthority(authority.subject, serviceBinding)
}
export async function deliverySessionIndex(selection: DeliverySessionSelection, requestId: string, forward: Forward): Promise<TaskSessionAssociation | undefined> {
  const result = await forward(checkedDeliveryCommand({ action: 'delivery.session.list', projectId: selection.projectId, taskId: selection.taskId })) as { sessions: TaskSessionAssociation[] }
  if (!Array.isArray(result?.sessions)) throw new Error('task session index is unavailable')
  return result.sessions.find(session => session.nodeId === selection.nodeId && session.attempts.some(attempt => attempt.requestId === requestId))
}
export async function reportDeliverySession(selection: DeliverySessionSelection, root: TaskSessionAssociation, receipt: WorkLaunchReceipt, forward: Forward, reportId = sessionOperationId('session-report', [receipt.requestId, receipt.updatedAt, receipt.launch, receipt.association.status])) {
  const report = { reportId, requestId: receipt.requestId, requestDigest: receipt.requestSha256, materialsDigest: receipt.materials.sha256,
    launch: receipt.launch, launchAssociation: receipt.association.status, observedAt: receipt.updatedAt }
  const existing = root.reports.find(item => item.reportId === reportId)
  if (existing) {
    if (existing.requestDigest !== report.requestDigest || existing.materialsDigest !== report.materialsDigest || existing.launch !== report.launch || existing.launchAssociation !== report.launchAssociation || existing.observedAt !== report.observedAt) throw new Error('stored session report differs from this request')
    return root
  }
  const saved = await forward(checkedDeliveryCommand({ action: 'delivery.session.report', ...taskRef(selection), associationId: root.associationId, operationId: reportId, report })) as OperationReceipt
  const association = (saved?.result as { association?: TaskSessionAssociation })?.association
  if (saved?.state !== 'succeeded' || !association || association.associationId !== root.associationId || !association.reports?.some(item => item.reportId === reportId && item.requestDigest === report.requestDigest && item.materialsDigest === report.materialsDigest && item.launch === report.launch && item.launchAssociation === report.launchAssociation && item.observedAt === report.observedAt)) throw new Error('session report outcome is unknown; retain the original request index')
  return association
}
export async function saveDeliverySession(selection: DeliverySessionSelection, receipt: WorkLaunchReceipt, call: CallClientPlugin, forward: Forward, expectedAuthority: WorkLaunchAuthority, operationId = sessionOperationId('session-index', receipt.requestId), acknowledge = false) {
  requireReceiptAuthority(receipt, expectedAuthority); requireTaskReceipt(receipt, { ...taskRef(selection), requestId: receipt.requestId })
  if (receipt.native && (receipt.native.environment !== 'local' || receipt.native.adapterId !== receipt.intent.owner.adapterId || receipt.native.instanceId !== receipt.intent.owner.instanceId || !receipt.native.sessionId)) throw new Error('E native identity differs from the selected owner')
  let association = await deliverySessionIndex(selection, receipt.requestId, forward)
  if (!association) {
    if (receipt.intent.mode.kind === 'continue') {
      const mode = receipt.intent.mode
      const previous = await call('agent-management', { action: 'work.get', expectedAuthority, requestId: mode.receiptId }) as WorkLaunchReceipt
      requireReceiptAuthority(previous, expectedAuthority); requireTaskReceipt(previous, { ...taskRef(selection), requestId: mode.receiptId })
      if (previous.association.status !== 'saved' || previous.association.id !== mode.associationId || receipt.native && previous.native?.sessionId !== receipt.native.sessionId) throw new Error('continuation does not retain the original business session')
    }
    const revision = (kind: string) => {
      const sources = receipt.context.sources.filter(source => source.componentId === 'team-collaboration' && source.kind === kind && source.id === selection.taskId)
      if (sources.length !== 1 || sources[0].revision.kind !== 'object-revision' || typeof sources[0].revision.value !== 'number') throw new Error('original task context revision is unavailable')
      return sources[0].revision.value
    }
    const command = checkedDeliveryCommand({ action: 'delivery.session.record', ...taskRef(selection), operationId, receiptSubject: expectedAuthority.subject,
      requestId: receipt.requestId, requestDigest: receipt.requestSha256, materialsDigest: receipt.materials.sha256, localReference: receipt.localReference, mode: receipt.intent.mode,
      agreementRevision: revision('task-agreement'), workflowRevision: revision('task-workflow'), launch: receipt.launch, launchAssociation: receipt.association.status, observedAt: receipt.updatedAt })
    const saved = await forward(command) as OperationReceipt
    association = (saved?.result as { association?: TaskSessionAssociation })?.association
    if (saved?.state !== 'succeeded' || saved.projectId !== selection.projectId || saved.taskId !== selection.taskId || !association) throw new Error('business session index outcome is unknown; do not start work')
  }
  const attempt = association.attempts.find(item => item.requestId === receipt.requestId)
  if (association.actorId !== expectedAuthority.subject || association.nodeId !== selection.nodeId || !attempt || attempt.requestDigest !== receipt.requestSha256 || attempt.materialsDigest !== receipt.materials.sha256
    || receipt.intent.mode.kind === 'continue' && association.associationId !== receipt.intent.mode.associationId) throw new Error('stored business session index differs from the original request')
  let observed = receipt
  let acknowledged = receipt.association.status === 'saved' && receipt.association.id === association.associationId
  if (acknowledge && receipt.native && !acknowledged) {
    try {
      observed = await call('agent-management', { action: 'work.association', expectedAuthority, requestId: receipt.requestId, association: { status: 'saved', id: association.associationId } }) as WorkLaunchReceipt
      requireReceiptAuthority(observed, expectedAuthority); requireTaskReceipt(observed, { ...taskRef(selection), requestId: receipt.requestId })
      acknowledged = observed.association.status === 'saved' && observed.association.id === association.associationId
      if (!acknowledged) throw new Error('E acknowledgement differs from the business session')
    } catch { observed = receipt; acknowledged = false }
  }
  association = await reportDeliverySession(selection, association, observed, forward)
  return { state: acknowledge && receipt.native && !acknowledged ? 'partial' as const : 'succeeded' as const, association, launchAssociation: acknowledged ? 'saved' : 'not-confirmed', receipt: observed }
}
export async function attachDeliverySession(input: AttachDeliverySession, call: CallClientPlugin, forward: Forward, configuredBusinessUrl: string | undefined) {
  const serviceBinding = workServiceBinding(configuredBusinessUrl)
  if (Object.keys(input).sort().join(',') !== 'action,nodeId,operationId,projectId,requestId,taskId') throw Object.assign(new Error('invalid session attachment fields'), { status: 400 })
  const selection = { projectId: input.projectId, taskId: input.taskId, nodeId: input.nodeId }
  const expectedAuthority = await deliverySessionAuthority(selection, forward, serviceBinding)
  const receipt = await call('agent-management', { action: 'work.get', expectedAuthority, requestId: input.requestId }) as WorkLaunchReceipt
  return saveDeliverySession(selection, receipt, call, forward, expectedAuthority, input.operationId, true)
}
