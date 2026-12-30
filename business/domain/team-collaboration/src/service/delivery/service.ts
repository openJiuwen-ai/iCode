// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, insertOnce, clockSql, tableName, rowLock, jsonField } from '../portable.js'
import { ensureDeliveryMission, missionChange, validateMissionResources } from '../mission.js'
import type { Mission } from '../../../contracts/mission.js'
import { randomUUID } from 'node:crypto'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import type { ContentObjectDescriptor, ContentUploadObjectDescriptor } from '@icode-teams/plugin-sdk/host/content-stream'
import { checkedAgreement, checkedDeliveryArtifactReference, type AgreementDraft, type DeliveryArtifactContentReference, type DeliveryCommand } from '../../../contracts/commands.js'
import type { BusinessGuidance, DeliveryArtifact, DeliveryWorkMaterial, TaskSessionAttempt, TaskSessionAssociation, UploadedArtifact, DeliveryTask, InputReference, OperationReceipt, PublishedReference, TaskWorkflowSnapshot } from '../../../contracts/contract.js'
import { fail } from '../store.js'
import type { DeliveryIntakePort } from './intake.js'
import type { ConclusionRecord, FormationRecord, LegacyMigrationRecord } from '@icode-teams/plugin-sdk/foundation/intake-collaboration'
import { adoptInputs, canConfirm, checkInputs, contextView, createTask, decideResult, digestOf, getAdoption, getResult, nodeRecord, now, reopenNodes, requireContributor, requireTaskOwner, reviseWorkflow, submitResult, taskSummary, updateAgreement, validateResult, conflict, definition, resultInput } from './model.js'

export interface DeliveryProviders {
  intake: DeliveryIntakePort
  repositoryOptions(projectId: string): Promise<unknown>
  bindRepository(client: PluginDatabaseTransaction, command: Extract<DeliveryCommand, { action: 'delivery.repository.bind' }>): Promise<unknown>
  resolveReference(command: Extract<DeliveryCommand, { action: 'artifact.reference.resolve' }>): Promise<unknown>
  projectAccess(projectId: string): Promise<{ canManage: boolean }>
  validateInputs(projectId: string, inputs: InputReference[]): Promise<void>
  validateMembers(projectId: string, userIds: string[]): Promise<void>
  reference(projectId: string, reference: PublishedReference, mode?: 'new' | 'existing', client?: PluginDatabaseTransaction): Promise<{ reference: PublishedReference; name: string; location: string }>
  editWorkflow(projectId: string, task: DeliveryTask, source: string): Promise<TaskWorkflowSnapshot>
  workflow(projectId: string, publication: PublishedReference): Promise<TaskWorkflowSnapshot>
}
interface TaskRow { id: string; project_id: string; delivery: DeliveryTask }
interface ReceiptRow { request_digest: string; receipt: OperationReceipt }
interface OriginRow { provider: string; project_id: string; kind: 'candidate' | 'legacy-task'; origin_id: string; task_id: string; operation_id: string; actor_id: string; snapshot_digest: string; snapshot: { formation?: FormationRecord; conclusion?: ConclusionRecord; legacy?: LegacyMigrationRecord } }
export const artifactKey = (task: DeliveryTask, artifact: UploadedArtifact): string => `projects/${task.projectId}/tasks/${task.taskId}/artifacts/${artifact.artifactId}`
const findArtifact = (task: DeliveryTask, nodeId: string, artifactId: string): DeliveryArtifact => task.artifacts.find(item => item.artifactId === artifactId && item.nodeId === nodeId) ?? fail(404, 'artifact not found in node')
const memberIds = (agreement: AgreementDraft): string[] => [...new Set([agreement.ownerId, ...agreement.participantIds, ...agreement.confirmerIds])]

const allowedUploadCondition = (condition: UploadedArtifact['uploadCondition']): boolean => condition === 'create-only' || condition === 'content-stream'

async function loadTask(client: PluginDatabaseTransaction, projectId: string, taskId: string, lock: boolean): Promise<DeliveryTask> {
  const result = await runSql<TaskRow>(client, `SELECT id, project_id, delivery FROM ${tableName(client,'tasks')} WHERE id = $1 AND project_id = $2 AND delivery IS NOT NULL${lock ? rowLock(client,'UPDATE') : ''}`, [taskId, projectId])
  if (!result.rowCount) fail(404, 'delivery task not found in project')
  const row = result.rows[0]
  if (row.delivery.contractVersion !== 1 || row.delivery.taskId !== row.id || row.delivery.projectId !== row.project_id) fail(500, 'persisted delivery identity is invalid')
  return row.delivery
}
async function saveTask(client: PluginDatabaseTransaction, task: DeliveryTask): Promise<void> {
  task.revision++; task.updatedAt = now()
  const summary = taskSummary(task)
  const status = summary.status === 'confirmed' ? 'done' : summary.status === 'not-started' ? 'draft' : 'running'
  await runSql(client, `UPDATE ${tableName(client,'tasks')} SET title = $2, status = $3, biz_owner_user_id = $4, delivery = $5, updated_at = ${clockSql(client)} WHERE id = $1 AND project_id = $6`, [task.taskId, task.agreement.title, status, task.agreement.ownerId, JSON.stringify(task), task.projectId])
}

export class DeliveryService {
  constructor(private readonly database: PluginDatabase, private readonly storage: PluginObjectStorage | undefined, private readonly guidance: BusinessGuidance) {}

  async taskSummaries(projectId: string, taskIds: string[], providers: Pick<DeliveryProviders, 'projectAccess' | 'validateInputs'>) {
    await providers.projectAccess(projectId)
    if (taskIds.length > 128 || new Set(taskIds).size !== taskIds.length) fail(400, 'invalid task summary selection')
    const summaries = []
    for (const taskId of taskIds) {
      const head=await runSql<{mission:Mission;delivery:DeliveryTask|null}>(this.database, `SELECT m.mission,t.delivery FROM ${tableName(this.database,'missions')} m LEFT JOIN ${tableName(this.database,'tasks')} t ON t.id=m.id AND t.project_id=m.project_id WHERE m.id=$1 AND m.project_id=$2`, [taskId,projectId])
      const row=head.rows[0]??fail(404,'Mission not found in project')
      if(row.delivery){await this.authorizeSources(this.database,row.delivery,providers);summaries.push(taskSummary(row.delivery))}
      else{await providers.validateInputs(projectId,row.mission.sources);summaries.push({taskId,projectId,revision:row.mission.revision,title:row.mission.title,status:row.mission.lifecycle==='open'?'planned':'closed',ownerId:row.mission.ownerId,resultIds:[]})}
    }
    return summaries
  }

