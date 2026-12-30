// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import assert from 'node:assert/strict'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { reconcileHostDeployment } from '../../../../applications/deployment/src/host-deployment-lifecycle.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'


caseTest('Host cancellation follows its frozen owner without cancelling an active or applying preparation', { category: 'unit', reason: 'A failed Service preparation must fence only the linked unstarted Host task.' }, () => {
  const preparationId = 'b'.repeat(64)
  const deployment = { coordinated: { planId: 'a'.repeat(64), preparationId, action: 'prepare' }, status: 'ready' } as HostDeploymentState
  const execution = { plan: { id: deployment.coordinated!.planId }, hosts: [{ nodeId: 'server', preparationId, phase: 'preparing' }] } as StoredDeploymentExecution
  assert.equal(reconcileHostDeployment(deployment, [execution]), false)
  assert.equal(deployment.coordinated!.action, 'prepare')
  execution.withdrawnAt = '2026-09-20T00:00:00Z'
  assert.equal(reconcileHostDeployment(deployment, [execution]), true)
  assert.equal(deployment.coordinated!.action, 'cancel')
  execution.withdrawnAt = undefined
  for (const phase of ['failed', 'rolled-back', 'revoked', 'superseded'] as const) {
    execution.hosts[0]!.phase = phase
    deployment.coordinated!.action = 'prepare'
    assert.equal(reconcileHostDeployment(deployment, [execution]), true)
    assert.equal(deployment.coordinated!.action, 'cancel')
    assert.equal(reconcileHostDeployment(deployment, [execution]), false)
  }
  deployment.status = 'pending'
  deployment.coordinated!.action = 'prepare'
  assert.equal(reconcileHostDeployment(deployment, [execution]), true)
  deployment.status = 'applying'
  deployment.coordinated!.action = 'execute'
  assert.equal(reconcileHostDeployment(deployment, [execution]), false)
  assert.equal(deployment.coordinated!.action, 'execute')
  deployment.status = 'ready'
  execution.hosts[0]!.preparationId = 'c'.repeat(64)
  assert.throws(() => reconcileHostDeployment(deployment, [execution]), /preparation differs/)
})
