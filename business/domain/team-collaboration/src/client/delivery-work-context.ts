// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeliveryWorkMaterial } from '../../contracts/contract.js'
import type { WorkContext, WorkReference } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export function deliveryWorkContext(material: DeliveryWorkMaterial): WorkContext {
  const reference = (kind: string, id: string, value: number | string, published = false): WorkReference => ({ componentId: 'team-collaboration', kind, id, revision: { kind: published ? 'published-version' : 'object-revision', value } })
  return {
    summary: material.summary,
    sources: [reference('task-agreement', material.taskId, material.agreementRevision), reference('task-workflow', material.taskId, material.workflowRevision)],
    basis: material.adoptedBasis ? [reference('input-adoption', material.adoptedBasis.adoptionId, material.adoptedBasis.revision)] : [],
    guidance: [{ kind: 'business-guidance', id: material.guidance.id, componentId: material.guidance.componentId }, { componentId: material.currentBasis.specification.provider, kind: material.currentBasis.specification.kind, id: material.currentBasis.specification.id, revision: { kind: 'published-version', value: material.currentBasis.specification.version } }],
    reads: [{ componentId: 'team-collaboration', commandId: 'delivery-context-get', values: { project: material.projectId, task: material.taskId, node: material.nodeId } }],
    returns: [], skills: [],
  }
}