  private async authorizeSources(client:PluginDatabaseTransaction,task:DeliveryTask,providers:Pick<DeliveryProviders,'validateInputs'>){
    const head=await runSql<{mission:Mission}>(client, `SELECT mission FROM ${tableName(client,'missions')} WHERE id=$1 AND project_id=$2`, [task.taskId,task.projectId])
    const sources=[...(head.rows[0]?.mission.sources??[]),...task.inputHistory.flatMap(h=>h.inputs)]
    await providers.validateInputs(task.projectId,[...new Map(sources.map(ref=>[digestOf(ref),ref])).values()])
  }

  private storageRequired(): PluginObjectStorage { return this.storage ?? fail(503, 'shared object storage is required') }

  private artifactStorage(): PluginObjectStorage {
    const storage = this.storageRequired()
    if (storage.limits.capabilities?.matchChangeTagDownload !== true || !['upload', 'download', 'stat'].every(permission => storage.limits.permissions.includes(permission as 'upload' | 'download' | 'stat'))) {
      fail(503, 'artifact delivery requires upload, download, stat and change-tag-bound downloads from the host storage provider')
    }
    return storage
  }

  private async checkUploadedArtifact(task: DeliveryTask, artifact: UploadedArtifact): Promise<void> {
    const storage = this.artifactStorage()
    if (!allowedUploadCondition(artifact.uploadCondition)) fail(409, 'artifact was not reserved with host-controlled upload protection')
    if (artifact.state !== 'uploaded' || !artifact.changeTag) fail(422, 'artifact upload is not complete')
    const stat = await storage.stat({ key: artifactKey(task, artifact) })
    if (!stat.found || stat.sizeBytes !== artifact.sizeBytes || stat.changeTag !== artifact.changeTag) fail(409, 'shared artifact is missing or changed after upload')
  }

  private async checkArtifacts(task: DeliveryTask, nodeId: string, artifactIds: string[], providers: DeliveryProviders, client?: PluginDatabaseTransaction): Promise<void> {
    if (!artifactIds.length) return
    for (const artifactId of artifactIds) {
      const artifact = findArtifact(task, nodeId, artifactId)
      if (artifact.kind === 'reference') {
        const resolved = await providers.reference(task.projectId, artifact.reference, 'existing', client)
        if (digestOf(resolved.reference) !== digestOf(artifact.reference)) fail(409, 'shared reference no longer identifies the adopted version')
        continue
      }
      await this.checkUploadedArtifact(task, artifact)
    }
  }

  async uploadDescriptor(raw: unknown, actorId: string, providers: Pick<DeliveryProviders, 'projectAccess' | 'validateInputs'>): Promise<ContentUploadObjectDescriptor> {
    let reference: DeliveryArtifactContentReference
    try { reference = checkedDeliveryArtifactReference(raw) } catch { return fail(400, 'invalid delivery artifact upload reference') }
    await providers.projectAccess(reference.projectId)
    const task = await loadTask(this.database, reference.projectId, reference.taskId, false)
    requireContributor(task, reference.nodeId, actorId)
    await this.authorizeSources(this.database, task, providers)
    await validateMissionResources(this.database, task.taskId, task.inputs)
    const artifact = findArtifact(task, reference.nodeId, reference.artifactId)
    if (artifact.kind !== 'upload') fail(400, 'artifact is a versioned reference')
    if (artifact.actorId !== actorId) fail(403, 'only the uploader may upload this artifact')
    if (!allowedUploadCondition(artifact.uploadCondition)) fail(409, 'artifact was not reserved with host-controlled upload protection')
    if (artifact.state !== 'upload-pending') fail(409, 'only a pending uploaded artifact accepts bytes')
    const storage = this.artifactStorage()
    if (storage.limits.maxUploadBytes === undefined || artifact.sizeBytes > storage.limits.maxUploadBytes) fail(422, 'artifact exceeds the host object storage upload grant')
    return { kind: 'upload', key: artifactKey(task, artifact), sizeBytes: artifact.sizeBytes, sha256: artifact.digest, contentType: artifact.contentType, condition: storage.limits.capabilities?.createOnlyUpload === true ? 'create-only' : 'none' }
  }

  async resolve(raw: unknown, actorId: string, providers: Pick<DeliveryProviders, 'projectAccess' | 'validateInputs'>): Promise<ContentObjectDescriptor> {
    let reference: DeliveryArtifactContentReference
    try { reference = checkedDeliveryArtifactReference(raw) } catch { return fail(400, 'invalid delivery artifact content reference') }
    await providers.projectAccess(reference.projectId)
    void actorId
    const task = await loadTask(this.database, reference.projectId, reference.taskId, false)
    await this.authorizeSources(this.database, task, providers)
    await validateMissionResources(this.database, task.taskId, task.inputs)
    const artifact = findArtifact(task, reference.nodeId, reference.artifactId)
    if (artifact.kind !== 'upload') fail(422, 'versioned reference artifacts are not streamed through object storage')
    this.artifactStorage()
    await this.checkUploadedArtifact(task, artifact)
    return { kind: 'object', key: artifactKey(task, artifact), changeTag: artifact.changeTag!, sizeBytes: artifact.sizeBytes, sha256: artifact.digest, contentType: artifact.contentType, fileName: artifact.name }
  }

