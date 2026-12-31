// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentStatus } from '../contracts/deployment-history.js'
import type { HostDeploymentState } from '../contracts/host-state.js'

import { HttpError } from '../../../../framework/shared/http/request-contract.js'

export function reconcileHostDeployment(deployment: HostDeploymentState, executions: readonly NonNullable<DeploymentStatus['execution']>[]): boolean {
  if (!deployment.coordinated || !['pending', 'ready'].includes(deployment.status)) return false
  const owner = executions.find(item => item.plan.id === deployment.coordinated!.planId)
  if (!owner) throw new HttpError(409, 'Host deployment owner is missing')
  const server = owner.hosts.find(host => host.nodeId === 'server')
  if (!server || server.preparationId !== deployment.coordinated.preparationId) throw new HttpError(409, 'Host deployment preparation differs from its owner')
  if (!owner.withdrawnAt && !['failed', 'rolled-back', 'revoked', 'superseded'].includes(server.phase)) return false
  if (deployment.coordinated.action === 'cancel') return false
  deployment.coordinated.action = 'cancel'
  return true
}
