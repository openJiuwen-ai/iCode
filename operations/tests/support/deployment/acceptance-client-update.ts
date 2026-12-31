// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ClientUpdateInput, ClientUpdateResult } from '../../../applications/deployment/contracts/client-update.js'
import type { PlatformUpdateState } from '../../../../framework/shared/installation-contracts/platform-update-state.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'

type Member = { componentId: string; version: string; sha256: string }
type Device = ClientUpdateResult['devices'][number]

export function checkedAcceptanceDevice(input: ClientUpdateInput, result: ClientUpdateResult, frozen: (id: string) => Member,
  original?: { preview: ClientUpdateResult; device?: Device }): Device {
  const [device] = result.devices
  if (input.nodeIds.length !== 1 || result.devices.length !== 1 || device?.nodeId !== input.nodeIds[0]
    || result.id !== sha256(Buffer.from(JSON.stringify({ clientUpdateRequest: input.requestKey })))
    || !isDeepStrictEqual(result.selection, input)) throw new Error('client update request or device differs from selection')
  if (device.deferredExternalFeeds?.length) throw new Error('client update deferred frozen targets')
  if (device.error || device.staleReport || device.retries?.length || ['failed', 'rolled-back', 'rejected', 'cancelled', 'superseded'].includes(device.status)) {
    throw new Error(`client update ${result.id} ${device.status}: ${device.error ?? 'unexpected replacement or retry'}`)
  }
  if (!original) {
    if (result.authorizedAt || result.outcome !== 'preview' || !['preview', 'already-target'].includes(device.status)
      || new Set(result.releases.map(item => item.componentId)).size !== result.releases.length
      || input.targets.some(target => !result.releases.some(item => item.componentId === target.componentId && item.version === target.version))) {
      throw new Error('invalid client update preview')
    }
    for (const member of result.releases) {
      const release = frozen(member.componentId)
      if (member.version !== release.version || member.sha256 !== release.sha256) throw new Error('client update differs from frozen publication: ' + member.componentId)
    }
  } else {
    const { preview, device: started } = original
    if (!result.authorizedAt || result.releaseSnapshotId !== preview.releaseSnapshotId || result.catalogRevision !== preview.catalogRevision
      || !isDeepStrictEqual(result.releases, preview.releases)
      || !device.targetId || !/^[a-f0-9]{64}$/.test(device.targetId) || !device.revision
      || started && (device.targetId !== started.targetId || device.revision !== started.revision)) throw new Error('client update target changed after authorization')
    if (device.status === 'applied' && (!device.appliedAt || !device.preparedAt)) throw new Error('applied update lacks preparation or application receipt')
  }
  return device
}

export function checkedPreparedUpdate(state: PlatformUpdateState, targetId: string, preview: ClientUpdateResult) {
  if (state.planId !== targetId || state.restartTarget?.id !== targetId || state.restartTarget.phase !== 'prepared'
    || !state.items.length || state.items.some(item => item.phase !== 'ready' || !preview.releases.some(release =>
      release.componentId === item.componentId && release.version === item.version))) throw new Error('local prepared update differs from Control target')
}

export function acceptanceUpdateInput(nodeId: string, targets: ClientUpdateInput['targets']): ClientUpdateInput {
  return { nodeIds: [nodeId], targets, requestKey: randomBytes(32).toString('hex'), requestExpiresAt: new Date(Date.now() + 3600_000).toISOString() }
}
