// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from '../../../console/contracts/identity.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { controlBrowserObservationNodeId } from '../../telemetry/contracts/evidence.js'

export type DiagnosticActor = AdminActor & { diagnosticNodeIds?: ReadonlySet<string> }

export interface DiagnosticVisibility {
  nodes: ReadonlySet<string>
  groupScoped: boolean
}

export function diagnosticVisibility(actor: DiagnosticActor | void, visibleNodeIds: () => string[]): DiagnosticVisibility {
  if (!actor?.scope?.groupIds) return { nodes: new Set(visibleNodeIds()), groupScoped: false }
  if (!actor.diagnosticNodeIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
  return { nodes: actor.diagnosticNodeIds, groupScoped: true }
}

export const telemetryNodeVisible = (nodeId: string, visible: DiagnosticVisibility) =>
  nodeId === 'server' || nodeId === controlBrowserObservationNodeId ? !visible.groupScoped : visible.nodes.has(nodeId)

export const evidenceNodeVisible = (nodeId: string | undefined, visible: DiagnosticVisibility) =>
  nodeId ? nodeId !== controlBrowserObservationNodeId && telemetryNodeVisible(nodeId, visible) : !visible.groupScoped
