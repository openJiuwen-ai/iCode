// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import { type MainClientControl } from './main-client-upgrade.js'
import type { MainRolloutBatchResult } from './main-rollout-batch.js'
import type { MainAcceptance } from './main-acceptance.js'

interface RolloutSelection { candidateId: string; origin: string; nodeIds: string[]; validationNodeIds: string[]; deploymentId?: string }
export interface RolloutJournal {
  read<T>(name: string): Promise<T | undefined>
  save(name: string, value: unknown): Promise<void>
}

export async function rolloutMainClientComponents(input: { candidate: MainCandidate; expectedOrigin: string; validationNodeId: string; control: MainClientControl; journal: RolloutJournal }) {
  const { candidate, control, journal } = input
  const identity = (await control.command<{ purpose: string; channel: string; origin: string }>(['server', 'identity'])).value
  const origin = new URL(identity.origin).origin
  if (identity.purpose !== 'main' || identity.channel !== 'test' || origin !== new URL(input.expectedOrigin).origin) throw new Error('rollout requires the actual MAIN Control instance')
  const admission = (await control.command<{ candidateId: string; validationNodeIds: string[]; acceptance: MainAcceptance | null }>(['deployments', 'main-admission'])).value
  if (admission.candidateId !== candidate.id || !admission.acceptance || admission.acceptance.candidateId !== candidate.id
    || admission.acceptance.sourceCommit !== candidate.sourceCommit || new URL(admission.acceptance.origin).origin !== origin
    || admission.acceptance.client.nodeId !== input.validationNodeId || !admission.validationNodeIds.length || !admission.validationNodeIds.includes(admission.acceptance.client.nodeId)) throw new Error('MAIN rollout requires Control-verified acceptance of this candidate')
  const command = ['deployments', 'main-rollout', '--candidate', candidate.id]
  const query = async () => (await control.command<MainRolloutBatchResult>(command)).value
  const frozen = await query()
  const selected: RolloutSelection = { candidateId: frozen.candidateId, nodeIds: frozen.nodeIds, validationNodeIds: frozen.validationNodeIds, origin, deploymentId: frozen.deploymentId }
  function validate(result: MainRolloutBatchResult) {
    if (result.schemaVersion !== 1 || result.candidateId !== candidate.id || !/^[a-f0-9]{64}$/.test(result.deploymentId)
      || result.deploymentId !== selected.deploymentId || !isDeepStrictEqual(result.nodeIds, selected.nodeIds)
      || !isDeepStrictEqual(result.validationNodeIds, admission.validationNodeIds)
      || new Set(result.nodeIds).size !== result.nodeIds.length || result.nodeIds.some(id => admission.validationNodeIds.includes(id))
      || !isDeepStrictEqual(result.devices.map(device => device.nodeId).sort(), [...result.nodeIds].sort())
      || !['no-targets', 'prepared', 'completed', 'pending', 'partial', 'blocked', 'failed', 'superseded'].includes(result.status)
      || typeof result.started !== 'boolean') throw new Error('MAIN rollout frozen batch authorization differs')
    const complete = result.devices.every(device => ['applied', 'completed', 'already-target'].includes(device.status))
    const prepared = result.devices.every(device => device.status === 'already-target' || device.status !== 'superseded' && device.preparedAt)
    if (result.status === 'completed' && (!result.devices.length || !complete)
      || result.status === 'prepared' && (!result.devices.length || !prepared)
      || result.status === 'no-targets' && result.devices.length) throw new Error('MAIN rollout completion differs from device evidence')
  }
  validate(frozen)
  const retained = await journal.read<RolloutSelection>('targets')
  if (retained && !isDeepStrictEqual(retained, selected)) throw new Error('local rollout identity differs from Control')
  await journal.save('targets', selected)
  await journal.save('selection', frozen)
  if (['no-targets', 'prepared', 'completed', 'superseded'].includes(frozen.status)) {
    const summary = { ...frozen, stage: 'selection' }
    await journal.save('summary', summary); return summary
  }
  const errors: unknown[] = []
  try {
    const started = (await control.command<MainRolloutBatchResult>([...command, '--start'])).value
    validate(started)
    await journal.save('started', started)
  } catch (error) { errors.push(error) }
  let record: MainRolloutBatchResult | undefined
  try {
    const observed = await query()
    validate(observed)
    await journal.save('record', observed)
    record = observed
  } catch (error) { errors.push(error) }
  const summary = { ...(record ?? frozen), stage: 'execution',
    ...(errors.length ? { status: 'failed', started: record?.started ?? null,
      devices: record?.devices ?? frozen.devices.map(device => ({ ...device, status: 'unknown' })),
      errors: errors.map(error => error instanceof Error ? error.message : String(error)) } : {}) }
  try { await journal.save('summary', summary) } catch (error) { errors.push(error) }
  if (errors.length > 1) throw new AggregateError(errors, `MAIN rollout failed; original batch ${selected.deploymentId} and observation errors retained`)
  if (errors.length) throw errors[0]
  if (['failed', 'blocked'].includes(summary.status)) throw new Error(`MAIN rollout ${summary.status}; inspect original batch ${selected.deploymentId}`)
  return summary
}
