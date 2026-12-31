// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ExtensionPointDeclaration {
  readonly point: string
  readonly version: number
}

export interface ExtensionImplementationDeclaration {
  readonly point: string
  readonly version: number
  readonly id?: string
  readonly capabilities?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface PluginExtensionsDeclaration {
  readonly defines?: readonly ExtensionPointDeclaration[]
  readonly consumes?: readonly ExtensionPointDeclaration[]
  readonly implements?: readonly ExtensionImplementationDeclaration[]
}

export interface ExtensionProviderEntry {
  readonly componentId: string
  readonly version: string
  readonly point: string
  readonly pointVersion: number
  readonly id?: string
  readonly capabilities?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly active: boolean
}

export interface ExtensionRegistrySnapshot {
  readonly contractVersion: 1
  readonly revision: number
  readonly entries: readonly ExtensionProviderEntry[]
}

export interface PluginExtensionRegistry {
  list(point: string, options?: { version?: number; includeInactive?: boolean }): readonly ExtensionProviderEntry[]
  subscribe(point: string, listener: () => void): () => void
  getSnapshot(): ExtensionRegistrySnapshot
}

const EXTENSION_POINT_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/
const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/
const COMPONENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/
const CAPABILITY_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/
const THIRD_PARTY_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,62}-$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PLATFORM_EXTENSION_NAMESPACES = new Set([
  'agent',
  'connection',
  'workspace',
  'platform',
  'foundation',
  'host',
  'account',
  'auth',
  'team',
  'project',
  'scm',
  'hook',
  'client',
  'server',
])
export const THIRD_PARTY_IMPLEMENTABLE_PLATFORM_POINTS: ReadonlySet<string> = new Set([
  'connection.connector',
  'agent.adapter',
  'agent.hook-writer',
])

export function isPlatformOrFoundationExtensionPoint(point: string): boolean {
  const dot = point.indexOf('.')
  if (dot <= 0) return false
  return PLATFORM_EXTENSION_NAMESPACES.has(point.slice(0, dot))
}

function inferredVendorPrefix(componentId?: string, scopeId?: string): string | undefined {
  const candidates = [scopeId, componentId].filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (!candidates.length) return undefined
  let resolved: string | undefined
  for (const candidate of candidates) {
    const dash = candidate.indexOf('-')
    if (dash <= 0) return undefined
    const prefix = candidate.slice(0, dash + 1)
    if (!THIRD_PARTY_PREFIX_PATTERN.test(prefix)) return undefined
    if (resolved !== undefined && resolved !== prefix) return undefined
    resolved = prefix
  }
  return resolved
}

function pointMatchesVendorPrefix(point: string, prefix: string): boolean {
  const prefixNamespace = `${prefix.slice(0, -1)}.`
  return point.startsWith(prefix) || point.startsWith(prefixNamespace)
}

export function checkThirdPartyExtensionsDeclaration(
  extensions: PluginExtensionsDeclaration | undefined,
  identity: { prefix?: string; componentId?: string; scopeId?: string },
): void {
  if (!extensions) return
  const vendorPrefix = identity.prefix !== undefined
    ? (THIRD_PARTY_PREFIX_PATTERN.test(identity.prefix) ? identity.prefix : undefined)
    : inferredVendorPrefix(identity.componentId, identity.scopeId)
  for (const entry of extensions.defines ?? []) {
    if (isPlatformOrFoundationExtensionPoint(entry.point)) {
      throw new Error(`third-party plugin must not define platform or foundation extension point: ${entry.point}`)
    }
    if (!vendorPrefix || !pointMatchesVendorPrefix(entry.point, vendorPrefix)) {
      throw new Error(`third-party plugin extensions.defines point '${entry.point}' must match its vendor prefix`)
    }
  }
  for (const entry of extensions.consumes ?? []) {
    if (isPlatformOrFoundationExtensionPoint(entry.point)) {
      throw new Error(`third-party plugin must not consume platform or foundation extension point: ${entry.point}`)
    }
    if (!vendorPrefix || !pointMatchesVendorPrefix(entry.point, vendorPrefix)) {
      throw new Error(`third-party plugin extensions.consumes point '${entry.point}' must match its vendor prefix`)
    }
  }
  for (const entry of extensions.implements ?? []) {
    const allowedPlatformPoint = THIRD_PARTY_IMPLEMENTABLE_PLATFORM_POINTS.has(entry.point)
    const allowedVendorPoint = !isPlatformOrFoundationExtensionPoint(entry.point)
      && vendorPrefix !== undefined
      && pointMatchesVendorPrefix(entry.point, vendorPrefix)
    if (!allowedPlatformPoint && !allowedVendorPoint) {
      throw new Error(`third-party plugin must not implement extension point: ${entry.point}`)
    }
    if (entry.id !== undefined) {
      if (!vendorPrefix || !entry.id.startsWith(vendorPrefix) || entry.id.length <= vendorPrefix.length) {
        throw new Error(`third-party plugin extensions.implements id '${entry.id}' must start with its vendor prefix`)
      }
    }
  }
}

