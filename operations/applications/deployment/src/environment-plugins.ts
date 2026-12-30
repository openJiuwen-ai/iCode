// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { EnvironmentPlugins } from '../contracts/environment-plugins.js'
import { checkedRuntimeConfig } from '../../src/config-desired.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { latestComponentReleases, releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { checkedPluginRetirements, declaredPluginRetirements } from '../../../../engineering/release/src/plugin-retirement.js'
import { bootstrapComponentIds } from '../contracts/server-bootstrap.js'
import type { FrozenDeploymentPlan } from '../contracts/deployment-plan.js'
import { checkedCatalogDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'

export interface DynamicPluginEntry {
  id: string
  client?: string
  service?: string
  dependencies?: readonly string[]
  requiredStoragePermissions?: readonly string[]
  requiredStorageCapabilities?: readonly string[]
}

const pluginId = /^[a-z][a-z0-9-]{0,127}$/
const secretKeyPattern = /^[A-Za-z][A-Za-z0-9_.-]*$/
const forbidden = new Set(['__proto__', 'constructor', 'prototype'])

function record(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => forbidden.has(key))) throw new Error(`invalid ${context}`)
  return value as Record<string, unknown>
}

function ids(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 256 || value.some(id => typeof id !== 'string' || !pluginId.test(id))
    || new Set(value).size !== value.length) throw new Error(`plugins.${field} requires unique plugin IDs`)
  return [...value] as string[]
}

function configuration(value: unknown): EnvironmentPlugins['config'][string] {
  const flattened: Record<string, unknown> = {}
  const visit = (raw: unknown, prefix = '') => {
    for (const [key, child] of Object.entries(record(raw, 'plugin configuration'))) {
      if (!secretKeyPattern.test(key)) throw new Error('invalid plugin configuration key')
      const path = prefix ? `${prefix}.${key}` : key
      if (path.length > 128) throw new Error('plugin configuration key is too long')
      if (child && typeof child === 'object' && !Array.isArray(child)) visit(child, path)
      else {
        if (Object.hasOwn(flattened, path)) throw new Error(`duplicate plugin configuration field: ${path}`)
        flattened[path] = child
      }
    }
  }
  visit(value)
  return checkedRuntimeConfig(flattened)
}

function checkedPluginSecrets(value: unknown, disabled: readonly string[]): Record<string, Record<string, string>> {
  const input = record(value, 'plugins.secrets')
  const result: Record<string, Record<string, string>> = {}
  for (const [id, raw] of Object.entries(input)) {
    if (!pluginId.test(id)) throw new Error(`invalid plugin secrets ID: ${id}`)
    if (disabled.includes(id)) throw new Error(`disabled plugin cannot declare active secrets: ${id}`)
    const entries = record(raw, `plugins.secrets.${id}`)
    const normalized: Record<string, string> = {}
    for (const [key, secretValue] of Object.entries(entries)) {
      if (!secretKeyPattern.test(key) || key.length > 128) throw new Error(`invalid plugin secret key: ${id}.${key}`)
      if (typeof secretValue !== 'string' || !secretValue || /[\r\n\0]/.test(secretValue)) {
        throw new Error(`invalid plugin secret value: ${id}.${key}`)
      }
      normalized[key] = secretValue
    }
    result[id] = normalized
  }
  return result
}

export function checkedEnvironmentPlugins(value: unknown): EnvironmentPlugins {
  if (value === undefined) throw new Error('explicit plugins configuration is required; convert legacy domains before deploying')
  const input = record(value, 'plugins configuration')
  const keys = Object.keys(input)
  const requiredKeys = ['defaults', 'disabled', 'config']
  const allowedKeys = new Set(['defaults', 'disabled', 'config', 'secrets'])
  if (requiredKeys.some(key => !Object.hasOwn(input, key)) || keys.some(key => !allowedKeys.has(key))) {
    throw new Error('plugins requires exactly defaults, disabled and config (with optional secrets)')
  }
  const defaults = ids(input.defaults, 'defaults'), disabled = ids(input.disabled, 'disabled')
  const conflict = defaults.find(id => disabled.includes(id))
  if (conflict) throw new Error(`plugin cannot be both default and disabled: ${conflict}`)
  const config = Object.fromEntries(Object.entries(record(input.config, 'plugins.config')).map(([id, raw]) => {
    if (!pluginId.test(id)) throw new Error(`invalid plugin configuration ID: ${id}`)
    if (disabled.includes(id)) throw new Error(`disabled plugin cannot declare active configuration: ${id}`)
    return [id, configuration(raw)]
  }))
  const secrets = input.secrets === undefined ? undefined : checkedPluginSecrets(input.secrets, disabled)
  return { defaults, disabled, config, ...(secrets !== undefined ? { secrets } : {}) }
}

