// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentArchiveStore } from '../../contracts/deployment-history.js'
import { readFile } from 'node:fs/promises'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

export const deploymentFields = ['mainAcceptances', 'mainRollouts', 'clientRollouts', 'clientUpdates', 'clientUpdateLatest', 'deploymentPreviews', 'deployments', 'deploymentArchives', 'deploymentAuditRecords', 'rollouts', 'featureRollouts', 'serverDeployments', 'hostDeployments', 'serverUpgradeBatches', 'deploymentReleaseSnapshotFiles'] as const
export interface DeploymentReference { slot: 0 | 1; sha256: string }

export async function loadDeploymentState(file: string, loaded: object & { deploymentSnapshot?: DeploymentReference }): Promise<DeploymentReference | undefined> {
  const reference = loaded.deploymentSnapshot
  if (reference === undefined) return undefined
  if (!reference || ![0, 1].includes(reference.slot) || !/^[a-f0-9]{64}$/.test(reference.sha256)
    || deploymentFields.some(key => Object.hasOwn(loaded, key)) || Object.hasOwn(loaded, 'deploymentReleaseSnapshots')) throw new Error('invalid deployment snapshot reference')
  let bytes: Buffer
  try { bytes = await readFile(`${file}.deployments.${reference.slot}.json`) }
  catch (error) { throw new Error('committed deployment snapshot is unavailable', { cause: error }) }
  if (sha256(bytes) !== reference.sha256) throw new Error('deployment snapshot integrity check failed')
  const history = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  if (!history || typeof history !== 'object' || Array.isArray(history) || Object.keys(history).some(key => !(deploymentFields as readonly string[]).includes(key))) throw new Error('invalid deployment snapshot content')
  for (const key of deploymentFields) {
    const optional = ['mainAcceptances', 'mainRollouts', 'clientRollouts', 'clientUpdates', 'clientUpdateLatest', 'deploymentPreviews', 'deployments', 'deploymentArchives', 'deploymentAuditRecords'].includes(key)
    if ((!optional || Object.hasOwn(history, key)) && !Array.isArray(history[key])) throw new Error('invalid deployment snapshot content')
  }
  Object.assign(loaded, history)
  delete loaded.deploymentSnapshot
  return reference
}

export function hasActiveServerInstallWork(state: DeploymentArchiveStore): boolean {
  if (state.deployments !== undefined && !Array.isArray(state.deployments) || state.deploymentPreviews !== undefined && !Array.isArray(state.deploymentPreviews)) throw new Error('invalid deployment work state')
  return (state.deployments ?? []).some(execution => execution.hosts.some(status => !['completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(status.phase)
    && execution.plan.hosts.find(host => host.nodeId === status.nodeId)?.role === 'server'))
    || (state.deploymentPreviews ?? []).some(preview => Boolean(preview.authorizedAt && !preview.childPlanId && !preview.withdrawnAt && !preview.supersededBy && !preview.error
      && preview.desiredTargets.some(host => host.nodeId === 'server' && host.targets.length)))
}
