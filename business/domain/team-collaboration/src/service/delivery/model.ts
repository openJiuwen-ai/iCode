// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import type { AgreementDraft } from '../../../contracts/commands.js'
import type { AdoptionRecord, DeliveryAgreement, DeliveryDiagnostic, DeliveryResult, DeliveryTask, InputReference, ResultDraft, ResultValidation, TaskContext, TaskNodeDefinition, TaskNodeRecord, TaskSummary, TaskWorkflowSnapshot, WorkBasis } from '../../../contracts/contract.js'
import { fail } from '../store.js'

export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('delivery data must be JSON')
  return encoded
}
export const digestOf = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex')
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b)
const nodeMeaning=(node:TaskNodeDefinition)=>Object.fromEntries(Object.entries(node).filter(([key])=>key!=='title'))
const edgeMeaning=(edge:TaskWorkflowSnapshot['edges'][number])=>Object.fromEntries(Object.entries(edge).filter(([key])=>key!=='id'&&key!=='label'))
export const now = (): string => new Date().toISOString()
export const conflict = (actual: number, expected: number, path: string): void => {
  if (actual !== expected) throw Object.assign(new Error(`${path} revision conflict`), { status: 409, code: 'REVISION_CONFLICT', path, actualRevision: actual, expectedRevision: expected })
}
export function definition(task: DeliveryTask, nodeId: string): TaskNodeDefinition {
  return task.workflow.nodes.find(node => node.nodeId === nodeId) ?? fail(404, 'node not in current workflow')
}
export function nodeRecord(task: DeliveryTask, nodeId: string): TaskNodeRecord {
  return task.nodes.find(node => node.nodeId === nodeId) ?? fail(404, 'node not found in task')
}
export const canContribute = (task: DeliveryTask, nodeId: string, actorId: string): boolean => {
  definition(task, nodeId)
  return actorId === task.agreement.ownerId || nodeRecord(task, nodeId).participantIds.includes(actorId)
}
export const canConfirm = (task: DeliveryTask, nodeId: string, actorId: string): boolean => nodeRecord(task, nodeId).confirmerIds.includes(actorId)
export function requireContributor(task: DeliveryTask, nodeId: string, actorId: string): void {
  if (!canContribute(task, nodeId, actorId)) fail(403, 'task participation is required')
  if (nodeRecord(task, nodeId).status === 'retired') fail(409, 'node has been retired')
}
export function requireTaskOwner(task: DeliveryTask, actorId: string, canManageProject: boolean): void {
  if (task.agreement.ownerId !== actorId && !canManageProject) fail(403, 'task owner permission is required')
}
export function getAdoption(task: DeliveryTask, nodeId: string, adoptionId: string, actorId: string): AdoptionRecord {
  const adoption = task.adoptions.find(item => item.adoptionId === adoptionId && item.nodeId === nodeId) ?? fail(404, 'adoption not found in node')
  if (adoption.actorId !== actorId) fail(403, 'a contribution must use the current actor adoption')
  return adoption
}
export function getResult(task: DeliveryTask, resultId: string, nodeId?: string): DeliveryResult {
  return task.results.find(result => result.resultId === resultId && (nodeId === undefined || result.nodeId === nodeId)) ?? fail(404, 'result not found in task/node')
}
export function resultInput(result: DeliveryResult): InputReference {
  return { provider: 'team-collaboration', kind: 'result', id: result.resultId, revision: String(result.version), digest: digestOf({ resultId: result.resultId, version: result.version, basis: result.basis, draft: result.draft }) }
}
function incoming(task: DeliveryTask, nodeId: string) {
  return task.workflow.edges.filter(edge => edge.to === nodeId && edge.kind !== 'rework')
}
function edgeState(task: DeliveryTask, edge: TaskWorkflowSnapshot['edges'][number]): 'met' | 'unresolved' | 'inactive' {
  const upstream = nodeRecord(task, edge.from)
  if (upstream.status === 'not-required' || upstream.status === 'retired') return 'inactive'
  if (upstream.status !== 'confirmed' || !upstream.currentResultId) return 'unresolved'
  if (edge.kind === 'conditional') {
    if (!edge.condition) fail(500, 'conditional edge has no fixed condition')
    const result = getResult(task, upstream.currentResultId)
    if (!Object.hasOwn(result.draft.fields, edge.condition.output)) return 'inactive'
    return same(result.draft.fields[edge.condition.output], edge.condition.equals) ? 'met' : 'inactive'
  }
  return 'met'
}
function predecessors(task: DeliveryTask, nodeId: string): string[] {
  return incoming(task, nodeId).filter(edge => edgeState(task, edge) === 'met').map(edge => edge.from)
}
function dependencyReady(task: DeliveryTask, nodeId: string): boolean {
  const edges = incoming(task, nodeId)
  if (!edges.length) return true
  const states = edges.map(edge => edgeState(task, edge))
  return definition(task, nodeId).join === 'any' ? states.includes('met') : !states.includes('unresolved') && states.includes('met')
}
export function availableInputs(task: DeliveryTask, nodeId: string): InputReference[] {
  const upstream = predecessors(task, nodeId).flatMap(id => {
    const node = nodeRecord(task, id)
    if (node.status !== 'confirmed' || !node.currentResultId) return []
    const result = getResult(task, node.currentResultId)
    return result.status === 'confirmed' ? [resultInput(result)] : []
  })
  return [...task.inputs, ...upstream, ...(definition(task,nodeId).inputBindings??[]).filter(b=>b.kind==='resource').map(b=>({provider:'team-collaboration',kind:'resource-version',id:b.resource!.resourceId,revision:String(b.resource!.version),digest:b.resource!.digest}))]
}
export function currentBasis(task: DeliveryTask, nodeId: string): WorkBasis {
  return { agreementRevision: task.agreement.revision, workflowRevision: task.workflow.revision, specification: definition(task, nodeId).specification, inputs: availableInputs(task, nodeId) }
}
const inputKey = (input: InputReference): string => `${input.provider}/${input.kind}/${input.id}`
export function checkInputs(inputs: InputReference[]): void {
  if (new Set(inputs.map(inputKey)).size !== inputs.length) fail(400, 'duplicate input identity')
}
export function basisChanges(task: DeliveryTask, nodeId: string, basis: WorkBasis): string[] {
  const changes: string[] = []
  const current = currentBasis(task, nodeId)
  if (basis.agreementRevision !== current.agreementRevision) {
    const old=task.agreementHistory.find(item=>item.revision===basis.agreementRevision)
    const content=(a:DeliveryAgreement)=>({goal:a.goal,scope:a.scope,taskType:a.taskType,acceptanceCriteria:a.acceptanceCriteria})
    if(!old||!same(content(old),content(task.agreement))) changes.push('agreement')
  }
  if (!same(basis.specification, current.specification)) changes.push('specification')
  if (basis.workflowRevision !== current.workflowRevision) {
    const old = task.workflowHistory.find(item => item.workflow.revision === basis.workflowRevision)?.workflow
    const signature = (workflow: TaskWorkflowSnapshot | undefined) => workflow && { node: workflow.nodes.find(item => item.nodeId === nodeId) ? nodeMeaning(workflow.nodes.find(item=>item.nodeId===nodeId)!) : null, edges: workflow.edges.filter(edge => edge.to === nodeId || edge.from === nodeId).map(edgeMeaning) }
    if (!old || !same(signature(old), signature(task.workflow))) changes.push('workflow')
  }
  for (const input of basis.inputs) {
    const knownResult=input.provider==='team-collaboration'&&input.kind==='result'?task.results.find(result=>result.resultId===input.id):undefined
    if (!current.inputs.some(item => same(item, input)) && (!knownResult||!same(resultInput(knownResult),input))) changes.push(`input:${inputKey(input)}`)
  }
  const required = definition(task, nodeId).requiredInputIds
  for (const id of required) if (!basis.inputs.some(input => input.id === id)) changes.push(`required-input:${id}`)
  if (!dependencyReady(task, nodeId)) changes.push('dependencies')
  if (!dependencyReady(task, nodeId)) for (const edge of incoming(task, nodeId)) if (edgeState(task, edge) === 'unresolved') changes.push(`upstream:${edge.from}`)
  const upstreamNodes = predecessors(task, nodeId)
  const selectedUpstream = definition(task, nodeId).join === 'any' ? upstreamNodes.filter(id => basis.inputs.some(input => input.provider === 'team-collaboration' && input.kind === 'result' && input.id === nodeRecord(task, id).currentResultId)) : upstreamNodes
  if (incoming(task, nodeId).length && definition(task, nodeId).join === 'any' && !selectedUpstream.length) changes.push('upstream-selection')
  for (const upstream of selectedUpstream) {
    const node = nodeRecord(task, upstream)
    if (node.status !== 'confirmed' || !node.currentResultId || !basis.inputs.some(input => input.provider === 'team-collaboration' && input.kind === 'result' && input.id === node.currentResultId)) changes.push(`upstream:${upstream}`)
  }
  for (const binding of definition(task, nodeId).inputBindings ?? []) {
    if (!binding.required) continue
    if (binding.kind === 'task') {
      const value = (task.agreement as unknown as Record<string, unknown>)[binding.field]
      if (value === undefined || value === null || value === '') changes.push(`required-binding:${binding.name}`)
    } else if(binding.kind==='resource') {
      if (!binding.resource || !basis.inputs.some(input=>input.provider==='team-collaboration'&&input.kind==='resource-version'&&input.id===binding.resource!.resourceId&&input.revision===String(binding.resource!.version)&&input.digest===binding.resource!.digest)) changes.push(`required-binding:${binding.name}`)
    } else {
      const upstream = task.nodes.find(node => node.nodeId === binding.nodeId)
      const result = upstream?.currentResultId ? getResult(task, upstream.currentResultId) : undefined
      if (upstream?.status !== 'confirmed' || !result || (!Object.hasOwn(result.draft.fields, binding.field)&&!Object.hasOwn(result.draft.resources??{},binding.field))
        || !basis.inputs.some(input => input.id === result.resultId && input.kind === 'result' && input.provider === 'team-collaboration')) changes.push(`required-binding:${binding.name}`)
    }
  }
  return [...new Set(changes)]
}
export function adoptInputs(task: DeliveryTask, nodeId: string, actorId: string, expectedRevision: number, basis: WorkBasis): AdoptionRecord {
  requireContributor(task, nodeId, actorId)
  checkInputs(basis.inputs)
  const latest = task.adoptions.filter(item => item.nodeId === nodeId && item.actorId === actorId).at(-1)
  conflict(latest?.revision ?? 0, expectedRevision, 'adoption')
  const changes = basisChanges(task, nodeId, basis).filter(change => !['dependencies', 'upstream-selection'].includes(change) && !change.startsWith('required-input:') && !change.startsWith('required-binding:') && !change.startsWith('upstream:'))
  if (changes.length) throw Object.assign(new Error('work basis is not current'), { status: 409, code: 'BASIS_CHANGED', changes })
  const adoption: AdoptionRecord = { adoptionId: randomUUID(), nodeId, actorId, revision: expectedRevision + 1, basis: structuredClone(basis), createdAt: now() }
  task.adoptions.push(adoption)
  return adoption
}
export function validateResult(task: DeliveryTask, nodeId: string, actorId: string, adoptionId: string, draft: ResultDraft): ResultValidation {
  requireContributor(task, nodeId, actorId)
  const adoption = getAdoption(task, nodeId, adoptionId, actorId)
  const changes = basisChanges(task, nodeId, adoption.basis)
  const diagnostics: DeliveryDiagnostic[] = changes.map(change => ({ code: 'BASIS_CHANGED', path: `basis.${change}`, message: 'Read the current context and explicitly adopt the updated basis.' }))
  if (['confirmed', 'retired', 'not-required'].includes(nodeRecord(task, nodeId).status)) diagnostics.push({ code: 'NODE_NOT_OPEN', path: 'node.status', message: 'The node must be open for a new submission.' })
  for (const field of definition(task, nodeId).requiredOutputFields) {
    if (!Object.hasOwn(draft.fields, field) || draft.fields[field] === null || draft.fields[field] === '') diagnostics.push({ code: 'REQUIRED_FIELD', path: `draft.fields.${field}`, message: 'The node specification requires this output.' })
  }
  const outputFields = definition(task, nodeId).outputFields
  if (outputFields) for (const [field, value] of Object.entries(draft.fields)) {
    const expected = outputFields[field]
    const valid = expected === 'array' ? Array.isArray(value) : expected === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) : typeof value === expected
    if (!expected || !valid) diagnostics.push({ code: 'OUTPUT_TYPE', path: `draft.fields.${field}`, message: 'Output must match the adopted node standard.' })
  }
  for(const [name,requirement] of Object.entries(definition(task,nodeId).outputResources??{})) if(requirement.required&&!draft.resources?.[name])diagnostics.push({code:'REQUIRED_RESOURCE',path:`draft.resources.${name}`,message:'The node requires an exact resource version.'})
  for(const name of Object.keys(draft.resources??{}))if(!definition(task,nodeId).outputResources?.[name])diagnostics.push({code:'UNDECLARED_RESOURCE',path:`draft.resources.${name}`,message:'Resource output is not declared by the adopted standard.'})
  for (const id of draft.artifactIds) {
    const artifact = task.artifacts.find(item => item.artifactId === id && item.nodeId === nodeId)
    if (!artifact || artifact.kind === 'upload' && artifact.state !== 'uploaded') diagnostics.push({ code: 'ARTIFACT_NOT_AVAILABLE', path: `draft.artifactIds.${id}`, message: 'A completed shared upload or verified versioned reference from this node is required.' })
  }
  return { submittable: diagnostics.length === 0, diagnostics, basisChanges: changes }
}
export function submitResult(task: DeliveryTask, nodeId: string, actorId: string, expectedRevision: number, adoptionId: string, draft: ResultDraft): DeliveryResult {
  requireContributor(task, nodeId, actorId)
  const node = nodeRecord(task, nodeId)
  conflict(node.revision, expectedRevision, 'node')
  const validation = validateResult(task, nodeId, actorId, adoptionId, draft)
  if (validation.diagnostics.some(diagnostic => diagnostic.code === 'NODE_NOT_OPEN')) fail(409, 'reopen the node before submitting another result')
  if (!validation.submittable) throw Object.assign(new Error('result does not satisfy the adopted contract'), { status: 422, code: 'RESULT_INVALID', diagnostics: validation.diagnostics })
  if (node.status === 'confirmed') fail(409, 'reopen a confirmed node before submitting another result')
  const result: DeliveryResult = {
    resultId: randomUUID(), nodeId, actorId, version: task.results.filter(item => item.nodeId === nodeId).length + 1,
    revision: 1, adoptionId, basis: structuredClone(getAdoption(task, nodeId, adoptionId, actorId).basis), draft: structuredClone(draft),
    status: 'submitted', confirmations: [], createdAt: now(),
  }
  task.results.push(result)
  node.status = 'awaiting-confirmation'; node.currentResultId = result.resultId; node.revision++
  return result
}
export function decideResult(task: DeliveryTask, nodeId: string, actorId: string, expectedRevision: number, resultId: string, resultVersion: number, expectedResultRevision: number, outcome: 'confirmed' | 'changes-requested', comment: string): DeliveryResult {
  if (!canConfirm(task, nodeId, actorId)) fail(403, 'only a designated confirmer may decide a result')
  const node = nodeRecord(task, nodeId)
  const result = getResult(task, resultId, nodeId)
  conflict(node.revision, expectedRevision, 'node'); conflict(result.revision, expectedResultRevision, 'result')
  if (result.version !== resultVersion || node.currentResultId !== resultId || result.status !== 'submitted' || node.status !== 'awaiting-confirmation') fail(409, 'result is no longer the current pending submission')
  const changes = basisChanges(task, nodeId, result.basis)
  if (outcome === 'confirmed' && changes.length) throw Object.assign(new Error('submission basis changed before confirmation'), { status: 409, code: 'BASIS_CHANGED', changes })
  result.confirmations.push({ confirmationId: randomUUID(), actorId, resultId, resultVersion, outcome, comment, createdAt: now() })
  result.status = outcome; result.revision++
  node.status = outcome === 'confirmed' ? 'confirmed' : 'rework'; node.revision++
  refreshReadiness(task)
  return result
}
export function refreshReadiness(task: DeliveryTask): void {
  for (let pass = 0; pass <= task.nodes.length; pass++) {
    let changed = false
    for (const node of task.nodes) {
      if (!['ready', 'waiting', 'not-required', 'rework'].includes(node.status)) continue
      const states = incoming(task, node.nodeId).map(edge => edgeState(task, edge))
      const status = states.length && states.every(state => state === 'inactive') ? 'not-required' : node.status === 'rework' ? 'rework' : dependencyReady(task, node.nodeId) ? 'ready' : 'waiting'
      if (status !== node.status) { node.status = status; node.revision++; changed = true }
    }
    if (!changed) break
  }
}
export function affectedClosure(task: DeliveryTask, roots: string[]): string[] {
  const affected = new Set(roots)
  let changed = true
  while (changed) {
    changed = false
    for (const edge of task.workflow.edges) if (edge.kind !== 'rework' && affected.has(edge.from) && !affected.has(edge.to)) { affected.add(edge.to); changed = true }
  }
  return [...affected]
}
export function reopenNodes(task: DeliveryTask, nodeIds: string[]): void {
  for (const id of affectedClosure(task, nodeIds)) {
    const node = nodeRecord(task, id)
    if (node.status === 'retired') continue
    node.status = 'rework'; node.round++; node.revision++
  }
}
export function reviseWorkflow(task: DeliveryTask, workflow: TaskWorkflowSnapshot, actorId: string, reason: string): string[] {
  const old = task.workflow
  const changed = old.nodes.filter(node => {
    const next = workflow.nodes.find(item => item.nodeId === node.nodeId)
    return !next || !same(nodeMeaning(node), nodeMeaning(next))
  }).map(node => node.nodeId)
  for (const edge of [...old.edges, ...workflow.edges]) if (!old.edges.some(item => same(edgeMeaning(item), edgeMeaning(edge))) || !workflow.edges.some(item => same(edgeMeaning(item), edgeMeaning(edge)))) changed.push(edge.to)
  const affectedBefore = affectedClosure(task, changed.filter(id => task.nodes.some(node => node.nodeId === id)))
  task.workflow = workflow
  const affected = [...new Set([...affectedBefore, ...affectedClosure(task, changed.filter(id => task.nodes.some(node => node.nodeId === id)))])]
  for (const oldNode of task.nodes) {
    if (!workflow.nodes.some(node => node.nodeId === oldNode.nodeId)) { oldNode.status = 'retired'; oldNode.revision++ }
    else if (affected.includes(oldNode.nodeId) || oldNode.status === 'retired') { oldNode.status = 'rework'; oldNode.round++; oldNode.revision++; if (!affected.includes(oldNode.nodeId)) affected.push(oldNode.nodeId) }
  }
  for (const node of workflow.nodes) {
    if (task.nodes.some(item => item.nodeId === node.nodeId)) continue
    task.assignments.push({ nodeId: node.nodeId, nodeRevision: 1, participantIds: [...task.agreement.participantIds], confirmerIds: [...task.agreement.confirmerIds], mode: 'task-default', actorId, createdAt: now() })
    task.nodes.push({ nodeId: node.nodeId, participantIds: [...task.agreement.participantIds], confirmerIds: [...task.agreement.confirmerIds], assignmentMode: 'task-default', revision: 1, status: 'waiting', round: 1 })
  }
  refreshReadiness(task)
  task.workflowHistory.push({ workflow: structuredClone(workflow), actorId, reason, affectedNodeIds: affected, createdAt: now() })
  return affected
}
export function taskSummary(task: DeliveryTask): TaskSummary {
  const nodes = task.nodes.filter(node => node.status !== 'retired' && node.status !== 'not-required')
  const confirmed = nodes.filter(node => node.status === 'confirmed').length
  const awaitingConfirmation = nodes.filter(node => node.status === 'awaiting-confirmation').length
  return {
    projectId: task.projectId, taskId: task.taskId, revision: task.revision, title: task.agreement.title, ownerId: task.agreement.ownerId,
    ...(task.agreement.dueAt ? { dueAt: task.agreement.dueAt } : {}),
    status: nodes.length && confirmed === nodes.length ? 'confirmed' : awaitingConfirmation ? 'awaiting-confirmation' : task.contributions.length || task.results.length || task.artifacts.some(artifact => artifact.kind === 'reference' || artifact.state === 'uploaded') ? 'in-progress' : 'not-started',
    confirmedResultIds: task.results.filter(result=>result.status==='confirmed'&&nodes.some(node=>node.currentResultId===result.resultId&&node.status==='confirmed')).map(result=>result.resultId),
    nodeCounts: { total: nodes.length, confirmed, awaitingConfirmation }, resultIds: task.results.map(result => result.resultId),
  }
}
export function contextView(task: DeliveryTask, nodeId: string, actorId: string, priorBasis?: WorkBasis): Omit<TaskContext, 'guidance'> {
  const node = nodeRecord(task, nodeId); const def = definition(task, nodeId)
  const inputs = availableInputs(task, nodeId)
  const allowedActions = ['context.get', 'result.get', 'artifact.get']
  if (canContribute(task, nodeId, actorId)) allowedActions.push('inputs.adopt', 'progress.add', 'question.add', 'artifact.upload', 'artifact.reference', 'result.validate')
  if (canContribute(task, nodeId, actorId) && !['confirmed', 'retired', 'not-required'].includes(node.status) && dependencyReady(task, nodeId)) allowedActions.push('result.submit')
  if (canConfirm(task, nodeId, actorId)) allowedActions.push('result.confirm', 'result.request-changes')
  return {
    contractVersion: 1, projectId: task.projectId, taskId: task.taskId, task: taskSummary(task), agreement: task.agreement,
    workflowRevision: task.workflow.revision, node, definition: def, inputs, inputRevision: task.inputRevision,
    adoptions: task.adoptions.filter(item => item.nodeId === nodeId), contributions: task.contributions.filter(item => item.nodeId === nodeId),
    results: task.results.filter(item => item.nodeId === nodeId), artifacts: task.artifacts.filter(item => item.nodeId === nodeId),
    currentBasis: currentBasis(task, nodeId), basisChanges: priorBasis ? basisChanges(task, nodeId, priorBasis) : [],
    missingInputs: [...def.requiredInputIds.filter(id => !inputs.some(item => item.id === id)), ...(dependencyReady(task, nodeId) ? [] : incoming(task, nodeId).filter(edge => edgeState(task, edge) === 'unresolved').map(edge => `upstream:${edge.from}`))], allowedActions,
  }
}
export function createTask(taskId: string, projectId: string, agreement: AgreementDraft, workflow: TaskWorkflowSnapshot, inputs: InputReference[], actorId: string): DeliveryTask {
  checkInputs(inputs)
  const createdAt = now()
  const task: DeliveryTask = {
    contractVersion: 1, taskId, projectId, revision: 1, agreement: { ...agreement, revision: 1 }, agreementHistory: [{ ...agreement, revision: 1 }],
    workflow, workflowHistory: [{ workflow: structuredClone(workflow), actorId, reason: 'Task created', affectedNodeIds: workflow.nodes.map(node => node.nodeId), createdAt }],
    inputs, inputRevision: 1, inputHistory: [{ revision: 1, inputs: structuredClone(inputs), actorId, reason: 'Task created', createdAt }],
    assignments: workflow.nodes.map(node => ({ nodeId: node.nodeId, nodeRevision: 1, participantIds: [...agreement.participantIds], confirmerIds: [...agreement.confirmerIds], mode: 'task-default', actorId, createdAt })), nodes: workflow.nodes.map(node => ({ nodeId: node.nodeId, participantIds: [...agreement.participantIds], confirmerIds: [...agreement.confirmerIds], assignmentMode: 'task-default', revision: 1, status: 'waiting', round: 1 })),
    adoptions: [], contributions: [], changes: [], artifacts: [], results: [], sessions: [], createdAt, updatedAt: createdAt,
  }
  refreshReadiness(task)
  return task
}
export function updateAgreement(task: DeliveryTask, agreement: AgreementDraft): void {
  const revised: DeliveryAgreement = { ...agreement, revision: task.agreement.revision + 1 }
  const old=task.agreement
  const content=(a:DeliveryAgreement)=>({goal:a.goal,scope:a.scope,taskType:a.taskType,acceptanceCriteria:a.acceptanceCriteria})
  task.agreement = revised; task.agreementHistory.push(structuredClone(revised))
  for (const node of task.nodes) if (node.assignmentMode === 'task-default') { node.participantIds = [...revised.participantIds]; node.confirmerIds = [...revised.confirmerIds] }
  if(!same(content(old),content(revised))) {
    const differs=(revision:number)=>{const prior=task.agreementHistory.find(a=>a.revision===revision);return !prior||!same(content(prior),content(revised))}
    const affected=task.nodes.filter(node=>{
      if(node.currentResultId&&['confirmed','awaiting-confirmation'].includes(node.status))return differs(getResult(task,node.currentResultId).basis.agreementRevision)
      const latest=new Map(task.adoptions.filter(a=>a.nodeId===node.nodeId).map(a=>[a.actorId,a]))
      return [...latest.values()].some(a=>differs(a.basis.agreementRevision))
    }).map(node=>node.nodeId)
    reopenNodes(task,affected)
  }
}