export function assertUniqueExtensionImplementations(
  manifests: Iterable<{ componentId: string; extensions?: PluginExtensionsDeclaration }>,
): void {
  const owners = new Map<string, string>()
  for (const item of manifests) {
    for (const impl of item.extensions?.implements ?? []) {
      if (impl.id === undefined) continue
      const key = `${impl.point}@${impl.version}:${impl.id}`
      const existing = owners.get(key)
      if (existing !== undefined && existing !== item.componentId) {
        throw new Error(`duplicate extension implementation id '${impl.id}' for ${impl.point}@${impl.version}: ${existing} and ${item.componentId}`)
      }
      owners.set(key, item.componentId)
    }
  }
}

function checkedPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid ${label}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`forbidden ${label} field: ${key}`)
  }
  return record
}

export function checkedExtensionPointDeclaration(value: unknown, label = 'extension point'): ExtensionPointDeclaration {
  const raw = checkedPlainRecord(value, label)
  for (const key of Object.keys(raw)) {
    if (key !== 'point' && key !== 'version') throw new Error(`unknown ${label} field: ${key}`)
  }
  if (typeof raw.point !== 'string' || !EXTENSION_POINT_PATTERN.test(raw.point)) {
    throw new Error(`invalid ${label} name`)
  }
  if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1) {
    throw new Error(`invalid ${label} version`)
  }
  return { point: raw.point, version: raw.version }
}

