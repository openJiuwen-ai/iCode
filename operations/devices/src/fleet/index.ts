// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { NodeState } from '../../contracts/device.js'

export interface FleetNode extends NodeState {
  credentialHash: string
  concurrentDeploymentPlans?: boolean
  heartbeatRevision?: string
  enrollmentRequestId?: string
  enrollmentRequestHash?: string
  pendingComponentDeliveries?: Array<{ componentId: string; version: string }>
  repairOffers?: Array<{ id: string; planId: string; executionIds: string[]; previewIds: string[];
    updateTarget?: { targetId: string; revision: number }; completedAt?: string }>
}

export const visibleNodes = (nodes: FleetNode[], now: number, offlineAfterMs: number, observe?: ObserveService): NodeState[] => {
  if (observe) return observe.runSync('control.fleet.visible', { nodes: nodes.length }, operation => {
    const visible = visibleNodes(nodes, now, offlineAfterMs)
    operation.event('control.fleet.projected', { visible: visible.length, offline: visible.filter(node => node.health === 'offline').length })
    return visible
  })
  return nodes.filter(node => node.lifecycle !== 'revoked')
    .map(({ credentialHash: _, heartbeatRevision: _heartbeatRevision, enrollmentRequestId: _requestId, enrollmentRequestHash: _requestHash, pendingComponentDeliveries: _deliveries, repairOffers: _repairs, ...node }) => ({
      ...node, health: now - Date.parse(node.lastSeenAt) > offlineAfterMs ? 'offline' : node.health,
    }))
}
