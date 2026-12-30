// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { bearer, json, jsonBody } from '../../../../framework/shared/http/http.js'
import type { GroupTargetProjection } from '../../../devices/contracts/group-targets.js'
import { canAcquirePlugin, checkedPluginPackageName, defaultPluginPackageLimit, requirePluginPublication } from '../plugin-market-policy.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { checkedPluginMarketEntries, checkedPluginSubscriptions } from '../plugin-market-state.js'
import type { PluginMarketEntry } from '../../contracts/management-state.js'
import type { FleetNode as StoredNode } from '../../../devices/src/fleet/index.js'
import { checkedPluginMarketRegistry } from '../../../../engineering/release/src/npm-artifacts.js'

export function createPluginMarketRoutes(capabilities: {
  state: { readonly current: { pluginMarketEntries?: import('../../contracts/management-state.js').PluginMarketEntry[]; pluginSubscriptions?: import('../../contracts/management-state.js').PluginSubscription[] } }
  readStore<T>(work: () => Promise<T>): Promise<T>
  withStore<T>(work: () => Promise<T>): Promise<T>
  save(): Promise<void>
  managementGroups(): Promise<GroupTargetProjection>
  authenticate(token: string): Promise<{ userId: string }>
  nodeForCredential?(request: IncomingMessage): StoredNode
  marketRegistry: string | undefined
  limits?: { ordinary: number; groupAdministrator: number }
}) {
  const { state, readStore, withStore, save, managementGroups, authenticate } = capabilities
  const marketRegistry = capabilities.marketRegistry === undefined ? undefined : checkedPluginMarketRegistry(capabilities.marketRegistry)
  const limits = capabilities.limits ?? defaultPluginPackageLimit
  const subscriberCounts = () => {
    const counts = new Map<string, number>()
    for (const item of checkedPluginSubscriptions(state.current.pluginSubscriptions ?? [])) {
      counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
    }
    return counts
  }
  const actor = async (request: IncomingMessage) => {
    const token = bearer(request)
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(401, 'business session required')
    return authenticate(token)
  }
  const packageVersion = async (name: string, version: string, token: string) => {
    if (!marketRegistry) throw new HttpError(503, 'plugin registry is not configured')
    const target = new URL(name.replace('/', '%2f'), marketRegistry.endsWith('/') ? marketRegistry : marketRegistry + '/')
    const response = await fetch(target, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(5_000), redirect: 'error' })
    if (response.status === 404) throw new HttpError(404, 'npm package is not published')
    if (!response.ok) throw new HttpError(502, `registry metadata request failed (${response.status})`)
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > 1024 * 1024) throw new HttpError(413, 'npm package metadata is too large')
    const chunks: Buffer[] = []
    let size = 0
    if (!response.body) throw new HttpError(502, 'registry metadata response is empty')
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 1024 * 1024) throw new HttpError(413, 'npm package metadata is too large')
      chunks.push(Buffer.from(chunk))
    }
    const bytes = Buffer.concat(chunks, size)
    const metadata = JSON.parse(bytes.toString('utf8')) as { name?: string; versions?: Record<string, { name?: string; version?: string; icodeTeams?: { manifest?: string } }> }
    const published = metadata.versions?.[version]
    if (metadata.name !== name || published?.name !== name || published.version !== version || typeof published.icodeTeams?.manifest !== 'string') {
      throw new HttpError(404, 'published npm plugin version or manifest not found')
    }
  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/node/plugin-market/publisher-groups') {
      if (!capabilities.nodeForCredential) throw new HttpError(503, 'device market projection is not configured')
      const node = await readStore(async () => structuredClone(capabilities.nodeForCredential!(request)))
      if (!node.accountUserId || node.lifecycle !== 'active') throw new HttpError(403, 'bound account is required for publisher groups')
      const groups = await managementGroups()
      await readStore(async () => {
        const current = capabilities.nodeForCredential!(request)
        if (current.id !== node.id || current.accountUserId !== node.accountUserId || current.lifecycle !== 'active') throw new HttpError(409, 'device binding changed during publisher group read')
      })
      return json(response, 200, { groups: groups.groups.filter(group => group.ownerUserId === node.accountUserId).map(group => ({ id: group.id, name: group.name })) })
    }
    if (request.method === 'GET' && url.pathname === '/api/node/plugin-market/publications') {
      if (!capabilities.nodeForCredential) throw new HttpError(503, 'device market projection is not configured')
      const node = await readStore(async () => capabilities.nodeForCredential!(request))
      if (!node.accountUserId || node.lifecycle !== 'active') throw new HttpError(403, 'bound account is required for publications')
      return json(response, 200, await readStore(async () => {
        const current = capabilities.nodeForCredential!(request)
        if (current.id !== node.id || current.accountUserId !== node.accountUserId || current.lifecycle !== 'active') throw new HttpError(409, 'device binding changed during publication read')
        const counts = subscriberCounts()
        const entries = structuredClone(checkedPluginMarketEntries(state.current.pluginMarketEntries ?? []).filter(entry => entry.publisherUserId === node.accountUserId && !entry.withdrawnAt))
        return { registry: marketRegistry, entries: entries.map(entry => ({ ...entry, subscriberCount: counts.get(entry.name) ?? 0 })) }
      }))
    }
    if (request.method === 'GET' && url.pathname === '/api/node/plugin-market') {
      if (!capabilities.nodeForCredential) throw new HttpError(503, 'device market projection is not configured')
      const node = await readStore(async () => structuredClone(capabilities.nodeForCredential!(request)))
      if (!node.accountUserId || node.lifecycle !== 'active') throw new HttpError(403, 'bound account is required for plugin market')
      const groups = await managementGroups()
      return json(response, 200, await readStore(async () => {
        const current = capabilities.nodeForCredential!(request)
        if (current.id !== node.id || current.accountUserId !== node.accountUserId || current.lifecycle !== 'active') throw new HttpError(409, 'device binding changed during market projection')
        const entries = structuredClone(checkedPluginMarketEntries(state.current.pluginMarketEntries ?? []))
        const visible = entries.filter(entry => !entry.withdrawnAt && canAcquirePlugin(entry, node.accountUserId!, groups))
        const subscriptions = checkedPluginSubscriptions(state.current.pluginSubscriptions ?? [])
        const subscribed = new Set(subscriptions.filter(item => item.userId === node.accountUserId).map(item => item.name))
        const counts = new Map<string, number>()
        for (const item of subscriptions) counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
        return { registry: marketRegistry, nodeId: node.id, accountUserId: node.accountUserId,
          entries: visible.map(entry => ({ ...entry, subscribed: subscribed.has(entry.name), subscriberCount: counts.get(entry.name) ?? 0 })) }
      }))
    }
    if (request.method === 'POST' && ['/api/node/plugin-market/subscribe', '/api/node/plugin-market/unsubscribe'].includes(url.pathname)) {
      if (!capabilities.nodeForCredential) throw new HttpError(503, 'device market projection is not configured')
      const input = await jsonBody<{ name?: unknown }>(request, 1024)
      if (!input || typeof input.name !== 'string' || Object.keys(input).length !== 1) throw new HttpError(400, 'invalid plugin subscription request')
      checkedPluginPackageName(input.name)
      const packageName = input.name
      const node = await readStore(async () => structuredClone(capabilities.nodeForCredential!(request)))
      if (!node.accountUserId || node.lifecycle !== 'active') throw new HttpError(403, 'bound account is required for plugin subscription')
      const subscribe = url.pathname === '/api/node/plugin-market/subscribe'
      const groups = subscribe ? await managementGroups() : undefined
      return json(response, 200, await withStore(async () => {
        const current = capabilities.nodeForCredential!(request)
        if (current.id !== node.id || current.accountUserId !== node.accountUserId || current.lifecycle !== 'active') throw new HttpError(409, 'device binding changed during subscription')
        if (subscribe && !checkedPluginMarketEntries(state.current.pluginMarketEntries ?? []).some(entry => entry.name === packageName && !entry.withdrawnAt && canAcquirePlugin(entry, node.accountUserId!, groups!))) throw new HttpError(403, 'plugin is not available to subscribe')
        const subscriptions = state.current.pluginSubscriptions ??= []
        const existing = subscriptions.find(item => item.name === packageName && item.userId === node.accountUserId)
        if (subscribe && !existing) subscriptions.push({ name: packageName, userId: node.accountUserId!, createdAt: new Date().toISOString() })
        if (!subscribe && existing) subscriptions.splice(subscriptions.indexOf(existing), 1)
        if (subscribe && !existing || !subscribe && existing) await save()
        return { name: packageName, subscribed: subscribe }
      }))
    }
    if (request.method === 'POST' && url.pathname === '/api/plugin-market/registry-authorize') {
      const user = await actor(request)
      const input = await jsonBody<{ name?: unknown; action?: unknown; packageBytes?: unknown }>(request, 1024)
      if (!input || typeof input.name !== 'string' || !['read', 'publish'].includes(String(input.action)) || Object.keys(input).some(key => !['name', 'action', 'packageBytes'].includes(key))) throw new HttpError(400, 'invalid registry authorization request')
      checkedPluginPackageName(input.name)
      const groups = await managementGroups()
      if (input.action === 'publish') {
        if (typeof input.packageBytes !== 'number') throw new HttpError(400, 'compressed package size required')
        try { requirePluginPublication(input.name, user.userId, groups, input.packageBytes, limits) }
        catch (error) { throw new HttpError(403, (error as Error).message) }
      } else {
        if (input.packageBytes !== undefined) throw new HttpError(400, 'read does not accept package size')
        const entry = await readStore(async () => checkedPluginMarketEntries(state.current.pluginMarketEntries ?? []).find(row => row.name === input.name))
        const owner = checkedPluginPackageName(input.name)
        const owned = owner.kind === 'user' ? owner.ownerId === user.userId : groups.groups.some(group => group.id === owner.ownerId && group.ownerUserId === user.userId)
        if (!owned && (!entry || entry.withdrawnAt || !canAcquirePlugin(entry, user.userId, groups))) throw new HttpError(403, 'plugin package is outside the market audience')
      }
      return json(response, 200, { allowed: true, userId: user.userId })
    }
    if (request.method === 'GET' && url.pathname === '/api/plugin-market') {
      const user = await actor(request)
      const groups = await managementGroups()
      return json(response, 200, await readStore(async () => {
        const entries = structuredClone(checkedPluginMarketEntries(state.current.pluginMarketEntries ?? []))
        const counts = subscriberCounts()
        return { registry: marketRegistry, entries: entries.filter(entry => !entry.withdrawnAt && canAcquirePlugin(entry, user.userId, groups)).map(entry => ({ ...entry, subscriberCount: counts.get(entry.name) ?? 0 })) }
      }))
    }
    if (request.method === 'POST' && url.pathname === '/api/plugin-market/register') {
      const user = await actor(request)
      const input = await jsonBody<{ name?: unknown; version?: unknown; audience?: unknown; groupId?: unknown; description?: unknown }>(request, 4096)
      if (!input || typeof input.name !== 'string' || typeof input.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(input.version)
        || !['all', 'group'].includes(String(input.audience)) || typeof input.description !== 'string' || input.description.length > 2048
        || input.audience === 'group' && typeof input.groupId !== 'string' || input.audience === 'all' && input.groupId !== undefined
        || Object.keys(input).some(key => !['name', 'version', 'audience', 'groupId', 'description'].includes(key))) throw new HttpError(400, 'invalid plugin market registration')
      const groups = await managementGroups()
      try { requirePluginPublication(input.name, user.userId, groups, 1, limits) }
      catch (error) { throw new HttpError(403, (error as Error).message) }
      if (input.audience === 'group' && !groups.groups.some(group => group.id === input.groupId && group.ownerUserId === user.userId)) throw new HttpError(403, 'group owner access required')
      await packageVersion(input.name, input.version, bearer(request)!)
      const registeredName = input.name
      const registeredVersion = input.version
      return json(response, 200, await withStore(async () => {
        const entries = state.current.pluginMarketEntries ??= []
        const previous = entries.find(entry => entry.name === registeredName)
        if (previous && previous.publisherUserId !== user.userId) throw new HttpError(409, 'npm scope publisher conflict')
        const entry: PluginMarketEntry = { name: registeredName, publisherUserId: user.userId, audience: input.audience as 'all' | 'group',
          ...(input.audience === 'group' ? { groupId: input.groupId as string } : {}), description: input.description as string,
          latestVersion: registeredVersion,
          registeredAt: new Date().toISOString() }
        if (previous) entries.splice(entries.indexOf(previous), 1, entry)
        else entries.push(entry)
        await save()
        return entry
      }))
    }
    if (request.method === 'POST' && url.pathname === '/api/plugin-market/withdraw') {
      const user = await actor(request)
      const input = await jsonBody<{ name?: unknown }>(request, 1024)
      if (!input || typeof input.name !== 'string' || Object.keys(input).length !== 1) throw new HttpError(400, 'invalid plugin withdrawal')
      return json(response, 200, await withStore(async () => {
        const entry = state.current.pluginMarketEntries?.find(row => row.name === input.name && row.publisherUserId === user.userId && !row.withdrawnAt)
        if (!entry) throw new HttpError(404, 'plugin market entry not found')
        entry.withdrawnAt = new Date().toISOString()
        await save()
        return { name: entry.name, withdrawnAt: entry.withdrawnAt }
      }))
    }
  }
}
