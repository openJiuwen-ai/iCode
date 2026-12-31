// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { createDeploymentController } from '../../../applications/deployment/src/delivery/deployment-controller.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'

import { sha256 } from '../../../../engineering/release/src/releases.js'
import { componentsDigest, productInstallationDigest, serviceInstallationsDigest } from '../../../../framework/shared/installation/components-digest.js'
import { checkedConfigReports } from '../../../applications/src/config-desired.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { isControlPushEligibleNode, type HeartbeatRequest, type HeartbeatResponse } from '../../contracts/device.js'
import { checkedAttachedEndpoints, checkedClientRuntimeMode, checkedClientUpdateOwner, REMOTE_HEADLESS_ROLLOUT_ERROR } from '../remote-headless.js'
import { type FleetNode } from '../fleet/index.js'

import { coreOperations, recoveryOperations } from '../../../applications/src/operations/index.js'
import type { FleetNode as StoredNode } from '../fleet/index.js'
import type { StoredChangeSet as StoredFeatureRollout } from '../../../applications/deployment/src/delivery/change-set.js'
import type { ManagedOperation as StoredOperation } from '../../../applications/src/operations/index.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'
import { platform, components } from '../component-contract.js'
import { dependencySatisfied } from '../../../../framework/shared/dependencies/dependencies.js'
import { randomBytes } from 'node:crypto'
import { productVersionState, type ProductInstallation } from '../../../../engineering/release/contracts/product-release.js'
import { checkedReleaseCombination } from '../../../../engineering/release/src/release-combination.js'

interface HeartbeatCapabilities {
  productRelease?(id: string): Promise<import('../../../../engineering/release/contracts/product-release.js').ProductRelease | undefined>
  disabledComponentIds?(): readonly string[]
  clientUpdates?: ReturnType<typeof import('../../../applications/deployment/src/delivery/client-update-delivery.js').createClientUpdateDelivery>
  deployments: ReturnType<typeof createDeploymentController>
  coordinatedServerComponents(query?: import('../../../applications/deployment/contracts/server-component-view.js').ServerComponentQuery): Promise<ComponentState[]>

  readStore: <T>(work: () => Promise<T>) => Promise<T>
  withStore: <T>(work: () => Promise<T>) => Promise<T>
  nodeForCredential: (request: IncomingMessage) => FleetNode
  state: { readonly operationSnapshot: { sha256: string } | undefined; readonly operationsByNode: ReadonlyMap<string, StoredOperation[]>; readonly current: { configDesired: import('../../../applications/contracts/config-state.js').StoredConfigDesired[]; nodes: import('../fleet/index.js').FleetNode[]; operations: import('../../../applications/src/operations/index.js').ManagedOperation[]; users: import('../../../../console/contracts/identity.js').User[] } }
  save: (operationsChanged?: boolean, changed?: { nodes: StoredNode[]; releases: StoredFeatureRollout[]; deferNodes?: boolean; deferClientUpdates?: boolean }) => Promise<void>
  requestTelemetry: { observe: ObserveService }
}

const nodeComponentsDigestCache = new WeakMap<ComponentState[], string>()

function cachedComponentsDigest(items: ComponentState[]): string {
  const existing = nodeComponentsDigestCache.get(items)
  if (existing !== undefined) return existing
  const computed = componentsDigest(items)
  nodeComponentsDigestCache.set(items, computed)
  return computed
}

function checkedComponentsDigest(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) throw new HttpError(400, 'invalid components digest')
  return raw
}

function checkedProductInstallationDigest(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) throw new HttpError(400, 'invalid product installation digest')
  return raw
}

function checkedServiceInstallationsDigest(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) throw new HttpError(400, 'invalid service installations digest')
  return raw
}

function checkedRepairReceipt(raw: unknown): { id: string; planId: string } | undefined {
  if (raw === undefined) return undefined
  const repair = object(raw)
  if (Object.keys(repair).sort().join() !== 'id,planId' || typeof repair.id !== 'string' || !/^[a-f0-9]{64}$/.test(repair.id)
    || typeof repair.planId !== 'string' || !/^[a-f0-9]{64}$/.test(repair.planId)) {
    throw new HttpError(400, 'invalid repair receipt')
  }
  return { id: repair.id, planId: repair.planId }
}

function checkedClientUpdateCapabilities(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 16
    || raw.some(item => typeof item !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item))
    || new Set(raw).size !== raw.length) {
    throw new HttpError(400, 'invalid client update capabilities')
  }
  return [...raw].sort()
}

