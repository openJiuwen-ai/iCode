// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TaskChangesPage, TaskListSummary, TaskNodeProjection, TaskParts, TaskReceipt, TaskView } from './task-kernel.js'

export type TaskReplicaProjection = Omit<TaskView, 'summary'> & {
  summary: TaskListSummary | null
}

export interface TaskReplicaState {
  view: TaskReplicaProjection
  lastChangeSequence: number
  pendingChanges: TaskChangesPage['changes']
}
const validSequence = (value: number) => Number.isSafeInteger(value) && value >= 0
const scope = (view: TaskReplicaProjection, parts: TaskParts) => view.subject === parts.subject && view.access === parts.access && view.task.projectId === parts.task.projectId && view.task.taskId === parts.task.taskId
function checkedNodes(nodes: TaskNodeProjection[]): void {
  if (!Array.isArray(nodes) || nodes.length > 64 || nodes.some(node => !node || typeof node.nodeId !== 'string' || !node.nodeId || node.nodeId.length > 128 || !Number.isSafeInteger(node.revision) || node.revision < 1
    || !node.round || typeof node.round.roundId !== 'string' || !node.round.roundId || !Number.isSafeInteger(node.round.roundNo) || node.round.roundNo < 1 || !Number.isSafeInteger(node.round.cycle) || node.round.cycle < 1
    || !['pending', 'in-progress', 'recheck', 'completed', 'not-applicable'].includes(node.round.state)
    || node.round.decisionId !== null && (typeof node.round.decisionId !== 'string' || !node.round.decisionId)
    || node.round.applicabilityDecisionId !== null && (typeof node.round.applicabilityDecisionId !== 'string' || !node.round.applicabilityDecisionId)
    || node.round.state === 'completed' && !node.round.decisionId
    || node.round.state === 'not-applicable' && (node.round.decisionId !== null || !node.round.applicabilityDecisionId))
    || new Set(nodes.map(node => node.nodeId)).size !== nodes.length) throw new Error('invalid bounded task node projection')
}
function validRequirementText(value: unknown, required: boolean): boolean {
  if (value === undefined) return !required
  return typeof value === 'string' && value.length <= 8000
}
function validRequirement(requirement: TaskView['requirement'] | undefined, expectedRevision: number): boolean {
  if (!requirement || typeof requirement !== 'object' || Array.isArray(requirement) || requirement.revision !== expectedRevision) return false
  if (requirement.origin !== undefined && requirement.origin !== 'source-sync') return false
  const required = requirement.origin !== 'source-sync'
  return validRequirementText(requirement.scope, required)
    && validRequirementText(requirement.goal, required)
    && validRequirementText(requirement.completionCriteria, required)
}
function checkedView(view: TaskView): void {
  if (!view || view.contractVersion !== 1 || (view.access !== 'member' && view.access !== 'public') || typeof view.subject !== 'string' || !view.subject || view.subject.length > 128 || !view.task
    || typeof view.task.projectId !== 'string' || !view.task.projectId || typeof view.task.taskId !== 'string' || !view.task.taskId
    || typeof view.snapshotCursor !== 'string' || !view.snapshotCursor || view.snapshotCursor.length > 4096 || !validSequence(view.readSequence)
    || !Number.isSafeInteger(view.task.revision) || view.task.revision < 1 || !['ordinary', 'template-trial'].includes(view.task.purpose)
    || typeof view.task.typeKey !== 'string' || view.task.typeKey.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(view.task.typeKey)
    || typeof view.task.typeName !== 'string' || !view.task.typeName.trim() || view.task.typeName.length > 128
    || !validRequirement(view.requirement, view.task.requirementRevision)
    || !view.flow || view.flow.revision !== view.task.flowRevision || !Array.isArray(view.flow.nodes) || view.flow.nodes.length > 64 || !Array.isArray(view.flow.edges) || view.flow.edges.length > 256
    || !view.policy || view.policy.revision !== view.task.policyRevision
    || !view.summary || ![view.summary.activeRequiredNodeCount, view.summary.completedRequiredNodeCount, view.summary.notApplicableRequiredNodeCount, view.summary.resultCount].every(validSequence)
    || view.summary.completedRequiredNodeCount + view.summary.notApplicableRequiredNodeCount > view.summary.activeRequiredNodeCount) throw new Error('invalid task snapshot')
  checkedNodes(view.nodes)
}
function checkedParts(parts: TaskParts): void {
  if (!parts || parts.contractVersion !== 1 || (parts.access !== 'member' && parts.access !== 'public') || typeof parts.subject !== 'string' || !parts.subject || parts.subject.length > 128 || !validSequence(parts.readSequence) || !parts.task
    || typeof parts.task.projectId !== 'string' || !parts.task.projectId || typeof parts.task.taskId !== 'string' || !parts.task.taskId
    || typeof parts.task.typeName !== 'string' || !parts.task.typeName.trim() || parts.task.typeName.length > 128
    || !Number.isSafeInteger(parts.task.revision) || parts.task.revision < 1) throw new Error('invalid task parts')
  checkedNodes(parts.nodes)
}
const clone = <T>(value: T): T => structuredClone(value)
function sameNode(a: TaskNodeProjection, b: TaskNodeProjection): boolean {
  return a.nodeId === b.nodeId && a.title === b.title && a.ownerId === b.ownerId && a.required === b.required && a.active === b.active
    && a.revision === b.revision && a.round.roundId === b.round.roundId && a.round.roundNo === b.round.roundNo
    && a.round.cycle === b.round.cycle && a.round.state === b.round.state && a.round.decisionId === b.round.decisionId
    && a.round.applicabilityDecisionId === b.round.applicabilityDecisionId
}

