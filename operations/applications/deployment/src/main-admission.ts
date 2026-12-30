// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from '../../../../console/contracts/identity.js'
import { isDeepStrictEqual } from 'node:util'
import type { DeploymentPolicy } from '../contracts/deployment-policy.js'
import type { StoredDeploymentPreview, DeploymentSelection } from '../contracts/deployment-records.js'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import type { MainAcceptance, MainAcceptanceInput } from './main-acceptance.js'
import { verifyMainAcceptance } from './main-acceptance.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { AttachedEndpointSummary, ClientRuntimeMode, ClientUpdateOwner } from '../../../devices/contracts/device.js'
import { createMainClientUpdateBatch, type MainRollout, type MainRolloutBatchResult } from './main-rollout-batch.js'

export type { MainRollout } from './main-rollout-batch.js'

export function createMainAdmission(capabilities: {
  policy: DeploymentPolicy
  candidate(): Promise<MainCandidate>
  candidateBinding(): Promise<MainCandidate>
  origin(): string
  nodes(): Promise<Array<{ id: string; lifecycle?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; attachedEndpoints?: AttachedEndpointSummary[]; components?: Array<{ id: string; installation?: { enabled: boolean } }> }>>
  findRollout(candidateId: string): Promise<StoredDeploymentPreview | undefined>
  clientUpdates?: Parameters<typeof createMainClientUpdateBatch>[0]['clientUpdates']
  reader: { request<T>(path: string): Promise<T> }
  state: { readonly current: { mainAcceptances?: MainAcceptance[]; mainRollouts?: MainRollout[] }; withStore<T>(work: () => Promise<T>): Promise<T>; readStore<T>(work: () => Promise<T>): Promise<T>; save(): Promise<void> }
}) {
  const { policy, state } = capabilities
  const receipt = (candidateId: string) => state.current.mainAcceptances?.find(item => item.candidateId === candidateId)
  function hasAcceptedReceipt(candidate: MainCandidate) {
    const accepted = receipt(candidate.id)
    return !!accepted && accepted.schemaVersion === 1 && accepted.status === 'accepted' && accepted.sourceCommit === candidate.sourceCommit
      && new URL(accepted.origin).origin === new URL(capabilities.origin()).origin
      && accepted.combinationId === candidate.combination.id && /^[a-f0-9]{64}$/.test(accepted.planId) && /^[a-f0-9]{64}$/.test(accepted.deploymentId)
      && isDeepStrictEqual(accepted.publication, candidate.publication) && isDeepStrictEqual(accepted.catalog, candidate.catalog)
      && Array.isArray(accepted.operations) && accepted.operations.length > 0 && accepted.operations.every(item => /^[a-f0-9]{32}$/.test(item.traceId) && /^[a-f0-9]{64}$/.test(item.evidenceSha256))
  }
  async function assertAccepted(candidate: MainCandidate) {
    if (policy.purpose !== 'main') return
    if (!await state.readStore(async () => hasAcceptedReceipt(candidate))) throw new HttpError(409, 'MAIN candidate is integrating, failed or missing acceptance evidence; ordinary client selection is closed')
  }
  async function assertSelection(candidate: MainCandidate, selection: DeploymentSelection) {
    if (policy.purpose !== 'main') return
    const dedicated = policy.mainValidationNodeIds ?? []
    if (selection.autoConfirmCore && selection.nodeIds.some(id => !dedicated.includes(id))) throw new HttpError(409, 'unattended MAIN Core authorization is limited to fixed validation clients')
    if (selection.nodeIds.some(id => !dedicated.includes(id))) await assertAccepted(candidate)
  }
  const batch = capabilities.clientUpdates ? createMainClientUpdateBatch({ clientUpdates: capabilities.clientUpdates,
    candidate: capabilities.candidate, candidateBinding: capabilities.candidateBinding, assertAccepted, nodes: capabilities.nodes, original: capabilities.findRollout,
    validationNodeIds: policy.mainValidationNodeIds ?? [], sideValidationNodeIds: policy.mainSideValidationNodeIds ?? [],
    state }) : undefined
  return {
    batch(candidateId: string, start: boolean, actor: AdminActor) {
      if (policy.purpose !== 'main' || !batch) throw new HttpError(409, 'MAIN per-device batch is unavailable')
      return batch(candidateId, start, actor)
    },
    async rolloutPreview(actor: AdminActor): Promise<MainRolloutBatchResult> {
      if (policy.purpose !== 'main' || !batch) throw new HttpError(409, 'MAIN restart update batch is unavailable')
      return batch((await capabilities.candidate()).id, false, actor)
    },
    assertAccepted, assertSelection, hasAcceptedReceipt,
    async status() {
      if (policy.purpose !== 'main') throw new HttpError(409, 'MAIN admission is unavailable for this instance')
      const candidate = await capabilities.candidate()
      return state.readStore(async () => ({ candidateId: candidate.id, validationNodeIds: policy.mainValidationNodeIds ?? [], sideValidationNodeIds: policy.mainSideValidationNodeIds ?? [], acceptance: hasAcceptedReceipt(candidate) ? structuredClone(receipt(candidate.id)!) : null,
        ...(receipt(candidate.id) && !hasAcceptedReceipt(candidate) ? { acceptanceError: 'stored acceptance does not match this instance and candidate; evidence retained' } : {}), rollout: structuredClone(state.current.mainRollouts?.find(item => item.candidateId === candidate.id) ?? null) }))
    },
    async accept(input: MainAcceptanceInput) {
      if (!input || Object.keys(input).sort().join() !== 'businessOperations,clientNodeId,deploymentId') throw new HttpError(400, 'MAIN acceptance requires only original evidence identities')
      if (policy.purpose !== 'main' || !(policy.mainValidationNodeIds ?? []).includes(input.clientNodeId)) throw new HttpError(409, 'acceptance requires a fixed MAIN validation client')
      const candidate = await capabilities.candidate()
      const existing = await state.readStore(async () => structuredClone(receipt(candidate.id)))
      if (existing) {
        if (!hasAcceptedReceipt(candidate)) throw new HttpError(409, 'stored MAIN acceptance does not match this instance and candidate; evidence retained')
        if (existing.deploymentId !== input.deploymentId || existing.client.nodeId !== input.clientNodeId
          || !isDeepStrictEqual(existing.operations.map(({ operationId, componentId, name }) => ({ operationId, componentId, name })), input.businessOperations)) throw new HttpError(409, 'MAIN acceptance already exists with different evidence identities')
        return existing
      }
      const verified = await verifyMainAcceptance(candidate, input, capabilities.reader)
      return state.withStore(async () => {
        if ((await capabilities.candidateBinding()).id !== candidate.id) throw new HttpError(409, 'MAIN candidate changed during acceptance')
        const current = receipt(candidate.id)
        if (current && !isDeepStrictEqual(current, verified)) throw new HttpError(409, 'MAIN acceptance was concurrently recorded')
        if (!current) { (state.current.mainAcceptances ??= []).push(verified); await state.save() }
        return structuredClone(current ?? verified)
      })
    },
  }
}