export function checkedExtensionImplementationDeclaration(value: unknown): ExtensionImplementationDeclaration {
  const raw = checkedPlainRecord(value, 'extension implementation')
  for (const key of Object.keys(raw)) {
    if (!['point', 'version', 'id', 'capabilities', 'metadata'].includes(key)) {
      throw new Error(`unknown extension implementation field: ${key}`)
    }
  }
  const { point, version } = checkedExtensionPointDeclaration({ point: raw.point, version: raw.version }, 'extension implementation')
  let id: string | undefined
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !EXTENSION_ID_PATTERN.test(raw.id)) {
      throw new Error('invalid extension implementation id')
    }
    id = raw.id
  }
  let capabilities: string[] | undefined
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.length > 64 || raw.capabilities.some(item => typeof item !== 'string' || !CAPABILITY_PATTERN.test(item)) || new Set(raw.capabilities).size !== raw.capabilities.length) {
      throw new Error('invalid extension implementation capabilities')
    }
    capabilities = [...raw.capabilities]
  }
  let metadata: Record<string, unknown> | undefined
  if (raw.metadata !== undefined) {
    const meta = checkedPlainRecord(raw.metadata, 'extension implementation metadata')
    if (JSON.stringify(meta).length > 8_192) throw new Error('extension implementation metadata exceeds size limit')
    metadata = structuredClone(meta)
  }
  return {
    point,
    version,
    ...(id !== undefined ? { id } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

export function checkedPluginExtensionsDeclaration(value: unknown): PluginExtensionsDeclaration | undefined {
  if (value === undefined) return undefined
  const raw = checkedPlainRecord(value, 'extensions declaration')
  for (const key of Object.keys(raw)) {
    if (!['defines', 'consumes', 'implements'].includes(key)) {
      throw new Error(`unknown extensions declaration field: ${key}`)
    }
  }
  const checkPointList = (list: unknown, label: string): ExtensionPointDeclaration[] | undefined => {
    if (list === undefined) return undefined
    if (!Array.isArray(list) || list.length > 32) throw new Error(`invalid ${label} list`)
    const seen = new Set<string>()
    const result: ExtensionPointDeclaration[] = []
    for (const item of list) {
      const checked = checkedExtensionPointDeclaration(item, label)
      const key = `${checked.point}@${checked.version}`
      if (seen.has(key)) throw new Error(`duplicate ${label}: ${key}`)
      seen.add(key)
      result.push(checked)
    }
    return result
  }
  const defines = checkPointList(raw.defines, 'extensions.defines')
  const consumes = checkPointList(raw.consumes, 'extensions.consumes')
  let impls: ExtensionImplementationDeclaration[] | undefined
  if (raw.implements !== undefined) {
    if (!Array.isArray(raw.implements) || raw.implements.length > 32) throw new Error('invalid extensions.implements list')
    const seen = new Set<string>()
    impls = []
    for (const item of raw.implements) {
      const checked = checkedExtensionImplementationDeclaration(item)
      const key = `${checked.point}@${checked.version}:${checked.id ?? ''}`
      if (seen.has(key)) throw new Error(`duplicate extensions.implements: ${key}`)
      seen.add(key)
      impls.push(checked)
    }
  }
  return {
    ...(defines !== undefined ? { defines } : {}),
    ...(consumes !== undefined ? { consumes } : {}),
    ...(impls !== undefined ? { implements: impls } : {}),
  }
}

export function checkedExtensionRegistrySnapshot(value: unknown): ExtensionRegistrySnapshot {
  const raw = checkedPlainRecord(value, 'extension registry snapshot')
  if (raw.contractVersion !== 1 || typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0 || !Array.isArray(raw.entries) || raw.entries.length > 1024) {
    throw new Error('invalid extension registry snapshot')
  }
  const entries: ExtensionProviderEntry[] = []
  const seenIdentity = new Map<string, string>()
  const seenEntries = new Set<string>()
  for (const item of raw.entries) {
    const entry = checkedPlainRecord(item, 'extension provider entry')
    if (typeof entry.componentId !== 'string' || !COMPONENT_ID_PATTERN.test(entry.componentId)
      || typeof entry.version !== 'string' || !entry.version
      || typeof entry.point !== 'string' || !EXTENSION_POINT_PATTERN.test(entry.point)
      || typeof entry.pointVersion !== 'number' || !Number.isSafeInteger(entry.pointVersion) || entry.pointVersion < 1
      || typeof entry.active !== 'boolean') {
      throw new Error('invalid extension provider entry')
    }
    let id: string | undefined
    if (entry.id !== undefined) {
      if (typeof entry.id !== 'string' || !EXTENSION_ID_PATTERN.test(entry.id)) throw new Error('invalid extension provider id')
      id = entry.id
    }
    const entryKey = `${entry.componentId}:${entry.point}@${entry.pointVersion}:${id ?? ''}`
    if (seenEntries.has(entryKey)) {
      throw new Error(`duplicate extension provider entry: ${entryKey}`)
    }
    seenEntries.add(entryKey)
    if (id !== undefined) {
      const identityKey = `${entry.point}@${entry.pointVersion}:${id}`
      const owner = seenIdentity.get(identityKey)
      if (owner !== undefined) {
        throw new Error(`duplicate extension provider id '${id}' for ${entry.point}@${entry.pointVersion}: ${owner} and ${entry.componentId}`)
      }
      seenIdentity.set(identityKey, entry.componentId)
    }
    let capabilities: string[] | undefined
    if (entry.capabilities !== undefined) {
      if (!Array.isArray(entry.capabilities) || entry.capabilities.some(cap => typeof cap !== 'string' || !CAPABILITY_PATTERN.test(cap))) {
        throw new Error('invalid extension provider capabilities')
      }
      capabilities = [...entry.capabilities]
    }
    let metadata: Record<string, unknown> | undefined
    if (entry.metadata !== undefined) {
      metadata = structuredClone(checkedPlainRecord(entry.metadata, 'extension provider metadata'))
    }
    entries.push({
      componentId: entry.componentId,
      version: entry.version,
      point: entry.point,
      pointVersion: entry.pointVersion,
      ...(id !== undefined ? { id } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      active: entry.active,
    })
  }
  return { contractVersion: 1, revision: raw.revision, entries }
}

export function createExtensionRegistry(
  readSnapshot: () => ExtensionRegistrySnapshot,
  subscribeAll?: (listener: () => void) => () => void,
): PluginExtensionRegistry {
  const validatedSnapshot = () => checkedExtensionRegistrySnapshot(readSnapshot())
  return {
    getSnapshot: () => structuredClone(validatedSnapshot()),
    list(point, options) {
      if (typeof point !== 'string' || !EXTENSION_POINT_PATTERN.test(point)) {
        throw new Error(`invalid extension point: ${String(point)}`)
      }
      const includeInactive = options?.includeInactive === true
      const version = options?.version
      const order = (entry: ExtensionProviderEntry): number => {
        const raw = entry.metadata?.order
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.MAX_SAFE_INTEGER
      }
      return structuredClone(
        validatedSnapshot().entries
          .filter(
            entry =>
              entry.point === point
              && (includeInactive || entry.active)
              && (version === undefined || entry.pointVersion === version),
          )
          .sort((left, right) => {
            const diff = order(left) - order(right)
            if (diff !== 0) return diff
            return left.componentId.localeCompare(right.componentId) || (left.id ?? '').localeCompare(right.id ?? '')
          }),
      )
    },
    subscribe(point, listener) {
      if (typeof point !== 'string' || !EXTENSION_POINT_PATTERN.test(point)) {
        throw new Error(`invalid extension point: ${String(point)}`)
      }
      if (typeof listener !== 'function') throw new Error('extension listener must be a function')
      if (!subscribeAll) return () => {}
      let previous = JSON.stringify(this.list(point, { includeInactive: true }))
      return subscribeAll(() => {
        const next = JSON.stringify(this.list(point, { includeInactive: true }))
        if (next !== previous) {
          previous = next
          listener()
        }
      })
    },
  }
}

export function hasDefinedExtensionContract(
  caller: PluginExtensionsDeclaration | undefined,
  target: PluginExtensionsDeclaration | undefined,
): boolean {
  if (!caller?.defines?.length || !target?.implements?.length) return false
  return target.implements.some(impl =>
    caller.defines!.some(point => point.point === impl.point && point.version === impl.version),
  )
}

export function hasMatchingExtensionContract(
  caller: PluginExtensionsDeclaration | undefined,
  target: PluginExtensionsDeclaration | undefined,
): boolean {
  if (!caller || !target?.implements?.length) return false
  const allowedPoints = [...(caller.defines ?? []), ...(caller.consumes ?? [])]
  if (!allowedPoints.length) return false
  return target.implements.some(impl =>
    allowedPoints.some(point => point.point === impl.point && point.version === impl.version),
  )
}
