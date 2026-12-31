// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ComponentOperationIntent } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import type { FrozenHostPlan, HostPlanReceipt } from '../../contracts/deployment-plan.js'
import type { HostAdvanceOutcome, HostPreparationOutcome } from '../../contracts/host-state.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { ServiceDeploymentRecord } from '../../contracts/service-deployment.js'
import type { ServiceDeploymentClient } from '../../contracts/service-runtime.js'
import { deploymentResources } from '../deployment-resources.js'
import { pluginRetirementTargets } from '../plugin-retirement.js'
import { hostTransactionComponents } from '../runtime/deployment-plan.js'
import {
  candidateReleaseIds,
  dependencyOnlyNodes,
  deploymentBaselineNodes,
  errorMessage,
  installationEqual,
  isChangingHost,
  isChangingServiceHost,
  validateFrozenBaselines,
} from './deployment-analysis.js'
import { pushReleaseTools, resolveDeploymentBaselines, type BaselineReader } from './deployment-baselines.js'
import { receiveDeploymentReceipt } from './deployment-execution.js'

export interface ServerDeploymentRunnerDependencies extends BaselineReader {
  dataDir: string
  business: ServiceDeploymentClient
  observe: ObserveService
  timestamp(): string
  withStore<T>(work: () => Promise<T>): Promise<T>
  save(): Promise<void>
  snapshotNodes(): StoredNode[]
  findExecution(id: string): Promise<StoredDeploymentExecution | undefined>
  findPreview(id: string): Promise<StoredDeploymentPreview | undefined>
  releaseSnapshot(preview: StoredDeploymentPreview): Promise<{ releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }>
  artifact(release: ReleaseManifest): Promise<Buffer>
  toolArtifact(release: ReleaseManifest, payload: { tarball: string; sha256: string }): Promise<Buffer>
  prepareHosts(execution: StoredDeploymentExecution): Promise<HostPreparationOutcome>
  advanceHosts(execution: StoredDeploymentExecution): Promise<HostAdvanceOutcome>
}

export interface ServerDeploymentRunner {
  prepare(execution: StoredDeploymentExecution, host: FrozenHostPlan): Promise<void>
  execute(execution: StoredDeploymentExecution, host: FrozenHostPlan): Promise<void>
}

