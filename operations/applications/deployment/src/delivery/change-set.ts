// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import type { ChangeSetExecution, ChangeSetTarget, ReleaseChangeSetState } from '../../contracts/rollout-state.js'
import type { ComponentInstallation, ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { NodeState } from '../../../../devices/contracts/device.js'
import type { ReleaseComponent, ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { checkInstallation, checkInstallationOperationRecord, sameComponentOperation, sameInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { DeliveryPlanningError } from './index.js'
import { isDeepStrictEqual } from 'node:util'

export interface ChangeSetRequest {
  components: Array<{ componentId: string; version: string }>
  nodeIds?: string[]
  groupId?: string
}

export interface StoredChangeSet extends ReleaseChangeSetState {
  createdBy: string
  creationRequest: ChangeSetRequest
  phase: 'upgrade' | 'restore'
  catalogRevision: string
}

const conflict = (message: string) => new DeliveryPlanningError('conflict', message)
const failed = (step: ChangeSetExecution) => step.status === 'failed' || step.installationVerification?.status === 'failed' || step.verification?.status === 'failed'
const verified = (step: ChangeSetExecution) => step.status === 'completed' && step.verification?.status === 'verified'
export const targetKey = (target: Pick<ChangeSetTarget, 'componentId' | 'nodeId'>) => `${target.nodeId}:${target.componentId}`
export const holdsChangeSetTargets = (change: StoredChangeSet) => !['completed', 'rolled-back'].includes(change.status)
  && !(change.status === 'rollback-failed' && !change.targets.some(target => target.upgrade.status === 'pending-confirmation' || target.restore?.status === 'pending-confirmation') && !nextChangeSetTarget(change))

function historicalReleaseTag(change: ReleaseChangeSetState, record: TelemetryRecord): boolean {
  const scopeId = change.scopeId ?? change.components.find(item => item.release.componentId === record.componentId)?.release.businessScope?.id
  return record.attributes?.['release.id'] === `${record.componentId}@${record.version}` || !!scopeId && record.attributes?.['release.id'] === `${scopeId}@${record.version}`
}

export function installationBaseline(component: ComponentState | undefined): ComponentInstallation | null {
  if (!component) return null
  if (!component.installation) throw conflict(`component ${component.id} has no authoritative installation identity`)
  checkInstallation(component.installation)
  if (component.installation.version !== component.version) throw conflict(`component ${component.id} installation version mismatch`)
  return structuredClone(component.installation)
}

export function releaseComponents(releases: ReleaseManifest[]): ReleaseComponent[] {
  const components = new Map<string, ReleaseComponent>()
  for (const release of releases) {
    const role = ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi) ? 'server' : ['2', '3', '4', '5', '6', 'skill-v1'].includes(release.hostApi) ? 'client' : undefined
    if (!role) continue
    let component = components.get(release.componentId)
    if (!component) { component = { componentId: release.componentId, role, versions: [] }; components.set(release.componentId, component) }
    if (component.role !== role) throw conflict(`inconsistent component role for ${release.componentId}`)
    if (!component.versions.includes(release.version)) component.versions.push(release.version)
  }
  return [...components.values()].sort((a, b) => a.componentId.localeCompare(b.componentId))
}

export async function planChangeSet(input: {
  id: string; request: ChangeSetRequest; nodes: NodeState[]; server: ComponentState[]; createdBy: string; at: string; catalogRevision: string; targetGroup?: ReleaseChangeSetState['targetGroup']
}, load: (componentId: string, version: string) => Promise<ReleaseManifest>): Promise<StoredChangeSet> {
  const requested = new Map(input.request.components.map(component => [component.componentId, component]))
  if (!requested.size || requested.size !== input.request.components.length) throw conflict('a change set requires distinct actual components')
  const loaded = new Map<string, ReleaseManifest>()
  for (const reference of requested.values()) {
    const release = await load(reference.componentId, reference.version)
    if (release.componentId !== reference.componentId || release.version !== reference.version) throw conflict('release identity differs from selected target')
    loaded.set(reference.componentId, release)
  }
  const role = (release: ReleaseManifest): 'client' | 'server' => {
    if (['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi)) return 'server'
    if (['2', '3', '4', '5', '6', 'skill-v1'].includes(release.hostApi)) return 'client'
    throw conflict(`component ${release.componentId} is not a plugin; platform upgrades use their own executor`)
  }
  const selected = [...requested.values()].map(reference => {
    const release = loaded.get(reference.componentId)!
    const actualRole = role(release)
    return { role: actualRole, release: structuredClone(release) }
  })
  const nodeIds = [...new Set(input.nodes.map(node => node.id))].sort()
  if (selected.some(component => component.role === 'client') && !nodeIds.length) throw conflict('client components require target nodes')
  if (selected.every(component => component.role === 'server') && nodeIds.length) throw conflict('server-only change sets do not take client targets')
  const installations = (targetRole: 'client' | 'server') => targetRole === 'server' ? [input.server] : input.nodes.map(node => node.components)
  for (const { role: ownerRole, release } of selected) for (const dependency of release.dependencies ?? []) {
    const planned = selected.find(component => component.release.componentId === dependency.componentId)
    const dependencyRole = dependency.host === 'service' ? 'server' : dependency.host === 'core' ? 'client' : ownerRole
    if (planned) {
      if (!dependencySatisfied(planned.release.version, dependency.range) || planned.role !== dependencyRole || ownerRole === 'server' && planned.role === 'client') throw conflict(`invalid planned dependency ${dependency.componentId}`)
    } else {
      if (installations(dependencyRole).some(components => {
        const provider = components.find(component => component.id === dependency.componentId && component.installation?.enabled !== false)
        return provider ? !dependencySatisfied(provider.version, dependency.range) || provider.health !== 'healthy' : !dependency.optional
      })) throw conflict(`select required dependency ${dependency.componentId}@${dependency.range} or install it before this change`)
    }
  }
  const visiting = new Set<string>()
  const ordered: typeof selected = []
  const visit = (component: typeof selected[number]) => {
    if (ordered.includes(component)) return
    if (visiting.has(component.release.componentId)) throw conflict(`dependency cycle for ${component.release.componentId}`)
    visiting.add(component.release.componentId)
    for (const dependency of component.release.dependencies ?? []) { const target = selected.find(item => item.release.componentId === dependency.componentId); if (target) visit(target) }
    visiting.delete(component.release.componentId)
    ordered.push(component)
  }
  for (const component of [...selected].sort((a, b) => a.role.localeCompare(b.role)).reverse()) visit(component)
  const targets: ChangeSetTarget[] = []
  for (const component of ordered) for (const nodeId of component.role === 'server' ? ['server'] : nodeIds) {
    const actual = (component.role === 'server' ? input.server : input.nodes.find(node => node.id === nodeId)!.components).find(item => item.id === component.release.componentId)
    const baseline = installationBaseline(actual)
    const operation = { id: `${input.id}.${targets.length}.upgrade`, componentId: component.release.componentId, action: 'upgrade' as const, version: component.release.version, sha256: component.release.sha256, guard: { changeSetId: input.id, baseline } }
    targets.push({ componentId: operation.componentId, nodeId, role: component.role, baseline, upgrade: { operation, status: 'planned' } })
  }
  return { id: input.id, releaseId: `change-set:${input.id}`, nodeIds, components: ordered, targets,
    status: 'active', createdAt: input.at, updatedAt: input.at, phase: 'upgrade', createdBy: input.createdBy, creationRequest: structuredClone(input.request), catalogRevision: input.catalogRevision,
    traceGate: { required: targets.length, passed: 0, failed: 0 }, validationGate: { startedAt: input.at, operations: 0, passed: 0, reviews: 0, failed: 0 }, ...(input.targetGroup ? { targetGroup: input.targetGroup } : {}),
  }
}

export function startRestoration(change: StoredChangeSet, at: string, error?: string): void {
  if (change.phase === 'restore') return
  change.phase = 'restore'
  change.status = 'rolling-back'
  change.updatedAt = at
  if (error) change.error = error
  for (const target of change.targets) if (target.upgrade.status !== 'planned') {
    const original = target.upgrade.operation
    target.restore = { status: 'planned', operation: { ...original, id: original.id.replace(/\.upgrade$/, '.restore'), action: 'restore', guard: { ...original.guard!, restoreOf: original.id } } }
  }
}

export function confirmChangeSetExecution(change: StoredChangeSet, target: ChangeSetTarget, phase: 'upgrade' | 'restore', record: ComponentOperationRecord, at: string, observe?: ObserveService): void {
  if (observe) return observe.runSync('control.change-set.confirm', { componentId: target.componentId, 'change-set.id': change.id, phase,
    'operation.id': record.id }, operation => {
    confirmChangeSetExecution(change, target, phase, record, at)
    operation.event('control.change-set.confirmed', { componentId: target.componentId, phase, status: record.status })
  })
  const step = target[phase]
  if (!step || step.status === 'planned' || !sameComponentOperation(step.operation, record)) throw conflict('operation evidence does not match a dispatched change set target')
  checkInstallationOperationRecord(record)
  if (step.record && step.record.status !== 'pending-confirmation') {
    if (!isDeepStrictEqual(step.record, record)) throw conflict('a terminal operation result cannot change')
    return
  }
  step.record = structuredClone(record)
  step.status = record.status
  step.receivedAt = at
  step.error = record.error
  change.updatedAt = at
  if (phase === 'upgrade' && record.status === 'failed') startRestoration(change, at, record.error)
}

function restorationGroup(change: StoredChangeSet, target: ChangeSetTarget): ChangeSetTarget[] {
  const group = new Set([target])
  const dependsOn = (dependent: ChangeSetTarget, dependency: ChangeSetTarget) =>
    (dependency.role === 'server' || dependent.nodeId === dependency.nodeId) && change.components
      .find(component => component.release.componentId === dependent.componentId)!.release.dependencies?.some(item => item.componentId === dependency.componentId)
  for (const member of group) for (const candidate of change.targets) {
    if (candidate.restore && (dependsOn(member, candidate) || dependsOn(candidate, member))) group.add(candidate)
  }
  return [...group]
}

export function verifyChangeSetTarget(change: StoredChangeSet, target: ChangeSetTarget, actual: ComponentState | undefined, at: string, observe?: ObserveService): void {
  if (observe) return observe.runSync('control.change-set.verify', { componentId: target.componentId, 'change-set.id': change.id }, operation => {
    verifyChangeSetTarget(change, target, actual, at)
    const verification = target[change.phase]?.verification
    operation.event('control.change-set.verified', { componentId: target.componentId, phase: change.phase, status: verification?.status ?? 'pending' })
  })
  const step = target[change.phase]
  if (!step?.record || step.status !== 'completed' || step.verification || !step.receivedAt || target.role === 'client' && at <= step.receivedAt) return
  const expected = step.record.installation!
  const installationMatches = expected === null ? actual === undefined : actual?.installation !== undefined && sameInstallation(expected, actual.installation)
  if (change.phase === 'restore') {
    if (!step.installationVerification) step.installationVerification = { status: installationMatches ? 'verified' : 'failed', at,
      ...(installationMatches ? {} : { error: 'reported installation does not match the committed restoration' }) }
    if (installationMatches && expected?.enabled && restorationGroup(change, target).some(item => item.restore &&
      (['planned', 'pending-confirmation'].includes(item.restore.status) || item.restore.status === 'completed' && !item.restore.installationVerification
        || item.restore.receivedAt && at < item.restore.receivedAt))) { change.updatedAt = at; return }
  }
  const matches = installationMatches && (expected === null || actual?.health === (expected.enabled ? 'healthy' : 'offline') && !actual.lastError)
  step.verification = { status: matches ? 'verified' : 'failed', at, ...(matches ? {} : { error: 'reported installation or health does not match the committed operation result' }) }
  if (!matches && change.phase === 'upgrade') startRestoration(change, at, step.verification.error)
  change.updatedAt = at
}

export function nextChangeSetTarget(change: StoredChangeSet, nodeId?: string): ChangeSetTarget | undefined {
  if (change.phase === 'upgrade') {
    const pending = change.targets.filter(target => !verified(target.upgrade))
    return nodeId === undefined ? pending[0] : pending.find(target => target.componentId === pending[0]?.componentId && target.nodeId === nodeId)
  }
  const pending = [...change.targets].reverse().filter(target => target.restore && !target.restore.installationVerification && !failed(target.restore))
  const executable = pending.find(target => {
    if (target.upgrade.status === 'pending-confirmation' || nodeId !== undefined && target.nodeId !== nodeId) return false
    return !change.targets.some(dependent => dependent.restore && dependent.restore.installationVerification?.status !== 'verified'
      && change.components.find(component => component.release.componentId === dependent.componentId)!.release.dependencies?.some(dependency => dependency.componentId === target.componentId)
      && (target.role === 'server' || dependent.nodeId === target.nodeId))
  })
  if (executable) return executable
  if (pending.length) return
  return change.targets.find(target => target.restore?.status === 'completed' && !failed(target.restore) && !verified(target.restore)
    && (nodeId === undefined || target.nodeId === nodeId))
}

export function refreshChangeSetStatus(change: StoredChangeSet, at: string): void {
  if (['completed', 'rolled-back'].includes(change.status)) return
  if (change.phase === 'upgrade' && change.status === 'paused') return
  if (change.phase === 'restore') {
    const steps = change.targets.flatMap(target => target.restore ? [target.restore] : [])
    change.status = steps.some(failed) ? 'rollback-failed' : steps.some(step => step.status === 'pending-confirmation') || change.targets.some(target => target.upgrade.status === 'pending-confirmation') ? 'pending-confirmation'
      : steps.every(verified) ? 'rolled-back' : 'rolling-back'
  } else if (change.targets.some(target => failed(target.upgrade))) {
    startRestoration(change, at, 'component upgrade failed')
  } else if (change.targets.every(target => verified(target.upgrade))) {
    if (!['observing', 'needs-review', 'paused'].includes(change.status)) change.validationGate.startedAt = at
    if (change.status !== 'paused') change.status = change.validationGate.reviews ? 'needs-review' : 'observing'
  } else change.status = change.targets.some(target => target.upgrade.status === 'pending-confirmation') ? 'pending-confirmation' : 'active'
}

export function changeSetObservation(change: StoredChangeSet, observations: readonly TelemetryRecord[]): Pick<ReleaseChangeSetState, 'status' | 'error' | 'traceGate' | 'validationGate'> {
  const copy = { ...change }
  if (copy.phase === 'upgrade' && copy.status !== 'completed') {
    const passed = new Set<string>()
    const failed = new Set<string>()
    for (const target of copy.targets) {
      const anchors = observations.filter(record => record.nodeId === target.nodeId && record.componentId === target.componentId && record.version === target.upgrade.operation.version
        && record.startedAt >= copy.createdAt && record.operationId && (record.attributes?.['release.id'] === copy.releaseId || historicalReleaseTag(copy, record)))
      for (const anchor of anchors) {
        const related = observations.filter(record => record.traceId === anchor.traceId && record.operationId === anchor.operationId && record.startedAt >= copy.createdAt
          && (record.nodeId === target.nodeId || record.nodeId === 'server')
          && (record.attributes?.['release.id'] === undefined || record.attributes['release.id'] === copy.releaseId || historicalReleaseTag(copy, record)))
        if (related.some(record => record.status === 'error')) failed.add(targetKey(target))
        else if (related.some(record => record.attributes?.['result.outcome'])) passed.add(targetKey(target))
      }
    }
    copy.traceGate = { required: copy.targets.length, passed: [...passed].filter(key => !failed.has(key)).length, failed: failed.size }
    if (failed.size) { copy.status = 'paused'; copy.error = 'optional business Trace reported a failure' }
  }
  if (['observing', 'needs-review', 'paused'].includes(copy.status) && copy.phase === 'upgrade') {
    const groups = new Map<string, TelemetryRecord[]>()
    for (const record of observations) {
      if (!record.operationId || record.startedAt < copy.validationGate.startedAt || !copy.targets.some(target => target.nodeId === record.nodeId)) continue
      const key = `${record.nodeId}:${record.traceId}:${record.operationId}`
      groups.set(key, [...groups.get(key) ?? [], record])
    }
    const verdicts: string[] = []
    for (const records of groups.values()) {
      if (!records.some(record => copy.targets.some(target => target.nodeId === record.nodeId && target.componentId === record.componentId && target.upgrade.record?.installation?.version === record.version)
        && (record.attributes?.['release.id'] === copy.releaseId || historicalReleaseTag(copy, record)))) continue
      const values = records.filter(record => record.name === 'validation.evaluated').map(record => String(record.attributes?.verdict))
      const verdict = ['fail', 'review', 'pass'].find(value => values.includes(value))
      if (verdict) verdicts.push(verdict)
    }
    copy.validationGate = { ...copy.validationGate, operations: verdicts.length, passed: verdicts.filter(value => value === 'pass').length, reviews: verdicts.filter(value => value === 'review').length, failed: verdicts.filter(value => value === 'fail').length }
    if (copy.validationGate.failed) { copy.status = 'paused'; copy.error = 'business validation failed' }
    else if (copy.status !== 'paused') copy.status = copy.validationGate.reviews ? 'needs-review' : 'observing'
  }
  return { status: copy.status, error: copy.error, traceGate: copy.traceGate, validationGate: copy.validationGate }
}

export function projectChangeSet(change: StoredChangeSet, observations: readonly TelemetryRecord[]): ReleaseChangeSetState {
  const { createdBy: _, creationRequest: __, phase: ___, catalogRevision: ____, ...result } = change
  return structuredClone({ ...result, ...changeSetObservation(change, observations) })
}
