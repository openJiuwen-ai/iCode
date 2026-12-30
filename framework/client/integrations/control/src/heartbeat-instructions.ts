// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import type { ComponentOperationRecord } from '../../../../shared/installation-contracts/installation-state.js'
import type { ConfigDesired } from '../../../../../operations/applications/contracts/operations.js'
import type { DesiredComponent } from '../../../../shared/installation-contracts/platform-update-state.js'
import type { DeploymentInstruction } from '../../../../../operations/applications/deployment/contracts/deployment-plan.js'
import type { HeartbeatResponse } from '../../../../../operations/devices/contracts/device.js'
import { checkedConfigDesired } from '../../../../../operations/applications/src/config-desired.js'
import { checkComponentOperation, checkInstallationOperationRecord, sameComponentOperation } from '../../../../shared/installation/component-operation.js'
import type { createCoreOperationRunner, CoreOperationOutcome } from './remote-operations.js'

export interface HeartbeatInstructionOptions {
  observe?: ObserveService
  acknowledgeDeploymentReceipts?(planIds: string[]): Promise<void>
  updateServiceInstallations?(installations: NonNullable<HeartbeatResponse['serviceInstallations']>): void
  refreshPluginUsage?(): Promise<void>
  applyDeploymentInstruction?(instruction: DeploymentInstruction): Promise<void>
  businessPaused?(): boolean
  applyComponentOperation?(request: NonNullable<HeartbeatResponse['componentOperations']>[number], signal: AbortSignal): Promise<ComponentOperationRecord>
  reportComponentOperationResult?(record: ComponentOperationRecord, signal: AbortSignal): Promise<void>
  cancelDesired(componentId: string): Promise<void>
  applyDesired(desired: DesiredComponent, signal: AbortSignal): Promise<void>
  applyConfig?(desired: ConfigDesired): Promise<void>
}

export interface AppliedHeartbeatInstructions {
  operationErrors: string[]
  operationResults: CoreOperationOutcome[]
  componentOperationResults: ComponentOperationRecord[]
  mutated: boolean
}

export async function applyHeartbeatInstructions(result: HeartbeatResponse, options: HeartbeatInstructionOptions,
  operations: Awaited<ReturnType<typeof createCoreOperationRunner>>, signal: AbortSignal, onOperationError: (message: string) => void): Promise<AppliedHeartbeatInstructions> {
        let mutated = false
        if (result.acknowledgedDeploymentReceipts?.length) await options.acknowledgeDeploymentReceipts?.(result.acknowledgedDeploymentReceipts)
        if (result.serviceInstallations !== undefined) {
          if (!result.serviceInstallations || typeof result.serviceInstallations !== 'object' || Array.isArray(result.serviceInstallations)) throw new Error('invalid Service installation facts')
          options.updateServiceInstallations?.(result.serviceInstallations)
        }
        await options.refreshPluginUsage?.()
        if (result.deploymentInstructions?.length && !options.applyDeploymentInstruction) throw new Error('frozen deployment execution is not configured')
        for (const instruction of result.deploymentInstructions ?? []) { mutated = true; await options.applyDeploymentInstruction!(instruction) }
        const frozenIds = new Set((result.deploymentInstructions ?? []).filter(item => item.action !== 'cancel').flatMap(item => item.host.components.map(member => member.release.componentId)))
        if (result.desired.some(item => frozenIds.has(item.id)) || result.componentOperations?.some(item => frozenIds.has(item.operation.componentId))) throw new Error('heartbeat mixed frozen and independent component updates')
        const componentIds = new Set<string>()
        for (const { operation, queryOnly, release } of result.componentOperations ?? []) {
          if (queryOnly !== undefined && typeof queryOnly !== 'boolean' || queryOnly && release !== undefined) throw new Error('invalid component operation query')
          checkComponentOperation(operation)
          if (componentIds.has(operation.componentId) || result.desired.some(desired => desired.id === operation.componentId)) throw new Error('conflicting heartbeat component operations')
          componentIds.add(operation.componentId)
        }
        if (componentIds.size && !options.applyComponentOperation) throw new Error('component operation execution is not configured')
        const operationResults = await operations.runOperations(result.operations, signal)
        if (operationResults.length) mutated = true
        for (const componentId of result.cancelled ?? []) { mutated = true; await options.cancelDesired(componentId) }
        const blockedChanges = new Set<string>()
        const operationErrors: string[] = []
        const componentOperationResults: ComponentOperationRecord[] = []
        for (const requested of result.componentOperations ?? []) {
          if (options.businessPaused?.()) break
          const changeSetId = requested.operation.guard?.changeSetId
          if (changeSetId && blockedChanges.has(changeSetId)) continue
          let record: ComponentOperationRecord
          try {
            const apply = () => operations.runBusiness({ id: requested.operation.id, kind: 'component-operation', owner: requested.operation.componentId }, () => options.applyComponentOperation!(requested, signal))
            record = options.observe ? await options.observe.run('core.component-operation', { componentId: requested.operation.componentId, 'operation.id': requested.operation.id, action: requested.operation.action }, async operation => {
              const result = await apply()
              operation.event('core.component-operation.result', { componentId: requested.operation.componentId, action: requested.operation.action, status: result.status })
              return result
            }) : await apply()
          } catch (error) {
            signal.throwIfAborted()
            if (!changeSetId) throw error
            blockedChanges.add(changeSetId)
            operationErrors.push(`${changeSetId}/${requested.operation.id}: ${error instanceof Error ? error.message : String(error)}`)
            onOperationError(operationErrors.join('; '))
            continue
          }
          checkInstallationOperationRecord(record)
          if (!sameComponentOperation(record, requested.operation)) throw new Error('component operation returned a different identity')
          if (options.reportComponentOperationResult) await options.reportComponentOperationResult(record, signal)
          componentOperationResults.push(record)
          mutated = true
          if (record.status !== 'completed' && changeSetId) blockedChanges.add(changeSetId)
        }
        for (const desired of result.desired) {
          mutated = true
          const apply = () => options.applyDesired(desired, signal)
          if (options.observe) await options.observe.run('core.desired.apply', { componentId: desired.id, version: desired.version }, async operation => {
            await apply()
            operation.event('core.desired.applied', { componentId: desired.id, version: desired.version })
          })
          else await apply()
        }
        if (result.configDesired?.length && !options.applyConfig) throw new Error('runtime config application is not configured')
        for (const desired of result.configDesired ?? []) {
          if (options.businessPaused?.()) break
          mutated = true
          await operations.runBusiness({ id: `${desired.componentId}:${desired.revision}`, kind: 'config', owner: desired.componentId }, () => options.applyConfig!(checkedConfigDesired(desired, 'client')))
        }
        return { operationErrors, operationResults, componentOperationResults, mutated }
}
