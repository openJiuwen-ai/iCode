// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonBody } from '../../../../../framework/shared/http/http.js'
import { object, string, HttpError } from '../../../../../framework/shared/http/request-contract.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'

import { isMainInstallationHold, type MainInstallationHoldAction, type AdminDeploymentSelection, type AdminDeploymentService } from '../../contracts/admin-deployment.js'

const appliedClientUpdateParams = ['nodeId', 'componentId', 'since', 'until']
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const publicPreview = (preview: StoredDeploymentPreview) => preview
export function createDeploymentRoutes(capabilities: {
  clientUpdates?: ReturnType<typeof import('../delivery/client-update-delivery.js').createClientUpdateDelivery>
  mainAdmission?: Pick<ReturnType<typeof import('../main-admission.js').createMainAdmission>, 'accept' | 'status' | 'rolloutPreview' | 'batch'>
  clientRollouts?: ReturnType<typeof import('../client-rollout-batch.js').createClientRolloutBatch>
  environmentPlugins?(): import('../../contracts/environment-plugins.js').EnvironmentPlugins
  deployments: AdminDeploymentService
  withStore<T>(work: () => Promise<T>): Promise<T>
  sessionForAdmin(request: IncomingMessage): AdminActor
}) {
  const { deployments, withStore, sessionForAdmin } = capabilities
  const assertUnscoped = (actor: AdminActor) => {
    if (actor.scope?.groupIds) {
      throw new HttpError(403, 'automation token is restricted to authorized groups')
    }
  }
  function query(url: URL) {
    const raw = url.searchParams.get('page') ?? '1'
    const page = Number(raw)
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(page) || page > 1_000_000) throw new HttpError(400, 'invalid deployment page')
    const search = url.searchParams.get('q') ?? ''
    if (search.length > 128) throw new HttpError(400, 'invalid deployment search')
    return { page, query: search.trim() }
  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (!url.pathname.startsWith('/api/deployments')) return
    const actor = await withStore(async () => sessionForAdmin(request))
    if (url.pathname === '/api/deployments/client-updates' && request.method === 'GET') {
      if (!capabilities.clientUpdates) throw new HttpError(409, 'client update is unavailable')
      return json(response, 200, await capabilities.clientUpdates.list(actor))
    }
    if (url.pathname === '/api/deployments/client-update-applied' && request.method === 'GET') {
      if (!capabilities.clientUpdates) throw new HttpError(409, 'client update is unavailable')
      const nodeId = url.searchParams.get('nodeId')
      const componentId = url.searchParams.get('componentId')
      const since = url.searchParams.get('since'), until = url.searchParams.get('until')
      if ([...url.searchParams.keys()].some(key => !appliedClientUpdateParams.includes(key) || url.searchParams.getAll(key).length !== 1)
        || !nodeId || !/^[A-Za-z0-9_-]{1,128}$/.test(nodeId) || componentId !== null && (!componentId || componentId.length > 128)
        || !since || !until || !isoInstant.test(since) || !isoInstant.test(until)
        || !Number.isFinite(Date.parse(since)) || !Number.isFinite(Date.parse(until))
        || Date.parse(since) >= Date.parse(until)) throw new HttpError(400, 'invalid applied client update scope')
      return json(response, 200, await capabilities.clientUpdates.applied({ nodeId, since, until, ...(componentId && { componentId }) }))
    }
    if (url.pathname === '/api/deployments/client-update-selection' && request.method === 'POST') {
      const input = object(await jsonBody(request, 65_536))
      if (actor.scope?.groupIds) {
        if (typeof input.groupId !== 'string' || !actor.scope.groupIds.includes(input.groupId)) {
          throw new HttpError(403, 'automation token is not authorized for this group')
        }
      }
      if (!deployments.clientUpdateSelection || Object.keys(input).some(key => !['nodeIds', 'groupId', 'targets', 'allLatest'].includes(key))
        || Object.hasOwn(input, 'nodeIds') === Object.hasOwn(input, 'groupId') || input.nodeIds !== undefined && (!Array.isArray(input.nodeIds) || !input.nodeIds.length || input.nodeIds.length > 4096 || input.nodeIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
        || input.groupId !== undefined && (typeof input.groupId !== 'string' || !input.groupId || input.groupId.length > 128)
        || input.allLatest !== undefined && typeof input.allLatest !== 'boolean' || !Array.isArray(input.targets) || input.targets.length > 256
        || !input.allLatest && !input.targets.length || input.allLatest === true && input.targets.length > 0 || input.targets.some(item => !item || typeof item !== 'object' || Object.keys(item).sort().join() !== 'componentId,version'
          || typeof item.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(item.componentId) || typeof item.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version))) throw new HttpError(400, 'invalid client update selection')
      return json(response, 200, await deployments.clientUpdateSelection(input as unknown as import('../../contracts/client-update.js').ClientUpdateSelection))
    }
    if (url.pathname === '/api/deployments/client-update-preview' && request.method === 'POST') {
      if (!capabilities.clientUpdates) throw new HttpError(409, 'client update is unavailable')
      assertUnscoped(actor)
      return json(response, 200, await capabilities.clientUpdates.preview(await jsonBody(request, 65_536), actor))
    }
    if (url.pathname === '/api/deployments/client-update-recover' && request.method === 'POST') {
      assertUnscoped(actor)
      const input = object(await jsonBody(request, 4096))
      if (!capabilities.clientUpdates || Object.keys(input).sort().join() !== 'id,nodeId,reason,targetId'
        || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id) || typeof input.nodeId !== 'string'
        || typeof input.targetId !== 'string' || typeof input.reason !== 'string') throw new HttpError(400, 'invalid client recovery request')
      return json(response, 200, await capabilities.clientUpdates.recover(input.id, input.nodeId, input.targetId, input.reason, actor))
    }
    if (url.pathname === '/api/deployments/client-update' && request.method === 'POST') {
      assertUnscoped(actor)
      const input = object(await jsonBody(request, 1024))
      if (!capabilities.clientUpdates || Object.keys(input).sort().join() !== 'id,start' || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id) || typeof input.start !== 'boolean') throw new HttpError(400, 'invalid client update query')
      return json(response, 200, await capabilities.clientUpdates.run(input.id, input.start, actor))
    }
    if (url.pathname === '/api/deployments/client-rollout-preview' && request.method === 'POST') {
      if (!capabilities.clientRollouts) throw new HttpError(409, 'client rollout is unavailable')
      assertUnscoped(actor)
      return json(response, 200, await capabilities.clientRollouts.preview(await jsonBody(request, 65_536), actor))
    }
    if (url.pathname === '/api/deployments/client-rollout' && request.method === 'POST') {
      assertUnscoped(actor)
      const input = object(await jsonBody(request, 1024))
      if (!capabilities.clientRollouts || Object.keys(input).sort().join() !== 'id,start' || typeof input.id !== 'string'
        || !/^[a-f0-9]{64}$/.test(input.id) || typeof input.start !== 'boolean') throw new HttpError(400, 'invalid client rollout query')
      return json(response, 200, await capabilities.clientRollouts.run(input.id, input.start, actor))
    }
    if (url.pathname === '/api/deployments/plugin-policy' && request.method === 'GET') {
      if (!capabilities.environmentPlugins) throw new HttpError(503, 'environment plugin policy is unavailable')
      const policy = capabilities.environmentPlugins()
      return json(response, 200, policy)
    }
    if (url.pathname === '/api/deployments/main-admission' && request.method === 'GET') {
      if (!capabilities.mainAdmission) throw new HttpError(409, 'MAIN admission is unavailable')
      return json(response, 200, await capabilities.mainAdmission.status())
    }
    if (url.pathname === '/api/deployments/main-rollout' && request.method === 'POST') {
      assertUnscoped(actor)
      const input = object(await jsonBody(request, 1024))
      if (!capabilities.mainAdmission || Object.keys(input).sort().join() !== 'candidateId,start'
        || typeof input.candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(input.candidateId) || typeof input.start !== 'boolean') throw new HttpError(400, 'invalid MAIN batch request')
      return json(response, 200, await capabilities.mainAdmission.batch(input.candidateId, input.start, actor))
    }
    if (url.pathname === '/api/deployments/main-accept' && request.method === 'POST') {
      assertUnscoped(actor)
      if (!capabilities.mainAdmission) throw new HttpError(409, 'MAIN admission is unavailable')
      return json(response, 200, await capabilities.mainAdmission.accept(object(await jsonBody(request, 8192)) as unknown as import('../main-acceptance.js').MainAcceptanceInput))
    }
    if (url.pathname === '/api/deployments/main-rollout-preview' && request.method === 'POST') {
      assertUnscoped(actor)
      if (!capabilities.mainAdmission || Object.keys(object(await jsonBody(request, 1024))).length) throw new HttpError(400, 'MAIN rollout requires an empty request')
      return json(response, 200, await capabilities.mainAdmission.rolloutPreview(actor))
    }
    if (request.method === 'GET' && url.pathname === '/api/deployments/main-hold') {
      if (!deployments.mainHoldStatus) throw new HttpError(409, 'main installation diagnostics are unavailable')
      return json(response, 200, await deployments.mainHoldStatus())
    }
    const hold = url.pathname.match(/^\/api\/deployments\/main-hold\/(acquire|release|cancel|reconcile)$/)
    if (request.method === 'POST' && hold) {
      assertUnscoped(actor)
      const input = object(await jsonBody(request, 1024))
      const action = hold[1] as MainInstallationHoldAction
      if (Object.keys(input).sort().join() !== (action === 'reconcile' ? 'candidateId,previousHold' : 'candidateId')
        || action === 'reconcile' && !isMainInstallationHold(input.previousHold)
        || typeof input.candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(input.candidateId) || !deployments.mainHold) throw new HttpError(400, 'invalid main installation hold')
      return json(response, 200, await deployments.mainHold(action, input.candidateId, actor, action === 'reconcile' ? input.previousHold as import('../../contracts/admin-deployment.js').MainInstallationHold : undefined))
    }
    if (request.method === 'GET' && url.pathname === '/api/deployments/isolation') return json(response, 200, await deployments.isolation())
    if (request.method === 'GET' && url.pathname === '/api/deployments/server-options') return json(response, 200, await deployments.serverOptions())
    if (request.method === 'GET' && url.pathname === '/api/deployments') return json(response, 200, await deployments.snapshot(query(url).page))
    const record = url.pathname.match(/^\/api\/deployments\/([a-f0-9]{64})\/(status|record)$/)
    if (request.method === 'GET' && record) return json(response, 200, record[2] === 'status' ? await deployments.status(record[1]!) : await deployments.record(record[1]!))
    if (request.method === 'GET' && url.pathname === '/api/deployments/overview') {
      const options = query(url), outcome = url.searchParams.get('outcome') ?? ''
      const activePageRaw = url.searchParams.get('activePage') ?? '1', activePage = Number(activePageRaw)
      if (!['', 'succeeded', 'partial', 'recovered', 'rolled-back', 'recovery-failed', 'withdrawn', 'failed'].includes(outcome)
        || !/^[1-9]\d*$/.test(activePageRaw) || !Number.isSafeInteger(activePage) || activePage > 1_000_000) throw new HttpError(400, 'invalid deployment outcome or page')
      return json(response, 200, await deployments.overview({ ...options, outcome, activePage }))
    }
    const detail = url.pathname.match(/^\/api\/deployments\/([a-f0-9]{64})\/(detail|warnings)$/)
    if (request.method === 'GET' && detail) {
      const options = query(url), id = detail[1]!
      if (detail[2] === 'warnings') {
        const key = url.searchParams.get('key') ?? ''
        if (!/^[a-f0-9]{64}$/.test(key)) throw new HttpError(400, 'invalid deployment warning')
        return json(response, 200, await deployments.warningDevices(id, key, options.page))
      }
      const status = url.searchParams.get('status') ?? 'attention', nodeId = url.searchParams.get('nodeId') ?? undefined
      const warningPageRaw = url.searchParams.get('warningPage') ?? '1', warningPage = Number(warningPageRaw)
      if (!['', 'attention', 'queued', 'preparing', 'ready', 'switching', 'restoring', 'completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(status)
        || nodeId && (nodeId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(nodeId))
        || !/^[1-9]\d*$/.test(warningPageRaw) || !Number.isSafeInteger(warningPage) || warningPage > 1_000_000) throw new HttpError(400, 'invalid deployment device filter')
      return json(response, 200, await deployments.detail(id, { ...options, status, nodeId, warningPage }))
    }
    if (request.method === 'POST' && url.pathname === '/api/deployments/preview') {
      const input = object(await jsonBody<unknown>(request, 65_536))
      if (Object.keys(input).some(key => !['requestKey', 'requestExpiresAt', 'nodeIds', 'groupId', 'targets', 'scope', 'allLatest', 'enableTargets', 'latestTargets', 'autoConfirmCore', 'plugins', 'pluginAction', 'action', 'previousSha256'].includes(key))) throw new HttpError(400, 'unknown deployment selection field')
      if (input.plugins !== undefined && (!Array.isArray(input.plugins) || !input.plugins.length || input.plugins.length > 256 || new Set(input.plugins).size !== input.plugins.length || input.plugins.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(id)) || !['install', 'disable'].includes(String(input.pluginAction)) || !Array.isArray(input.targets) || input.targets.length || input.allLatest || input.enableTargets || input.latestTargets) || input.pluginAction !== undefined && input.plugins === undefined) throw new HttpError(400, 'invalid plugin deployment selection')
      if (input.requestKey !== undefined && (typeof input.requestKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.requestKey) || input.groupId !== undefined || typeof input.requestExpiresAt !== 'string')) throw new HttpError(400, 'request identity requires exact devices')
      if (input.requestExpiresAt !== undefined && input.requestKey === undefined) throw new HttpError(400, 'request expiry requires an identity')
      const hasNodes = Object.hasOwn(input, 'nodeIds'), hasGroup = Object.hasOwn(input, 'groupId')
      if (hasNodes === hasGroup || hasNodes && (!Array.isArray(input.nodeIds) || input.nodeIds.length > 4096) || !Array.isArray(input.targets) || input.targets.length > 256
        || input.scope !== undefined && !['client', 'server', 'all'].includes(String(input.scope))
        || input.allLatest !== undefined && typeof input.allLatest !== 'boolean'
        || input.enableTargets !== undefined && (input.allLatest || input.scope !== 'server' || !Array.isArray(input.enableTargets) || !input.enableTargets.length || input.enableTargets.length > 256 || input.enableTargets.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(id)))
        || input.latestTargets !== undefined && (!input.allLatest || input.scope !== 'server' || !Array.isArray(input.latestTargets) || !input.latestTargets.length || input.latestTargets.length > 256 || new Set(input.latestTargets).size !== input.latestTargets.length || input.latestTargets.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(id)))
        || input.autoConfirmCore !== undefined && typeof input.autoConfirmCore !== 'boolean'
        || input.action !== undefined && input.action !== 'rollback'
        || input.action === 'rollback' && (input.scope !== 'server' || !hasNodes || (input.nodeIds as unknown[]).length || input.targets.length !== 1
          || input.allLatest || input.plugins !== undefined || input.enableTargets !== undefined || input.latestTargets !== undefined || input.autoConfirmCore !== undefined
          || typeof input.previousSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.previousSha256))
        || input.action !== 'rollback' && input.previousSha256 !== undefined) throw new HttpError(400, 'invalid deployment selection')
      const selection: AdminDeploymentSelection = { ...(input.requestKey === undefined ? {} : { requestKey: input.requestKey as string, requestExpiresAt: input.requestExpiresAt as string }), ...(input.plugins === undefined ? {} : { pluginIds: input.plugins as string[], pluginAction: input.pluginAction as 'install' | 'disable' }), ...(hasNodes ? { nodeIds: (input.nodeIds as unknown[]).map(value => string(value, 'deployment node', 128)) }
        : { groupId: string(input.groupId, 'deployment group', 128) }), targets: input.targets.map(value => {
        const target = object(value); return { componentId: string(target.componentId, 'deployment component', 128), version: string(target.version, 'deployment version', 128) }
      }), ...(input.action === undefined ? {} : { action: 'rollback' as const, previousSha256: input.previousSha256 as string }), ...(input.allLatest === undefined ? {} : { allLatest: input.allLatest }), ...(input.enableTargets === undefined ? {} : { enableTargets: input.enableTargets as string[] }), ...(input.latestTargets === undefined ? {} : { latestTargets: input.latestTargets as string[] }), ...(input.autoConfirmCore === undefined ? {} : { autoConfirmCore: input.autoConfirmCore }),
      ...(input.scope === undefined ? {} : { scope: input.scope as AdminDeploymentSelection['scope'] }) } as AdminDeploymentSelection
      if (actor.scope?.groupIds) {
        if (selection.scope !== 'client') {
          throw new HttpError(403, 'group-scoped automation token requires scope=client')
        }
        if ('nodeIds' in selection || !('groupId' in selection) || !actor.scope.groupIds.includes(selection.groupId)) {
          throw new HttpError(403, 'automation token is not authorized for this group')
        }
      }
      return json(response, 201, publicPreview(await deployments.preview(selection, actor)))
    }
    if (request.method === 'POST' && url.pathname === '/api/deployments/reconcile-legacy-client') {
      assertUnscoped(actor)
      const input = object(await jsonBody<unknown>(request, 2048))
      if (!deployments.reconcileLegacyClient || Object.keys(input).some(key => !['nodeId', 'reason'].includes(key))) {
        throw new HttpError(400, 'invalid legacy client reconciliation')
      }
      const nodeId = string(input.nodeId, 'deployment node', 128)
      const reason = string(input.reason, 'reconciliation reason', 512)
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId) || !reason.trim()) {
        throw new HttpError(400, 'invalid legacy client reconciliation')
      }
      const result = await deployments.reconcileLegacyClient(nodeId, reason.trim(), actor)
      json(response, 200, result)
      deployments.schedule?.()
      return
    }
    const reconciliation = url.pathname.match(/^\/api\/deployments\/([a-f0-9]{64})\/reconcile-error$/)
    if (request.method === 'POST' && reconciliation) {
      assertUnscoped(actor)
      const input = object(await jsonBody<unknown>(request, 2048))
      if (Object.keys(input).some(key => !['targetNodeId', 'preparationId', 'reason'].includes(key))) throw new HttpError(400, 'invalid deployment error reconciliation')
      const targetNodeId = string(input.targetNodeId, 'deployment target', 128)
      const preparationId = string(input.preparationId, 'deployment preparation', 64)
      const reason = string(input.reason, 'reconciliation reason', 512)
      if (!/^[a-zA-Z0-9_-]+$/.test(targetNodeId) || !/^[a-f0-9]{64}$/.test(preparationId) || !reason.trim()) throw new HttpError(400, 'invalid deployment error reconciliation')
      return json(response, 200, await deployments.reconcileError(reconciliation[1]!, targetNodeId, preparationId, reason.trim(), actor))
    }
    const action = url.pathname.match(/^\/api\/deployments\/([a-f0-9]{64})\/(start|switch|withdraw)$/)
    if (request.method === 'POST' && action) {
      if (actor.scope?.groupIds) {
        const existing = await deployments.record(action[1]!)
        const requested = existing.preview?.requestedSelection
        const existingSelection = existing.preview?.selection
        if (!requested || !('groupId' in requested) || typeof requested.groupId !== 'string'
          || !actor.scope.groupIds.includes(requested.groupId)
          || existingSelection?.scope !== 'client') {
          throw new HttpError(403, 'automation token is not authorized for this group')
        }
      }
      const input = object(await jsonBody<unknown>(request, 1024))
      if (action[2] !== 'start' && Object.keys(input).length || action[2] === 'start' && (Object.keys(input).some(key => !['manual', 'policy'].includes(key))
        || input.manual !== undefined && input.manual !== true || input.policy !== undefined && !['independent', 'manual'].includes(String(input.policy))
        || input.manual === true && input.policy !== undefined)) throw new HttpError(400, 'invalid deployment action')
      const policy = input.manual === true ? 'manual' : input.policy as 'independent' | 'manual' | undefined
      const result = action[2] === 'start' ? publicPreview(await deployments.start(action[1]!, actor, policy))
        : action[2] === 'switch' ? publicPreview(await deployments.authorizeSwitch(action[1]!, actor)) : await deployments.withdraw(action[1]!, actor)
      json(response, 200, result)
      deployments.schedule()
    }
  }
}