function isReleaseManifestList(catalog: readonly DynamicPluginEntry[] | readonly ReleaseManifest[]): catalog is readonly ReleaseManifest[] {
  return catalog.length > 0 && 'componentId' in catalog[0]! && 'hostApi' in catalog[0]!
}

export function dynamicPluginCatalogFromReleases(releases: readonly ReleaseManifest[]): DynamicPluginEntry[] {
  const retired = new Set(declaredPluginRetirements().map(item => item.componentId))
  const latestFeatures = latestComponentReleases(
    releases.filter(release => release.type === 'feature' && !retired.has(release.componentId)),
    compareReleaseVersions,
  )
  const entries = new Map<string, { id: string; client?: string; service?: string; dependencies: Set<string>; scopedClient: boolean; scopedService: boolean }>()
  const componentToPlugin = new Map<string, string>()
  const clientServiceDeps = new Map<string, Set<string>>()
  for (const release of latestFeatures) {
    const side = release.businessScope?.role === 'server' || releaseHost(release.hostApi) === 'service' ? 'service' : 'client'
    const hasExplicitScope = Boolean(release.businessScope?.id)
    const id = release.businessScope?.id ?? (side === 'service' ? release.componentId.replace(/-server$/, '') : release.componentId)
    const entry = entries.get(id) ?? { id, dependencies: new Set<string>(), scopedClient: false, scopedService: false }
    entry[side] = release.componentId
    if (hasExplicitScope) {
      if (side === 'service') entry.scopedService = true
      else entry.scopedClient = true
    }
    entries.set(id, entry)
    componentToPlugin.set(release.componentId, id)
    if (side === 'client' && !hasExplicitScope) {
      const deps = clientServiceDeps.get(id) ?? new Set<string>()
      for (const dependency of release.dependencies ?? []) {
        if (!dependency.optional && dependency.host === 'service') deps.add(dependency.componentId)
      }
      clientServiceDeps.set(id, deps)
    }
  }
  const orphanServiceOwner = new Map<string, string>()
  for (const entry of entries.values()) {
    if (!entry.client && entry.service && !entry.scopedService) orphanServiceOwner.set(entry.service, entry.id)
  }
  const claimantsByService = new Map<string, Set<string>>()
  const servicesByClient = new Map<string, Set<string>>()
  for (const entry of entries.values()) {
    if (!entry.client || entry.service || entry.scopedClient) continue
    for (const depService of clientServiceDeps.get(entry.id) ?? []) {
      if (!orphanServiceOwner.has(depService)) continue
      const clients = claimantsByService.get(depService) ?? new Set<string>()
      clients.add(entry.id)
      claimantsByService.set(depService, clients)
      const services = servicesByClient.get(entry.id) ?? new Set<string>()
      services.add(depService)
      servicesByClient.set(entry.id, services)
    }
  }
  for (const [serviceComponentId, clients] of claimantsByService) {
    if (clients.size !== 1) continue
    const clientEntryId = [...clients][0]!
    if ((servicesByClient.get(clientEntryId)?.size ?? 0) !== 1) continue
    const orphanEntryId = orphanServiceOwner.get(serviceComponentId)!
    const clientEntry = entries.get(clientEntryId)
    const orphanEntry = entries.get(orphanEntryId)
    if (!clientEntry || !orphanEntry || clientEntry.service) continue
    clientEntry.service = orphanEntry.service
    componentToPlugin.set(serviceComponentId, clientEntry.id)
    entries.delete(orphanEntryId)
  }
  for (const release of latestFeatures) {
    const ownerId = componentToPlugin.get(release.componentId)
    if (!ownerId) continue
    const entry = entries.get(ownerId)!
    for (const dependency of release.dependencies ?? []) {
      if (dependency.optional) continue
      const depId = componentToPlugin.get(dependency.componentId) ?? dependency.componentId.replace(/-server$/, '')
      if (depId !== ownerId && entries.has(depId)) entry.dependencies.add(depId)
    }
  }
  return [...entries.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(({ id, client, service, dependencies }) => ({
      id,
      ...(client ? { client } : {}),
      ...(service ? { service } : {}),
      ...(dependencies.size ? { dependencies: [...dependencies].sort() } : {}),
    }))
}

function normalizeCatalog(catalog: readonly DynamicPluginEntry[] | readonly ReleaseManifest[]): DynamicPluginEntry[] {
  return isReleaseManifestList(catalog) ? dynamicPluginCatalogFromReleases(catalog) : [...catalog]
}

export function expandRequiredCompanionPlugins(
  pluginIds: readonly string[],
  catalog?: readonly DynamicPluginEntry[] | readonly ReleaseManifest[],
): string[] {
  const expanded = new Set(pluginIds)
  if (!catalog) return [...expanded]
  const entries = normalizeCatalog(catalog)
  const byKey = new Map<string, DynamicPluginEntry>()
  for (const entry of entries) {
    byKey.set(entry.id, entry)
    if (entry.client) byKey.set(entry.client, entry)
    if (entry.service) byKey.set(entry.service, entry)
  }
  const queue = [...expanded]
  while (queue.length) {
    const current = queue.shift()!
    const entry = byKey.get(current)
    for (const companion of entry?.dependencies ?? []) {
      if (!expanded.has(companion)) {
        expanded.add(companion)
        queue.push(companion)
      }
    }
  }
  return [...expanded]
}

export function resolveEnvironmentPlugins(
  value: unknown,
  catalog?: readonly DynamicPluginEntry[] | readonly ReleaseManifest[],
) {
  const policy = checkedEnvironmentPlugins(value)
  const retired = new Set(declaredPluginRetirements().map(item => item.componentId))
  const declaredIds = [...policy.defaults, ...policy.disabled, ...Object.keys(policy.config), ...Object.keys(policy.secrets ?? {})]
  for (const id of declaredIds) {
    if (retired.has(id) || retired.has(`${id}-server`)) throw new Error(`unknown environment plugin: ${id}`)
  }
  if (catalog !== undefined) {
    const entries = normalizeCatalog(catalog)
    for (const id of [...policy.defaults, ...Object.keys(policy.config)]) {
      if (!entries.some(plugin => plugin.id === id)) throw new Error(`unknown environment plugin: ${id}`)
    }
    for (const id of Object.keys(policy.secrets ?? {})) {
      const matched = entries.find(plugin => plugin.id === id || plugin.service === id)
      if (!matched) throw new Error(`unknown environment plugin: ${id}`)
      if (policy.disabled.includes(matched.id) || (matched.service !== undefined && policy.disabled.includes(matched.service))) {
        throw new Error(`disabled plugin cannot declare active secrets: ${id}`)
      }
    }
    const effectiveDefaults = expandRequiredCompanionPlugins(policy.defaults, entries)
    const companionConflict = effectiveDefaults.find(id => {
      const entry = entries.find(plugin => plugin.id === id)
      return policy.disabled.includes(id) || Boolean(entry?.service && policy.disabled.includes(entry.service))
    })
    if (companionConflict) throw new Error(`plugin cannot be disabled while required by a default plugin (disabled by environment plugin policy): ${companionConflict}`)
    const components = (list: string[]) => entries.filter(plugin => list.includes(plugin.id))
      .flatMap(plugin => [plugin.client, plugin.service].filter((id): id is string => id !== undefined))
    const disabledComponents = [...new Set(policy.disabled.flatMap(id => {
      const entry = entries.find(plugin => plugin.id === id || plugin.service === id)
      if (entry) return [entry.client, entry.service].filter((componentId): componentId is string => componentId !== undefined)
      return id.endsWith('-server') ? [id] : [id, `${id}-server`]
    }))]
    checkedPluginRetirements(policy.disabled.flatMap(id => {
      const entry = entries.find(plugin => plugin.id === id || plugin.service === id)
      if (entry) {
        return [
          ...(entry.client ? [{ componentId: entry.client, host: 'core', action: 'disable', reason: 'environment plugin disabled' }] : []),
          ...(entry.service ? [{ componentId: entry.service, host: 'service', action: 'disable', reason: 'environment plugin disabled' }] : []),
        ]
      }
      return id.endsWith('-server')
        ? [{ componentId: id, host: 'service', action: 'disable', reason: 'environment plugin disabled' }]
        : [
          { componentId: id, host: 'core', action: 'disable', reason: 'environment plugin disabled' },
          { componentId: `${id}-server`, host: 'service', action: 'disable', reason: 'environment plugin disabled' },
        ]
    }), new Set())
    const required = disabledComponents.find(id => (bootstrapComponentIds as readonly string[]).includes(id))
    if (required) throw new Error(`required server foundation cannot be disabled: ${required}`)
    return {
      policy,
      defaultComponents: components(effectiveDefaults),
      defaultClientComponents: entries.filter(plugin => effectiveDefaults.includes(plugin.id) && plugin.client).map(plugin => plugin.client!),
      defaultServiceComponents: entries.filter(plugin => effectiveDefaults.includes(plugin.id) && plugin.service).map(plugin => plugin.service!),
      disabledComponents,
    }
  }
  const disabledComponents = [...new Set(policy.disabled.flatMap(id => id.endsWith('-server') ? [id] : [id, `${id}-server`]))]
  checkedPluginRetirements(policy.disabled.flatMap(id => id.endsWith('-server')
    ? [{ componentId: id, host: 'service', action: 'disable', reason: 'environment plugin disabled' }]
    : [
      { componentId: id, host: 'core', action: 'disable', reason: 'environment plugin disabled' },
      { componentId: `${id}-server`, host: 'service', action: 'disable', reason: 'environment plugin disabled' },
    ]), new Set())
  const required = disabledComponents.find(id => (bootstrapComponentIds as readonly string[]).includes(id))
  if (required) throw new Error(`required server foundation cannot be disabled: ${required}`)
  const defaultClientComponents = policy.defaults.filter(id => !id.endsWith('-server'))
  const defaultServiceComponents = policy.defaults.filter(id => id.endsWith('-server'))
  return {
    policy,
    defaultComponents: [...new Set([...defaultClientComponents, ...defaultServiceComponents])],
    defaultClientComponents,
    defaultServiceComponents,
    disabledComponents,
  }
}

export function resolveRuntimeEnvironmentPlugins(
  value: unknown,
  catalog?: readonly DynamicPluginEntry[] | readonly ReleaseManifest[],
) {
  const declared = checkedEnvironmentPlugins(value)
  const retired = new Set(declaredPluginRetirements().map(item => item.componentId))
  const retiredPluginIds = [...new Set([...declared.defaults, ...declared.disabled, ...Object.keys(declared.config), ...Object.keys(declared.secrets ?? {})])]
    .filter(id => retired.has(id) || retired.has(`${id}-server`)).sort()
  const policy: EnvironmentPlugins = retiredPluginIds.length ? {
    defaults: declared.defaults.filter(id => !retired.has(id) && !retired.has(`${id}-server`)),
    disabled: declared.disabled.filter(id => !retired.has(id) && !retired.has(`${id}-server`)),
    config: Object.fromEntries(Object.entries(declared.config).filter(([id]) => !retired.has(id) && !retired.has(`${id}-server`))),
    ...(declared.secrets !== undefined ? { secrets: Object.fromEntries(Object.entries(declared.secrets).filter(([id]) => !retired.has(id) && !retired.has(`${id}-server`))) } : {}),
  } : declared
  return { ...resolveEnvironmentPlugins(policy, catalog), retiredPluginIds }
}

export function assertEnvironmentComponentsAllowed(
  componentIds: string[],
  value: unknown,
  catalog?: readonly DynamicPluginEntry[] | readonly ReleaseManifest[],
): void {
  const { disabledComponents } = resolveEnvironmentPlugins(value, catalog)
  const disabled = componentIds.find(id => disabledComponents.includes(id))
  if (disabled) throw new HttpError(409, `component is disabled by environment plugin policy: ${disabled}`)
}

export function assertEnvironmentDeploymentAllowed(plan: FrozenDeploymentPlan, value: unknown): void {
  const { policy } = resolveEnvironmentPlugins(value)
  const planCatalog = dynamicPluginCatalogFromReleases(plan.hosts.flatMap(host => host.components.map(item => item.release)))
  const ids = new Set<string>(), visited = new Set<string>()
  const pending = plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => ({ host, item })))
  while (pending.length) {
    const { host, item } = pending.pop()!
    ids.add(item.release.componentId)
    if (item.release.businessScope?.id && policy.disabled.includes(item.release.businessScope.id)) {
      throw new HttpError(409, `component is disabled by environment plugin policy: ${item.release.componentId}`)
    }
    const paired = planCatalog.find(entry => entry.client === item.release.componentId || entry.service === item.release.componentId)
    if (paired && (policy.disabled.includes(paired.id) || (paired.service !== undefined && policy.disabled.includes(paired.service)))) {
      throw new HttpError(409, `component is disabled by environment plugin policy: ${item.release.componentId}`)
    }
    const key = `${host.nodeId}/${item.release.componentId}`
    if (visited.has(key)) continue
    visited.add(key)
    if (!item.enabled) continue
    for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
      const providerHost = dependency.host === 'service' ? plan.hosts.find(host => host.role === 'server') : host
      const provider = providerHost?.components.find(item => item.release.componentId === dependency.componentId)
      if (!provider?.enabled && dependency.optional) continue
      ids.add(dependency.componentId)
      if (provider && providerHost) pending.push({ host: providerHost, item: provider })
    }
  }
  for (const componentId of ids) {
    const paired = planCatalog.find(entry => entry.client === componentId || entry.service === componentId)
    if (paired && (policy.disabled.includes(paired.id) || (paired.service !== undefined && policy.disabled.includes(paired.service)))) {
      throw new HttpError(409, `component is disabled by environment plugin policy: ${componentId}`)
    }
  }
  assertEnvironmentComponentsAllowed([...ids], value)
}