  private async permission(task: DeliveryTask, command: DeliveryCommand, actorId: string, canManage: boolean): Promise<void> {
    switch (command.action) {
      case 'delivery.agreement.update': case 'delivery.inputs.update': case 'delivery.workflow.revise': case 'delivery.workflow.edit': case 'delivery.node.reopen': case 'delivery.node.assign':
        requireTaskOwner(task, actorId, canManage); break
      case 'delivery.session.authority': case 'delivery.work.get': case 'delivery.session.record': case 'delivery.session.report': {
        const node = nodeRecord(task, command.nodeId)
        if (actorId !== task.agreement.ownerId && !node.participantIds.includes(actorId) && !node.confirmerIds.includes(actorId)) fail(403, 'node participation is required to record a session association')
        break
      }
      case 'result.confirm': case 'result.request-changes':
        if (!canConfirm(task, command.nodeId, actorId)) fail(403, 'designated confirmer permission is required')
        break
      case 'inputs.adopt': case 'progress.add': case 'question.add': case 'artifact.upload': case 'artifact.reference': case 'artifact.complete': case 'result.validate': case 'result.submit':
        requireContributor(task, command.nodeId, actorId); break
    }
  }

  async call(command: DeliveryCommand, actorId: string, providers: DeliveryProviders): Promise<unknown> {
    const access = await providers.projectAccess(command.projectId)
    if (command.action === 'delivery.task.form' || command.action === 'delivery.legacy.import') {
      if (!access.canManage) fail(403, 'project management permission is required to form a task')
      return this.formTask(command, actorId, providers)
    }
    if (command.action === 'delivery.repository.options') return providers.repositoryOptions(command.projectId)
    if (command.action === 'artifact.reference.resolve') return providers.resolveReference(command)
    if (command.action === 'delivery.repository.bind') {
      return fail(400, 'Legacy workspace repository binding has been removed', 'contract-removed')
    }
    if (command.action === 'operation.get') {
      const row = await runSql<ReceiptRow>(this.database, `SELECT request_digest, receipt FROM ${tableName(this.database,'delivery_operations')} WHERE actor_id = $1 AND project_id = $2 AND operation_id = $3`, [actorId, command.projectId, command.operationId])
      if (!row.rowCount) fail(404, 'operation has no committed receipt; retry only with the original operationId and payload')
      return row.rows[0].receipt
    }
    if (command.action === 'delivery.task.list' || command.action === 'task.summary.list') {
      const rows = await runSql<TaskRow>(this.database, `SELECT id, project_id, delivery FROM ${tableName(this.database,'tasks')} WHERE project_id = $1 AND delivery IS NOT NULL ORDER BY created_at, id`, [command.projectId])
      for(const row of rows.rows)await this.authorizeSources(this.database,row.delivery,providers)
      return { contractVersion: 1, tasks: rows.rows.map(row => taskSummary(row.delivery)) }
    }
    if (command.action === 'delivery.task.create') {
      if (!access.canManage) fail(403, 'project management permission is required to create a task')
      return this.write(command, actorId, async client => {
        await providers.validateMembers(command.projectId, memberIds(command.agreement))
        await providers.validateInputs(command.projectId, command.inputs)
        const workflow = await providers.workflow(command.projectId, command.publication)
        workflow.revision = 1
        if (command.missionId) {
          const existing = await runSql<{mission:Mission}>(client, `SELECT mission FROM ${tableName(client,'missions')} WHERE id=$1 AND project_id=$2${rowLock(client,'UPDATE')}`, [command.missionId,command.projectId])
          const mission=existing.rows[0]?.mission ?? fail(404,'Mission not found in project')
          conflict(mission.revision,command.expectedMissionRevision!,'Mission')
          if(mission.lifecycle!=='open')fail(409,'Mission is closed')
          await providers.validateInputs(command.projectId,mission.sources)
          const formal=await runSql(client, `SELECT 1 FROM ${tableName(client,'tasks')} WHERE id=$1`, [command.missionId])
          if(formal.rowCount)fail(409,'Mission already has a formal delivery agreement; read its existing task')
        }
        const task = createTask(command.missionId ?? randomUUID(), command.projectId, command.agreement, workflow, command.inputs, actorId)
        await runSql(client, `INSERT INTO ${tableName(client,'tasks')} (id, workspace_id, project_id, title, status, biz_owner_user_id, delivery) VALUES ($1, NULL, $2, $3, $4, $5, $6)`, [task.taskId, task.projectId, task.agreement.title, 'draft', task.agreement.ownerId, JSON.stringify(task)])
        await ensureDeliveryMission(client,task)
        await validateMissionResources(client,task.taskId,task.inputs)
        for(const node of task.workflow.nodes)await validateMissionResources(client,task.taskId,[],{},{},node.inputBindings)
        await missionChange(client,task.taskId,'agreement-confirmed',{agreementRevision:task.agreement.revision,workflowRevision:task.workflow.revision},actorId)
        return { taskId: task.taskId, value: { task, missionId:task.taskId } }
      })
    }
    if (!('taskId' in command)) fail(400, 'taskId is required')
    if (!('operationId' in command)) {
      const task = await loadTask(this.database, command.projectId, command.taskId, false)
      await this.permission(task, command, actorId, access.canManage)
      await this.authorizeSources(this.database,task,providers)
      await validateMissionResources(this.database,task.taskId,task.inputs)
      switch (command.action) {
        case 'delivery.origin.get': {
          const origin = await this.origin(this.database, command.projectId, task.taskId)
          if (origin.kind === 'candidate') await providers.intake.authorizeCandidate(command.projectId, origin.origin_id)
          else await providers.intake.authorizeLegacy(command.projectId, origin.origin_id)
          return { origin: task.origin, snapshot: origin.snapshot }
        }
        case 'delivery.session.authority': return { subject: actorId, projectId: task.projectId, taskId: task.taskId, nodeId: command.nodeId }
        case 'delivery.session.list': {
          const sessions = task.sessions.filter(item => item.actorId === actorId)
          const states = sessions.map(session => ({ associationId: session.associationId, nodeId: session.nodeId, completion: 'unverified' as const,
            attempts: session.attempts.map(attempt => {
              const reports = session.reports.filter(report => report.requestId === attempt.requestId).reverse().sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)
                || ['not-started', 'unknown', 'failed', 'confirmed'].indexOf(b.launch) - ['not-started', 'unknown', 'failed', 'confirmed'].indexOf(a.launch)
                || ['not-recorded', 'failed', 'saved'].indexOf(b.launchAssociation) - ['not-recorded', 'failed', 'saved'].indexOf(a.launchAssociation))
              const latest = reports[0] && Date.parse(reports[0].observedAt) >= Date.parse(attempt.observedAt) ? reports[0] : attempt
              return { requestId: attempt.requestId, localReference: attempt.localReference, launch: latest.launch, launchAssociation: latest.launchAssociation, observedAt: latest.observedAt }
            }) }))
          return { sessions, states, completion: 'unverified',
            needsReconciliationCount: states.filter(state => state.attempts.some(attempt => attempt.launch === 'unknown' || attempt.launchAssociation !== 'saved')).length }
        }
        case 'delivery.task.get': return { task }
        case 'delivery.work.get': {
          await providers.validateInputs(command.projectId, task.inputs)
          const context = contextView(task, command.nodeId, actorId)
          const adopted = task.adoptions.filter(item => item.nodeId === command.nodeId && item.actorId === actorId).at(-1)
          const material: DeliveryWorkMaterial = { contractVersion: 1, authority: { subject: actorId }, guidance: this.guidance, projectId: task.projectId, taskId: task.taskId, nodeId: command.nodeId,
            summary: `${task.agreement.title}: ${context.definition.purpose}`, contextAction: { action: 'context.get', projectId: task.projectId, taskId: task.taskId, nodeId: command.nodeId },
            agreementRevision: task.agreement.revision, workflowRevision: task.workflow.revision, currentBasis: context.currentBasis,
            adoptedBasis: adopted ? { adoptionId: adopted.adoptionId, revision: adopted.revision, basis: adopted.basis } : null, resultActions: ['result.validate', 'result.submit', 'operation.get'] }
          return { material }
        }
        case 'context.get': await providers.validateInputs(command.projectId, task.inputs); return { ...contextView(task, command.nodeId, actorId, command.priorBasis), guidance: this.guidance }
        case 'result.get': {const result=getResult(task,command.resultId);return {result,inputReference:resultInput(result)}}
        case 'result.validate': {
          await providers.validateInputs(command.projectId, getAdoption(task, command.nodeId, command.adoptionId, actorId).basis.inputs)
          const validation = validateResult(task, command.nodeId, actorId, command.adoptionId, command.draft)
          await validateMissionResources(this.database,task.taskId,[],command.draft.resources,definition(task,command.nodeId).outputResources,definition(task,command.nodeId).inputBindings)
          if (validation.submittable) await this.checkArtifacts(task, command.nodeId, command.draft.artifactIds, providers)
          return validation
        }
        case 'artifact.get': {
          const artifact = findArtifact(task, command.nodeId, command.artifactId)
          await this.checkArtifacts(task, command.nodeId, [artifact.artifactId], providers)
          if (artifact.kind === 'reference') return { artifact, resolved: await providers.reference(task.projectId, artifact.reference, 'existing') }
          this.artifactStorage()
          const contentReference: DeliveryArtifactContentReference = { kind: 'delivery-artifact', projectId: task.projectId, taskId: task.taskId, nodeId: artifact.nodeId, artifactId: artifact.artifactId }
          return { artifact, contentReference }
        }
        default: return fail(400, 'unsupported read action')
      }
    }
    const result = await this.write(command, actorId, async client => {
      const task = await loadTask(client, command.projectId, command.taskId, true)
      await this.permission(task, command, actorId, access.canManage)
      await this.authorizeSources(client,task,providers)
      await validateMissionResources(client,task.taskId,task.inputs)
      let value: unknown
      switch (command.action) {
        case 'delivery.session.record': {
          if (command.receiptSubject !== actorId) fail(403, 'launch receipt belongs to another authenticated account')
          if (!task.agreementHistory.some(agreement => agreement.revision === command.agreementRevision) || !task.workflowHistory.some(item => item.workflow.revision === command.workflowRevision && item.workflow.nodes.some(node => node.nodeId === command.nodeId))) fail(409, 'launch receipt references unknown task context history')
          const payload = { requestId: command.requestId, requestDigest: command.requestDigest, materialsDigest: command.materialsDigest,
            localReference: command.localReference, mode: command.mode, agreementRevision: command.agreementRevision, workflowRevision: command.workflowRevision, launch: command.launch, launchAssociation: command.launchAssociation, observedAt: command.observedAt }
          const existing = task.sessions.find(item => item.actorId === actorId && item.attempts.some(attempt => attempt.requestId === command.requestId))
          if (existing) {
            const previous = existing.attempts.find(attempt => attempt.requestId === command.requestId)!
            const { evidence: _evidence, createdAt: _createdAt, ...previousPayload } = previous
            if (existing.nodeId !== command.nodeId || digestOf(previousPayload) !== digestOf(payload)) fail(409, 'launch request is already associated with different business context')
            value = { association: existing }; break
          }
          const attempt: TaskSessionAttempt = { ...payload, evidence: 'client-reported', createdAt: now() }
          let association: TaskSessionAssociation
          if (command.mode.kind === 'continue') {
            const mode = command.mode
            association = task.sessions.find(item => item.associationId === mode.associationId && item.actorId === actorId && item.nodeId === command.nodeId) ?? fail(409, 'original business session association is unavailable')
            const previous = association.attempts.find(item => item.requestId === mode.receiptId) ?? fail(409, 'continuation does not reference an original session attempt')
            if (previous.localReference.clientNodeId !== command.localReference.clientNodeId) fail(409, 'continuation changed its client identity')
            if (association.attempts.length >= 128) fail(409, 'session attempt history is full')
            association.attempts.push(attempt)
          } else {
            if (task.sessions.length >= 128) fail(409, 'task session history is full')
            association = { associationId: randomUUID(), actorId, nodeId: command.nodeId, attempts: [attempt], reports: [], createdAt: attempt.createdAt }
            task.sessions.push(association)
          }
          value = { association }; break
        }
        case 'delivery.session.report': {
          const session = task.sessions.find(item => item.associationId === command.associationId && item.actorId === actorId && item.nodeId === command.nodeId) ?? fail(404, 'session association not found for this actor/node')
          const attempt = session.attempts.find(item => item.requestId === command.report.requestId) ?? fail(404, 'session request was not indexed before launch')
          if (attempt.requestDigest !== command.report.requestDigest || attempt.materialsDigest !== command.report.materialsDigest) fail(409, 'session report refers to different request materials')
          const existing = session.reports.find(report => report.reportId === command.report.reportId)
          if (existing) {
            const { createdAt: _at, evidence: _evidence, ...reported } = existing
            if (digestOf(reported) !== digestOf(command.report)) fail(409, 'session report identity already has different content')
          } else {
            if (session.reports.length >= 256) fail(409, 'session report history is full')
            session.reports.push({ ...command.report, createdAt: now(), evidence: 'client-reported' })
          }
          value = { association: session }; break
        }
        case 'inputs.adopt': await validateMissionResources(client,task.taskId,command.basis.inputs,{},{},definition(task,command.nodeId).inputBindings); await providers.validateInputs(command.projectId, command.basis.inputs); value = { adoption: adoptInputs(task, command.nodeId, actorId, command.expectedRevision, command.basis) }; break
        case 'progress.add': case 'question.add': {
          getAdoption(task, command.nodeId, command.adoptionId, actorId)
          for (const id of command.resultIds) getResult(task, id)
          const contribution = { contributionId: randomUUID(), nodeId: command.nodeId, actorId, adoptionId: command.adoptionId, kind: command.action === 'progress.add' ? 'progress' as const : 'question' as const, text: command.text, resultIds: command.resultIds, createdAt: now() }
          task.contributions.push(contribution)
          const node = nodeRecord(task, command.nodeId)
          if (node.status === 'ready' || node.status === 'rework') { node.status = 'in-progress'; node.revision++ }
          value = { contribution, node }; break
        }
        case 'artifact.upload': {
          const storage = this.artifactStorage()
          if (storage.limits.maxUploadBytes === undefined || command.sizeBytes > storage.limits.maxUploadBytes) fail(422, 'artifact exceeds the host object storage upload grant')
          const uploadCondition: UploadedArtifact['uploadCondition'] = storage.limits.capabilities?.createOnlyUpload === true ? 'create-only' : 'content-stream'
          const artifact: UploadedArtifact = { kind: 'upload', artifactId: randomUUID(), nodeId: command.nodeId, actorId, name: command.name, contentType: command.contentType, sizeBytes: command.sizeBytes, digest: command.digest, digestSource: 'uploader', uploadCondition, state: 'upload-pending', createdAt: now() }
          task.artifacts.push(artifact); value = { artifact }; break
        }
        case 'artifact.reference': {
          const resolved = await providers.reference(task.projectId, command.reference, 'new', client)
          if (digestOf(resolved.reference) !== digestOf(command.reference)) fail(409, 'reference did not resolve to the requested fixed version')
          const artifact: DeliveryArtifact = { kind: 'reference', artifactId: randomUUID(), nodeId: command.nodeId, actorId, name: resolved.name, reference: resolved.reference, verifiedAt: now(), createdAt: now() }
          task.artifacts.push(artifact); value = { artifact }; break
        }
        case 'artifact.complete': {
          const artifact = findArtifact(task, command.nodeId, command.artifactId)
          if (artifact.kind !== 'upload') fail(400, 'artifact is a versioned reference')
          if (artifact.actorId !== actorId) fail(403, 'only the uploader may complete this upload')
          if (!allowedUploadCondition(artifact.uploadCondition)) fail(409, 'artifact was not reserved with host-controlled upload protection')
          const stat = await this.artifactStorage().stat({ key: artifactKey(task, artifact) })
          if (!stat.found || stat.sizeBytes !== artifact.sizeBytes || stat.contentType !== undefined && stat.contentType !== artifact.contentType) fail(422, 'uploaded object does not match declared size/content type')
          if (typeof stat.changeTag !== 'string' || !stat.changeTag || Buffer.byteLength(stat.changeTag) > 1024 || /[\p{Cc}\p{Cs}]/u.test(stat.changeTag)) fail(502, 'host storage returned an invalid object change tag')
          if (artifact.state === 'uploaded' && artifact.changeTag !== stat.changeTag) fail(409, 'completed artifact was overwritten')
          artifact.state = 'uploaded'; artifact.changeTag = stat.changeTag; value = { artifact }; break
        }
        case 'result.submit':
          await validateMissionResources(client,task.taskId,[],command.draft.resources,definition(task,command.nodeId).outputResources,definition(task,command.nodeId).inputBindings)
          await providers.validateInputs(command.projectId, getAdoption(task, command.nodeId, command.adoptionId, actorId).basis.inputs)
          await this.checkArtifacts(task, command.nodeId, command.draft.artifactIds, providers, client)
          value = { result: submitResult(task, command.nodeId, actorId, command.expectedRevision, command.adoptionId, command.draft), node: nodeRecord(task, command.nodeId) }; break
        case 'result.confirm': case 'result.request-changes': {
          const target = getResult(task, command.resultId, command.nodeId)
          await validateMissionResources(client,task.taskId,target.basis.inputs,target.draft.resources,definition(task,command.nodeId).outputResources,definition(task,command.nodeId).inputBindings)
          await providers.validateInputs(command.projectId, target.basis.inputs)
          if (command.action === 'result.confirm') await this.checkArtifacts(task, command.nodeId, target.draft.artifactIds, providers, client)
          value = { result: decideResult(task, command.nodeId, actorId, command.expectedRevision, command.resultId, command.resultVersion, command.expectedResultRevision, command.action === 'result.confirm' ? 'confirmed' : 'changes-requested', command.comment), node: nodeRecord(task, command.nodeId) }; break
        }
        case 'delivery.agreement.update':
          conflict(task.agreement.revision, command.expectedRevision, 'agreement')
          await providers.validateMembers(command.projectId, memberIds(command.agreement))
          updateAgreement(task, command.agreement)
          for (const node of task.nodes) if (node.assignmentMode === 'task-default') task.assignments.push({ nodeId: node.nodeId, nodeRevision: node.revision, participantIds: [...node.participantIds], confirmerIds: [...node.confirmerIds], mode: 'task-default', actorId, createdAt: now() })
          value = { agreement: task.agreement }; break
        case 'delivery.inputs.update': {
          conflict(task.inputRevision, command.expectedRevision, 'inputs'); checkInputs(command.inputs)
          await providers.validateInputs(command.projectId, command.inputs)
          const old = task.inputs; task.inputs = command.inputs; task.inputRevision++
          task.inputHistory.push({ revision: task.inputRevision, inputs: structuredClone(command.inputs), actorId, reason: command.reason, createdAt: now() })
          const changedIds = [...old, ...command.inputs].filter(input => !old.some(item => digestOf(item) === digestOf(input)) || !command.inputs.some(item => digestOf(item) === digestOf(input))).map(item => item.id)
          const affected = task.workflow.nodes.filter(node => node.requiredInputIds.some(id => changedIds.includes(id)) || task.adoptions.some(adoption => adoption.nodeId === node.nodeId && adoption.basis.inputs.some(input => changedIds.includes(input.id)))).map(node => node.nodeId)
          reopenNodes(task, affected); value = { inputs: task.inputs, inputRevision: task.inputRevision, affectedNodeIds: affected }; break
        }
        case 'delivery.workflow.edit': {
          conflict(task.workflow.revision, command.expectedRevision, 'workflow')
          const workflow = await providers.editWorkflow(command.projectId, task, command.source)
          workflow.revision = task.workflow.revision + 1
          for(const node of workflow.nodes)await validateMissionResources(client,task.taskId,[],{},{},node.inputBindings)
          const affectedNodeIds = reviseWorkflow(task, workflow, actorId, command.reason)
          value = { workflow, affectedNodeIds }; break
        }
        case 'delivery.workflow.revise': {
          conflict(task.workflow.revision, command.expectedRevision, 'workflow')
          const workflow = await providers.workflow(command.projectId, command.publication)
          workflow.revision = task.workflow.revision + 1
          for(const node of workflow.nodes)await validateMissionResources(client,task.taskId,[],{},{},node.inputBindings)
          const affectedNodeIds = reviseWorkflow(task, workflow, actorId, command.reason)
          value = { workflow, affectedNodeIds }; break
        }
        case 'delivery.node.assign': {
          const node = nodeRecord(task, command.nodeId)
          conflict(node.revision, command.expectedRevision, 'node')
          if (!command.participantIds.length || !command.confirmerIds.length) fail(400, 'node responsibilities must not be empty')
          await providers.validateMembers(command.projectId, [...new Set([...command.participantIds, ...command.confirmerIds])])
          node.participantIds = command.participantIds; node.confirmerIds = command.confirmerIds; node.assignmentMode = 'explicit'; node.revision++
          task.assignments.push({ nodeId: node.nodeId, nodeRevision: node.revision, participantIds: [...node.participantIds], confirmerIds: [...node.confirmerIds], mode: 'explicit', actorId, createdAt: now() })
          value = { node }; break
        }
        case 'delivery.node.reopen':
          conflict(nodeRecord(task, command.nodeId).revision, command.expectedRevision, 'node')
          reopenNodes(task, [command.nodeId]); value = { node: nodeRecord(task, command.nodeId), reason: command.reason }; break
        default: return fail(400, 'unsupported delivery write action')
      }
      if ('reason' in command) task.changes.push({ changeId: randomUUID(), actorId, action: command.action, reason: command.reason, createdAt: now(), agreementRevision: task.agreement.revision, workflowRevision: task.workflow.revision, inputRevision: task.inputRevision })
      await saveTask(client, task)
      if(command.action==='delivery.agreement.update')await ensureDeliveryMission(client,task)
      await missionChange(client,task.taskId,command.action,{references:Object.fromEntries(Object.entries((value??{}) as Record<string,Record<string,unknown>>).filter(([,v])=>v&&typeof v==='object').map(([kind,v])=>[kind,Object.fromEntries(Object.entries(v).filter(([key])=>['resultId','version','status','adoptionId','contributionId','associationId','round','revision','resources','basis'].includes(key)))])),...('nodeId' in command ? {nodeId:command.nodeId}:{}),...('resultId' in command ? {resultId:command.resultId}:{}),agreementRevision:task.agreement.revision,workflowRevision:task.workflow.revision},actorId)
      return { taskId: task.taskId, value }
    }, async client => {
      const task = await loadTask(client, command.projectId, command.taskId, false)
      await this.permission(task, command, actorId, access.canManage)
      await this.authorizeSources(client,task,providers)
      await validateMissionResources(client,task.taskId,task.inputs)
    })
    if (command.action === 'artifact.upload') {
      const receipt = result as OperationReceipt
      const artifact = (receipt.result as { artifact: DeliveryArtifact }).artifact
      const task = await loadTask(this.database, command.projectId, command.taskId, false)
      const current = findArtifact(task, command.nodeId, artifact.artifactId)
      if (current.kind !== 'upload') fail(500, 'upload receipt references an invalid artifact kind')
      if (!allowedUploadCondition(current.uploadCondition)) fail(409, 'artifact was not reserved with host-controlled upload protection')
      if (current.state === 'upload-pending') this.artifactStorage()
      return { receipt, artifact: current }
    }
    return result
  }

  private async origin(client: PluginDatabaseTransaction, projectId: string, taskId: string): Promise<OriginRow> {
    const rows = await runSql<OriginRow>(client, `SELECT * FROM ${tableName(client,'delivery_origins')} WHERE project_id=$1 AND task_id=$2`, [projectId, taskId])
    return rows.rows[0] ?? fail(404, 'task has no imported origin snapshot')
  }

  private async formTask(command: Extract<DeliveryCommand, { action: 'delivery.task.form' | 'delivery.legacy.import' }>, actorId: string, providers: DeliveryProviders): Promise<OperationReceipt> {
    const kind = command.action === 'delivery.task.form' ? 'candidate' : 'legacy-task'
    const originId = command.action === 'delivery.task.form' ? command.candidateId : command.legacyTaskId
    const authorize = async () => {
      if (command.action === 'delivery.task.form') await providers.intake.authorizeCandidate(command.projectId, command.candidateId)
      else await providers.intake.authorizeLegacy(command.projectId, command.legacyTaskId)
    }
    await authorize()
    const find = async (client: PluginDatabaseTransaction): Promise<OriginRow | undefined> => {
      const rows = await runSql<OriginRow>(client, `SELECT * FROM ${tableName(client,'delivery_origins')} WHERE provider=$1 AND project_id=$2 AND kind=$3 AND origin_id=$4`, ['requirement-intake-server', command.projectId, kind, originId])
      const found = rows.rows[0]
      if (found && (found.operation_id !== command.operationId || found.actor_id !== actorId)) fail(409, 'origin already formed a task through another operation')
      return found
    }
    let prepared: { agreement: AgreementDraft; workflow: TaskWorkflowSnapshot; inputs: InputReference[]; conclusion?: ConclusionRecord } | undefined
    if (!await find(this.database)) {
      let agreement: AgreementDraft; let inputs: InputReference[] = []; let conclusion: ConclusionRecord | undefined
      if (command.action === 'delivery.task.form') {
        conclusion = await providers.intake.readConclusion(command.projectId, command.candidateId, command.conclusionVersion)
        agreement = checkedAgreement({ title: conclusion.body.title, taskType: conclusion.body.taskType, goal: conclusion.body.goal, scope: conclusion.body.scope, acceptanceCriteria: conclusion.body.acceptance, ...command.responsibility })
        inputs = await providers.intake.inputReferences(command.projectId, conclusion)
      } else agreement = command.agreement
      await providers.validateMembers(command.projectId, memberIds(agreement))
      const workflow = await providers.workflow(command.projectId, command.publication)
      prepared = { agreement, workflow, inputs, ...(conclusion ? { conclusion } : {}) }
    }
    let attemptedReservation = false; let reserved = false
    let receipt: OperationReceipt
    try {
      receipt = await this.write(command, actorId, async client => {
        let existing = await find(client)
        if (!existing) {
          const data = prepared ?? fail(409, 'origin changed while preparing task formation')
          let snapshot: OriginRow['snapshot']; let snapshotDigest: string
          attemptedReservation = true
          if (command.action === 'delivery.task.form') {
            const formation = await providers.intake.reserveCandidate(command.projectId, command.candidateId, command.expectedCandidateRevision, command.conclusionVersion, command.operationId)
            reserved = true
            if (!data.conclusion || formation.inputs.length !== data.conclusion.inputs.length || formation.inputs.some(input => !data.conclusion!.inputs.some(item => digestOf(input) === digestOf(item)))) fail(409, 'candidate reservation changed the selected conclusion inputs')
            snapshot = { formation, conclusion: data.conclusion }; snapshotDigest = digestOf(snapshot)
          } else {
            const legacy = await providers.intake.reserveLegacy(command.projectId, command.legacyTaskId, command.expectedStatusVersion, command.operationId)
            reserved = true; snapshot = { legacy }; snapshotDigest = legacy.snapshotDigest
          }
          const originKeys=[{kind,id:originId},...(data.conclusion?[{kind:'discussion',id:data.conclusion.discussionId}]:[])].sort((a,b)=>a.kind.localeCompare(b.kind)||a.id.localeCompare(b.id))
          for(const key of originKeys)await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['mission-origin',command.projectId,key.kind,key.id])])
          const mapped=[]
          for(const key of originKeys){const r=await runSql<{mission_id:string}>(client, `SELECT mission_id FROM ${tableName(client,'mission_origins')} WHERE project_id=$1 AND provider=$2 AND kind=$3 AND source_id=$4`, [command.projectId,'requirement-intake-server',key.kind,key.id]);if(r.rows[0])mapped.push(r.rows[0].mission_id)}
          if(new Set(mapped).size>1)fail(409,'source identities refer to different Missions')
          if(mapped[0]){const r=await runSql<{mission:Mission}>(client, `SELECT mission FROM ${tableName(client,'missions')} WHERE id=$1 AND project_id=$2${rowLock(client,'UPDATE')}`, [mapped[0],command.projectId]);const m=r.rows[0]?.mission??fail(409,'mapped Mission is missing');if(m.lifecycle!=='open')fail(409,'Mission is closed');await providers.validateInputs(command.projectId,m.sources)}
          const task = createTask(mapped[0]??randomUUID(), command.projectId, data.agreement, data.workflow, data.inputs, actorId)
          task.origin = { provider: 'requirement-intake-server', kind, id: originId, snapshotDigest }
          await runSql(client, `INSERT INTO ${tableName(client,'tasks')} (id,workspace_id,project_id,title,status,biz_owner_user_id,delivery) VALUES($1,NULL,$2,$3,$4,$5,$6)`, [task.taskId, task.projectId, task.agreement.title, 'draft', task.agreement.ownerId, JSON.stringify(task)])
          await ensureDeliveryMission(client,task)
          await validateMissionResources(client,task.taskId,task.inputs)
          for(const node of task.workflow.nodes)await validateMissionResources(client,task.taskId,[],{},{},node.inputBindings)
          await missionChange(client,task.taskId,'delivery-origin-imported',{origin:kind,approval:'historical-only'},actorId)
          await insertOnce(client, `INSERT INTO ${tableName(client,'mission_origins')}(project_id,provider,kind,source_id,mission_id,revision,digest,snapshot) VALUES($1,$2,$3,$4,$5,1,$6,$7)${client.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [command.projectId,'requirement-intake-server',kind,originId,task.taskId,snapshotDigest,JSON.stringify(snapshot)])
          await runSql(client, `INSERT INTO ${tableName(client,'delivery_origins')}(provider,project_id,kind,origin_id,task_id,operation_id,actor_id,snapshot_digest,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, ['requirement-intake-server', task.projectId, kind, originId, task.taskId, command.operationId, actorId, snapshotDigest, JSON.stringify(snapshot)])
          existing = await this.origin(client, command.projectId, task.taskId)
        }
        return { taskId: existing.task_id, value: { projectId: command.projectId, taskId: existing.task_id, origin: { provider: existing.provider, kind, id: originId, snapshotDigest: existing.snapshot_digest }, link: { state: 'pending' } }, state: 'partial' }
      }, async () => { await authorize() })
    } catch (error) {
      const status = (error as { status?: number }).status
      if (!attemptedReservation || !reserved && status !== undefined && status >= 400 && status < 500) throw error
      return this.formationReceipt(command, actorId, reserved ? 'partial' : 'outcome-unknown', { state: reserved ? 'source-reserved-task-not-committed' : 'reservation-outcome-unknown' })
    }
    if (receipt.state === 'succeeded') return receipt
    const origin = await this.origin(this.database, command.projectId, receipt.taskId!)
    try {
      if (command.action === 'delivery.task.form') await providers.intake.linkCandidate(command.projectId, command.candidateId, command.conclusionVersion, command.operationId, origin.task_id)
      else await providers.intake.linkLegacy(command.projectId, origin.snapshot.legacy ?? fail(500, 'legacy origin snapshot is missing'), origin.task_id)
      return this.formationReceipt(command, actorId, 'succeeded', { state: 'linked' })
    } catch (error) {
      const status = (error as { status?: number }).status
      return this.formationReceipt(command, actorId, 'partial', { state: status !== undefined && status >= 400 && status < 500 ? 'link-rejected' : 'link-outcome-unknown', ...(status ? { status } : {}) })
    }
  }

  private async formationReceipt(command: DeliveryCommand & { operationId: string }, actorId: string, state: OperationReceipt['state'], link: Record<string, string | number>): Promise<OperationReceipt> {
    return this.database.transaction(async client => {
      await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([actorId, command.projectId, command.operationId])])
      const rows = await runSql<ReceiptRow>(client, `SELECT request_digest,receipt FROM ${tableName(client,'delivery_operations')} WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3${rowLock(client,'UPDATE')}`, [actorId, command.projectId, command.operationId])
      const previous = rows.rows[0]?.receipt ?? fail(500, 'formation operation intent is missing')
      if (previous.state === 'succeeded') return previous
      const result = previous.result && typeof previous.result === 'object' ? previous.result as Record<string, unknown> : {}
      const receipt = { ...previous, state, result: { ...result, link } }
      await runSql(client, `UPDATE ${tableName(client,'delivery_operations')} SET receipt=$4 WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3`, [actorId, command.projectId, command.operationId, JSON.stringify(receipt)])
      return receipt
    })
  }

  private async write(command: DeliveryCommand & { operationId: string }, actorId: string,
    body: (client: PluginDatabaseTransaction) => Promise<{ taskId?: string; value: unknown; state?: 'partial' | 'succeeded' }>, replayPermission?: (client: PluginDatabaseTransaction) => Promise<void>): Promise<OperationReceipt> {
    const requestDigest = digestOf(command)
    if (replayPermission) await replayPermission(this.database)
    const parameters = [actorId, command.projectId, command.operationId]
    const lock = async (client: PluginDatabaseTransaction) => { await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(parameters)]) }
    await this.database.transaction(async client => {
      await lock(client)
      const existing = await runSql<ReceiptRow>(client, `SELECT request_digest, receipt FROM ${tableName(client,'delivery_operations')} WHERE actor_id = $1 AND project_id = $2 AND operation_id = $3`, parameters)
      if (existing.rowCount) {
        if (existing.rows[0].request_digest !== requestDigest) fail(409, 'operationId already identifies a different request')
        return
      }
      const pending: OperationReceipt = { contractVersion: 1, operationId: command.operationId, action: command.action, projectId: command.projectId, state: 'outcome-unknown', result: null, createdAt: now() }
      await runSql(client, `INSERT INTO ${tableName(client,'delivery_operations')} (actor_id, project_id, operation_id, request_digest, receipt) VALUES ($1, $2, $3, $4, $5)`, [...parameters, requestDigest, JSON.stringify(pending)])
    })
    try {
      return await this.database.transaction(async client => {
        await lock(client)
        if (replayPermission) await replayPermission(client)
        const existing = await runSql<ReceiptRow>(client, `SELECT request_digest, receipt FROM ${tableName(client,'delivery_operations')} WHERE actor_id = $1 AND project_id = $2 AND operation_id = $3${rowLock(client,'UPDATE')}`, parameters)
        const previous = existing.rows[0].receipt
        if (previous.state === 'succeeded') return previous
        const { taskId, value, state } = await body(client)
        const receiptTaskId = taskId ?? ('taskId' in command ? command.taskId : undefined)
        const receipt: OperationReceipt = { contractVersion: 1, operationId: command.operationId, action: command.action, projectId: command.projectId, ...(receiptTaskId ? { taskId: receiptTaskId } : {}), state: state ?? 'succeeded', result: value, createdAt: previous.createdAt }
        await runSql(client, `UPDATE ${tableName(client,'delivery_operations')} SET task_id = $4, receipt = $5 WHERE actor_id = $1 AND project_id = $2 AND operation_id = $3`, [...parameters, receiptTaskId ?? null, JSON.stringify(receipt)])
        return receipt
      })
    } catch (error) {
      const failure = error as { code?: unknown; status?: unknown }
      const receipt: OperationReceipt = { contractVersion: 1, operationId: command.operationId, action: command.action, projectId: command.projectId, state: 'failed', result: { error: { code: typeof failure.code === 'string' ? failure.code : 'OPERATION_FAILED', status: typeof failure.status === 'number' ? failure.status : 500 } }, createdAt: now() }
      try {
        await runSql(this.database, `UPDATE ${tableName(this.database,'delivery_operations')} SET receipt = $4 WHERE actor_id = $1 AND project_id = $2 AND operation_id = $3 AND ${jsonField(this.database,'receipt','state')} NOT IN ('succeeded','partial')`, [...parameters, JSON.stringify(receipt)])
      } catch (recordError) { throw new AggregateError([error, recordError], 'delivery write failed and its outcome could not be recorded') }
      throw error
    }
  }
}
