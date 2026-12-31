// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentInstallation } from '../component-contracts/component-state.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../installation-contracts/installation-state.js'

const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/
const digest = /^[a-f0-9]{64}$/

export function checkInstallation(value: ComponentInstallation | null): void {
  if (value === null) return
  if (!value || typeof value.version !== 'string' || !version.test(value.version) || typeof value.digest !== 'string' || !digest.test(value.digest)
    || value.artifactSha256 !== undefined && (typeof value.artifactSha256 !== 'string' || !digest.test(value.artifactSha256))
    || typeof value.enabled !== 'boolean' || value.operationId !== undefined && (typeof value.operationId !== 'string' || !identifier.test(value.operationId))) throw new Error('invalid component installation identity')
}

export function sameInstallation(left: ComponentInstallation | null, right: ComponentInstallation | null): boolean {
  if (left === null || right === null) return left === right
  return left.version === right.version && left.digest === right.digest && left.artifactSha256 === right.artifactSha256 && left.enabled === right.enabled && left.operationId === right.operationId
}

export function checkComponentOperation(operation: ComponentOperationIntent): void {
  if (!operation || typeof operation.id !== 'string' || !identifier.test(operation.id) || typeof operation.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(operation.componentId)
    || !['upgrade', 'rollback', 'restore'].includes(operation.action) || typeof operation.version !== 'string' || !version.test(operation.version)
    || typeof operation.sha256 !== 'string' || !digest.test(operation.sha256)) throw new Error('invalid component operation')
  if (operation.guard !== undefined) {
    const guard = operation.guard
    if (!guard || typeof guard.changeSetId !== 'string' || !identifier.test(guard.changeSetId) || operation.action === 'rollback'
      || (operation.action === 'restore' ? typeof guard.restoreOf !== 'string' || !identifier.test(guard.restoreOf) || guard.restoreOf === operation.id : guard.restoreOf !== undefined)) throw new Error('invalid component operation guard')
    checkInstallation(guard.baseline)
  } else if (operation.action === 'restore') throw new Error('restore requires a frozen change set baseline')
}

export function sameComponentOperation(left: ComponentOperationIntent, right: ComponentOperationIntent): boolean {
  return left.id === right.id && left.componentId === right.componentId && left.action === right.action && left.version === right.version && left.sha256 === right.sha256
    && (left.guard === undefined || right.guard === undefined ? left.guard === right.guard
      : left.guard.changeSetId === right.guard.changeSetId && left.guard.restoreOf === right.guard.restoreOf && sameInstallation(left.guard.baseline, right.guard.baseline))
}

export function checkRestoration(intent: ComponentOperationIntent, original: ComponentOperationRecord | undefined, current: ComponentInstallation | null): void {
  if (intent.action !== 'restore' || !intent.guard || !original || original.action !== 'upgrade' || !original.guard
    || original.id !== intent.guard.restoreOf || original.componentId !== intent.componentId || original.version !== intent.version || original.sha256 !== intent.sha256
    || original.guard.changeSetId !== intent.guard.changeSetId || !sameInstallation(original.guard.baseline, intent.guard.baseline)) throw new Error('restore does not match the frozen upgrade')
  if (original.status === 'pending-confirmation') throw new Error('upgrade result is unknown; restoration cannot be inferred')
  const expected = original.installation === undefined && original.status === 'failed' ? original.guard.baseline : original.installation
  if (expected === undefined) throw new Error('upgrade has no installation commit evidence')
  if (!sameInstallation(expected, current)) throw new Error('component installation changed after this operation; restoration conflicts')
}

export function checkInstallationOperationRecord(record: ComponentOperationRecord): void {
  checkComponentOperation(record)
  if (!record.guard || !['pending-confirmation', 'completed', 'failed'].includes(record.status)
    || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt)) || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))
    || record.status === 'failed' && (typeof record.error !== 'string' || !record.error)) throw new Error('invalid installation operation record')
  if (record.status === 'completed' || record.installation !== undefined) {
    checkInstallation(record.installation!)
    if (record.installation === null ? record.result !== undefined
      : !record.result || record.result.id !== record.componentId || record.result.type !== 'feature' || record.result.version !== record.installation!.version
        || record.result.installation === undefined || !sameInstallation(record.result.installation, record.installation!) || record.installation!.operationId !== record.id
        || !['healthy', 'critical', 'offline'].includes(record.result.health)) throw new Error('invalid installation operation commit evidence')
    if (record.action === 'upgrade' ? !record.installation || record.installation.version !== record.version || !record.installation.enabled
      : !sameInstallation(record.installation!, record.guard.baseline && { ...record.guard.baseline, operationId: record.id })) throw new Error('operation result does not match its frozen destination')
  } else if (record.result !== undefined) throw new Error('uncommitted operation cannot report an installation result')
}
