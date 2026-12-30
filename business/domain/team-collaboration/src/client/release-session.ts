// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { CollaborationWorkAssociationCommand } from '../../contracts/work.js'
import type { WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ReleaseAssociationResponse, ReleaseAssociationTarget, ReleaseCommand, ReleaseContextView } from '../shared/releases/contract.js'
import { releaseAssociationObjects } from '../shared/releases/contract.js'
import { releaseWorkPurpose } from './releases/work-context.js'
import { checkedReleaseCommand } from '../shared/releases/validation.js'
import { requireReceiptAuthority, workAuthority, workServiceBinding } from './work-authority.js'

export type ReleaseWorkSelection = Extract<CollaborationWorkAssociationCommand['selection'], { kind: 'release' }>
export function releaseTarget(selection: ReleaseWorkSelection): ReleaseAssociationTarget {
  if (!['plan-version', 'prepare-release', 'track-release', 'verify-feature'].includes(selection.jobKind)) throw Object.assign(new Error('invalid release work kind'), { status: 400 })
  return { jobKind: selection.jobKind, ...(selection.featureId ? { featureId: selection.featureId } : {}), ...(selection.releaseId ? { releaseId: selection.releaseId } : {}) }
}
export const sameReleaseTarget = (a: ReleaseAssociationTarget, b: ReleaseAssociationTarget): boolean => a.jobKind === b.jobKind && a.featureId === b.featureId && a.releaseId === b.releaseId
export function requireReleaseReceipt(receipt: WorkLaunchReceipt, selection: ReleaseWorkSelection, requestId: string): void {
  const expected = releaseAssociationObjects(selection.versionId, releaseTarget(selection))
  if (receipt?.contractVersion !== 1 || receipt.requestId !== requestId || receipt.localReference?.requestId !== requestId || receipt.intent?.projectId !== selection.projectId
    || receipt.intent.business?.componentId !== 'team-collaboration' || receipt.intent.business.purpose !== releaseWorkPurpose(selection.jobKind)
    || !Array.isArray(receipt.intent.business.objects) || receipt.intent.business.objects.length !== expected.length
    || expected.some(object => !receipt.intent.business.objects.some(actual => actual.type === object.type && actual.id === object.id))) throw Object.assign(new Error('E receipt belongs to another release work selection'), { status: 409 })
}
function originalReleaseContext(receipt: WorkLaunchReceipt, selection: ReleaseWorkSelection) {
  const reads = receipt.context?.reads?.filter(read => read.componentId === 'team-collaboration' && read.commandId === 'release-context')
  if (reads?.length !== 1 || typeof reads[0].values.input !== 'string') throw new Error('original release context read is unavailable')
  const input = JSON.parse(reads[0].values.input)
  const guides = receipt.context.guidance.filter(guide => guide.componentId === 'skill-teams-collaboration')
  if (guides.length !== 1 || guides[0].id !== 'teams-collaboration' || input.guidance?.id !== guides[0].id
    || input.guidance.componentId !== undefined && input.guidance.componentId !== guides[0].componentId) throw new Error('original release guidance identity is inconsistent')
  const frozen = guides[0]
  if (input.guidance.version !== undefined && (!('revision' in frozen) || frozen.revision.kind !== 'published-version' || frozen.revision.value !== input.guidance.version)
    || input.guidance.sha256 !== undefined && (!('sha256' in frozen) || frozen.sha256 !== input.guidance.sha256)) throw new Error('original release guidance evidence is inconsistent')
  const guidance = { id: frozen.id, componentId: frozen.componentId }
  const command = checkedReleaseCommand({ ...input, guidance, action: 'release.context' })
  if (command.action !== 'release.context' || command.projectId !== selection.projectId || command.versionId !== selection.versionId || command.featureId !== selection.featureId
    || command.releaseId !== selection.releaseId || command.expectedVersionRevision === undefined || !command.guidance) throw new Error('original release context selection is unverified')
  const sources = receipt.context.sources.filter(source => source.componentId === 'team-collaboration' && source.kind === 'release-version' && source.id === `${selection.projectId}/${selection.versionId}`)
  if (sources.length !== 1 || sources[0].revision.kind !== 'object-revision' || sources[0].revision.value !== command.expectedVersionRevision) throw new Error('original release revision is inconsistent')
  return { versionRevision: command.expectedVersionRevision, guidance: command.guidance, sha256: createHash('sha256').update(JSON.stringify(receipt.context)).digest('hex') }
}
export async function attachReleaseSession(input: Extract<CollaborationWorkAssociationCommand, { selection: ReleaseWorkSelection }>, call: CallClientPlugin, forward: (command: ReleaseCommand) => Promise<unknown>, configuredBusinessUrl: string | undefined) {
  const serviceBinding = workServiceBinding(configuredBusinessUrl), selection = input.selection, target = releaseTarget(selection)
  const location = { projectId: selection.projectId, versionId: selection.versionId }
  const prior = input.action === 'collaboration.work.association-reconcile'
    ? await forward(checkedReleaseCommand({ action: 'release.association.get', ...location, associationId: input.associationId })) as ReleaseAssociationResponse : undefined
  const current = prior ?? await forward(checkedReleaseCommand({ action: 'release.context', ...location, ...(selection.featureId ? { featureId: selection.featureId } : {}), ...(selection.releaseId ? { releaseId: selection.releaseId } : {}) })) as ReleaseContextView
  const expectedAuthority = workAuthority(current.principal?.subject, serviceBinding)
  if (prior && (prior.projectId !== selection.projectId || prior.versionId !== selection.versionId || prior.associationId !== input.associationId || !sameReleaseTarget(prior.target, target))) throw new Error('stored release association differs from this work selection')
  const receipt = await call('agent-management', { action: 'work.get', expectedAuthority, requestId: input.requestId }) as WorkLaunchReceipt
  requireReceiptAuthority(receipt, expectedAuthority); requireReleaseReceipt(receipt, selection, input.requestId)
  if (receipt.intent.mode.kind === 'continue' && receipt.intent.mode.associationId !== input.associationId) throw new Error('continuation belongs to another stable release association')
  let command: ReleaseCommand
  if (input.action === 'collaboration.work.association-reconcile') {
    if (!input.reportId) throw Object.assign(new Error('reportId is required for an immutable reconciliation report'), { status: 400 })
    command = checkedReleaseCommand({ action: 'release.association.reconcile', ...location, associationId: input.associationId, operationId: input.operationId, expectedRevision: input.expectedRevision,
      report: { reportId: input.reportId, requestId: receipt.requestId, requestDigest: receipt.requestSha256, materialsDigest: receipt.materials.sha256, launch: receipt.launch } })
  } else {
    command = checkedReleaseCommand({ action: 'release.association.record', ...location, associationId: input.associationId, operationId: input.operationId, expectedRevision: input.expectedRevision, target,
      receipt: { receiptSubject: expectedAuthority.subject, requestId: receipt.requestId, requestDigest: receipt.requestSha256, materialsDigest: receipt.materials.sha256, localReference: receipt.localReference,
        mode: receipt.intent.mode, context: originalReleaseContext(receipt, selection), launch: receipt.launch } })
  }
  const previousReport = command.action === 'release.association.reconcile' ? prior?.reports.find(report => report.reportId === command.report.reportId) : undefined
  if (previousReport && command.action === 'release.association.reconcile' && (previousReport.requestDigest !== command.report.requestDigest || previousReport.materialsDigest !== command.report.materialsDigest || previousReport.launch !== command.report.launch)) throw new Error('immutable release report differs from the current request')
  const saved = previousReport && prior ? prior : await forward(command) as ReleaseAssociationResponse
  if (saved?.contractVersion !== 1 || saved.projectId !== selection.projectId || saved.versionId !== selection.versionId || saved.associationId !== input.associationId || saved.actorId !== expectedAuthority.subject
    || saved.principal?.subject !== expectedAuthority.subject || !saved.attempts?.some(attempt => attempt.requestId === receipt.requestId && attempt.requestDigest === receipt.requestSha256)) throw new Error('release association save outcome is unverified; query the original operation and stable association')
  return { state: 'succeeded', receipt, association: saved, launchAssociation: receipt.association.status }
}
