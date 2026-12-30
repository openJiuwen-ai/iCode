// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import { assertMainEnvironmentInstallations } from './main-targets.js'
import type { EnvironmentPlugins } from '../contracts/environment-plugins.js'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import { assertStableMainVersions } from '../../../../engineering/release/src/main-candidate.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { StoredDeploymentExecution } from '../contracts/deployment-records.js'
import { accountGroupsOperations } from '../acceptance/account-groups.js'
import { assertDeploymentCandidateRelease } from './candidate-admission.js'
import { deploymentPlanId } from './runtime/deployment-plan.js'

export interface MainAcceptanceInput {
  deploymentId: string; clientNodeId: string
  businessOperations: Array<{ operationId: string; componentId: string; name: string }>
}
export type MainAcceptance = Awaited<ReturnType<typeof verifyMainAcceptance>>

export function assertMainExecution(candidate: MainCandidate, execution: StoredDeploymentExecution, components: ComponentState[]) {
  assertStableMainVersions(candidate)
  const { id, ...body } = execution.plan
  if (deploymentPlanId(body) !== id || execution.plan.candidateId !== candidate.id || execution.error || execution.withdrawnAt
    || !execution.hosts.length || execution.hosts.length !== execution.plan.hosts.length || new Set(execution.hosts.map(host => host.nodeId)).size !== execution.hosts.length
    || execution.plan.hosts.some(host => !execution.hosts.some(actual => actual.nodeId === host.nodeId && actual.phase === 'completed' && !actual.error))) throw new Error('main deployment has not completed the exact candidate plan')
  for (const host of execution.plan.hosts) for (const item of host.components) if (item.enabled || item.change) assertDeploymentCandidateRelease(candidate, item.release)
  for (const component of components) {
    if (!component.installation) throw new Error(`main actual installation has no identity: ${component.id}`)
    if (!component.installation.enabled) continue
    const release = candidate.components.find(item => item.release.componentId === component.id)?.release
    if (!release || component.health !== 'healthy' || component.version !== release.version || component.installation.version !== release.version || component.installation?.artifactSha256 !== release.sha256) throw new Error(`main actual installation differs: ${component.id}`)
  }
  for (const host of execution.plan.hosts.filter(host => host.role === 'server')) for (const item of host.components.filter(item => item.enabled)) {
    if (!components.some(component => component.id === item.release.componentId && component.installation?.enabled)) throw new Error(`main installation is missing: ${item.release.componentId}`)
  }
}

