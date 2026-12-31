// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentArchiveEntry } from '../../contracts/deployment-history.js'
import { deploymentStatus, readDeploymentRecord } from '../delivery/deployment-archive.js'
import type { DeploymentSelection } from '../../contracts/deployment-records.js'
import type { GroupTargetProjection } from '../../../../devices/contracts/group-targets.js'
import { isControlPushEligibleNode, type AttachedEndpointSummary, type ClientRuntimeMode, type ClientUpdateOwner } from '../../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds } from '../../../../devices/src/remote-headless.js'
import type { createDeploymentController } from "../delivery/deployment-controller.js";
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { DeploymentSwitchPolicy } from '../../contracts/deployment-plan.js'
import type { AdminDeploymentSelection, RejectedDeploymentTarget, AdminDeploymentPreview, AdminDeploymentService } from '../../contracts/admin-deployment.js'
import { deploymentDetail, deploymentOverview, deploymentWarningDevices } from '../delivery/deployment-query.js'

export function createAdminDeploymentService(capabilities: {
  deployments: ReturnType<typeof createDeploymentController>
  state: { readonly current: {
    nodes: ReadonlyArray<{ id: string; accountUserId?: string; lifecycle?: string; hostname?: string; health?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; attachedEndpoints?: AttachedEndpointSummary[] }>
    deploymentArchives?: DeploymentArchiveEntry[]
    deployments?: import('../../contracts/deployment-records.js').StoredDeploymentExecution[]
    deploymentPreviews?: import('../../contracts/deployment-records.js').StoredDeploymentPreview[]
  }; readStore<T>(work: () => Promise<T>): Promise<T> }
  managementGroups(): Promise<GroupTargetProjection>
}): AdminDeploymentService {
  const { deployments, state, managementGroups } = capabilities

  async function resolve(selection: AdminDeploymentSelection): Promise<{ selection: DeploymentSelection; rejectedTargets: RejectedDeploymentTarget[] }> {
    let selectedIds: string[]
    if ('groupId' in selection) {
      const directory = await managementGroups()
      if (!directory.groups.some(group => group.id === selection.groupId)) throw new HttpError(404, 'group not found')
      const users = new Set(directory.members.filter(member => member.groupId === selection.groupId).map(member => member.userId))
      selectedIds = await state.readStore(async () => state.current.nodes
        .filter(node => isControlPushEligibleNode(node) && node.accountUserId && users.has(node.accountUserId))
        .map(node => node.id))
    } else selectedIds = [...new Set(selection.nodeIds)]
    const snapshot = await state.readStore(async () => structuredClone(state.current.nodes))
    if (!('groupId' in selection)) assertControlPushEligibleNodeIds(selectedIds, snapshot)
    const nodeIds: string[] = [], rejectedTargets: RejectedDeploymentTarget[] = []
    for (const nodeId of selectedIds) {
      const node = snapshot.find(item => item.id === nodeId)
      const reason = !node ? 'client-not-found' : node.lifecycle === 'revoked' ? 'client-revoked' : node.lifecycle === 'uninstalled' ? 'client-uninstalled' : undefined
      if (reason) rejectedTargets.push({ nodeId, reason })
      else nodeIds.push(nodeId)
    }
    if (selection.scope === 'client' && !nodeIds.length) throw new HttpError(409, 'deployment selection has no eligible clients')
    const { groupId: _, ...rest } = selection as AdminDeploymentSelection & { groupId?: string }
    return { selection: { ...rest, nodeIds }, rejectedTargets }
  }

  const queryHistory = async (id: string) => {
    const status = deploymentStatus(state.current, id)
    const execution = status.execution ? await readDeploymentRecord(state.current, 'execution', status.execution.plan.id) : undefined
    const preview = await readDeploymentRecord(state.current, 'preview', execution?.requestId ?? id)
    return { ...state.current, deployments: execution ? [execution] : [], deploymentPreviews: preview ? [preview] : [] }
  }
  return {
    async clientUpdateSelection(input) {
      const resolved = await resolve({ ...input, scope: 'client' })
      if (resolved.rejectedTargets.length) throw new HttpError(409, 'client selection contains missing or ineligible devices')
      return deployments.clientUpdateSelection(resolved.selection.nodeIds, resolved.selection.targets, input.allLatest === true)
    },
    mainHoldStatus: () => state.readStore(async () => deployments.mainHoldStatus()),
    mainHold: (action, candidateId, actor, previousHold) => deployments.mainHold(action, candidateId, actor.userId, previousHold),
    isolation: () => deployments.isolation(),
    serverOptions: () => deployments.serverOptions(),
    snapshot: (page = 1) => state.readStore(async () => deployments.snapshot(page)),
    status: id => state.readStore(async () => { const status = deploymentStatus(state.current, id); if (!status.preview && !status.execution) throw new HttpError(404, 'deployment not found'); return structuredClone(status) }),
    record: id => state.readStore(async () => { const history = await queryHistory(id); if (!history.deployments.length && !history.deploymentPreviews.length) throw new HttpError(404, 'deployment not found'); return structuredClone({ preview: history.deploymentPreviews[0] ?? null, execution: history.deployments[0] ?? null }) }),
    overview: options => state.readStore(async () => deploymentOverview(state.current, options)),
    detail: (id, options) => state.readStore(async () => deploymentDetail(await queryHistory(id), id, options)),
    warningDevices: (id, key, page) => state.readStore(async () => deploymentWarningDevices(await queryHistory(id), id, key, page)),
    async preview(selection: AdminDeploymentSelection, actor: AdminActor): Promise<AdminDeploymentPreview> {
      const resolved = await resolve(selection)
      const requestedSelection = selection.groupId !== undefined ? { groupId: selection.groupId } : { nodeIds: [...new Set(selection.nodeIds)] }
      const preview = await deployments.preview(resolved.selection, actor.userId, actor, { requestedSelection, rejectedTargets: resolved.rejectedTargets })
      return { ...preview, rejectedTargets: preview.rejectedTargets ?? [] }
    },
    start: (id: string, actor: AdminActor, policy?: Extract<DeploymentSwitchPolicy, 'independent' | 'manual'>) => deployments.start(id, actor.userId, actor, policy),
    authorizeSwitch: (id: string, actor: AdminActor) => deployments.authorizeSwitch(id, actor.userId, actor),
    withdraw: (id: string, actor: AdminActor) => deployments.withdraw(id, actor.userId, actor),
    reconcileError: (id: string, targetNodeId: string, preparationId: string, reason: string, actor: AdminActor) =>
      deployments.reconcileError(id, targetNodeId, preparationId, reason, actor),
    reconcileLegacyClient: (nodeId: string, reason: string, actor: AdminActor) =>
      deployments.reconcileLegacyClient(nodeId, reason, actor),
    wake: () => deployments.wake(),
    schedule: () => deployments.schedule(),
  }
}
