// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '../../../../../framework/shared/plugin-contracts/calls.js'
import type { PluginExtensionRegistry } from '../../../../../framework/shared/plugin-contracts/extensions.js'
import { configurationCommand } from './configuration-contract.js'
import { checkedAdapterDescription, type AgentAdapterDescription } from './adapter.js'

const AGENT_ADAPTER_POINT = 'agent.adapter'
const AGENT_ADAPTER_VERSION = 1

export class UnsupportedAgentAdapterError extends Error {
  constructor(adapter: AgentAdapterDescription) {
    super(adapter.unsupportedReason ?? `Agent adapter "${adapter.id}" is no longer supported by Teams`)
    this.name = 'UnsupportedAgentAdapterError'
  }
}

function supported(adapter: AgentAdapterDescription): AgentAdapterDescription {
  if (adapter.supportStatus === 'unsupported') throw new UnsupportedAgentAdapterError(adapter)
  return adapter
}

export type AgentAdapterComponentsSource =
  | readonly string[]
  | (() => readonly string[])
  | PluginExtensionRegistry

export interface AgentAdapterRegistryOptions {
  getRevision?: () => number | undefined
  getStaticDescriptor?: (componentId: string) => AgentAdapterDescription | undefined
  componentIdForAdapter?: (adapterId: string) => string | undefined
}

function isExtensionRegistry(value: AgentAdapterComponentsSource): value is PluginExtensionRegistry {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as PluginExtensionRegistry).list === 'function'
    && typeof (value as PluginExtensionRegistry).getSnapshot === 'function'
}

export class AgentAdapterRegistry {
  private readonly componentsSource: AgentAdapterComponentsSource
  private readonly getRevision?: () => number | undefined
  private readonly getStaticDescriptor?: (componentId: string) => AgentAdapterDescription | undefined
  private readonly componentIdForAdapter?: (adapterId: string) => string | undefined
  private cached?: { key: string; descriptors: AgentAdapterDescription[] }
  private inflight?: { key: string; promise: Promise<AgentAdapterDescription[]> }
  private cachedSingle = new Map<string, { key: string; descriptor: AgentAdapterDescription }>()
  private inflightSingle = new Map<string, { key: string; promise: Promise<AgentAdapterDescription> }>()

  constructor(
    components: AgentAdapterComponentsSource,
    options?: AgentAdapterRegistryOptions | (() => number | undefined),
  ) {
    this.componentsSource = Array.isArray(components) ? [...components] : components
    if (typeof options === 'function') {
      this.getRevision = options
    } else {
      this.getRevision = options?.getRevision
      this.getStaticDescriptor = options?.getStaticDescriptor
      this.componentIdForAdapter = options?.componentIdForAdapter
    }
  }

  private extensionEntries() {
    if (!isExtensionRegistry(this.componentsSource)) return []
    const order = (entry: { metadata?: Readonly<Record<string, unknown>> }): number => {
      const raw = entry.metadata?.order
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.MAX_SAFE_INTEGER
    }
    const entries = [...this.componentsSource.list(AGENT_ADAPTER_POINT, { version: AGENT_ADAPTER_VERSION })].sort((left, right) => {
      const diff = order(left) - order(right)
      if (diff !== 0) return diff
      return left.componentId.localeCompare(right.componentId) || (left.id ?? '').localeCompare(right.id ?? '')
    })
    const seenIds = new Map<string, string>()
    for (const entry of entries) {
      if (entry.id === undefined) continue
      const existing = seenIds.get(entry.id)
      if (existing !== undefined && existing !== entry.componentId) {
        throw new Error(`Multiple active agent adapters claim extension id "${entry.id}": ${existing} and ${entry.componentId}`)
      }
      seenIds.set(entry.id, entry.componentId)
    }
    return entries
  }

  private currentComponents(): string[] {
    if (isExtensionRegistry(this.componentsSource)) {
      const seen = new Set<string>()
      const result: string[] = []
      for (const entry of this.extensionEntries()) {
        if (!seen.has(entry.componentId)) {
          seen.add(entry.componentId)
          result.push(entry.componentId)
        }
      }
      return result
    }
    if (typeof this.componentsSource === 'function') {
      return [...new Set(this.componentsSource())]
    }
    return [...this.componentsSource]
  }

  private currentCacheKey(components: readonly string[]): string | undefined {
    const extRev = isExtensionRegistry(this.componentsSource) ? this.componentsSource.getSnapshot().revision : undefined
    const rawRev = this.getRevision?.()
    const compRev = typeof rawRev === 'number' && Number.isFinite(rawRev) ? rawRev : undefined
    if (extRev === undefined && compRev === undefined) return undefined
    return `${extRev ?? '-'}:${compRev ?? '-'}:${components.join(',')}`
  }

  private hintedComponentId(adapterId: string): string | undefined {
    if (isExtensionRegistry(this.componentsSource)) {
      const matches = this.extensionEntries().filter(entry => entry.id === adapterId)
      if (matches.length > 1) {
        throw new Error(`Multiple active agent adapters claim extension id "${adapterId}": ${matches.map(entry => entry.componentId).join(', ')}`)
      }
      if (matches.length === 1) return matches[0]!.componentId
    }
    return this.componentIdForAdapter?.(adapterId)
  }

