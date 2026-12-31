// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GroupTargetProjection } from '../../../devices/contracts/group-targets.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { createDeploymentController } from '../../deployment/src/delivery/deployment-controller.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError, object } from '../../../../framework/shared/http/request-contract.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { PluginUsageScope } from '../../contracts/management-state.js'
import type { FleetNode as StoredNode } from '../../../devices/src/fleet/index.js'
import { allowedPluginIds, checkedPluginUsageScopes, pluginIdPattern } from '../plugin-usage-policy.js'

export function createPluginUsageRoutes(capabilities: {
  withStore<T>(work: () => Promise<T>): Promise<T>
  readStore<T>(work: () => Promise<T>): Promise<T>
  state: { readonly current: { pluginUsageScopes?: import('../../contracts/management-state.js').PluginUsageScope[] } }
  sessionForAdmin(request: IncomingMessage): AdminActor
  nodeForCredential(request: IncomingMessage): StoredNode
  managementGroups(): Promise<GroupTargetProjection>
  listReleases(): Promise<ReleaseManifest[]>
  deployments: ReturnType<typeof createDeploymentController>
  save(): Promise<void>
}) {
  const { withStore, readStore, state, sessionForAdmin, nodeForCredential, managementGroups, listReleases, deployments, save } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/plugin-usage-scopes') {
      return json(response, 200, await readStore(async () => { sessionForAdmin(request); return structuredClone(state.current.pluginUsageScopes ?? []) }))
    }
    const match = url.pathname.match(/^\/api\/plugin-usage-scopes\/([a-z0-9][a-z0-9-]{0,127})$/)
    if (request.method === 'PUT' && match) {
      const actor = await readStore(async () => sessionForAdmin(request))
      if (!(await listReleases()).some(release => release.componentId === match[1] && release.sourceKind === 'third-party')) throw new HttpError(404, 'third-party plugin release not found')
      const input = object(await jsonBody<unknown>(request, 4096))
      if (!['all', 'group'].includes(String(input.audience)) || Object.keys(input).some(key => !['audience', 'groupId'].includes(key))
        || (input.audience === 'all' ? input.groupId !== undefined : typeof input.groupId !== 'string')) throw new HttpError(400, 'invalid plugin usage scope')
      const groups = input.audience === 'group' ? await managementGroups() : undefined
      if (groups && !groups.groups.some(group => group.id === input.groupId)) throw new HttpError(404, 'group not found')
      return json(response, 200, await withStore(async () => {
        sessionForAdmin(request)
        const scopes = state.current.pluginUsageScopes ??= []
        const previous = scopes.find(scope => scope.pluginId === match[1])
        const scope: PluginUsageScope = { pluginId: match[1], audience: input.audience as 'all' | 'group',
          ...(input.audience === 'group' ? { groupId: input.groupId as string } : {}), revision: (previous?.revision ?? 0) + 1,
          updatedAt: new Date().toISOString(), updatedBy: actor.userId }
        if (previous) scopes.splice(scopes.indexOf(previous), 1, scope)
        else scopes.push(scope)
        await save()
        return scope
      }))
    }
    if (request.method === 'DELETE' && match) {
      return json(response, 200, await withStore(async () => {
        sessionForAdmin(request)
        const scopes = state.current.pluginUsageScopes ??= []
        const index = scopes.findIndex(scope => scope.pluginId === match[1])
        if (index < 0) throw new HttpError(404, 'plugin usage scope not found')
        scopes.splice(index, 1)
        await save()
        return { pluginId: match[1], revoked: true }
      }))
    }
    if (request.method === 'GET' && ['/api/node/plugin-usage', '/api/node/plugin-catalog'].includes(url.pathname)) {
      const scopes = await readStore(async () => { nodeForCredential(request); return checkedPluginUsageScopes(structuredClone(state.current.pluginUsageScopes ?? [])) })
      const groups = scopes.some(scope => scope.audience === 'group') ? await managementGroups() : { groups: [], members: [] } as unknown as GroupTargetProjection
      const projection = await readStore(async () => {
        const node = nodeForCredential(request)
        const current = checkedPluginUsageScopes(state.current.pluginUsageScopes ?? [])
        if (JSON.stringify(current) !== JSON.stringify(scopes)) throw new HttpError(409, 'plugin usage scope changed during projection')
        return { nodeId: node.id, accountUserId: node.accountUserId ?? null, allowedPluginIds: allowedPluginIds(scopes, node, groups) }
      })
      if (url.pathname === '/api/node/plugin-usage') return json(response, 200, projection)
      const releases = (await listReleases()).filter(release => release.sourceKind === 'third-party' && projection.allowedPluginIds.includes(release.componentId))
      return json(response, 200, { ...projection, releases })
    }
    if (request.method === 'POST' && url.pathname === '/api/node/plugin-install') {
      const node = await readStore(async () => structuredClone(nodeForCredential(request)))
      if (!node.accountUserId || node.lifecycle !== 'active') throw new HttpError(403, 'bound account is required for plugin installation')
      const input = object(await jsonBody<unknown>(request, 4096))
      if (typeof input.pluginId !== 'string' || !pluginIdPattern.test(input.pluginId) || typeof input.version !== 'string'
        || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(input.version) || Object.keys(input).some(key => !['pluginId', 'version'].includes(key))) throw new HttpError(400, 'invalid plugin installation request')
      const release = (await listReleases()).find(release => release.componentId === input.pluginId && release.version === input.version && release.sourceKind === 'third-party')
      if (!release) throw new HttpError(404, 'third-party plugin release not found')
      if (release.runtimePlatform && !release.runtimePlatform.startsWith(`${node.platform}-`)) throw new HttpError(409, 'plugin runtime does not match device platform')
      const scopes = await readStore(async () => checkedPluginUsageScopes(structuredClone(state.current.pluginUsageScopes ?? [])))
      const groups = scopes.some(scope => scope.audience === 'group') ? await managementGroups() : { groups: [], members: [] } as unknown as GroupTargetProjection
      if (!allowedPluginIds(scopes, node, groups).includes(input.pluginId)) throw new HttpError(403, 'plugin is outside the device account usage scope')
      const preview = await deployments.preview({ targets: [{ componentId: release.componentId, version: release.version }], nodeIds: [node.id] }, node.accountUserId)
      await readStore(async () => {
        const current = nodeForCredential(request)
        if (current.id !== node.id || current.accountUserId !== node.accountUserId || current.lifecycle !== 'active') throw new HttpError(409, 'device binding changed during plugin installation')
      })
      const started = await deployments.start(preview.id, node.accountUserId)
      await deployments.wake()
      return json(response, 202, started)
    }
  }
}