export async function verifyMainAcceptance(candidate: MainCandidate, input: MainAcceptanceInput, client: { request<T>(path: string): Promise<T> }, now = Date.now, waitForEvidenceMs = 0) {
  if (!input || Object.keys(input).some(key => !['deploymentId', 'clientNodeId', 'businessOperations'].includes(key))
    || typeof input.deploymentId !== 'string' || !/^[a-f0-9]{64}$/.test(input.deploymentId) || !input.clientNodeId
    || !Array.isArray(input.businessOperations) || input.businessOperations.length !== accountGroupsOperations.length
    || input.businessOperations.some(item => !item || Object.keys(item).sort().join() !== 'componentId,name,operationId')
    || new Set(input.businessOperations.map(item => item.operationId)).size !== input.businessOperations.length
    || !accountGroupsOperations.every(expected => input.businessOperations.some(item => item.componentId === expected.componentId && item.name === expected.name))) throw new Error('acceptance requires exact deployment, independent client and business operation identities')
  const identity = await client.request<{ purpose: string; channel: string; origin: string }>('/api/instance')
  if (identity.purpose !== 'main' || identity.channel !== 'test' || !identity.origin) throw new Error('acceptance is connected to another environment')
  const record = await client.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${input.deploymentId}/record`)
  if (!record.execution || record.execution.requestId !== input.deploymentId) throw new Error('main original deployment execution is missing or differs')
  const overview = await client.request<{ components: ComponentState[] }>('/api/server-overview?view=current')
  assertMainExecution(candidate, record.execution, overview.components)
  const policy = await client.request<EnvironmentPlugins>('/api/deployments/plugin-policy')
  await assertMainEnvironmentInstallations(candidate, policy, 'server', overview.components)
  const nodes = await client.request<Array<{ id: string; health: string; lastSeenAt: string; components: ComponentState[] }>>('/api/nodes')
  const node = nodes.find(node => node.id === input.clientNodeId)
  if (!node || node.health !== 'healthy' || !Number.isFinite(Date.parse(node.lastSeenAt)) || now() - Date.parse(node.lastSeenAt) > 60_000) throw new Error('independent main client is offline or unhealthy')
  if (!node.components.some(component => component.id === 'client-core' && component.installation?.enabled)) throw new Error('main client Core identity is missing')
  for (const component of node.components) {
    if (!component.installation) throw new Error(`main client installation has no identity: ${component.id}`)
    if (!component.installation.enabled) continue
    const release = candidate.components.find(item => item.release.componentId === component.id)?.release
    if (!release || component.health !== 'healthy' || component.version !== release.version || component.installation.version !== release.version || component.installation?.artifactSha256 !== release.sha256) throw new Error(`main client identity differs: ${component.id}`)
  }
  await assertMainEnvironmentInstallations(candidate, policy, 'client', node.components)
  const operations = []
  const completedAt = Math.max(...record.execution.hosts.map(host => Date.parse(host.updatedAt)))
  for (const business of input.businessOperations) {
    const { operationId, componentId, name } = business
    if (typeof operationId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(operationId)) throw new Error('invalid business operation identity')
    const deadline = now() + waitForEvidenceMs
    let matched: { traceId: string; evidenceSha256: string } | undefined
    while (!matched) {
      const evidence = await client.request<TelemetryRecord[]>(`/api/telemetry?nodeId=${encodeURIComponent(node.id)}`)
      const version = candidate.components.find(item => item.release.componentId === componentId)?.release.version
      const span = evidence.find(item => item.operationId === operationId && item.componentId === componentId && item.version === version
        && item.nodeId === 'server' && item.kind === 'span' && item.name === name && item.status === 'ok' && Date.parse(item.startedAt) >= completedAt)
      if (span && evidence.some(item => item.nodeId === node.id && item.traceId === span.traceId)
        && evidence.some(item => item.operationId === operationId && item.componentId === componentId && item.nodeId === 'server' && item.traceId === span.traceId && item.status === 'ok' && item.name === 'operation.completed' && item.attributes?.name === name)) matched = { traceId: span.traceId, evidenceSha256: sha256(Buffer.from(JSON.stringify(evidence))) }
      else {
        if (now() >= deadline) throw new Error(`business operation has no completed cross-end Trace: ${operationId}`)
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    }
    operations.push({ ...business, ...matched })
  }
  const result = { schemaVersion: 1, status: 'accepted', candidateId: candidate.id, combinationId: candidate.combination.id, sourceCommit: candidate.sourceCommit, publication: candidate.publication,
    deploymentId: input.deploymentId, planId: record.execution.plan.id, deploymentCatalogRevision: record.execution.plan.catalogRevision, catalog: candidate.catalog, origin: identity.origin, acceptedAt: new Date(now()).toISOString(),
    server: overview.components.map(component => ({ id: component.id, version: component.version, installation: component.installation })), client: { nodeId: node.id, components: node.components.map(component => ({ id: component.id, version: component.version, installation: component.installation })) }, operations }
  return result
}

export async function verifyOrReuseMainAcceptance(candidate: MainCandidate, input: MainAcceptanceInput, client: { request<T>(path: string): Promise<T> }) {
  const admission = await client.request<{ candidateId: string; acceptance: MainAcceptance | null; acceptanceError?: string }>('/api/deployments/main-admission')
  if (admission.candidateId !== candidate.id || admission.acceptanceError) throw new Error('MAIN acceptance binding differs or is invalid')
  const previous = admission.acceptance
  if (!previous) return verifyMainAcceptance(candidate, input, client, Date.now, 60_000)
  if (previous.candidateId !== candidate.id || previous.deploymentId !== input.deploymentId || previous.client.nodeId !== input.clientNodeId
    || !isDeepStrictEqual(previous.operations.map(({ operationId, componentId, name }) => ({ operationId, componentId, name })), input.businessOperations)) throw new Error('MAIN acceptance already exists with different original evidence identities')
  return previous
}