function nodeDurableState(node: FleetNode) {
  return {
    hostname: node.hostname,
    platform: node.platform,
    components: node.components,
    configReports: node.configReports,
    lifecycle: node.lifecycle,
    health: node.health,
    concurrentDeploymentPlans: node.concurrentDeploymentPlans,
    environmentPluginPolicy: node.environmentPluginPolicy,
    pluginRetirement: node.pluginRetirement,
    pluginRetirementProtocol: node.pluginRetirementProtocol,
    pluginRetirementReports: node.pluginRetirementReports,
    clientUpdateProtocol: node.clientUpdateProtocol,
    clientUpdateCapabilities: node.clientUpdateCapabilities,
    productVersionProtocol: node.productVersionProtocol,
    productVersion: node.productVersion,
    runtimeMode: node.runtimeMode,
    clientUpdateOwner: node.clientUpdateOwner,
    attachedEndpoints: node.attachedEndpoints,
  }
}

export function createHeartbeatRoutes(capabilities: HeartbeatCapabilities) {
  const { withStore, readStore, nodeForCredential, state, save, requestTelemetry } = capabilities
  const confirmedProductDigests = new Map<string, { digest: string; componentsDigest: string }>()
  const nodeDigestKey = (node: FleetNode) => `${node.id}\0${node.credentialHash}`
  const hasConfirmedProductDigest = (node: FleetNode, productDigest: string, measuredDigest: string): boolean => {
    const confirmed = confirmedProductDigests.get(nodeDigestKey(node))
    return Boolean(confirmed && confirmed.digest === productDigest && confirmed.componentsDigest === measuredDigest && node.productVersion !== undefined)
  }
  const recordProductDigest = (node: FleetNode, productDigest: string | undefined, effectiveComponents: ComponentState[]) => {
    const key = nodeDigestKey(node)
    if (productDigest === undefined) confirmedProductDigests.delete(key)
    else confirmedProductDigests.set(key, { digest: productDigest, componentsDigest: cachedComponentsDigest(effectiveComponents) })
  }
  const persistHeartbeat = async (
    node: FleetNode,
    mainStoreChanged: boolean,
    clientUpdateProgressChanged: boolean,
    beforeDurable: ReturnType<typeof nodeDurableState>,
    productDigest: string | undefined,
  ) => {
    const durableChanged = !isDeepStrictEqual(beforeDurable, nodeDurableState(node))
    if (mainStoreChanged) {
      await save(false)
    } else if (clientUpdateProgressChanged) {
      await save(false, { nodes: [node], releases: [], deferNodes: !durableChanged, deferClientUpdates: true })
    } else if (durableChanged) {
      await save(false, { nodes: [node], releases: [] })
    } else {
      await save(false, { nodes: [node], releases: [], deferNodes: true })
    }
    recordProductDigest(node, productDigest, node.components)
  }
  const productReport = async (raw: unknown, measured: ComponentState[], expectedDigest?: string): Promise<{ productVersion: ReturnType<typeof productVersionState>; productDigest?: string }> => {
    if (raw === undefined) return { productVersion: productVersionState(undefined, measured) }
    const input = raw as ProductInstallation
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join() !== 'deploymentId,release' || !/^[a-f0-9]{64}$/.test(input.deploymentId)
      || checkedReleaseCombination(input.release).product?.role !== 'client') throw new HttpError(400, 'invalid product installation report')
    const actualDigest = productInstallationDigest(input)
    if (expectedDigest !== undefined && actualDigest !== expectedDigest) throw new HttpError(400, 'product installation digest does not match product installation')
    const published = await capabilities.productRelease?.(input.release.id)
    if (!published) return { productVersion: productVersionState(undefined, measured), productDigest: actualDigest }
    if (JSON.stringify(published) !== JSON.stringify(input.release)) throw new HttpError(409, 'reported product release is not an eligible immutable publication')
    return { productVersion: productVersionState(input, measured, { disabledComponentIds: capabilities.disabledComponentIds?.() }), productDigest: actualDigest }
  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/node/repair-preview') {
      const authenticated = await readStore(async () => nodeForCredential(request).id)
      const input = object(await jsonBody<unknown>(request, 1024))
      if (Object.keys(input).sort().join() !== 'nodeId,planId' || input.nodeId !== authenticated || typeof input.planId !== 'string' || !/^[a-f0-9]{64}$/.test(input.planId)) throw new HttpError(400, 'invalid full repair planning request')
      return withStore(async () => {
        const node = nodeForCredential(request)
        if (!isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
        const offer = { id: randomBytes(32).toString('hex'), planId: input.planId as string,
          ...capabilities.deployments.clientRepairFence(node.id), updateTarget: capabilities.clientUpdates?.repairFence(node.id) }
        node.repairOffers ??= []
        if (node.repairOffers.length >= 64) {
          const completed = node.repairOffers.findIndex(item => item.completedAt)
          if (completed < 0) throw new HttpError(409, 'too many unacknowledged full repair offers')
          node.repairOffers.splice(completed, 1)
        }
        node.repairOffers.push(offer); await save(false)
        return json(response, 200, { id: offer.id, planId: offer.planId })
      })
    }
    if (request.method === 'POST' && url.pathname === '/api/node/update-retry') {
      const authenticated = await readStore(async () => nodeForCredential(request).id)
      const input = object(await jsonBody<unknown>(request, 1_024))
      if (Object.keys(input).some(key => !['nodeId', 'targetId'].includes(key))
        || typeof input.nodeId !== 'string'
        || input.targetId !== undefined && (typeof input.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetId))) {
        throw new HttpError(400, 'invalid client update retry request')
      }
      if (input.nodeId !== authenticated) throw new HttpError(403, 'credential does not match node')
      if (!capabilities.clientUpdates) throw new HttpError(409, 'client updates are unavailable')
      await capabilities.clientUpdates.refreshEligibility(authenticated)
      return json(response, 200, await capabilities.clientUpdates.retry(authenticated, input.targetId as string | undefined))
    }
    if (request.method === 'POST' && ['/api/node/update-heartbeat', '/api/node/update-authorize'].includes(url.pathname)) {
      const authenticated = await readStore(async () => nodeForCredential(request).id)
      const input = object(await jsonBody<unknown>(request, 1_048_576))
      if (input.nodeId !== authenticated) throw new HttpError(403, 'credential does not match node')
      if (!capabilities.clientUpdates) throw new HttpError(409, 'client updates are unavailable')
      await capabilities.clientUpdates.refreshEligibility(authenticated)
      if (url.pathname === '/api/node/update-authorize') {
        if (Object.keys(input).sort().join() !== 'nodeId,revision,targetId' || typeof input.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetId)
          || !Number.isSafeInteger(input.revision) || (input.revision as number) < 1) throw new HttpError(400, 'invalid installation authorization')
        const selected = await withStore(async () => {
          if (!isControlPushEligibleNode(nodeForCredential(request))) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
          const result = await capabilities.clientUpdates!.heartbeat(authenticated, 1, undefined, undefined, { deferArtifactUrls: true })
          if (result.changed) await save(false)
          return result
        })
        if (!selected.target || selected.target.id !== input.targetId) throw new HttpError(409, 'client update is no longer eligible')
        const serviceIds = [...new Set(selected.target.releases.flatMap(release => (release.dependencies ?? []).filter(dependency => dependency.host === 'service').map(dependency => dependency.componentId)))]
        const facts = serviceIds.length ? await capabilities.coordinatedServerComponents({ componentIds: serviceIds }) : []
        for (const release of selected.target.releases) for (const dependency of release.dependencies ?? []) {
          if (dependency.host !== 'service') continue
          const provider = facts.find(item => item.id === dependency.componentId)
          if (dependency.optional && !provider?.installation?.enabled) continue
          if (provider?.health !== 'healthy' || !provider.installation?.enabled || !dependencySatisfied(provider.version, dependency.range)) throw new HttpError(409, `Shared service is not ready: ${dependency.componentId}`)
        }
        return json(response, 200, await capabilities.clientUpdates.authorize(authenticated, input.targetId, input.revision as number))
      }
      if (Object.keys(input).some(key => !['nodeId', 'components', 'componentsDigest', 'report', 'repair', 'knownTarget', 'productInstallation', 'productInstallationDigest', 'productVersionProtocol', 'clientUpdateCapabilities'].includes(key))
        || input.productVersionProtocol !== undefined && input.productVersionProtocol !== 1) throw new HttpError(400, 'invalid Daemon update heartbeat')
      const updateCapabilities = checkedClientUpdateCapabilities(input.clientUpdateCapabilities)
      const digest = checkedComponentsDigest(input.componentsDigest)
      const productDigest = checkedProductInstallationDigest(input.productInstallationDigest)
      let measured: ComponentState[] | undefined
      if (input.components !== undefined) {
        measured = components(input.components)
        if (digest !== undefined && cachedComponentsDigest(measured) !== digest) throw new HttpError(400, 'components digest does not match components')
      } else if (digest !== undefined) {
        const current = await readStore(async () => {
          const node = nodeForCredential(request)
          return cachedComponentsDigest(node.components) === digest ? node.components : undefined
        })
        if (!current) {
          return withStore(async () => {
            const node = nodeForCredential(request)
            node.lastSeenAt = new Date().toISOString()
            await save(false, { nodes: [node], releases: [], deferNodes: true })
            return json(response, 200, { requireFullComponents: true })
          })
        }
        measured = current
      } else {
        throw new HttpError(400, 'invalid components')
      }
      let reportedProduct: { productVersion: ReturnType<typeof productVersionState>; productDigest?: string } | undefined
      if (input.productInstallation === undefined && productDigest !== undefined) {
        const measuredDigest = cachedComponentsDigest(measured)
        const confirmed = await readStore(async () => hasConfirmedProductDigest(nodeForCredential(request), productDigest, measuredDigest))
        if (!confirmed) {
          return withStore(async () => {
            const node = nodeForCredential(request)
            node.lastSeenAt = new Date().toISOString()
            await save(false, { nodes: [node], releases: [], deferNodes: true })
            return json(response, 200, { requireFullComponents: true })
          })
        }
      } else {
        reportedProduct = await productReport(input.productInstallation, measured, productDigest)
      }
      const repair = checkedRepairReceipt(input.repair)
      const payload = await withStore(async () => {
        const node = nodeForCredential(request)
        if (input.components === undefined && digest !== undefined && cachedComponentsDigest(node.components) !== digest) {
          node.lastSeenAt = new Date().toISOString()
          await save(false, { nodes: [node], releases: [], deferNodes: true })
          return { requireFullComponents: true as const }
        }
        const effectiveComponents = input.components === undefined ? node.components : measured!
        if (input.productInstallation === undefined && productDigest !== undefined
          && !hasConfirmedProductDigest(node, productDigest, cachedComponentsDigest(effectiveComponents))) {
          node.lastSeenAt = new Date().toISOString()
          await save(false, { nodes: [node], releases: [], deferNodes: true })
          return { requireFullComponents: true as const }
        }
        const productVersion = reportedProduct ? reportedProduct.productVersion : node.productVersion!
        const nextProductDigest = reportedProduct ? reportedProduct.productDigest : productDigest
        const beforeDurable = nodeDurableState(node)
        if (!isControlPushEligibleNode(node)) {
          Object.assign(node, { components: effectiveComponents, productVersion, productVersionProtocol: input.productVersionProtocol, lastSeenAt: new Date().toISOString() })
          await persistHeartbeat(node, false, false, beforeDurable, nextProductDigest)
          return {}
        }
        const offer = repair && node.repairOffers?.find(item => item.id === repair.id && item.planId === repair.planId)
        if (repair && !offer) throw new HttpError(409, 'full repair receipt has no original device-bound offer')
        Object.assign(node, { components: effectiveComponents, productVersion, productVersionProtocol: input.productVersionProtocol, clientUpdateProtocol: 1, clientUpdateOwner: 'daemon', lastSeenAt: new Date().toISOString() })
        if (updateCapabilities !== undefined) node.clientUpdateCapabilities = updateCapabilities
        else delete node.clientUpdateCapabilities
        const received = await capabilities.clientUpdates!.heartbeat(node.id, 1, input.report, input.knownTarget, { deferArtifactUrls: true })
        let acknowledgedRepair: string | undefined
        let repairMutated = false
        if (offer) {
          if (!offer.completedAt) {
            await capabilities.deployments.recordClientRepair(node.id, offer.id, offer)
            capabilities.clientUpdates!.recordRepair(node.id, offer.updateTarget)
            offer.completedAt = new Date().toISOString()
            repairMutated = true
          }
          acknowledgedRepair = offer.id
        }
        const result = acknowledgedRepair ? await capabilities.clientUpdates!.heartbeat(node.id, 1, undefined, input.knownTarget, { deferArtifactUrls: true }) : received
        const mainChanged = Boolean(received.archived || result.archived || repairMutated)
        const progressChanged = Boolean(!mainChanged && (received.changed || result.changed))
        await persistHeartbeat(node, mainChanged, progressChanged, beforeDurable, nextProductDigest)
        return { ...(result.target ? { target: result.target } : {}), ...(result.targetUnchanged ? { targetUnchanged: result.targetUnchanged } : {}), ...(result.revoked ? { revoked: result.revoked } : {}), ...(acknowledgedRepair ? { acknowledgedRepair } : {}),
          ...(input.report && !received.error ? { acknowledged: { targetId: (input.report as { targetId: string }).targetId, revision: (input.report as { revision: number }).revision } } : {}),
          ...(input.report && received.error ? { rejectedReport: { targetId: (input.report as { targetId: string }).targetId, revision: (input.report as { revision: number }).revision, error: received.error } } : {}) }
      })
      if ('target' in payload && payload.target) {
        payload.target = await capabilities.clientUpdates.signTargetUrls(payload.target)
      }
      return json(response, 200, payload)
    }
    if (request.method === 'POST' && url.pathname === '/api/node/heartbeat') {
      const authenticated = await readStore(async () => nodeForCredential(request).id)
      const input = object(await jsonBody<unknown>(request, 1_048_576))
      if (input.unifiedHeartbeatProtocol !== undefined && input.unifiedHeartbeatProtocol !== 1) throw new HttpError(400, 'unsupported unified heartbeat protocol')
      if (input.coreReady !== undefined && typeof input.coreReady !== 'boolean') throw new HttpError(400, 'invalid core readiness flag')
      const unified = input.unifiedHeartbeatProtocol === 1
      const coreReady = unified ? input.coreReady !== false : true
      const digest = checkedComponentsDigest(input.componentsDigest)
      const productDigest = checkedProductInstallationDigest(input.productInstallationDigest)
      const knownServiceInstallationsDigest = checkedServiceInstallationsDigest(input.serviceInstallationsDigest)
      const repair = checkedRepairReceipt(input.repair)
      if (repair && !unified) throw new HttpError(400, 'repair receipt requires unified heartbeat protocol')
      await capabilities.deployments.refreshEligibility()
      await capabilities.clientUpdates?.refreshEligibility(authenticated)
      const requestFullComponents = () => withStore(async () => {
        const node = nodeForCredential(request)
        if (string(input.nodeId, 'node id') !== node.id) throw new HttpError(403, 'credential does not match node')
        node.lastSeenAt = new Date().toISOString()
        await save(false, { nodes: [node], releases: [], deferNodes: true })
        const recoveryOps = unified && isControlPushEligibleNode(node) ? recoveryOperations(state.operationsByNode.get(node.id) ?? [], node.id) : undefined
        return { desired: [], cancelled: [], operations: [], ...(recoveryOps ? { recoveryOperations: recoveryOps } : {}), requireFullComponents: true as const } satisfies HeartbeatResponse
      })
      let measured: ComponentState[] | undefined
      if (input.components !== undefined) {
        measured = components(input.components)
        if (digest !== undefined && cachedComponentsDigest(measured) !== digest) throw new HttpError(400, 'components digest does not match components')
      } else if (digest !== undefined) {
        const current = await readStore(async () => {
          const node = nodeForCredential(request)
          return cachedComponentsDigest(node.components) === digest ? node.components : undefined
        })
        if (!current) return json(response, 200, await requestFullComponents())
        measured = current
      } else {
        throw new HttpError(400, 'invalid components')
      }
      if (input.productVersionProtocol !== undefined && input.productVersionProtocol !== 1) throw new HttpError(400, 'invalid product version protocol')
      let reportedProduct: { productVersion: ReturnType<typeof productVersionState>; productDigest?: string } | undefined
      if (input.productInstallation === undefined && productDigest !== undefined) {
        const measuredDigest = cachedComponentsDigest(measured)
        const confirmed = await readStore(async () => hasConfirmedProductDigest(nodeForCredential(request), productDigest, measuredDigest))
        if (!confirmed) return json(response, 200, await requestFullComponents())
      } else {
        reportedProduct = await productReport(input.productInstallation, measured, productDigest)
      }
      const plannedServiceIds = await readStore(async () => capabilities.deployments.serviceDependencyIds(authenticated))
      const serviceIds = [...new Set([...plannedServiceIds, ...measured.flatMap(component => (component.dependencies ?? []).filter(dependency => dependency.host === 'service').map(dependency => dependency.componentId))])]
      const serviceComponents = serviceIds.length ? await capabilities.coordinatedServerComponents({ componentIds: serviceIds }) : []
      const heartbeat = await withStore(async () => {
      const node = nodeForCredential(request)
      if (input.components === undefined && digest !== undefined && cachedComponentsDigest(node.components) !== digest) {
        if (string(input.nodeId, 'node id') !== node.id) throw new HttpError(403, 'credential does not match node')
        node.lastSeenAt = new Date().toISOString()
        await save(false, { nodes: [node], releases: [], deferNodes: true })
        const recoveryOps = unified && isControlPushEligibleNode(node) ? recoveryOperations(state.operationsByNode.get(node.id) ?? [], node.id) : undefined
        return { desired: [], cancelled: [], operations: [], ...(recoveryOps ? { recoveryOperations: recoveryOps } : {}), requireFullComponents: true as const } satisfies HeartbeatResponse
      }
      const effectiveComponents = input.components === undefined ? node.components : measured!
      if (input.productInstallation === undefined && productDigest !== undefined
        && !hasConfirmedProductDigest(node, productDigest, cachedComponentsDigest(effectiveComponents))) {
        if (string(input.nodeId, 'node id') !== node.id) throw new HttpError(403, 'credential does not match node')
        node.lastSeenAt = new Date().toISOString()
        await save(false, { nodes: [node], releases: [], deferNodes: true })
        const recoveryOps = unified && isControlPushEligibleNode(node) ? recoveryOperations(state.operationsByNode.get(node.id) ?? [], node.id) : undefined
        return { desired: [], cancelled: [], operations: [], ...(recoveryOps ? { recoveryOperations: recoveryOps } : {}), requireFullComponents: true as const } satisfies HeartbeatResponse
      }
      const productVersion = reportedProduct ? reportedProduct.productVersion : node.productVersion!
      const nextProductDigest = reportedProduct ? reportedProduct.productDigest : productDigest
      const configReports = (() => { try { return checkedConfigReports(input.configReports) } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : String(error)) } })()
      const heartbeat: HeartbeatRequest & { components: ComponentState[] } = {
        nodeId: string(input.nodeId, 'node id'), hostname: string(input.hostname, 'hostname'),
        platform: platform(input.platform), components: effectiveComponents,
        ...(configReports !== undefined || !unified || coreReady ? { configReports } : {}),
      }
      if (heartbeat.nodeId !== node.id) throw new HttpError(403, 'credential does not match node')
      const beforeDurable = nodeDurableState(node)
      const runtimeMode = checkedClientRuntimeMode(input.runtimeMode)
      const clientUpdateOwner = checkedClientUpdateOwner(input.clientUpdateOwner)
      const existingNodeIds = Array.isArray(input.attachedEndpoints) && input.attachedEndpoints.length
        ? new Set(state.current.nodes.map(item => item.id))
        : undefined
      const attachedEndpoints = checkedAttachedEndpoints(input.attachedEndpoints, node.id, existingNodeIds)
      const effectiveRuntimeMode = runtimeMode ?? node.runtimeMode ?? 'standard'
      const effectiveUpdateOwner = clientUpdateOwner !== undefined
        ? clientUpdateOwner
        : runtimeMode === 'standard' && node.clientUpdateOwner === 'host-desktop'
          ? 'daemon'
          : runtimeMode === 'remote-headless'
            ? 'host-desktop'
            : node.clientUpdateOwner
      const effectiveAttachedEndpoints = attachedEndpoints !== undefined
        ? attachedEndpoints
        : runtimeMode === 'remote-headless'
          ? undefined
          : node.attachedEndpoints
      if (effectiveRuntimeMode === 'remote-headless' && effectiveUpdateOwner === 'daemon') {
        throw new HttpError(400, 'remote-headless node cannot use daemon client update owner')
      }
      if (effectiveRuntimeMode === 'remote-headless' && (effectiveAttachedEndpoints?.length ?? 0) > 0) {
        throw new HttpError(400, 'remote-headless node cannot report attached endpoints')
      }
      if (input.clientUpdateProtocol !== undefined && input.clientUpdateProtocol !== 1) throw new HttpError(400, 'unsupported client update protocol')
      const clientUpdateCapabilities = checkedClientUpdateCapabilities(input.clientUpdateCapabilities)
      if (clientUpdateCapabilities !== undefined && input.clientUpdateProtocol !== 1) throw new HttpError(400, 'client update capabilities require protocol 1')
      if (input.pluginRetirement !== undefined && input.pluginRetirement !== true) throw new HttpError(400, 'invalid plugin retirement capability')
      if (input.pluginRetirementProtocol !== undefined && (input.pluginRetirement !== true || typeof input.pluginRetirementProtocol !== 'number' || !Number.isSafeInteger(input.pluginRetirementProtocol)
        || input.pluginRetirementProtocol < 1 || input.pluginRetirementProtocol > 2)) throw new HttpError(400, 'invalid plugin retirement protocol capability')
      if (input.pluginRetirementReports !== undefined && (input.pluginRetirement !== true || !Array.isArray(input.pluginRetirementReports)
        || input.pluginRetirementReports.length > 32 || input.pluginRetirementReports.some(report => !report || typeof report !== 'object'
          || Object.keys(report).some(key => !['requestId', 'candidateId', 'catalogRevision', 'error'].includes(key))
          || typeof report.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(report.requestId) || (report.candidateId === undefined ? input.environmentPluginPolicy !== true || typeof report.catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(report.catalogRevision) : typeof report.candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(report.candidateId) || report.catalogRevision !== undefined)
          || report.error !== undefined && (typeof report.error !== 'string' || report.error.length > 4096)))) throw new HttpError(400, 'invalid plugin retirement reports')
      if (input.pluginRetirementReports !== undefined || (coreReady && node.pluginRetirementReports?.length !== 0)) {
        await capabilities.deployments.recordRetirementReports(node.id, input.pluginRetirementReports ?? [])
      }
      Object.assign(node, heartbeat, { productVersion, lifecycle: 'active' as const, lastSeenAt: new Date().toISOString(), health: heartbeat.components.some((item) => item.health === 'critical') ? 'critical' : 'healthy' })
      if (runtimeMode !== undefined) node.runtimeMode = runtimeMode
      if (effectiveUpdateOwner !== undefined) node.clientUpdateOwner = effectiveUpdateOwner
      if (attachedEndpoints !== undefined || runtimeMode === 'remote-headless') {
        node.attachedEndpoints = effectiveAttachedEndpoints
      }
      node.productVersionProtocol = input.productVersionProtocol as 1 | undefined
      if (input.environmentPluginPolicy !== undefined && input.environmentPluginPolicy !== true) throw new HttpError(400, 'invalid environment plugin lifecycle capability')
      if (!unified || coreReady || input.environmentPluginPolicy !== undefined) node.environmentPluginPolicy = input.environmentPluginPolicy === true
      if (!unified || coreReady || input.pluginRetirement !== undefined) {
        node.pluginRetirement = input.pluginRetirement === true
        const retirementProtocol = typeof input.pluginRetirementProtocol === 'number' ? input.pluginRetirementProtocol : undefined
        node.pluginRetirementProtocol = input.pluginRetirement === true && retirementProtocol !== undefined ? retirementProtocol : undefined
      }
      if (input.concurrentDeploymentPlans !== undefined && input.concurrentDeploymentPlans !== true) throw new HttpError(400, 'invalid concurrent deployment capability')
      node.concurrentDeploymentPlans = input.concurrentDeploymentPlans === true
      if (!isControlPushEligibleNode(node)) {
        await persistHeartbeat(node, false, false, beforeDurable, nextProductDigest)
        requestTelemetry.observe.event('control.heartbeat.persisted', { 'target.nodeId': node.id, nodes: state.current.nodes.length, users: state.current.users.length, components: node.components.length, componentsSha256: sha256(Buffer.from(JSON.stringify(node.components))) })
        return { desired: [], cancelled: [], operations: [], ...(unified ? { recoveryOperations: [] } : {}) } satisfies HeartbeatResponse
      }
      if (input.clientUpdateProtocol === 1) {
        node.clientUpdateProtocol = 1
        if (clientUpdateCapabilities !== undefined) node.clientUpdateCapabilities = clientUpdateCapabilities
        else delete node.clientUpdateCapabilities
      } else if (node.clientUpdateOwner !== 'daemon') {
        node.clientUpdateProtocol = undefined
        delete node.clientUpdateCapabilities
      }
      const offer = repair && node.repairOffers?.find(item => item.id === repair.id && item.planId === repair.planId)
      if (repair && !offer) throw new HttpError(409, 'full repair receipt has no original device-bound offer')
      const receivedClientUpdate = await capabilities.clientUpdates?.heartbeat(node.id, input.clientUpdateProtocol, input.clientUpdateReport, input.knownClientUpdateTarget, { deferArtifactUrls: true })
      let acknowledgedRepair: string | undefined
      let repairMutated = false
      if (offer) {
        if (!offer.completedAt) {
          await capabilities.deployments.recordClientRepair(node.id, offer.id, offer)
          capabilities.clientUpdates?.recordRepair(node.id, offer.updateTarget)
          offer.completedAt = new Date().toISOString()
          repairMutated = true
        }
        acknowledgedRepair = offer.id
      }
      const clientUpdate = acknowledgedRepair
        ? await capabilities.clientUpdates?.heartbeat(node.id, input.clientUpdateProtocol, undefined, input.knownClientUpdateTarget, { deferArtifactUrls: true })
        : receivedClientUpdate
      const receiptSelection = await capabilities.deployments.receive(node.id, input.deploymentReceipts)
      const selection = await capabilities.deployments.instructions(node.id, serviceComponents,
        input.concurrentDeploymentPlans === true ? input.heldDeployments : input.heldDeployment)
      const deploymentInstructions = selection.instructions
      const pluginRetirements = coreReady ? await capabilities.deployments.retirementInstructions(node.id) : []
      const mainStoreChanged = Boolean(receiptSelection.changed || selection.changed || receivedClientUpdate?.archived || clientUpdate?.archived || repairMutated)
      const clientUpdateProgressChanged = Boolean(!mainStoreChanged && (receivedClientUpdate?.changed || clientUpdate?.changed))
      await persistHeartbeat(node, mainStoreChanged, clientUpdateProgressChanged, beforeDurable, nextProductDigest)
      requestTelemetry.observe.event('control.heartbeat.persisted', { 'target.nodeId': node.id, nodes: state.current.nodes.length, users: state.current.users.length, components: node.components.length, componentsSha256: sha256(Buffer.from(JSON.stringify(node.components))) })
      const operations = coreReady ? coreOperations(state.operationsByNode.get(node.id) ?? [], node.id, !unified) : []
      requestTelemetry.observe.event('control.operations.selected', { historySha256: state.operationSnapshot!.sha256, lane: 'core', count: operations.length, idsSha256: sha256(Buffer.from(JSON.stringify(operations.map(operation => operation.id)))), history: state.current.operations.length })
      const recoveryOps = unified ? recoveryOperations(state.operationsByNode.get(node.id) ?? [], node.id) : undefined
      if (recoveryOps) {
        requestTelemetry.observe.event('control.operations.selected', { historySha256: state.operationSnapshot!.sha256, lane: 'recovery', count: recoveryOps.length, idsSha256: sha256(Buffer.from(JSON.stringify(recoveryOps.map(operation => operation.id)))), history: state.current.operations.length })
      }
      const installed = new Set(heartbeat.components.map(component => component.id))
      const configDesired = coreReady ? state.current.configDesired.filter(item => item.scope === 'client' && installed.has(item.componentId)
        && heartbeat.configReports?.find(report => report.componentId === item.componentId)?.desiredRevision !== item.revision)
        .map(({ scope, componentId, revision, values }) => ({ scope, componentId, revision, values })) : []
      const includeServiceInstallations = serviceIds.length > 0 || input.concurrentDeploymentPlans === true || input.clientUpdateProtocol === 1
      const serviceInstallationsMap = includeServiceInstallations
        ? Object.fromEntries(serviceComponents.map(component => [component.id,
          component.health === 'healthy' ? component.installation ?? null : null]))
        : undefined
      const currentServiceInstallationsDigest = serviceInstallationsMap !== undefined
        ? serviceInstallationsDigest(serviceInstallationsMap)
        : undefined
      const serviceInstallationsUnchanged = currentServiceInstallationsDigest !== undefined
        && knownServiceInstallationsDigest !== undefined
        && knownServiceInstallationsDigest === currentServiceInstallationsDigest
      return { desired: [], cancelled: [], operations,
        ...(recoveryOps ? { recoveryOperations: recoveryOps } : {}),
        ...(clientUpdate?.target ? { clientUpdateTarget: clientUpdate.target } : {}),
        ...(clientUpdate?.targetUnchanged ? { clientUpdateTargetUnchanged: clientUpdate.targetUnchanged } : {}),
        ...(clientUpdate?.revoked ? { clientUpdateRevoked: clientUpdate.revoked } : {}),
        ...(receivedClientUpdate?.error ? { clientUpdateReportError: receivedClientUpdate.error } : {}),
        ...(receivedClientUpdate?.disposition ? { clientUpdateReportDisposition: receivedClientUpdate.disposition } : {}),
        ...(input.clientUpdateReport && receivedClientUpdate && !receivedClientUpdate.error ? { acknowledgedClientUpdateReport: (() => { const report = input.clientUpdateReport as import('../../../applications/deployment/contracts/client-update.js').ClientUpdateReport; return { targetId: report.targetId, revision: report.revision } })() } : {}),
        ...(input.clientUpdateReport && receivedClientUpdate?.error ? { rejectedClientUpdateReport: (() => { const report = input.clientUpdateReport as import('../../../applications/deployment/contracts/client-update.js').ClientUpdateReport; return { targetId: report.targetId, revision: report.revision, error: receivedClientUpdate.error! } })() } : {}),
        ...(acknowledgedRepair ? { acknowledgedRepair } : {}),
        ...(pluginRetirements.length ? { pluginRetirements } : {}),
        ...(serviceInstallationsMap !== undefined && !serviceInstallationsUnchanged ? { serviceInstallations: serviceInstallationsMap } : {}),
        ...(currentServiceInstallationsDigest !== undefined ? { serviceInstallationsDigest: currentServiceInstallationsDigest } : {}),
        ...(deploymentInstructions.length ? { deploymentInstructions } : {}),
        ...(receiptSelection.errors.length ? { deploymentReceiptErrors: receiptSelection.errors } : {}),
        ...(receiptSelection.acknowledged.length ? { acknowledgedDeploymentReceipts: receiptSelection.acknowledged } : {}),
        ...(configDesired.length ? { configDesired } : {}) } satisfies HeartbeatResponse
      })
      if ('clientUpdateTarget' in heartbeat && heartbeat.clientUpdateTarget && capabilities.clientUpdates) {
        heartbeat.clientUpdateTarget = await capabilities.clientUpdates.signTargetUrls(heartbeat.clientUpdateTarget)
      }
      requestTelemetry.observe.event('control.heartbeat.selection', { desired: heartbeat.desired.length, cancelled: heartbeat.cancelled.length, operations: heartbeat.operations.length })
      json(response, 200, heartbeat)
      capabilities.deployments.scheduleAfterHeartbeat()
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/node/recovery-heartbeat') {
      await readStore(async () => nodeForCredential(request))
      const input = object(await jsonBody<unknown>(request, 1_024))
      return readStore(async () => {
      const node = nodeForCredential(request)
      if (string(input.nodeId, 'node id') !== node.id || Object.keys(input).some(key => key !== 'nodeId')) throw new HttpError(403, 'credential does not match node')
      if (!isControlPushEligibleNode(node)) return json(response, 200, { operations: [] })
      const operations = recoveryOperations(state.operationsByNode.get(node.id) ?? [], node.id)
      requestTelemetry.observe.event('control.operations.selected', { historySha256: state.operationSnapshot!.sha256, lane: 'recovery', count: operations.length, idsSha256: sha256(Buffer.from(JSON.stringify(operations.map(operation => operation.id)))), history: state.current.operations.length })
      return json(response, 200, { operations })
      })
    }

    const componentResult = url.pathname.match(/^\/api\/node\/component-operations\/([A-Za-z0-9._-]{1,128})\/result$/)
    if (request.method === 'POST' && componentResult) {
      await readStore(async () => nodeForCredential(request))
      throw new HttpError(410, 'Legacy upgrade operation history is read-only; report frozen deployment receipts through /api/node/heartbeat')
    }
  }
}