export class TaskReplica {
  private current: TaskReplicaState
  constructor(initial: TaskView) {
    checkedView(initial)
    this.current = { view: clone(initial), lastChangeSequence: initial.readSequence, pendingChanges: [] }
  }
  get state(): TaskReplicaState { return clone(this.current) }

  reset(snapshot: TaskView): boolean {
    checkedView(snapshot)
    const old = this.current.view
    if (snapshot.subject !== old.subject || snapshot.access !== old.access || snapshot.task.projectId !== old.task.projectId || snapshot.task.taskId !== old.task.taskId) throw new Error('task snapshot scope changed; create a new replica')
    if (snapshot.readSequence < old.readSequence || snapshot.task.revision < old.task.revision) return false
    const previous = new Map(old.nodes.map(node => [node.nodeId, node]))
    if (snapshot.nodes.some(node => { const prior = previous.get(node.nodeId); return prior && (node.revision < prior.revision || node.revision === prior.revision && !sameNode(node, prior)) })) return false
    this.current = { view: clone(snapshot), lastChangeSequence: snapshot.readSequence, pendingChanges: this.current.pendingChanges }
    return true
  }

  applyCurrentView(snapshot: TaskView): boolean {
    checkedView(snapshot)
    const old = this.current.view
    if (snapshot.subject !== old.subject || snapshot.access !== old.access || snapshot.task.projectId !== old.task.projectId || snapshot.task.taskId !== old.task.taskId) throw new Error('task snapshot scope changed; create a new replica')
    if (snapshot.readSequence < old.readSequence || snapshot.task.revision < old.task.revision) return false
    const previous = new Map(old.nodes.map(node => [node.nodeId, node]))
    if (snapshot.nodes.some(node => { const prior = previous.get(node.nodeId); return prior && (node.revision < prior.revision || node.revision === prior.revision && !sameNode(node, prior)) })) return false
    this.current.view = { ...clone(snapshot), snapshotCursor: old.snapshotCursor }
    return true
  }

