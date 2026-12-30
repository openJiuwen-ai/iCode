// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { CollaborationWorkCommand, CollaborationWorkSelection } from '../../contracts/work.js'
import type { DeliveryWorkMaterial, TaskSessionAssociation } from '../../contracts/contract.js'
import type { DeliveryCommand } from '../../contracts/commands.js'
import { checkedDeliveryCommand } from '../../contracts/commands.js'
import type { WorkContext, WorkLaunchAuthority, WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ReleaseAssociationResponse, ReleaseCommand, ReleaseContextView } from '../shared/releases/contract.js'
import { checkedReleaseCommand } from '../shared/releases/validation.js'
import { workServiceBinding, workAuthority, requireReceiptAuthority } from './work-authority.js'
import { deliveryWorkContext } from './delivery-work-context.js'
import { attachDeliverySession, deliverySessionAuthority, deliverySessionIndex, reportDeliverySession, requireTaskReceipt, saveDeliverySession, sessionOperationId } from './delivery-session.js'
import { attachReleaseSession, releaseTarget, sameReleaseTarget, requireReleaseReceipt } from './release-session.js'
import { releaseWorkContext, releaseWorkPurpose } from './releases/work-context.js'

export type { CollaborationWorkCommand } from '../../contracts/work.js'
type Forward = (command: DeliveryCommand | ReleaseCommand) => Promise<unknown>
function invalid(message: string): never { throw Object.assign(new Error(message), { status: 400 }) }
export function isCollaborationWorkCommand(input: unknown): input is CollaborationWorkCommand {
  return !!input && typeof input === 'object' && ['instances', 'prepare', 'start', 'get', 'reconcile', 'attach', 'association-reconcile'].some(action => (input as { action?: unknown }).action === `collaboration.work.${action}`)
}
function checkSelection(selection: CollaborationWorkSelection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) invalid('invalid work selection')
  const allowed = selection.kind === 'task-node' ? ['kind', 'projectId', 'taskId', 'nodeId'] : selection.kind === 'release' ? ['kind', 'projectId', 'versionId', 'jobKind', 'featureId', 'releaseId'] : invalid('invalid work scope')
  if (Object.keys(selection).some(key => !allowed.includes(key))) invalid('unknown work selection fields')
  if (selection.kind === 'release') releaseTarget(selection)
}
function requireSelection(receipt: WorkLaunchReceipt, selection: CollaborationWorkSelection, requestId: string, authority: WorkLaunchAuthority) {
  requireReceiptAuthority(receipt, authority)
  if (selection.kind === 'task-node') requireTaskReceipt(receipt, { ...selection, requestId })
  else requireReleaseReceipt(receipt, selection, requestId)
}
const canonicalIntent = (value: unknown): string => {
  const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted) : item && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).filter(key => (item as Record<string, unknown>)[key] !== undefined).sort().map(key => [key, sorted((item as Record<string, unknown>)[key])])) : item
  return JSON.stringify(sorted(value))
}
const partial = (receipt: WorkLaunchReceipt, error: unknown, association: TaskSessionAssociation | ReleaseAssociationResponse | undefined) => ({ state: 'partial' as const, receipt, association: association ?? null, recovery: 'The business request index/report is unconfirmed. Repair this original request; start remains blocked until its index is durable.', diagnostic: error instanceof Error ? error.message : 'business persistence is unverified' })
export async function collaborationWork(input: CollaborationWorkCommand, call: CallClientPlugin, forward: Forward, configuredBusinessUrl: string | undefined) {
  const serviceBinding = workServiceBinding(configuredBusinessUrl)
  checkSelection(input.selection)
  const selection = input.selection
  const attaching = input.action === 'collaboration.work.attach' || input.action === 'collaboration.work.association-reconcile'
  const keys = input.action === 'collaboration.work.instances' ? ['action', 'selection'] : input.action === 'collaboration.work.prepare'
    ? ['action', 'selection', 'requestId', 'directory', 'owner', 'configuration', 'mode', 'supplement', 'association'] : attaching
      ? ['action', 'selection', 'requestId', 'operationId', 'associationId', 'expectedRevision', 'reportId'] : ['action', 'selection', 'requestId', 'associationId']
  if (Object.keys(input).some(key => !keys.includes(key))) invalid('unknown work fields')
  if (input.action !== 'collaboration.work.instances' && (typeof input.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestId))) invalid('invalid work request identity')
  if (input.action === 'collaboration.work.attach' || input.action === 'collaboration.work.association-reconcile') {
    if (selection.kind === 'task-node') {
      if (input.action !== 'collaboration.work.attach' || 'associationId' in input) invalid('task attachment uses its stable indexed request')
      return attachDeliverySession({ action: 'delivery.session.attach', projectId: selection.projectId, taskId: selection.taskId, nodeId: selection.nodeId, requestId: input.requestId, operationId: input.operationId }, call, forward, serviceBinding)
    }
    if (!('associationId' in input)) invalid('release association identity is required')
    return attachReleaseSession({ action: input.action, selection, requestId: input.requestId, operationId: input.operationId, associationId: input.associationId, expectedRevision: input.expectedRevision, ...(input.reportId ? { reportId: input.reportId } : {}) }, call, forward, serviceBinding)
  }
  let expectedAuthority: WorkLaunchAuthority
  let context: WorkContext | undefined, business: WorkLaunchIntent['business'] | undefined
  let taskIndex: TaskSessionAssociation | undefined, releaseIndex: ReleaseAssociationResponse | undefined
  if (selection.kind === 'task-node') {
    if (input.action === 'collaboration.work.prepare' || input.action === 'collaboration.work.instances') {
      const result = await forward(checkedDeliveryCommand({ action: 'delivery.work.get', projectId: selection.projectId, taskId: selection.taskId, nodeId: selection.nodeId })) as { material: DeliveryWorkMaterial }
      const material = result?.material
      if (material?.contractVersion !== 1 || material.projectId !== selection.projectId || material.taskId !== selection.taskId || material.nodeId !== selection.nodeId) throw new Error('invalid authorized task work material')
      expectedAuthority = workAuthority(material.authority?.subject, serviceBinding)
      context = deliveryWorkContext(material)
      business = { componentId: 'team-collaboration', objects: [{ type: 'task', id: selection.taskId }, { type: 'node', id: selection.nodeId }], purpose: 'task-node' }
    } else expectedAuthority = await deliverySessionAuthority(selection, forward, serviceBinding)
    if (input.action !== 'collaboration.work.instances') taskIndex = await deliverySessionIndex(selection, input.requestId, forward)
  } else {
    if (input.action === 'collaboration.work.prepare' || input.action === 'collaboration.work.instances') {
      if (input.action === 'collaboration.work.prepare') {
        const association = input.association
        if (!association || typeof association !== 'object' || Array.isArray(association) || Object.keys(association).some(key => !['associationId', 'expectedRevision'].includes(key))
          || typeof association.associationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,119}$/.test(association.associationId)
          || !Number.isSafeInteger(association.expectedRevision) || association.expectedRevision < 0) invalid('release preparation requires an exact stable association identity and revision')
      }
      const result = await forward(checkedReleaseCommand({ action: 'release.context', projectId: selection.projectId, versionId: selection.versionId, ...(selection.featureId ? { featureId: selection.featureId } : {}), ...(selection.releaseId ? { releaseId: selection.releaseId } : {}) })) as ReleaseContextView
      const material = result?.workMaterial
      if (material?.contractVersion !== 1 || material.projectId !== selection.projectId || material.versionId !== selection.versionId || material.featureId !== selection.featureId || material.releaseId !== selection.releaseId) throw new Error('invalid authorized release work material')
      expectedAuthority = workAuthority(result.principal?.subject, serviceBinding)
      context = releaseWorkContext(material, [], selection.jobKind)
      business = { componentId: 'team-collaboration', objects: [{ type: 'version', id: selection.versionId }, ...(selection.featureId ? [{ type: 'feature', id: selection.featureId }] : []), ...(selection.releaseId ? [{ type: 'release', id: selection.releaseId }] : [])], purpose: releaseWorkPurpose(selection.jobKind) }
    } else {
      if (!input.associationId) invalid('release work requires its stable association identity')
      releaseIndex = await forward(checkedReleaseCommand({ action: 'release.association.get', projectId: selection.projectId, versionId: selection.versionId, associationId: input.associationId })) as ReleaseAssociationResponse
      expectedAuthority = workAuthority(releaseIndex?.principal?.subject, serviceBinding)
      if (releaseIndex.projectId !== selection.projectId || releaseIndex.versionId !== selection.versionId || releaseIndex.actorId !== expectedAuthority.subject || !sameReleaseTarget(releaseIndex.target, releaseTarget(selection))) throw new Error('release work selection differs from its durable index')
    }
  }
  if (input.action === 'collaboration.work.instances') return call('agent-management', { action: 'work.instances' })
  if (input.action === 'collaboration.work.prepare') {
    if (!context || !business) throw new Error('authorized work material is unavailable')
    const intent: WorkLaunchIntent = { contractVersion: 1, requestId: input.requestId, projectId: selection.projectId, business, directory: input.directory, owner: input.owner, configuration: input.configuration, mode: input.mode, ...(input.supplement === undefined ? {} : { supplement: input.supplement }) }
    const receipt = await call('agent-management', taskIndex ? { action: 'work.get', expectedAuthority, requestId: input.requestId } : { action: 'work.prepare', expectedAuthority, intent, context }) as WorkLaunchReceipt
    requireSelection(receipt, selection, input.requestId, expectedAuthority)
    if (taskIndex && canonicalIntent(receipt.intent) !== canonicalIntent(intent)) throw Object.assign(new Error('requestId already identifies a different launch intent'), { status: 409 })
    if (receipt.preparation === 'blocked') return { state: 'blocked', receipt, association: null }
    try {
      if (selection.kind === 'task-node') return await saveDeliverySession(selection, receipt, call, forward, expectedAuthority)
      if (!input.association) invalid('release association identity is missing')
      return await attachReleaseSession({ action: 'collaboration.work.attach', selection, requestId: input.requestId, operationId: sessionOperationId('release-index', input.requestId), associationId: input.association.associationId, expectedRevision: input.association.expectedRevision }, call, forward, serviceBinding)
    } catch (error) { return partial(receipt, error, taskIndex ?? releaseIndex) }
  }
  if (input.action === 'collaboration.work.start') {
    if (selection.kind === 'task-node' && !taskIndex || selection.kind === 'release' && !releaseIndex?.attempts.some(attempt => attempt.requestId === input.requestId)) throw Object.assign(new Error('work request must be indexed before start'), { status: 409 })
  }
  const previous = await call('agent-management', { action: 'work.get', expectedAuthority, requestId: input.requestId }) as WorkLaunchReceipt
  requireSelection(previous, selection, input.requestId, expectedAuthority)
  if (input.action === 'collaboration.work.get') return { state: 'read', receipt: previous, association: taskIndex ?? releaseIndex }
  if (input.action === 'collaboration.work.start' && previous.launch === 'not-started') {
    if (selection.kind === 'task-node' && taskIndex) taskIndex = await reportDeliverySession(selection, taskIndex, { ...previous, launch: 'unknown' }, forward, sessionOperationId('session-start', input.requestId))
    else if (selection.kind === 'release' && releaseIndex) {
      const reportId = sessionOperationId('release-start', input.requestId)
      if (!releaseIndex.reports.some(report => report.reportId === reportId)) releaseIndex = await forward(checkedReleaseCommand({ action: 'release.association.reconcile', projectId: selection.projectId, versionId: selection.versionId, associationId: releaseIndex.associationId, expectedRevision: releaseIndex.revision, operationId: reportId,
        report: { reportId, requestId: previous.requestId, requestDigest: previous.requestSha256, materialsDigest: previous.materials.sha256, launch: 'unknown' } })) as ReleaseAssociationResponse
      if (!releaseIndex.reports?.some(report => report.reportId === reportId && report.requestDigest === previous.requestSha256 && report.launch === 'unknown')) throw new Error('release start intent was not confirmed in the business index')
    }
  }
  const receipt = await call('agent-management', { action: input.action === 'collaboration.work.start' ? 'work.start' : 'work.reconcile', expectedAuthority, requestId: input.requestId }) as WorkLaunchReceipt
  requireSelection(receipt, selection, input.requestId, expectedAuthority)
  try {
    if (selection.kind === 'task-node') return await saveDeliverySession(selection, receipt, call, forward, expectedAuthority)
    if (!releaseIndex) throw new Error('release association is unavailable')
    const reportId = sessionOperationId('release-report', [receipt.requestId, receipt.updatedAt, receipt.launch])
    return await attachReleaseSession({ action: 'collaboration.work.association-reconcile', selection, requestId: input.requestId, operationId: reportId, reportId, associationId: releaseIndex.associationId, expectedRevision: releaseIndex.revision }, call, forward, serviceBinding)
  } catch (error) { return partial(receipt, error, taskIndex ?? releaseIndex) }
}
