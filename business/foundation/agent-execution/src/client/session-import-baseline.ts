// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import type { AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { checkedSessionImportBaselineCommand, checkedSessionImportBaselineOpenResult, sessionImportBaselineLimits as limits, type SessionImportBaselineCommand, type SessionImportBaselineOpenResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import type { SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { importDigest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

interface Route {
  opened: SessionImportBaselineOpenResult
  authority: SessionImportReceipt['authority']
  identity: ClientRequestIdentity
  componentId: string
  installation: AgentInstallation
  expires: number
}
export class SessionImportBaselineCoordinator {
  private routes = new Map<string, Route>()
  private confirmedClosed = new Map<string, ClientRequestIdentity>()
  private opening = 0
  private stopped = false
  constructor(private readonly config: ClientPluginConfig, private readonly registry: AgentAdapterRegistry) {}
  private async authority(call: CallClientPlugin) {
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) throw new Error('Native baseline requires a bound recipient service and device')
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' })), serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Native baseline recipient service changed')
    return { identity, authority: { subject: identity.subject, serviceBinding, deviceId: this.config.device.nodeId } }
  }
  private invoke(route: Route, command: Record<string, unknown>, call: CallClientPlugin) {
    return call(route.componentId, { command: { ...command, authority: route.authority, owner: route.opened.owner }, installation: route.installation })
  }
  private async release(handle: string, route: Route, call: CallClientPlugin) {
    const result = await this.invoke(route, { action: 'session.import.baseline.close', handle }, call) as { closed?: boolean }
    if (result?.closed !== true) throw new Error('Native baseline handle cleanup was not confirmed')
    if (this.routes.get(handle) === route) this.routes.delete(handle)
    this.confirmedClosed.set(handle, route.identity)
    if (this.confirmedClosed.size > limits.maxOpenHandles) this.confirmedClosed.delete(this.confirmedClosed.keys().next().value!)
    return { closed: true }
  }
  async close() {
    this.stopped = true
    this.routes.clear(); this.confirmedClosed.clear()
  }
  async call(businessComponentId: string, input: SessionImportBaselineCommand, instances: SessionInstance[], call: CallClientPlugin): Promise<unknown> {
    if (businessComponentId !== 'session-management') throw new Error('Native baseline requires the declared session-management peer')
    const command = checkedSessionImportBaselineCommand(input)
    if (this.stopped) throw new Error('Native baseline coordinator is stopping')
    if (command.action === 'session.import.baseline.close') {
      const route = this.routes.get(command.handle)
      if (!route) {
        const identity = this.confirmedClosed.get(command.handle)
        if (identity && importDigest(identity) === importDigest(command.expectedIdentity)) return { closed: true }
        throw new Error('Native baseline handle route is unavailable; provider release is governed by its lease')
      }
      if (importDigest(command.expectedIdentity) !== importDigest(route.identity)) throw new Error('Native baseline cleanup belongs to another original recipient')
      return this.release(command.handle, route, call)
    }
    const current = await this.authority(call)
    if (importDigest(command.expectedIdentity) !== importDigest(current.identity)) throw new Error('Native baseline expected recipient changed')
    if (command.action === 'session.import.baseline.read') {
      const route = this.routes.get(command.handle)
      if (!route || route.expires < Date.now() || importDigest(route.authority) !== importDigest(current.authority)) throw new Error('Native baseline handle is unavailable for this recipient')
      const raw = await this.invoke(route, { action: command.action, handle: command.handle, offset: command.offset }, call)
      const currentRoute = () => { if (this.stopped || this.routes.get(command.handle) !== route || route.expires < Date.now()) throw new Error('Native baseline route was revoked during reading') }
      currentRoute()
      if (importDigest((await this.authority(call)).authority) !== importDigest(route.authority)) throw new Error('Native baseline recipient changed during reading')
      currentRoute()
      const page = raw as SessionExportPage, allowed = ['offset', 'nextOffset', 'data', 'done', ...(page?.done ? ['metadata'] : [])]
      if (!page || Object.keys(page).sort().join(',') !== allowed.sort().join(',') || page.offset !== command.offset || typeof page.data !== 'string' || page.data.length > Math.ceil(route.opened.maxChunkBytes / 3) * 4 || typeof page.done !== 'boolean') throw new Error('Invalid native baseline page')
      const bytes = Buffer.from(page.data, 'base64')
      if (bytes.toString('base64') !== page.data || bytes.length > route.opened.maxChunkBytes || page.nextOffset !== page.offset + bytes.length || page.nextOffset > route.opened.expected.bytes || page.done !== (page.nextOffset === route.opened.expected.bytes)) throw new Error('Native baseline page differs from its fixed snapshot')
      if (page.done) {
        const metadata = page.metadata
        const expectedFormat = route.opened.owner.adapterId === 'codex' ? 'codex-rollout-jsonl' : 'icode-session-json'
        const expectedCheckpoint = route.opened.owner.adapterId === 'codex' ? route.opened.expected.sha256.slice(0, 32) : route.opened.nativeSessionId
        if (!metadata || Object.keys(metadata).sort().join(',') !== 'bytes,checkpoint,completeness,format,history,schemaVersion,sessionId,sha256,turnCounter' || metadata.format !== expectedFormat || metadata.schemaVersion !== 1 || metadata.sessionId !== route.opened.nativeSessionId || metadata.checkpoint !== expectedCheckpoint || metadata.sha256 !== route.opened.expected.sha256 || metadata.bytes !== route.opened.expected.bytes || metadata.turnCounter !== route.opened.provenance.inherited.turnCounter || metadata.completeness !== 'saved-native-state' || metadata.history !== 'current-saved-branch') throw new Error('Native baseline EOF differs from its fixed import provenance')
      }
      route.expires = Date.now() + limits.handleLifetimeMs
      return page
    }
    for (const [handle, route] of this.routes) if (route.expires < Date.now()) await this.release(handle, route, call)
    if (this.routes.size + this.opening >= limits.maxOpenHandles) throw new Error('Native baseline handle capacity exceeded')
    this.opening++
    let cleanup: (() => Promise<unknown>) | undefined
    try {
      const instance = instances.find(item => importDigest(item.owner) === importDigest(command.owner))
      if (!instance || !instance.selected || instance.disabledReason) throw new Error('The exact selected baseline iCode installation is unavailable')
      const adapter = await this.registry.resolve(call, command.owner.adapterId)
      if (this.stopped) throw new Error('Native baseline coordinator stopped before opening')
      const raw = await call(adapter.uiBundleId, { command: { action: command.action, nativeSessionId: command.nativeSessionId, owner: command.owner, authority: current.authority }, installation: instance.installation })
      const handle = (raw as { handle?: unknown })?.handle
      if (typeof handle === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(handle)) cleanup = async () => {
        const result = await call(adapter.uiBundleId, { command: { action: 'session.import.baseline.close', handle, authority: current.authority, owner: command.owner }, installation: instance.installation }) as { closed?: boolean }
        if (result?.closed !== true) throw new Error('Rejected native baseline cleanup was not confirmed')
      }
      if (this.stopped) throw new Error('Native baseline coordinator stopped during opening')
      const opened = checkedSessionImportBaselineOpenResult(raw, command, current.authority.deviceId)
      const route: Route = { opened, authority: current.authority, identity: current.identity, componentId: adapter.uiBundleId, installation: structuredClone(instance.installation), expires: Date.now() + limits.handleLifetimeMs }
      if (importDigest(opened.provenance) !== opened.provenanceSha256 || importDigest((await this.authority(call)).authority) !== importDigest(current.authority)) throw new Error('Native baseline recipient or provenance changed during opening')
      if (this.stopped || this.routes.has(opened.handle)) throw new Error('Native baseline handle admission changed')
      this.routes.set(opened.handle, route)
      return opened
    } catch (error) {
      if (cleanup) {
        try { await cleanup() }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Native baseline opening and cleanup failed') }
      }
      throw error
    } finally { this.opening-- }
  }
}
