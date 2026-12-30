// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { prepareServerDeployment, recoverServerDeployment, startServerDeployment } from '../../../../applications/deployment/src/delivery/index.js'
import type { ServerDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

flowTest('server deployment preparation records verified completion and failure paths', {
  category: 'business',
  feature: { id: 'component-deploy-prepare', actor: 'admin', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('teams-server')
  try {
    const payload = Buffer.from('{"bundle":"server"}', 'utf8')
    const digest = sha256(payload)
    const manifest: ReleaseManifest = {
      componentId: 'demo-service',
      version: '1.2.0',
      sha256: digest,
      size: payload.length,
      hostApi: 'server-v5',
      artifact: 'demo-service.json',
      publisher: 'icode-teams-official',
    }

    const okOp = flow.operation({
      name: 'control.delivery.prepare',
      componentId: 'teams-server',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.prepare' && r.status === 'ok')?.operationId,
      checkpoints: { prepared: { event: 'control.delivery.prepared' } },
    })
    await okOp.checkpoint('prepared', async (check: Assertions) => {
      const prepared = await prepareServerDeployment(
        { operationId: randomUUID(), componentId: 'demo-service', action: 'upgrade', version: '1.2.0' },
        undefined,
        async () => ({ manifest, artifact: async () => payload }),
        observed.context.observe,
      )
      check.equal(prepared.deployment.toVersion, '1.2.0')
      check.equal(prepared.deployment.status, 'pending-confirmation')
    })

    const failOp = flow.operation({
      name: 'control.delivery.prepare',
      componentId: 'teams-server',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.prepare' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed' } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        prepareServerDeployment(
          { operationId: randomUUID(), componentId: 'demo-service', action: 'upgrade', version: '1.2.0' },
          undefined,
          async () => ({ manifest, artifact: async () => Buffer.from('tampered') }),
          observed.context.observe,
        ),
        /sha256 mismatch/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})

flowTest('server component deployment records verified start and commit-failure paths', {
  category: 'business',
  feature: { id: 'component-deploy', actor: 'admin', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('teams-server')
  try {
    const baseDeployment = (): ServerDeploymentState => {
      const id = randomUUID()
      const at = new Date().toISOString()
      return {
        id,
        componentId: 'demo-service',
        toVersion: '1.2.0',
        status: 'pending-confirmation',
        createdAt: at,
        updatedAt: at,
        operation: { id, componentId: 'demo-service', action: 'upgrade', version: '1.2.0', sha256: 'a'.repeat(64) },
      }
    }

    const okOp = flow.operation({
      name: 'control.delivery.start',
      componentId: 'teams-server',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.start' && r.status === 'ok')?.operationId,
      checkpoints: { started: { event: 'control.delivery.started' } },
    })
    await okOp.checkpoint('started', async (check: Assertions) => {
      const result = await startServerDeployment({
        commit: async () => ({ deployment: baseDeployment() }),
        execute: async intent => {
          const at = new Date().toISOString()
          return {
            id: intent.id, componentId: intent.componentId, action: intent.action, version: intent.version,
            sha256: intent.sha256, status: 'completed', createdAt: at, updatedAt: at,
          }
        },
        confirm: async deployment => ({ ...deployment, status: 'completed', updatedAt: new Date().toISOString() }),
      }, observed.context.observe)
      check.equal(result.status, 'completed')
    })

    const failOp = flow.operation({
      name: 'control.delivery.start',
      componentId: 'teams-server',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.start' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed' } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        startServerDeployment({
          commit: async () => { throw new Error('intent commit rejected') },
          execute: async () => { throw new Error('must not execute') },
          confirm: async deployment => deployment,
        }, observed.context.observe),
        /intent commit rejected/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})

flowTest('server deployment recovery records verified completion and failure paths', {
  category: 'business',
  feature: { id: 'component-deploy-recover', actor: 'admin', trigger: 'recovery' },
}, async flow => {
  const observed = observedTestContext('teams-server')
  try {
    const pendingDeployment = (): ServerDeploymentState => {
      const id = randomUUID()
      const at = new Date().toISOString()
      return {
        id,
        componentId: 'demo-service',
        toVersion: '1.2.0',
        status: 'pending-confirmation',
        createdAt: at,
        updatedAt: at,
        operation: { id, componentId: 'demo-service', action: 'upgrade', version: '1.2.0', sha256: 'b'.repeat(64) },
      }
    }

    const okOp = flow.operation({
      name: 'control.delivery.recover',
      componentId: 'teams-server',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.recover' && r.status === 'ok')?.operationId,
      checkpoints: { recovered: { event: 'control.delivery.recovered' } },
    })
    await okOp.checkpoint('recovered', async (check: Assertions) => {
      const result = await recoverServerDeployment(pendingDeployment(), {
        query: async id => {
          const at = new Date().toISOString()
          return {
            id, componentId: 'demo-service', action: 'upgrade', version: '1.2.0',
            sha256: 'b'.repeat(64), status: 'completed', createdAt: at, updatedAt: at,
          }
        },
        confirm: async deployment => ({ ...deployment, status: 'completed', updatedAt: new Date().toISOString() }),
      }, observed.context.observe)
      check.equal(result.status, 'completed')
    })

    const failOp = flow.operation({
      name: 'control.delivery.recover',
      componentId: 'teams-server',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'control.delivery.recover' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed' } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        recoverServerDeployment(pendingDeployment(), {
          query: async () => { throw new Error('service status unavailable') },
          confirm: async () => { throw new Error('recovery commit failed') },
        }, observed.context.observe),
        /recovery commit failed/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})
