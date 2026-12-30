// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ResourceVersion } from './contract.js'
import type { DeliveryAgreement, InputReference, PublishedReference, ResultDraft, TaskSessionAttempt, TaskSessionReport, TaskNodeRef, TaskRef, WorkBasis } from './contract.js'

export type TaskResponsibility = Pick<DeliveryAgreement, 'ownerId' | 'participantIds' | 'confirmerIds' | 'dueAt'>
export type AgreementDraft = Omit<DeliveryAgreement, 'revision'>
interface Write { operationId: string }
interface NodeWrite extends TaskNodeRef, Write { expectedRevision: number }
interface ResultWrite extends NodeWrite { resultId: string; resultVersion: number; expectedResultRevision: number; comment: string }
export type DeliveryCommand =
  | { action: 'delivery.repository.options'; projectId: string }
  | ({ action: 'delivery.repository.bind'; projectId: string; repositoryId: string; workspaceId: string; expectedRevision: number; expectedGeneration: string } & Write)
  | { action: 'artifact.reference.resolve'; projectId: string; kind: 'commit' | 'pull-request'; id: string; version?: string }
  | ({ action: 'delivery.task.form'; projectId: string; candidateId: string; expectedCandidateRevision: number; conclusionVersion: number; responsibility: TaskResponsibility; publication: PublishedReference } & Write)
  | ({ action: 'delivery.legacy.import'; projectId: string; legacyTaskId: string; expectedStatusVersion: number; agreement: AgreementDraft; publication: PublishedReference } & Write)
  | ({ action: 'delivery.origin.get' } & TaskRef)
  | ({ action: 'delivery.task.create'; projectId: string; agreement: AgreementDraft; publication: PublishedReference; inputs: InputReference[]; missionId?: string; expectedMissionRevision?: number } & Write)
  | { action: 'delivery.task.list' | 'task.summary.list'; projectId: string }
  | ({ action: 'delivery.task.get' } & TaskRef)
  | ({ action: 'delivery.session.record'; requestId: string; requestDigest: string; materialsDigest: string; receiptSubject: string; localReference: TaskSessionAttempt['localReference']; mode: TaskSessionAttempt['mode']; agreementRevision: number; workflowRevision: number; launch: TaskSessionAttempt['launch']; launchAssociation: TaskSessionAttempt['launchAssociation']; observedAt: string } & TaskNodeRef & Write)
  | ({ action: 'delivery.session.report'; associationId: string; report: Omit<TaskSessionReport, 'createdAt' | 'evidence'> } & TaskNodeRef & Write)
  | ({ action: 'delivery.session.list' } & TaskRef)
  | ({ action: 'delivery.session.authority' } & TaskNodeRef)
  | ({ action: 'delivery.work.get' } & TaskNodeRef)
  | ({ action: 'context.get'; priorBasis?: WorkBasis } & TaskNodeRef)
  | ({ action: 'inputs.adopt'; basis: WorkBasis } & NodeWrite)
  | ({ action: 'progress.add' | 'question.add'; adoptionId: string; text: string; resultIds: string[] } & TaskNodeRef & Write)
  | ({ action: 'artifact.upload'; name: string; contentType: string; sizeBytes: number; digest: string } & TaskNodeRef & Write)
  | ({ action: 'artifact.reference'; reference: PublishedReference } & TaskNodeRef & Write)
  | ({ action: 'artifact.complete'; artifactId: string } & TaskNodeRef & Write)
  | ({ action: 'artifact.get'; artifactId: string } & TaskNodeRef)
  | ({ action: 'result.validate'; adoptionId: string; draft: ResultDraft } & TaskNodeRef)
  | ({ action: 'result.submit'; adoptionId: string; draft: ResultDraft } & NodeWrite)
  | ({ action: 'result.get'; resultId: string } & TaskRef)
  | ({ action: 'result.confirm' | 'result.request-changes' } & ResultWrite)
  | { action: 'operation.get'; projectId: string; operationId: string }
  | ({ action: 'delivery.agreement.update'; expectedRevision: number; agreement: AgreementDraft; reason: string } & TaskRef & Write)
  | ({ action: 'delivery.inputs.update'; expectedRevision: number; inputs: InputReference[]; reason: string } & TaskRef & Write)
  | ({ action: 'delivery.workflow.revise'; expectedRevision: number; publication: PublishedReference; reason: string } & TaskRef & Write)
  | ({ action: 'delivery.workflow.edit'; expectedRevision: number; source: string; reason: string } & TaskRef & Write)
  | ({ action: 'delivery.node.assign'; participantIds: string[]; confirmerIds: string[] } & NodeWrite)
  | ({ action: 'delivery.node.reopen'; reason: string } & NodeWrite)

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object')
  return value as Record<string, unknown>
}
const keys = (value: Record<string, unknown>, required: string[], optional: string[] = []): void => {
  if (required.some(key => value[key] === undefined) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new Error('invalid fields')
}
function checkedSessionState(value: Record<string, unknown>): Pick<TaskSessionAttempt, 'launch' | 'launchAssociation' | 'observedAt'> {
  if (!['not-started', 'unknown', 'confirmed', 'failed'].includes(String(value.launch)) || !['not-recorded', 'saved', 'failed'].includes(String(value.launchAssociation))
    || typeof value.observedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value.observedAt) || !Number.isFinite(Date.parse(value.observedAt))) throw new Error('invalid session state report')
  return { launch: value.launch as TaskSessionAttempt['launch'], launchAssociation: value.launchAssociation as TaskSessionAttempt['launchAssociation'], observedAt: value.observedAt }
}
const text = (value: unknown, max = 4000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('invalid text')
  return value
}
const id = (value: unknown): string => {
  const result = text(value, 128)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) throw new Error('invalid identity')
  return result
}
const taskId = (value: unknown): string => { const result = id(value); if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(result)) throw new Error('invalid task UUID'); return result }
const referenceId = (value: unknown): string => { const result = text(value, 512); if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) throw new Error('invalid reference identity'); return result }
const revision = (value: unknown, zero = false): number => {
  if (!Number.isSafeInteger(value) || (value as number) < (zero ? 0 : 1)) throw new Error('invalid revision')
  return value as number
}
const list = <T>(value: unknown, check: (item: unknown) => T, max = 128): T[] => {
  if (!Array.isArray(value) || value.length > max) throw new Error('invalid list')
  return value.map(check)
}
const ids = (value: unknown): string[] => {
  const result = list(value, id)
  if (new Set(result).size !== result.length) throw new Error('duplicate identity')
  return result
}
const digest = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('invalid sha256 digest')
  return value
}
export function checkedPublication(value: unknown): PublishedReference {
  const v = record(value); keys(v, ['provider', 'kind', 'id', 'version', 'digest'])
  return { provider: id(v.provider), kind: id(v.kind), id: referenceId(v.id), version: text(v.version, 128), digest: digest(v.digest) }
}
export function checkedInput(value: unknown): InputReference {
  const v = record(value); keys(v, ['provider', 'kind', 'id', 'revision', 'digest'], ['scope'])
  return { provider: id(v.provider), kind: id(v.kind), id: id(v.id), revision: text(v.revision, 128), digest: digest(v.digest), ...(v.scope === undefined ? {} : { scope: (() => { const scope = record(v.scope); keys(scope, ['sourceId']); return { sourceId: id(scope.sourceId) } })() }) }
}
function checkedTaskInput(value: unknown): InputReference {
  const input = checkedInput(value)
  if (input.provider === 'team-collaboration' && input.kind === 'result') throw new Error('task inputs cannot declare reserved graph-generated result references')
  return input
}
export function checkedBasis(value: unknown): WorkBasis {
  const v = record(value); keys(v, ['agreementRevision', 'workflowRevision', 'specification', 'inputs'])
  return { agreementRevision: revision(v.agreementRevision), workflowRevision: revision(v.workflowRevision), specification: checkedPublication(v.specification), inputs: list(v.inputs, checkedInput) }
}
export function checkedAgreement(value: unknown): AgreementDraft {
  const v = record(value); keys(v, ['title', 'taskType', 'goal', 'scope', 'acceptanceCriteria', 'ownerId', 'participantIds', 'confirmerIds'], ['dueAt'])
  const result: AgreementDraft = {
    title: text(v.title, 240), taskType: text(v.taskType, 80), goal: text(v.goal, 8000), scope: text(v.scope, 8000), acceptanceCriteria: list(v.acceptanceCriteria, item => text(item, 2000), 64),
    ownerId: id(v.ownerId), participantIds: ids(v.participantIds), confirmerIds: ids(v.confirmerIds),
  }
  if (!result.acceptanceCriteria.length || !result.participantIds.length || !result.confirmerIds.length) throw new Error('agreement must declare acceptance and responsibility')
  if (v.dueAt !== undefined) {
    const dueAt = text(v.dueAt, 32)
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(dueAt) || !Number.isFinite(Date.parse(dueAt)) || new Date(dueAt).toISOString() !== (dueAt.includes('.') ? dueAt : dueAt.replace('Z', '.000Z'))) throw new Error('invalid dueAt')
    result.dueAt = dueAt
  }
  return result
}
export function checkedResourceVersion(raw:unknown):ResourceVersion {const v=record(raw);keys(v,['resourceId','version','digest']);return {resourceId:taskId(v.resourceId),version:revision(v.version),digest:digest(v.digest)}}
export function checkedResultDraft(value: unknown): ResultDraft {
  const v = record(value); keys(v, ['summary', 'fields', 'artifactIds', 'remainingIssues'], ['resources'])
  const fields = record(v.fields)
  const json = (item: unknown, depth: number): boolean => depth <= 16 && (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) || typeof item === 'string' && item.length <= 8000
    || Array.isArray(item) && item.length <= 128 && item.every(value => json(value, depth + 1))
    || item !== null && typeof item === 'object' && Object.keys(item).length <= 64 && Object.entries(item).every(([key, value]) => key !== '__proto__' && key !== 'constructor' && key.length <= 128 && json(value, depth + 1)))
  if (Object.keys(fields).length > 64 || Object.entries(fields).some(([key, item]) => !/^[a-zA-Z][\w.-]{0,63}$/.test(key) || !json(item, 0))) throw new Error('invalid result fields')
  const resources = v.resources === undefined ? undefined : Object.fromEntries(Object.entries(record(v.resources)).map(([name,ref])=>[id(name),checkedResourceVersion(ref)]))
  if (resources && Object.keys(resources).length>64)throw new Error('Too many result resources')
  return { ...(resources?{resources}:{}), summary: text(v.summary, 8000), fields: fields as ResultDraft['fields'], artifactIds: ids(v.artifactIds), remainingIssues: list(v.remainingIssues, item => text(item, 2000), 32) }
}
export interface DeliveryArtifactContentReference extends TaskNodeRef {
  kind: 'delivery-artifact'
  artifactId: string
}
export function checkedDeliveryArtifactReference(value: unknown): DeliveryArtifactContentReference {
  const v = record(value)
  keys(v, ['kind', 'projectId', 'taskId', 'nodeId', 'artifactId'])
  if (v.kind !== 'delivery-artifact') throw new Error('invalid delivery artifact reference')
  return { kind: 'delivery-artifact', projectId: id(v.projectId), taskId: taskId(v.taskId), nodeId: id(v.nodeId), artifactId: id(v.artifactId) }
}
export function isDeliveryAction(value: unknown): boolean {
  return !!value && typeof value === 'object' && typeof (value as { action?: unknown }).action === 'string'
    && /^(?:delivery\.|context\.|inputs\.|progress\.|question\.|artifact\.|result\.|operation\.|task\.summary\.)/.test((value as { action: string }).action)
}
export function checkedDeliveryCommand(value: unknown): DeliveryCommand {
  if (new TextEncoder().encode(JSON.stringify(value)).length > 2 * 1024 * 1024) throw new Error('delivery command exceeds business entry capacity')
  const v = record(value); const action = text(v.action, 64)
  const projectId = id(v.projectId)
  const project = { projectId }
  const task = () => ({ ...project, taskId: taskId(v.taskId) })
  const node = () => ({ ...task(), nodeId: id(v.nodeId) })
  const write = () => ({ operationId: id(v.operationId) })
  const nodeWrite = () => ({ ...node(), ...write(), expectedRevision: revision(v.expectedRevision, action === 'inputs.adopt') })
  const nodeKeys = ['action', 'projectId', 'taskId', 'nodeId']
  const writeKeys = [...nodeKeys, 'operationId', 'expectedRevision']
  switch (action) {
    case 'delivery.repository.options':
      keys(v, ['action', 'projectId']); return { action, ...project }
    case 'delivery.repository.bind':
      keys(v, ['action', 'projectId', 'repositoryId', 'workspaceId', 'operationId', 'expectedRevision', 'expectedGeneration']); return { action, ...project, ...write(), repositoryId: id(v.repositoryId), workspaceId: id(v.workspaceId), expectedRevision: revision(v.expectedRevision, true), expectedGeneration: id(v.expectedGeneration) }
    case 'artifact.reference.resolve':
      keys(v, ['action', 'projectId', 'kind', 'id'], ['version']); if (v.kind !== 'commit' && v.kind !== 'pull-request') throw new Error('unsupported reference type'); return { action, ...project, kind: v.kind, id: id(v.id), ...(v.version === undefined ? {} : { version: text(v.version, 128) }) }
    case 'delivery.task.form': {
      keys(v, ['action', 'projectId', 'operationId', 'candidateId', 'expectedCandidateRevision', 'conclusionVersion', 'responsibility', 'publication'])
      const r = record(v.responsibility); keys(r, ['ownerId', 'participantIds', 'confirmerIds'], ['dueAt'])
      const responsibility: TaskResponsibility = { ownerId: id(r.ownerId), participantIds: ids(r.participantIds), confirmerIds: ids(r.confirmerIds), ...(r.dueAt === undefined ? {} : { dueAt: text(r.dueAt, 32) }) }
      if (!responsibility.participantIds.length || !responsibility.confirmerIds.length) throw new Error('task responsibilities must not be empty')
      return { action, ...project, ...write(), candidateId: id(v.candidateId), expectedCandidateRevision: revision(v.expectedCandidateRevision), conclusionVersion: revision(v.conclusionVersion), responsibility, publication: checkedPublication(v.publication) }
    }
    case 'delivery.legacy.import':
      keys(v, ['action', 'projectId', 'operationId', 'legacyTaskId', 'expectedStatusVersion', 'agreement', 'publication']); return { action, ...project, ...write(), legacyTaskId: id(v.legacyTaskId), expectedStatusVersion: revision(v.expectedStatusVersion), agreement: checkedAgreement(v.agreement), publication: checkedPublication(v.publication) }
    case 'delivery.origin.get':
      keys(v, ['action', 'projectId', 'taskId']); return { action, ...task() }
    case 'delivery.task.create':
      keys(v, ['action', 'projectId', 'operationId', 'agreement', 'publication', 'inputs'], ['missionId','expectedMissionRevision'])
      if ((v.missionId === undefined) !== (v.expectedMissionRevision === undefined)) throw new Error('Mission identity and revision are required together')
      return { action, ...project, ...write(), agreement: checkedAgreement(v.agreement), publication: checkedPublication(v.publication), inputs: list(v.inputs, checkedTaskInput), ...(v.missionId === undefined ? {} : {missionId:taskId(v.missionId),expectedMissionRevision:revision(v.expectedMissionRevision)}) }
    case 'delivery.task.list': case 'task.summary.list':
      keys(v, ['action', 'projectId']); return { action, ...project }
    case 'delivery.task.get':
      keys(v, ['action', 'projectId', 'taskId']); return { action, ...task() }
    case 'delivery.session.list':
      keys(v, ['action', 'projectId', 'taskId']); return { action, ...task() }
    case 'delivery.session.record': {
      keys(v, [...nodeKeys, 'operationId', 'requestId', 'requestDigest', 'materialsDigest', 'receiptSubject', 'localReference', 'mode', 'agreementRevision', 'workflowRevision', 'launch', 'launchAssociation', 'observedAt'])
      const local = record(v.localReference); keys(local, ['requestId'], ['clientNodeId'])
      const mode = record(v.mode)
      let checkedMode: TaskSessionAttempt['mode']
      if (mode.kind === 'new') { keys(mode, ['kind']); checkedMode = { kind: 'new' } }
      else if (mode.kind === 'continue') { keys(mode, ['kind', 'receiptId', 'associationId']); checkedMode = { kind: 'continue', receiptId: id(mode.receiptId), associationId: id(mode.associationId) } }
      else throw new Error('invalid session attempt mode')
      const requestId = id(v.requestId)
      if (local.requestId !== requestId) throw new Error('local receipt identity mismatch')
      return { action, ...node(), ...write(), requestId, requestDigest: digest(v.requestDigest), materialsDigest: digest(v.materialsDigest), receiptSubject: id(v.receiptSubject),
        agreementRevision: revision(v.agreementRevision), workflowRevision: revision(v.workflowRevision), mode: checkedMode, ...checkedSessionState(v),
        localReference: { requestId, ...(local.clientNodeId === undefined ? {} : { clientNodeId: id(local.clientNodeId) }) } }
    }
    case 'delivery.session.report': {
      keys(v, [...nodeKeys, 'operationId', 'associationId', 'report'])
      const report = record(v.report); keys(report, ['reportId', 'requestId', 'requestDigest', 'materialsDigest', 'launch', 'launchAssociation', 'observedAt'])
      return { action, ...node(), ...write(), associationId: id(v.associationId), report: { reportId: id(report.reportId), requestId: id(report.requestId), requestDigest: digest(report.requestDigest), materialsDigest: digest(report.materialsDigest), ...checkedSessionState(report) } }
    }
    case 'delivery.session.authority': case 'delivery.work.get':
      keys(v, nodeKeys); return { action, ...node() }
    case 'context.get':
      keys(v, nodeKeys, ['priorBasis']); return { action, ...node(), ...(v.priorBasis === undefined ? {} : { priorBasis: checkedBasis(v.priorBasis) }) }
    case 'inputs.adopt':
      keys(v, [...writeKeys, 'basis']); return { action, ...nodeWrite(), basis: checkedBasis(v.basis) }
    case 'progress.add': case 'question.add':
      keys(v, [...nodeKeys, 'operationId', 'adoptionId', 'text', 'resultIds']); return { action, ...node(), ...write(), adoptionId: id(v.adoptionId), text: text(v.text), resultIds: ids(v.resultIds) }
    case 'artifact.upload': {
      keys(v, [...nodeKeys, 'operationId', 'name', 'contentType', 'sizeBytes', 'digest'])
      const name = text(v.name, 240)
      if (/[\\/]/.test(name) || name === '.' || name === '..') throw new Error('artifact name must be a file name')
      const contentType = text(v.contentType, 128)
      if (!/^[\w.+-]+\/[\w.+-]+$/.test(contentType)) throw new Error('invalid content type')
      const sizeBytes = revision(v.sizeBytes, true)
      if (sizeBytes > 20 * 1024 * 1024) throw new Error('artifact exceeds upload capacity')
      return { action, ...node(), ...write(), name, contentType, sizeBytes, digest: digest(v.digest) }
    }
    case 'artifact.reference':
      keys(v, [...nodeKeys, 'operationId', 'reference']); return { action, ...node(), ...write(), reference: checkedPublication(v.reference) }
    case 'artifact.complete':
      keys(v, [...nodeKeys, 'operationId', 'artifactId']); return { action, ...node(), ...write(), artifactId: id(v.artifactId) }
    case 'artifact.get':
      keys(v, [...nodeKeys, 'artifactId']); return { action, ...node(), artifactId: id(v.artifactId) }
    case 'result.validate':
      keys(v, [...nodeKeys, 'adoptionId', 'draft']); return { action, ...node(), adoptionId: id(v.adoptionId), draft: checkedResultDraft(v.draft) }
    case 'result.submit':
      keys(v, [...writeKeys, 'adoptionId', 'draft']); return { action, ...nodeWrite(), adoptionId: id(v.adoptionId), draft: checkedResultDraft(v.draft) }
    case 'result.get':
      keys(v, ['action', 'projectId', 'taskId', 'resultId']); return { action, ...task(), resultId: id(v.resultId) }
    case 'result.confirm': case 'result.request-changes':
      keys(v, [...writeKeys, 'resultId', 'resultVersion', 'expectedResultRevision', 'comment'])
      return { action, ...nodeWrite(), resultId: id(v.resultId), resultVersion: revision(v.resultVersion), expectedResultRevision: revision(v.expectedResultRevision), comment: text(v.comment) }
    case 'operation.get':
      keys(v, ['action', 'projectId', 'operationId']); return { action, ...project, ...write() }
    case 'delivery.agreement.update':
      keys(v, ['action', 'projectId', 'taskId', 'operationId', 'expectedRevision', 'agreement', 'reason'])
      return { action, ...task(), ...write(), expectedRevision: revision(v.expectedRevision), agreement: checkedAgreement(v.agreement), reason: text(v.reason, 2000) }
    case 'delivery.inputs.update':
      keys(v, ['action', 'projectId', 'taskId', 'operationId', 'expectedRevision', 'inputs', 'reason'])
      return { action, ...task(), ...write(), expectedRevision: revision(v.expectedRevision), inputs: list(v.inputs, checkedTaskInput), reason: text(v.reason, 2000) }
    case 'delivery.workflow.revise':
      keys(v, ['action', 'projectId', 'taskId', 'operationId', 'expectedRevision', 'publication', 'reason'])
      return { action, ...task(), ...write(), expectedRevision: revision(v.expectedRevision), publication: checkedPublication(v.publication), reason: text(v.reason, 2000) }
    case 'delivery.workflow.edit':
      keys(v, ['action', 'projectId', 'taskId', 'operationId', 'expectedRevision', 'source', 'reason']); return { action, ...task(), ...write(), expectedRevision: revision(v.expectedRevision), source: text(v.source, 262144), reason: text(v.reason, 2000) }
    case 'delivery.node.assign':
      keys(v, [...writeKeys, 'participantIds', 'confirmerIds']); return { action, ...nodeWrite(), participantIds: ids(v.participantIds), confirmerIds: ids(v.confirmerIds) }
    case 'delivery.node.reopen':
      keys(v, [...writeKeys, 'reason']); return { action, ...nodeWrite(), reason: text(v.reason, 2000) }
    default: throw new Error('unknown delivery action')
  }
}