  private async fetchComponent(call: CallClientPlugin, component: string): Promise<AgentAdapterDescription> {
    const staticDescriptor = this.getStaticDescriptor?.(component)
    if (staticDescriptor !== undefined) {
      return checkedAdapterDescription(structuredClone(staticDescriptor), component)
    }
    return checkedAdapterDescription(await call(component, { action: 'adapter.describe' }), component)
  }

  private async fetchAll(call: CallClientPlugin, components: readonly string[]): Promise<AgentAdapterDescription[]> {
    const descriptors = await Promise.all(components.map(component => this.fetchComponent(call, component)))
    const seenIds = new Map<string, string>()
    for (const descriptor of descriptors) {
      const existing = seenIds.get(descriptor.id)
      if (existing !== undefined && existing !== descriptor.uiBundleId) {
        throw new Error(`Multiple active agent adapters claim id "${descriptor.id}": ${existing} and ${descriptor.uiBundleId}`)
      }
      seenIds.set(descriptor.id, descriptor.uiBundleId)
    }
    return descriptors
  }

  private async resolveComponent(call: CallClientPlugin, component: string, components: readonly string[]): Promise<AgentAdapterDescription> {
    const staticDescriptor = this.getStaticDescriptor?.(component)
    if (staticDescriptor !== undefined) {
      return checkedAdapterDescription(structuredClone(staticDescriptor), component)
    }
    const key = this.currentCacheKey(components)
    if (key === undefined) {
      this.cachedSingle.delete(component)
      this.inflightSingle.delete(component)
      return await this.fetchComponent(call, component)
    }
    const cached = this.cachedSingle.get(component)
    if (cached) {
      if (cached.key === key) return cached.descriptor
      this.cachedSingle.delete(component)
    }
    const inflight = this.inflightSingle.get(component)
    if (inflight && inflight.key === key) {
      return await inflight.promise
    }
    const promise = this.fetchComponent(call, component)
      .then(descriptor => {
        if (this.currentCacheKey(this.currentComponents()) === key) {
          this.cachedSingle.set(component, { key, descriptor })
        }
        return descriptor
      })
      .finally(() => {
        if (this.inflightSingle.get(component)?.promise === promise) {
          this.inflightSingle.delete(component)
        }
      })
    this.inflightSingle.set(component, { key, promise })
    return await promise
  }

  async listAll(call: CallClientPlugin): Promise<AgentAdapterDescription[]> {
    const components = this.currentComponents()
    if (components.length === 0) {
      this.cached = undefined
      this.inflight = undefined
      return []
    }
    const key = this.currentCacheKey(components)
    if (key === undefined) {
      this.cached = undefined
      this.inflight = undefined
      return await this.fetchAll(call, components)
    }
    if (this.cached) {
      if (this.cached.key === key) return [...this.cached.descriptors]
      this.cached = undefined
    }
    if (this.inflight && this.inflight.key === key) {
      return [...(await this.inflight.promise)]
    }
    const promise = this.fetchAll(call, components)
      .then(descriptors => {
        if (this.currentCacheKey(this.currentComponents()) === key) {
          this.cached = { key, descriptors }
          for (const descriptor of descriptors) {
            this.cachedSingle.set(descriptor.uiBundleId, { key, descriptor })
          }
        }
        return descriptors
      })
      .finally(() => {
        if (this.inflight?.promise === promise) this.inflight = undefined
      })
    this.inflight = { key, promise }
    return [...(await promise)]
  }

  async list(call: CallClientPlugin): Promise<AgentAdapterDescription[]> {
    return (await this.listAll(call)).filter(item => item.supportStatus !== 'unsupported')
  }

  async resolve(call: CallClientPlugin, id: string): Promise<AgentAdapterDescription> {
    const components = this.currentComponents()
    const key = this.currentCacheKey(components)
    if (key !== undefined && this.cached?.key === key) {
      const hits = this.cached.descriptors.filter(item => item.id === id)
      if (hits.length > 1) {
        throw new Error(`Multiple active agent adapters claim id "${id}": ${hits.map(item => item.uiBundleId).join(', ')}`)
      }
      if (hits.length === 1) return supported(hits[0]!)
    }
    const hintedComponent = this.hintedComponentId(id)
    if (hintedComponent && components.includes(hintedComponent)) {
      const candidate = await this.resolveComponent(call, hintedComponent, components)
      if (candidate.id === id) return supported(candidate)
    }
    const matches = (await this.listAll(call)).filter(item => item.id === id)
    if (matches.length > 1) {
      throw new Error(`Multiple active agent adapters claim id "${id}": ${matches.map(item => item.uiBundleId).join(', ')}`)
    }
    const adapter = matches[0]
    if (!adapter) throw new Error('Agent adapter is not registered in this installation')
    return supported(adapter)
  }

  async invoke(call: CallClientPlugin, id: string, command: Record<string, unknown>, installation?: unknown) {
    return configurationCommand(command, async delegating => {
      const adapter = await this.resolve(call, id)
      delegating()
      return await call(adapter.uiBundleId, { command, ...(installation ? { installation } : {}) })
    })
  }
}