export function createServerDeploymentRunner(deps: ServerDeploymentRunnerDependencies): ServerDeploymentRunner {
  const stageFile = (release: ReleaseManifest) => join(deps.dataDir, 'deployment-artifacts', release.sha256)
  const pushTools = (release: ReleaseManifest) => pushReleaseTools(deps.dataDir, deps.business, deps.toolArtifact, release)

  const recordServerReceipt = async (
    execution: StoredDeploymentExecution,
    host: FrozenHostPlan,
    phase: HostPlanReceipt['phase'],
    error?: string,
  ) => {
    const components = await deps.serverComponents({ componentIds: host.components.map(item => item.release.componentId) })
    const transaction = hostTransactionComponents(host)
    if (phase === 'completed' && transaction.some(item => item.enabled && components.find(component => component.id === item.release.componentId)?.health !== 'healthy')) {
      throw new Error('server transaction target is not ready')
    }
    const receipt: HostPlanReceipt = {
      planId: execution.plan.id,
      nodeId: host.nodeId,
      preparationId: execution.hosts.find(item => item.nodeId === host.nodeId)!.preparationId,
      phase,
      confirmed: true,
      installations: Object.fromEntries(transaction.map(item => [item.release.componentId, components.find(component => component.id === item.release.componentId)?.installation ?? null])),
      ...(execution.earlyServiceComponentIds?.length ? { earlyCompletedComponentIds: [...execution.earlyServiceComponentIds] } : {}),
      ...(error ? { error } : {}),
    }
    await deps.withStore(async () => {
      receiveDeploymentReceipt((await deps.findExecution(execution.plan.id))!, receipt, deps.timestamp())
      await deps.save()
    })
  }

  const prepare = async (execution: StoredDeploymentExecution, host: FrozenHostPlan) => {
    if (host.retirement && !execution.hosts.find(item => item.nodeId === host.nodeId)!.retirementVerifiedAt) {
      if (!deps.business.disable) throw new Error('Service plugin lifecycle is unavailable')
      const actual = await deps.serverComponents()
      for (const [id, expected] of Object.entries(host.retirement.installations)) {
        const current = actual.find(item => item.id === id)?.installation
        if (current && (current.version !== expected.version || current.digest !== expected.digest || current.artifactSha256 !== expected.artifactSha256)) {
          throw new Error(`disable installation changed: ${id}`)
        }
      }
      for (const before of pluginRetirementTargets({ retirements: host.retirement.retirements, replacements: host.retirement.replacements, components: [] }, actual, 'service')) {
        await deps.business.disable(before.id)
      }
      const after = await deps.serverComponents()
      if (Object.keys(host.retirement.installations).some(id => after.some(item => item.id === id && item.installation?.enabled))) {
        throw new Error('Service plugin remains enabled after disable')
      }
      await deps.withStore(async () => {
        const current = (await deps.findExecution(execution.plan.id))!
        current.hosts.find(item => item.nodeId === host.nodeId)!.retirementVerifiedAt = deps.timestamp()
        await deps.save()
        deps.observe.event('control.deployment.plugins.disabled', { planId: execution.plan.id, host: host.nodeId, count: host.retirement!.retirements.length, data: 'retained' })
      })
    }
    await mkdir(join(deps.dataDir, 'deployment-artifacts'), { recursive: true })
    await mkdir(join(deps.dataDir, 'deployment-tools'), { recursive: true })
    const changed = host.components.filter(item => item.change)
    const changedIds = new Set(changed.map(item => item.release.componentId))
    const independentService = execution.plan.action !== 'rollback' && execution.switchPolicy === 'independent' && changed.length > 1
      && changed.every(item => item.release.hostApi === 'server-v1'
        && checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId).every(dependency => !changedIds.has(dependency.componentId)))
      && execution.plan.hosts.every(item => item.nodeId === host.nodeId || !isChangingHost(item))
    const ready: Array<FrozenHostPlan['components'][number]> = []
    const outcomes: Array<PromiseSettledResult<void>> = new Array(changed.length)
    const pending = new Map<string, Promise<void>>()
    const stage = async (item: FrozenHostPlan['components'][number]) => {
      let bytes: Buffer
      try { bytes = await readFile(stageFile(item.release)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        bytes = await deps.artifact(item.release)
        if (sha256(bytes) !== item.release.sha256) throw new Error('prepared server artifact digest differs from frozen plan')
        await writeFile(stageFile(item.release), bytes, { mode: 0o600, flush: true })
      }
      if (sha256(bytes) !== item.release.sha256) throw new Error('prepared server artifact digest differs from frozen plan')
    }
    for (const [index, item] of changed.entries()) {
      const id = item.release.componentId
      const task = stage(item).then(
        () => { outcomes[index] = { status: 'fulfilled', value: undefined }; ready.push(item) },
        reason => { outcomes[index] = { status: 'rejected', reason } },
      ).finally(() => { pending.delete(id) })
      pending.set(id, task)
    }
    const staging = Promise.all(pending.values()).then(() => outcomes)
    if (independentService) {
      let graceTimer: NodeJS.Timeout | undefined
      const allStaged = await Promise.race([
        staging.then(() => true),
        new Promise<false>(resolve => { graceTimer = setTimeout(() => resolve(false), 50) }),
      ]).finally(() => { if (graceTimer) clearTimeout(graceTimer) })
      const settled = new Set([...(execution.earlyServiceComponentIds ?? []), ...(execution.earlyFailedServiceComponentIds ?? [])])
      const resumeIds = new Set(execution.serverOperations.map(operation => operation.intent.id))
      const executeEarly = async (item: FrozenHostPlan['components'][number]) => {
        if (settled.has(item.release.componentId)) return
        settled.add(item.release.componentId)
        const intent: ComponentOperationIntent = {
          id: sha256(Buffer.from(`${execution.plan.id}:${item.release.componentId}`)),
          componentId: item.release.componentId,
          action: execution.plan.action === 'rollback' ? 'rollback' : 'upgrade',
          version: item.release.version,
          sha256: item.release.sha256,
          ...(execution.plan.action === 'rollback' ? {} : { guard: { changeSetId: execution.plan.id, baseline: item.baseline } }),
        }
        await deps.withStore(async () => {
          const current = (await deps.findExecution(execution.plan.id))!
          if (!current.serverOperations.some(operation => operation.intent.id === intent.id)) current.serverOperations.push({ intent })
          await deps.save()
        })
        if (!deps.business.executeOperation) throw new Error('Service does not support independent component operations')
        await pushTools(item.release)
        const record = await deps.business.executeOperation(intent, item.release, await readFile(stageFile(item.release)))
        await deps.withStore(async () => {
          const current = (await deps.findExecution(execution.plan.id))!
          current.serverOperations.find(operation => operation.intent.id === intent.id)!.record = record
          const key = record.status === 'completed' ? 'earlyServiceComponentIds' : 'earlyFailedServiceComponentIds'
          const ids = current[key] ??= []
          if (!ids.includes(item.release.componentId)) ids.push(item.release.componentId)
          await deps.save()
        })
      }
      if (allStaged) {
        for (const item of ready) {
          if (resumeIds.has(sha256(Buffer.from(`${execution.plan.id}:${item.release.componentId}`)))) await executeEarly(item)
        }
      } else {
        while (pending.size > 0) {
          if (!ready.length) await Promise.race(pending.values())
          while (ready.length > 0 && pending.size > 0) await executeEarly(ready.shift()!)
        }
        for (const item of ready) {
          if (resumeIds.has(sha256(Buffer.from(`${execution.plan.id}:${item.release.componentId}`)))) await executeEarly(item)
        }
      }
    }
    await staging
    for (const [index, result] of outcomes.entries()) {
      if (result.status !== 'rejected') continue
      if (!independentService) throw result.reason
      const item = changed[index]!
      const id = item.release.componentId
      const intent: ComponentOperationIntent = {
        id: sha256(Buffer.from(`${execution.plan.id}:${id}`)),
        componentId: id,
        action: execution.plan.action === 'rollback' ? 'rollback' : 'upgrade',
        version: item.release.version,
        sha256: item.release.sha256,
        ...(execution.plan.action === 'rollback' ? {} : { guard: { changeSetId: execution.plan.id, baseline: item.baseline } }),
      }
      await deps.withStore(async () => {
        const current = (await deps.findExecution(execution.plan.id))!
        current.earlyFailedServiceComponentIds ??= []
        if (!current.earlyFailedServiceComponentIds.includes(id)) current.earlyFailedServiceComponentIds.push(id)
        if (!current.serverOperations.some(operation => operation.intent.id === intent.id)) {
          current.serverOperations.push({ intent, error: errorMessage(result.reason) })
        }
        await deps.save()
      })
    }
    execution = await deps.withStore(async () => structuredClone((await deps.findExecution(execution.plan.id))!))
    const early = new Set([...(execution.earlyServiceComponentIds ?? []), ...(execution.earlyFailedServiceComponentIds ?? [])])
    let effectiveHost = host
    if (early.size) {
      const components = await deps.serverComponents({ componentIds: host.components.map(item => item.release.componentId) })
      const request = await deps.withStore(async () => structuredClone((await deps.findPreview(execution.requestId))!))
      const baselineReleases = (await deps.releaseSnapshot(request)).baselineReleases
      effectiveHost = {
        ...host,
        components: host.components.map(item => {
          if (!early.has(item.release.componentId)) return item
          const actual = components.find(component => component.id === item.release.componentId)
          const installation = actual?.installation ?? null
          const completed = execution.earlyServiceComponentIds?.includes(item.release.componentId)
          if (!installation || actual?.health !== 'healthy' || (completed
            ? installation.version !== item.release.version || installation.artifactSha256 !== item.release.sha256
              || installation.enabled !== item.enabled || !/^[a-f0-9]{64}$/.test(installation.digest)
            : !installationEqual(installation, item.baseline))) {
            throw new Error(`early Service operation has no verified settled installation: ${item.release.componentId}`)
          }
          const release = completed ? item.release : baselineReleases.find(candidate => candidate.componentId === item.release.componentId
            && candidate.version === item.baseline?.version && candidate.sha256 === item.baseline?.artifactSha256)
          if (!release) throw new Error(`early Service baseline release is unavailable: ${item.release.componentId}`)
          return { ...item, release, baseline: installation, change: false }
        }),
      }
      await deps.withStore(async () => {
        const current = (await deps.findExecution(execution.plan.id))!
        current.effectiveServerHost = effectiveHost
        current.hosts.find(item => item.nodeId === host.nodeId)!.preparationId = sha256(Buffer.from(JSON.stringify({ planId: execution.plan.id, host: effectiveHost })))
        await deps.save()
      })
      execution = await deps.withStore(async () => structuredClone((await deps.findExecution(execution.plan.id))!))
    }
    const nodes = await deps.withStore(async () => deps.snapshotNodes())
    const request = await deps.withStore(async () => structuredClone(await deps.findPreview(execution.requestId)))
    if (!request) throw new Error('deployment request is missing')
    const frozen = await deps.releaseSnapshot(request)
    const relevantNodes = deploymentBaselineNodes(request.selection, frozen.baselineReleases, nodes, request.hostTargets)
    const actual = await resolveDeploymentBaselines(
      deps,
      relevantNodes,
      execution.plan.hosts.flatMap(planHost => planHost.components.map(item => item.release)).concat(frozen.baselineReleases),
      frozen.releases,
      dependencyOnlyNodes(request.selection, relevantNodes, request.hostTargets),
      candidateReleaseIds(request.selection, frozen.releases, request.hostTargets),
      request.selection,
    )
    validateFrozenBaselines({
      ...execution.plan,
      hosts: execution.plan.hosts.map(item => item.nodeId === host.nodeId ? { ...effectiveHost, ...(host.retirement ? { retirement: undefined } : {}) } : item),
    }, actual)
    if (!effectiveHost.components.some(item => item.change)) {
      const phase = execution.earlyFailedServiceComponentIds?.length
        ? execution.earlyServiceComponentIds?.length ? 'rolled-back' : 'failed'
        : 'completed'
      await recordServerReceipt(execution, host, phase, phase === 'completed' ? undefined : 'independent Service preparation or execution failed')
      return
    }
    if (isChangingServiceHost(effectiveHost)) {
      if (!deps.business.prepareDeployment) throw new Error('Service does not support coordinated deployment preparation')
      const preparationId = execution.hosts.find(item => item.nodeId === host.nodeId)!.preparationId
      const plugins = effectiveHost.components.filter(item => item.change && item.release.hostApi !== 'server-host-v1')
      for (const item of plugins) await pushTools(item.release)
      const resources = deploymentResources(deps.observe, 'plugins')
      let artifacts: Record<string, string>
      try {
        artifacts = Object.fromEntries(await Promise.all(plugins.map(async item => {
          resources?.beginRead()
          const bytes = await readFile(stageFile(item.release))
          resources?.read(bytes.length)
          const encoded = bytes.toString('base64')
          resources?.wrote(encoded.length)
          return [item.release.sha256, encoded] as const
        })))
      } catch (error) {
        resources?.finish('encode-failed')
        throw error
      }
      resources?.finish()
      const prepared = await deps.business.prepareDeployment({
        planId: execution.plan.id,
        preparationId,
        ...(execution.plan.action ? { action: execution.plan.action } : {}),
        host: effectiveHost,
        holdUntilReleased: effectiveHost.components.some(item => item.change && item.release.hostApi === 'server-host-v1'),
        artifacts,
      })
      if (prepared.request.planId !== execution.plan.id || prepared.request.preparationId !== preparationId
        || prepared.request.action !== execution.plan.action || !isDeepStrictEqual(prepared.request.host, effectiveHost) || prepared.phase !== 'ready') {
        throw new Error('Service preparation does not match frozen plan')
      }
    }
    if (host.components.some(item => item.change && item.release.hostApi === 'server-host-v1')) {
      const prepared = await deps.prepareHosts(execution)
      const prepareOutcome = typeof prepared === 'string' ? prepared : prepared.outcome
      const prepareError = typeof prepared === 'string' ? undefined : prepared.error?.trim() || undefined
      if (prepareOutcome === 'pending') return
      if (prepareOutcome === 'failed') {
        throw new Error((prepareError ? `Host artifact preparation failed: ${prepareError}` : 'Host artifact preparation failed').slice(0, 4096))
      }
    }
    const receipt: HostPlanReceipt = {
      planId: execution.plan.id,
      nodeId: host.nodeId,
      preparationId: execution.hosts.find(item => item.nodeId === host.nodeId)!.preparationId,
      phase: 'ready',
      confirmed: true,
      installations: Object.fromEntries(hostTransactionComponents(host).map(item =>
        [item.release.componentId, effectiveHost.components.find(member => member.release.componentId === item.release.componentId)!.baseline])),
      ...(execution.earlyServiceComponentIds?.length ? { earlyCompletedComponentIds: [...execution.earlyServiceComponentIds] } : {}),
    }
    await deps.withStore(async () => {
      receiveDeploymentReceipt((await deps.findExecution(execution.plan.id))!, receipt, deps.timestamp())
      await deps.save()
    })
  }

  const execute = async (execution: StoredDeploymentExecution, host: FrozenHostPlan) => {
    execution = await deps.withStore(async () => structuredClone((await deps.findExecution(execution.plan.id))!))
    const serviceHost = execution.effectiveServerHost ?? host
    const hasService = isChangingServiceHost(serviceHost)
    const preparationId = execution.hosts.find(item => item.nodeId === host.nodeId)!.preparationId
    const persist = async (record: ServiceDeploymentRecord) => {
      if (record.request.planId !== execution.plan.id || record.request.preparationId !== preparationId || !isDeepStrictEqual(record.request.host, serviceHost)) {
        throw new Error('Service deployment result differs from frozen plan')
      }
      await deps.withStore(async () => {
        const current = (await deps.findExecution(execution.plan.id))!
        const early = current.serverOperations.filter(operation => [...(current.earlyServiceComponentIds ?? []), ...(current.earlyFailedServiceComponentIds ?? [])].includes(operation.intent.componentId))
        current.serverOperations = [...early, ...record.operations.map(operation => ({ intent: operation, record: operation }))]
        await deps.save()
      })
    }
    const platformMatches = async (baseline: boolean) => {
      const components = await deps.serverComponents({ componentIds: host.components.map(item => item.release.componentId) })
      return host.components.filter(item => item.release.hostApi === 'server-host-v1').every(item => {
        const current = components.find(component => component.id === item.release.componentId)
        return current?.health === 'healthy' && (baseline
          ? installationEqual(current.installation ?? null, item.baseline)
          : current.installation?.artifactSha256 === item.release.sha256 && current.version === item.release.version)
      })
    }
    const admit = async () => {
      if (hasService) {
        if (!deps.business.admitDeployment) throw new Error('Service does not support coordinated admission')
        await deps.business.admitDeployment(preparationId)
      }
    }
    if (hasService) {
      if (!deps.business.executeDeployment || !deps.business.deployment) throw new Error('Service requires coordinated execution and status queries')
      const dispatch = await deps.withStore(async () => {
        const current = (await deps.findExecution(execution.plan.id))!
        const status = current.hosts.find(item => item.nodeId === host.nodeId)!
        if (current.serviceExecutionAttempt && current.serviceExecutionAttempt.preparationId !== preparationId) {
          throw new Error('Service execution attempt differs from frozen preparation')
        }
        if (current.withdrawnAt || current.serviceExecutionAttempt || status.phase !== 'switching') return false
        current.serviceExecutionAttempt = { preparationId, startedAt: deps.timestamp() }
        await deps.save()
        deps.observe.event('control.deployment.service.attempted', { planId: current.plan.id, preparationId })
        return true
      })
      let record = dispatch ? await deps.business.executeDeployment(preparationId) : await deps.business.deployment(preparationId)
      await persist(record)
      execution = await deps.withStore(async () => structuredClone((await deps.findExecution(execution.plan.id))!))
      if (record.phase === 'ready' && execution.withdrawnAt) {
        if (!deps.business.restoreDeployment) throw new Error('Service does not support persistent cancellation')
        record = await deps.business.restoreDeployment(preparationId)
        await persist(record)
        if (host.components.some(item => item.change && item.release.hostApi === 'server-host-v1')) await deps.advanceHosts(execution)
      }
      if (record.phase === 'ready') throw new Error('Service execution outcome is unknown; preparation remains ready and execute will not be resent')
      if (['switching', 'restoring'].includes(record.phase)) { await recordServerReceipt(execution, host, record.phase as 'switching' | 'restoring', record.error); return }
      if (record.phase === 'failed') { await recordServerReceipt(execution, host, 'failed', record.error ?? 'Service deployment failed'); return }
      if (record.phase === 'rolled-back') {
        if (!await platformMatches(true)) return
        await admit()
        await recordServerReceipt(execution, host, 'rolled-back', execution.plan.action === 'rollback' ? record.error : record.error ?? 'Service deployment restored')
        return
      }
      if (record.phase !== 'completed') throw new Error('Service deployment did not execute')
    }
    if (host.components.some(item => item.change && item.release.hostApi === 'server-host-v1')) {
      const advanced = await deps.advanceHosts(execution)
      const outcome = typeof advanced === 'string' ? advanced : advanced.outcome
      const hostError = typeof advanced === 'string' ? undefined : advanced.error?.trim() || undefined
      if (outcome === 'pending') return
      if (outcome === 'cancelled' && !hasService) {
        await deps.withStore(async () => {
          const current = (await deps.findExecution(execution.plan.id))!
          const status = current.hosts.find(item => item.nodeId === host.nodeId)!
          if (!current.withdrawnAt || status.phase !== 'switching' || status.receipt?.phase !== 'ready' || status.preparationId !== preparationId) {
            throw new Error('cancelled Host does not match an unstarted withdrawn preparation')
          }
          status.phase = 'revoked'
          status.updatedAt = deps.timestamp()
          await deps.save()
          deps.observe.event('control.deployment.host.cancelled', { planId: current.plan.id, preparationId })
        })
        return
      }
      if (outcome === 'failed' || outcome === 'cancelled') {
        if (hasService) {
          if (!deps.business.restoreDeployment) throw new Error('Service does not support coordinated Host restoration')
          const restored = await deps.business.restoreDeployment(preparationId)
          await persist(restored)
          if (restored.phase === 'failed') { await recordServerReceipt(execution, host, 'failed', restored.error ?? 'Service restoration failed'); return }
          if (restored.phase !== 'rolled-back' || !await platformMatches(true)) {
            await recordServerReceipt(execution, host, 'restoring', restored.error ?? 'waiting for exact Host restoration')
            return
          }
        } else if (!await platformMatches(true)) return
        await admit()
        const rollbackMessage = (hostError
          ? `Host upgrade failed; complete server baseline restored: ${hostError}`
          : 'Host upgrade failed; complete server baseline restored').slice(0, 4096)
        await recordServerReceipt(execution, host, 'rolled-back', rollbackMessage)
        return
      }
      if (!await platformMatches(false)) return
    }
    await admit()
    if (execution.earlyFailedServiceComponentIds?.length) {
      await recordServerReceipt(execution, host, 'rolled-back', `independent Service components failed: ${execution.earlyFailedServiceComponentIds.join(', ')}`)
    } else {
      await recordServerReceipt(execution, host, 'completed')
    }
  }

  return { prepare, execute }
}