  applyParts(parts: TaskParts): boolean {
    checkedParts(parts)
    const old = this.current.view
    if (!scope(old, parts)) throw new Error('task parts scope changed')
    if (parts.readSequence < old.readSequence || parts.task.revision < old.task.revision) return false
    if (parts.task.revision !== old.task.revision || parts.task.status !== old.task.status || parts.task.title !== old.task.title || parts.task.ownerId !== old.task.ownerId
      || parts.task.typeKey !== old.task.typeKey || parts.task.purpose !== old.task.purpose
      || parts.task.cycle !== old.task.cycle || parts.task.started !== old.task.started || parts.task.activeDecisionId !== old.task.activeDecisionId || parts.task.requirementRevision !== old.task.requirementRevision
      || parts.task.flowRevision !== old.task.flowRevision || parts.task.policyRevision !== old.task.policyRevision) throw new Error('task header changed; obtain a full current view')
    const nodes = new Map(old.nodes.map(node => [node.nodeId, node]))
    if (parts.nodes.some(node => { const prior = nodes.get(node.nodeId); return prior && (node.revision < prior.revision || node.revision === prior.revision && !sameNode(node, prior)) })) return false
    for (const node of parts.nodes) {
      if (node.active) nodes.set(node.nodeId, clone(node))
      else nodes.delete(node.nodeId)
    }
    if (nodes.size > 64) throw new Error('task projection exceeds node limit; obtain a fresh snapshot')
    this.current.view = { ...old, task: clone(parts.task), nodes: [...nodes.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)), readSequence: parts.readSequence, summary: null }
    return true
  }

  applyReceipt(receipt: TaskReceipt, parts: TaskParts | TaskView): boolean {
    if (!receipt || receipt.contractVersion !== 1 || receipt.subject !== this.current.view.subject || receipt.access !== this.current.view.access || receipt.state !== 'committed' || !receipt.data?.task || !validSequence(receipt.changeSequence)
      || parts.readSequence < receipt.changeSequence || receipt.data.task.projectId !== parts.task.projectId
      || receipt.data.task.taskId !== parts.task.taskId || receipt.data.task.revision > parts.task.revision
      || receipt.data.node && !parts.nodes.some(node => node.nodeId === receipt.data.node!.nodeId && node.revision >= receipt.data.node!.revision)) throw new Error('receipt and task projection do not match')
    return 'snapshotCursor' in parts ? this.applyCurrentView(parts) : this.applyParts(parts)
  }

  consumePage(requestCursor: string, page: TaskChangesPage, parts?: TaskParts | TaskView): boolean {
    if (requestCursor !== this.current.view.snapshotCursor) return false
    if (!page || page.contractVersion !== 1 || page.subject !== this.current.view.subject || page.access !== this.current.view.access || typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor.length > 4096 || typeof page.hasMore !== 'boolean' || !validSequence(page.readSequence) || page.readSequence < this.current.lastChangeSequence || !Array.isArray(page.changes) || page.changes.length > 200) throw new Error('invalid task changes page')
    let sequence = this.current.lastChangeSequence
    const affectedNodes = new Set<string>()
    let needsFullView = false
    for (const change of page.changes) {
      if (!validSequence(change.sequence) || change.sequence <= sequence || change.sequence > page.readSequence) throw new Error('task changes are not in commit order')
      if (typeof change.kind !== 'string' || !change.kind || change.kind.length > 128) throw new Error('invalid task change kind')
      if (change.kind.startsWith('task.') || ['node.applicability.decide', 'node.reopen', 'node.action.decide'].includes(change.kind)) needsFullView = true
      if (!change.reference || typeof change.reference !== 'object' || Array.isArray(change.reference)) throw new Error('invalid task change reference')
      let referenceBytes: number
      try { referenceBytes = new TextEncoder().encode(JSON.stringify(change.reference)).length } catch { throw new Error('invalid task change reference') }
      if (referenceBytes > 4096) throw new Error('task change reference exceeds limit')
      const reference = change.reference as Record<string, unknown>
      if (reference.taskId !== undefined && reference.taskId !== this.current.view.task.taskId) throw new Error('task change scope changed')
      if (reference.nodeId !== undefined) {
        if (typeof reference.nodeId !== 'string' || !reference.nodeId || reference.nodeId.length > 128) throw new Error('invalid task change node')
        affectedNodes.add(reference.nodeId)
      }
      sequence = change.sequence
    }
    if (affectedNodes.size > 64) throw new Error('too many affected nodes; request a smaller change page')
    if (this.current.pendingChanges.length + page.changes.length > 200) throw new Error('process pending task changes before accepting another page')
    if (page.changes.length && (!parts || parts.readSequence < sequence || parts.readSequence < this.current.view.readSequence)) throw new Error('fresh affected task projections are required before advancing the cursor')
    if (parts) {
      checkedParts(parts)
      if (!scope(this.current.view, parts)) throw new Error('task parts scope changed')
      if (needsFullView && !('snapshotCursor' in parts)) throw new Error('task-level changes require a full current view')
      if (!('snapshotCursor' in parts) && [...affectedNodes].some(nodeId => !parts.nodes.some(node => node.nodeId === nodeId))) throw new Error('missing affected task node projection')
      const applied = 'snapshotCursor' in parts ? this.applyCurrentView(parts) : this.applyParts(parts)
      if (!applied) throw new Error('task projections regressed')
    }
    this.current.view = { ...this.current.view, snapshotCursor: page.nextCursor }
    this.current.lastChangeSequence = sequence
    this.current.pendingChanges.push(...clone(page.changes))
    return true
  }

  acknowledgeChanges(throughSequence: number): void {
    if (!validSequence(throughSequence) || !this.current.pendingChanges.some(change => change.sequence === throughSequence)) throw new Error('unknown pending task change')
    this.current.pendingChanges = this.current.pendingChanges.filter(change => change.sequence > throughSequence)
  }
}
