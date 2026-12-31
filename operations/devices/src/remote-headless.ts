// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AttachedEndpointSummary, ClientRuntimeMode, ClientUpdateOwner, NodeState } from '../contracts/device.js'
import { isControlPushEligibleNode } from '../contracts/device.js'
import { isValidRemoteEndpointId } from '../../../framework/shared/remote-tunnel/contracts/tunnel.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import { platform } from './component-contract.js'

export const REMOTE_HEADLESS_ROLLOUT_ERROR = 'remote headless clients are managed by their host desktop and cannot be selected for Control rollout'

const runtimeModes = new Set<ClientRuntimeMode>(['standard', 'remote-headless'])
const updateOwners = new Set<ClientUpdateOwner>(['daemon', 'host-desktop'])
const healthValues = new Set(['healthy', 'pending', 'critical', 'offline'])
const attachedEndpointKeys = new Set([
  'endpointId', 'name', 'hostname', 'platform', 'runtimeMode', 'clientUpdateOwner',
  'hostNodeId', 'remoteInstanceId', 'version', 'health', 'connected', 'lastSeenAt',
])
const MAX_ATTACHED_ENDPOINTS = 64

export function checkedClientRuntimeMode(value: unknown): ClientRuntimeMode | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !runtimeModes.has(value as ClientRuntimeMode)) {
    throw new HttpError(400, 'invalid runtime mode')
  }
  return value as ClientRuntimeMode
}

export function checkedClientUpdateOwner(value: unknown): ClientUpdateOwner | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !updateOwners.has(value as ClientUpdateOwner)) {
    throw new HttpError(400, 'invalid client update owner')
  }
  return value as ClientUpdateOwner
}

export function checkedAttachedEndpoints(
  value: unknown,
  hostNodeId: string,
  existingNodeIds?: ReadonlySet<string>,
): AttachedEndpointSummary[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_ATTACHED_ENDPOINTS) {
    throw new HttpError(400, 'invalid attached endpoints')
  }
  const seen = new Set<string>()
  return value.map(raw => {
    const entry = object(raw)
    if (Object.keys(entry).some(key => !attachedEndpointKeys.has(key))) {
      throw new HttpError(400, 'unknown attached endpoint field')
    }
    if (!isValidRemoteEndpointId(entry.endpointId)) {
      throw new HttpError(400, 'invalid attached endpoint id')
    }
    if (entry.endpointId === hostNodeId || existingNodeIds?.has(entry.endpointId)) {
      throw new HttpError(400, `attached endpoint id conflicts with a registered device node id: ${entry.endpointId}`)
    }
    if (seen.has(entry.endpointId)) {
      throw new HttpError(400, `duplicate attached endpoint id: ${entry.endpointId}`)
    }
    seen.add(entry.endpointId)
    if (entry.runtimeMode !== 'remote-headless') {
      throw new HttpError(400, 'attached endpoint runtimeMode must be remote-headless')
    }
    if (entry.clientUpdateOwner !== 'host-desktop') {
      throw new HttpError(400, 'attached endpoint clientUpdateOwner must be host-desktop')
    }
    if (entry.hostNodeId !== hostNodeId) {
      throw new HttpError(400, 'attached endpoint hostNodeId must match reporting node')
    }
    const name = string(entry.name, 'attached endpoint name', 128)
    const hostname = string(entry.hostname, 'attached endpoint hostname', 128)
    const endpointPlatform = platform(entry.platform)
    if (typeof entry.health !== 'string' || !healthValues.has(entry.health)) {
      throw new HttpError(400, 'invalid attached endpoint health')
    }
    if (typeof entry.connected !== 'boolean') {
      throw new HttpError(400, 'invalid attached endpoint connected flag')
    }
    if (typeof entry.lastSeenAt !== 'string' || !entry.lastSeenAt || entry.lastSeenAt.length > 64 || !Number.isFinite(Date.parse(entry.lastSeenAt))) {
      throw new HttpError(400, 'invalid attached endpoint lastSeenAt')
    }
    const remoteInstanceId = entry.remoteInstanceId === undefined ? undefined : string(entry.remoteInstanceId, 'attached endpoint remoteInstanceId', 128)
    const version = entry.version === undefined ? undefined : string(entry.version, 'attached endpoint version', 128)
    return {
      endpointId: entry.endpointId,
      name,
      hostname,
      platform: endpointPlatform,
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId,
      ...(remoteInstanceId !== undefined ? { remoteInstanceId } : {}),
      ...(version !== undefined ? { version } : {}),
      health: entry.health as AttachedEndpointSummary['health'],
      connected: entry.connected,
      lastSeenAt: entry.lastSeenAt,
    }
  })
}

export type ControlPushTargetNode = Pick<NodeState, 'id' | 'runtimeMode' | 'clientUpdateOwner' | 'attachedEndpoints'> & { lifecycle?: string }

export function isAttachedRemoteEndpointId(
  id: string,
  nodes: ReadonlyArray<Pick<NodeState, 'attachedEndpoints'> & { lifecycle?: string }>,
): boolean {
  return nodes.some(node =>
    node.lifecycle !== 'revoked'
    && node.lifecycle !== 'uninstalled'
    && node.attachedEndpoints?.some(endpoint => endpoint.endpointId === id) === true,
  )
}

export function assertControlPushEligibleNodeIds(
  nodeIds: readonly string[],
  nodes: ReadonlyArray<ControlPushTargetNode>,
): void {
  for (const id of nodeIds) {
    const node = nodes.find(item => item.id === id)
    if (node) {
      if (!isControlPushEligibleNode(node)) {
        throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      }
      continue
    }
    if (isAttachedRemoteEndpointId(id, nodes)) {
      throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
    }
  }
}
