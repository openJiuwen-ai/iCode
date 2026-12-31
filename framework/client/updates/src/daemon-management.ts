// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'
import { checkedBaseUpdatePlan } from './base-update-plan.js'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { checkedCoreInstance } from '../../shared/core-instance/core-instance.js'
import type { OperationResult } from '../../../shared/installation-contracts/operation-result.js'
import type { CorePlatformState } from './switch-core-platform.js'
import { PlatformComponentUnavailableError, verifyPlatformComponent, type PlatformComponentReference } from '../../installation/src/platform-component-store.js'

export class CoreUnavailableError extends Error {
  constructor(cause: unknown) { super(cause instanceof Error ? cause.message : String(cause), { cause }) }
}

export async function verifyDaemonCoreArtifact(dataDir: string, reference: PlatformComponentReference) {
  if (reference.componentId !== 'client-core' || !isReleaseVersion(reference.version) || !/^[a-f0-9]{64}$/.test(reference.sha256)) throw new Error('invalid Daemon Core artifact reference')
  try { return await verifyPlatformComponent(dataDir, reference) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!(error instanceof PlatformComponentUnavailableError) && code !== 'ENOENT') throw error
    throw new CoreUnavailableError(error)
  }
}

export function createDaemonManagement(options: { dataDir?: string; installRoot?: string; nodeId?: string; serverUrl?: string }) {
  const operationsFile = options.dataDir && join(options.dataDir, 'recovery-operations.json')
  const platformFile = options.dataDir && join(options.dataDir, 'platform.json')
  const coreComponentRoot = options.dataDir && resolve(options.dataDir, 'components', 'client-core')
  const executedOperations = new Map<string, OperationResult>()
  let operationWrites = Promise.resolve()
  type PlatformState = CorePlatformState

  const restore = async (initial: CorePlatformState): Promise<CorePlatformState> => {
    let platform = initial
  if (operationsFile) {
    try {
      let text: string
      try { text = await readFile(operationsFile, 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        text = await readFile(join(dirname(operationsFile), 'operations.json'), 'utf8')
      }
      const stored = JSON.parse(text) as Array<[string, OperationResult]>
      if (!Array.isArray(stored) || stored.length > 1_000) throw new Error('invalid operation history')
      for (const entry of stored) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || entry[0].length > 128 || executedOperations.has(entry[0])
          || !entry[1] || Array.isArray(entry[1]) || !['succeeded', 'failed', 'indeterminate'].includes(entry[1].status)
          || entry[1].status === 'indeterminate' && entry[1].result !== undefined
          || entry[1].error !== undefined && typeof entry[1].error !== 'string'
          || entry[1].result !== undefined && (!entry[1].result || typeof entry[1].result !== 'object' || Array.isArray(entry[1].result)
            || Object.values(entry[1].result).some(value => !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)))) throw new Error('invalid operation history')
        executedOperations.set(entry[0], entry[1])
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  if (platformFile) {
    try {
      const stored = JSON.parse(await readFile(platformFile, 'utf8')) as PlatformState
      const safePath = (value: unknown) => value === undefined || typeof value === 'string' && coreComponentRoot && dirname(resolve(value)) === coreComponentRoot
      if (typeof stored.currentVersion !== 'string' || stored.stagedVersion !== undefined && typeof stored.stagedVersion !== 'string'
        || stored.selectionPending !== undefined && typeof stored.selectionPending !== 'boolean'
        || stored.bootstrapReference !== undefined && (!stored.bootstrapReference || stored.bootstrapReference.componentId !== 'client-core' || typeof stored.bootstrapReference.version !== 'string' || !/^[a-f0-9]{64}$/.test(stored.bootstrapReference.sha256))
        || stored.activationId !== undefined && !/^[a-f0-9]{64}$/.test(stored.activationId)
        || stored.switchingReleaseKey !== undefined && typeof stored.switchingReleaseKey !== 'string'
        || !safePath(stored.currentPath) || !safePath(stored.previousPath) || !safePath(stored.stagedPath)
        || Boolean(stored.stagedVersion) !== Boolean(stored.stagedPath)
        || stored.stagedVersion && stored.stagedComponentId !== 'client-core'
        || stored.switchingReleaseKey && (stored.currentVersion !== stored.stagedVersion || stored.currentPath !== stored.stagedPath || !stored.previousVersion)) throw new Error('invalid Core platform state')
      if (stored.baseRecovery !== undefined) {
        if (!options.nodeId || !options.serverUrl || !['preparing', 'ready', 'activating', 'awaiting-daemon', 'completed', 'failed'].includes(stored.baseRecovery.phase)
          || !Array.isArray(stored.baseRecovery.baseline) || stored.baseRecovery.baseline.length !== clientPlatformIds.length
          || clientPlatformIds.some(id => stored.baseRecovery!.baseline.filter(item => item?.componentId === id).length !== 1)
          || stored.baseRecovery.baseline.some(item => !isReleaseVersion(item.version) || !/^[a-f0-9]{64}$/.test(item.sha256))
          || !Array.isArray(stored.baseRecovery.supersededDeploymentIds) || new Set(stored.baseRecovery.supersededDeploymentIds).size !== stored.baseRecovery.supersededDeploymentIds.length
          || stored.baseRecovery.supersededDeploymentIds.some(id => !/^[a-f0-9]{64}$/.test(id))
          || typeof stored.baseRecovery.confirmed !== 'boolean' || ['activating', 'awaiting-daemon', 'completed'].includes(stored.baseRecovery.phase) && !stored.baseRecovery.confirmed
          || stored.baseRecovery.error !== undefined && typeof stored.baseRecovery.error !== 'string') throw new Error('invalid base recovery transaction')
        checkedBaseUpdatePlan(stored.baseRecovery.plan, options.nodeId, options.serverUrl)
      }
      if (stored.handoffDaemon !== undefined && (!stored.activationId || stored.handoffDaemon.componentId !== 'client-daemon'
        || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(stored.handoffDaemon.version) || !/^[a-f0-9]{64}$/.test(stored.handoffDaemon.sha256))) throw new Error('invalid Daemon handoff target')
      if (stored.transitionSource !== undefined) {
        if (!options.dataDir || !(stored.selectionPending || stored.switchingReleaseKey)) throw new Error('invalid Core transition source state')
        checkedCoreInstance(stored.transitionSource, options.dataDir)
      }
      platform = stored
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

    return platform
  }

  const persistOperations = () => {
    if (!operationsFile) return Promise.resolve()
    const previous = operationWrites
    let release!: () => void
    operationWrites = new Promise<void>(resolve => { release = resolve })
    return (async () => {
      await previous
      try {
        const snapshot = [...executedOperations].slice(-1_000)
        const temporary = `${operationsFile}.tmp-${process.pid}`
        await writeFile(temporary, JSON.stringify(snapshot))
        await rename(temporary, operationsFile)
        const retained = new Set(snapshot.map(([key]) => key))
        for (const key of executedOperations.keys()) if (!retained.has(key)) executedOperations.delete(key)
      } finally { release() }
    })()
  }

  return {
    restore,
    async executeOnce(operationId: string, execute: () => Promise<Record<string, string | number | boolean>>): Promise<OperationResult> {
      let result = executedOperations.get(operationId)
      if (!result) {
        result = { status: 'indeterminate', error: 'operation outcome is unknown after interruption; inspect actual state before issuing a new operation' }
        executedOperations.set(operationId, result)
        try { await persistOperations() } catch (error) {
          executedOperations.delete(operationId)
          throw error
        }
        try {
          result = { status: 'succeeded', result: await execute() }
        } catch (error) {
          result = { status: 'failed', error: error instanceof Error ? error.message.slice(0, 4_096) : String(error).slice(0, 4_096) }
        }
        executedOperations.set(operationId, result)
      }
      await persistOperations()
      return result
    },
    async finish() { await operationWrites },
  }
}
