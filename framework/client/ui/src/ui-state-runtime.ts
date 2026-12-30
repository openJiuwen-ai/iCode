// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiApiVersion } from './contracts/ui.js'
import { validateUiExtensions, type UiContributionPoint, type UiContributionSnapshot, type UiExtensionsDeclaration, type UiNavigationLocation, type UiNavigationPlan, type UiNavigationProvider, type UiStateAccess, type UiStateOwner, type UiStateRef, type UiStateSnapshot } from './contracts/ui-state.js'

export class UiNavigationSuperseded extends DOMException { constructor() { super('UI navigation was superseded', 'AbortError') } }
type StateChange = { status: 'ready'; value: unknown } | { status: 'pending' | 'unavailable'; error?: string } | { status: 'failed'; error: string; errorCode?: string; errorStatus?: number }
type Entry = { ref: UiStateRef; lease: UiStateLease; snapshot: UiStateSnapshot<unknown>; basis?: ReadonlyArray<readonly [UiStateRef, number]>; operation?: AbortController; handle?: (action: unknown, signal: AbortSignal) => unknown }
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const failureMetadata = (cause: unknown): { errorCode?: string; errorStatus?: number } => {
  if (!cause || typeof cause !== 'object') return {}
  const record = cause as { code?: unknown; errorCode?: unknown; status?: unknown; errorStatus?: unknown }
  const rawCode = typeof record.errorCode === 'string' && record.errorCode ? record.errorCode : record.code
  const errorCode = typeof rawCode === 'string' && rawCode ? rawCode : undefined
  const rawStatus = typeof record.errorStatus === 'number' ? record.errorStatus : record.status
  const errorStatus = typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined
  return { ...(errorCode ? { errorCode } : {}), ...(errorStatus !== undefined ? { errorStatus } : {}) }
}
const clone = <T>(value: T): T => {
  const copy = structuredClone(value), ancestors = new Set<object>()
  const freeze = (item: unknown): void => {
    if (typeof item === 'number' && !Number.isFinite(item) || typeof item === 'bigint') throw new Error('UI state requires finite plain data')
    if (!item || typeof item !== 'object') return
    if (ancestors.has(item) || !Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new Error('UI state requires acyclic plain data')
    ancestors.add(item)
    for (const child of Object.values(item)) freeze(child)
    ancestors.delete(item); Object.freeze(item)
  }
  freeze(copy); return copy
}

export class UiStateRuntime {
  private unavailable = new Map<string, UiStateSnapshot<unknown>>()
  private entries = new Map<string, Entry>()
  private leases = new Map<string, UiStateLease>()
  private listeners = new Set<() => void>()
  private revision = 0
  private batching = 0
  private changed = false
  private sequence = 0
  private leaseSequence = 0
  dependencies(lease: UiStateLease): UiStateRef[] {
    return [...lease.declaration.consumes, ...(lease.declaration.discovers ?? []).flatMap(point => this.discover(point).entries.filter(entry => entry.status === 'ready').map(entry => entry.state))]
  }
  requestBasis(caller: UiStateLease, target: Entry) {
    const derivedFromTarget = (ref: UiStateRef, visited = new Set<string>()): boolean => {
      if (ref.id === target.ref.id && ref.version === target.ref.version) return true
      const entry = this.entries.get(ref.id)
      if (!entry || entry.ref.version !== ref.version || visited.has(ref.id)) return false
      visited.add(ref.id)
      return this.dependencies(entry.lease).some(dependency => derivedFromTarget(dependency, visited))
    }
    const dependencies = new Map<string, { ref: UiStateRef; watchValue: boolean }>()
    const include = (ref: UiStateRef) => {
      if (ref.id === target.ref.id || dependencies.has(ref.id)) return
      const watchValue = !derivedFromTarget(ref)
      dependencies.set(ref.id, { ref, watchValue })
      if (!watchValue) for (const parent of this.dependencies(this.entry(ref).lease)) include(parent)
    }
    for (const ref of caller.declaration.consumes) include(ref)
    for (const ref of this.dependencies(target.lease)) if (ref.id !== target.ref.id) dependencies.set(ref.id, { ref, watchValue: true })
    return new Map([...dependencies.values()].map(({ ref, watchValue }) => [ref.id, {
      ref, owner: this.entries.get(ref.id), snapshot: watchValue ? this.read(ref) : undefined,
    }]))
  }
  version = () => this.revision
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  prepare(bundleId: string, uiApiOrDeclaration: UiApiVersion | UiExtensionsDeclaration, declaration?: UiExtensionsDeclaration) {
    const uiApi = declaration === undefined ? '9' as const : uiApiOrDeclaration as UiApiVersion
    const value = declaration ?? uiApiOrDeclaration as UiExtensionsDeclaration
    validateUiExtensions(bundleId, uiApi, value)
    return new UiStateLease(this, bundleId, clone(value), ++this.leaseSequence)
  }
  discover<Data>(point: UiContributionPoint<Data>): UiContributionSnapshot<Data> {
    return Object.freeze({ revision: this.revision, entries: Object.freeze([...this.leases.values()].flatMap(lease => (lease.declaration.contributes ?? [])
      .filter(entry => entry.point.id === point.id)
      .map(entry => Object.freeze({ ...entry, providerId: lease.bundleId, leaseId: lease.id, status: entry.point.version === point.version ? 'ready' as const : 'incompatible' as const })))) }) as UiContributionSnapshot<Data>
  }
  read<Value>(ref: UiStateRef<Value, any>): UiStateSnapshot<Value> {
    const entry = this.entries.get(ref.id)
    if (!entry || entry.ref.version !== ref.version) {
      const key = `${ref.id}@${ref.version}`, revision = entry?.snapshot.revision ?? 0
      if (this.unavailable.get(key)?.revision !== revision) this.unavailable.set(key, Object.freeze({ status: 'unavailable', revision, error: !entry ? `Missing UI state provider: ${ref.id}` : `UI state version mismatch: ${ref.id}@${ref.version}` }))
      return this.unavailable.get(key)! as UiStateSnapshot<Value>
    }
    return entry.snapshot as UiStateSnapshot<Value>
  }
  entry(ref: UiStateRef) {
    const entry = this.entries.get(ref.id)
    if (!entry || entry.ref.version !== ref.version) throw new Error(`Missing or incompatible UI state provider: ${ref.id}@${ref.version}`)
    return entry
  }
  private notify() {
    this.changed = true
    if (this.batching) return
    this.changed = false; this.revision++
    for (const listener of [...this.listeners]) listener()
  }
  transaction<T>(run: () => T): T {
    this.batching++
    try { return run() }
    finally { if (--this.batching === 0 && this.changed) this.notify() }
  }
  private invalidate(id: string, visited = new Set<string>()) {
    if (visited.has(id)) return
    visited.add(id)
    for (const entry of this.entries.values()) {
      if (!this.dependencies(entry.lease).some(ref => ref.id === id) && !entry.basis?.some(([ref]) => ref.id === id)) continue
      entry.operation?.abort(new UiNavigationSuperseded())
      entry.snapshot = Object.freeze({ status: 'pending', revision: ++this.sequence, error: `UI state dependency changed: ${id}` })
      this.invalidate(entry.ref.id, visited)
    }
  }
  publish(entry: Entry, snapshot: StateChange) {
    if (entry.lease.disposed) throw new Error(`UI state owner is no longer active: ${entry.ref.id}`)
    if (entry.lease.active && this.entries.get(entry.ref.id) !== entry) throw new Error(`UI state publishing lease was replaced: ${entry.ref.id}`)
    if (snapshot.status === 'ready' && entry.lease.active) for (const ref of entry.lease.declaration.consumes) { if (!ref.optional && this.read(ref).status !== 'ready') throw new Error(`UI state dependency is not ready: ${ref.id}`) }
    if (snapshot.status !== 'ready' && entry.snapshot.status === snapshot.status && entry.snapshot.error === snapshot.error
      && (snapshot.status !== 'failed' || entry.snapshot.status === 'failed' && entry.snapshot.errorCode === snapshot.errorCode && entry.snapshot.errorStatus === snapshot.errorStatus)) return
    entry.basis = this.dependencies(entry.lease).map(ref => [ref, this.read(ref).revision] as const)
    entry.snapshot = Object.freeze({ ...snapshot, revision: ++this.sequence }) as UiStateSnapshot<unknown>
    if (!entry.lease.active) return
    this.invalidate(entry.ref.id)
    this.notify()
  }
  activate(lease: UiStateLease) {
    if (lease.disposed) throw new Error('UI state lease was disposed')
    if (lease.owned.size !== lease.declaration.provides.length) throw new Error(`${lease.bundleId} did not register every UI state provider`)
    if (!!lease.navigator !== !!lease.declaration.navigation) throw new Error(`${lease.bundleId} UI navigation registration differs from manifest`)
    for (const ref of lease.declaration.consumes) if (!ref.optional) this.entry(ref)
    const declarations = [...this.leases.values()].filter(item => item.bundleId !== lease.bundleId).map(item => ({ id: item.bundleId, uiExtensions: item.declaration }))
    orderUiStateBundles([...declarations, { id: lease.bundleId, uiExtensions: lease.declaration }])
    const keys = new Set<string>()
    for (const item of [...this.leases.values()].filter(item => item.bundleId !== lease.bundleId).concat(lease)) for (const key of item.declaration.navigation?.contextKeys ?? []) { if (keys.has(key)) throw new Error(`Conflicting UI context input: ${key}`); keys.add(key) }
    this.transaction(() => {
      this.leases.get(lease.bundleId)?.dispose()
      this.leases.set(lease.bundleId, lease)
      lease.active = true
      for (const entry of lease.owned.values()) {
        const dependencies = this.dependencies(lease)
        if (lease.declaration.consumes.some(ref => !ref.optional && this.read(ref).status !== 'ready') || entry.basis && (entry.basis.length !== dependencies.length || entry.basis.some(([ref, revision]) => !dependencies.some(item => item.id === ref.id && item.version === ref.version) || this.read(ref).revision !== revision))) {
          entry.operation?.abort(new UiNavigationSuperseded())
          entry.snapshot = Object.freeze({ status: 'pending', revision: ++this.sequence, error: 'UI state initialization dependencies changed' })
        }
        this.entries.set(entry.ref.id, entry); this.invalidate(entry.ref.id)
      }
      this.notify()
    })
  }
  withdraw(lease: UiStateLease) {
    if (this.leases.get(lease.bundleId) !== lease) return
    this.transaction(() => {
      this.leases.delete(lease.bundleId)
      for (const entry of lease.owned.values()) if (this.entries.get(entry.ref.id) === entry) { this.entries.delete(entry.ref.id); this.invalidate(entry.ref.id) }
      this.notify()
    })
  }
  context(): Readonly<Record<string, unknown>> {
    const context: Record<string, unknown> = {}
    for (const lease of this.leases.values()) {
      const nav = lease.navigator, declaration = lease.declaration.navigation
      if (!nav || !declaration) continue
      const snapshot = this.read(nav.ref)
      if (snapshot.status !== 'ready') continue
      const projected = nav.provider.context(snapshot.value)
      for (const [key, value] of Object.entries(projected)) {
        if (!declaration.contextKeys.includes(key)) throw new Error(`Undeclared UI context input: ${key}`)
        if (Object.hasOwn(context, key)) throw new Error(`Conflicting UI context input: ${key}`)
        context[key] = value
      }
    }
    return Object.freeze(context)
  }
  async prepareNavigation(location: UiNavigationLocation, signal: AbortSignal): Promise<() => void> {
    const leases = orderUiStateBundles([...this.leases.values()].map(lease => ({ id: lease.bundleId, uiExtensions: lease.declaration, lease }))).map(item => item.lease)
    const inputs = new Map<string, unknown[]>()
    for (const lease of leases) {
      const resolved = await lease.navigator?.provider.resolveInputs?.(location, signal) ?? []
      signal.throwIfAborted()
      for (const item of resolved) {
        if (!lease.declaration.consumes.some(ref => ref.id === item.state.id && ref.version === item.state.version)) throw new Error(`Undeclared UI navigation input target: ${item.state.id}`)
        const values = inputs.get(item.state.id) ?? []; values.push(clone(item.input)); inputs.set(item.state.id, values)
      }
    }
    const prepared = new Map<string, unknown>(), plans: UiNavigationPlan<unknown>[] = []
    const guards = new Map<string, { ref: UiStateRef; snapshot: UiStateSnapshot<unknown> }>()
    const guard = (ref: UiStateRef, optional = false) => {
      if (!optional) this.entry(ref)
      const snapshot = this.read(ref), previous = guards.get(ref.id)
      if (previous && (previous.snapshot.revision !== snapshot.revision || previous.snapshot.status !== snapshot.status)) throw new UiNavigationSuperseded()
      guards.set(ref.id, { ref, snapshot })
    }
    for (const lease of leases) {
      const nav = lease.navigator
      if (!nav) continue
      signal.throwIfAborted()
      const plan = await nav.provider.prepare(location, { signal, inputs: inputs.get(nav.ref.id) ?? [], prepared: <Value>(ref: UiStateRef<Value, any>): Readonly<Value> => {
        lease.assertReadable(ref)
        if (prepared.has(ref.id) && prepared.get(ref.id) !== undefined) return prepared.get(ref.id) as Readonly<Value>
        const snapshot = this.read(ref)
        if (snapshot.status !== 'ready') throw new Error(`${ref.id}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`)
        return snapshot.value
      }, snapshot: <Value>(ref: UiStateRef<Value, any>): UiStateSnapshot<Value> => {
        lease.assertReadable(ref)
        const value = prepared.get(ref.id)
        return value !== undefined ? Object.freeze({ status: 'ready', revision: this.read(ref).revision, value: value as Readonly<Value> }) : this.read(ref)
      } })
      signal.throwIfAborted()
      if (lease.disposed || this.leases.get(lease.bundleId) !== lease) throw new UiNavigationSuperseded()
      prepared.set(nav.ref.id, clone(plan.value)); plans.push(plan)
      for (const ref of this.dependencies(lease)) guard(ref, lease.declaration.consumes.find(item => item.id === ref.id)?.optional)
      for (const ref of lease.declaration.provides) guard(ref)
    }
    return () => {
      signal.throwIfAborted()
      for (const { ref, snapshot } of guards.values()) { const current = this.read(ref); if (current.revision !== snapshot.revision || current.status !== snapshot.status) throw new UiNavigationSuperseded() }
      const previous = new Map([...this.entries.values()].map(entry => [entry, entry.snapshot]))
      this.transaction(() => {
        try { for (const plan of plans) plan.commit() }
        catch (cause) { for (const [entry, snapshot] of previous) entry.snapshot = snapshot; throw cause }
      })
    }
  }
}

export class UiStateLease {
  active = false
  disposed = false
  readonly controller = new AbortController()
  readonly owned = new Map<string, Entry>()
  private refreshListeners = new Set<() => void>()
  onRefresh(listener: () => void) { this.refreshListeners.add(listener); return () => { this.refreshListeners.delete(listener) } }
  refresh() { if (!this.disposed) for (const listener of this.refreshListeners) listener() }
  navigator?: { ref: UiStateRef; provider: UiNavigationProvider<unknown> }
  constructor(readonly runtime: UiStateRuntime, readonly bundleId: string, readonly declaration: UiExtensionsDeclaration, readonly id: number) {}
  assertReadable(ref: UiStateRef) {
    const declared = [...this.declaration.provides, ...this.declaration.consumes].some(item => item.id === ref.id && item.version === ref.version)
    const discovered = (this.declaration.discovers ?? []).some(point => this.runtime.discover(point).entries.some(entry => entry.status === 'ready' && entry.state.id === ref.id && entry.state.version === ref.version))
    if (this.disposed || !declared && !discovered) throw new Error(`Undeclared or retired UI state access: ${this.bundleId}/${ref.id}@${ref.version}`)
  }
  private assertDiscovery(point: UiContributionPoint) {
    if (this.disposed || !this.declaration.discovers?.some(item => item.id === point.id && item.version === point.version)) throw new Error(`Undeclared or retired UI discovery: ${this.bundleId}/${point.id}@${point.version}`)
  }
  readonly access: UiStateAccess = {
    signal: this.controller.signal,
    discover: <Data>(point: UiContributionPoint<Data>) => { this.assertDiscovery(point); return this.runtime.discover(point) },
    subscribeContributions: (point, listener) => {
      this.assertDiscovery(point)
      const stop = this.runtime.subscribe(() => { if (!this.disposed) listener() })
      this.controller.signal.addEventListener('abort', stop, { once: true })
      return () => { this.controller.signal.removeEventListener('abort', stop); stop() }
    },
    read: <Value>(ref: UiStateRef<Value, any>) => { this.assertReadable(ref); return this.runtime.read(ref) },
    subscribe: (ref, listener) => {
      this.assertReadable(ref)
      let last = this.runtime.read(ref)
      const dispose = this.runtime.subscribe(() => { if (this.disposed) return; const next = this.runtime.read(ref); if (last.revision !== next.revision || last.status !== next.status) { last = next; listener() } })
      this.controller.signal.addEventListener('abort', dispose, { once: true })
      return () => { this.controller.signal.removeEventListener('abort', dispose); dispose() }
    },
    request: async <Value, Action, Result>(ref: UiStateRef<Value, Action>, action: Action, signal?: AbortSignal): Promise<Result> => {
      this.assertReadable(ref)
      const entry = this.runtime.entry(ref)
      if (!entry.handle) throw new Error(`UI state provider has no actions: ${ref.id}`)
      const dependencies = () => this.runtime.requestBasis(this, entry)
      const basis = dependencies()
      const current = () => {
        const next = dependencies()
        return next.size === basis.size && [...basis].every(([id, value]) => {
          const current = next.get(id)
          return current?.ref.version === value.ref.version && current.owner === value.owner && current.snapshot === value.snapshot
        })
      }
      const request = new AbortController()
      const stop = this.runtime.subscribe(() => { if (!current()) request.abort(new UiNavigationSuperseded()) })
      const combined = AbortSignal.any([this.controller.signal, entry.lease.controller.signal, request.signal, ...(signal ? [signal] : [])])
      try {
        combined.throwIfAborted()
        const result = await entry.handle(clone(action), combined)
        combined.throwIfAborted()
        if (this.runtime.entry(ref) !== entry || !current()) throw new UiNavigationSuperseded()
        return clone(result) as Result
      } finally { stop() }
    },
  }
  provide<Value, Action>(ref: UiStateRef<Value, Action>, handle?: (action: Action, signal: AbortSignal) => unknown): UiStateOwner<Value> {
    if (this.active || this.disposed || !this.declaration.provides.some(item => item.id === ref.id && item.version === ref.version) || this.owned.has(ref.id)) throw new Error(`Undeclared or duplicate UI state owner: ${this.bundleId}/${ref.id}`)
    const entry: Entry = { ref, lease: this, snapshot: Object.freeze({ status: 'pending', revision: 0 }), handle: handle as Entry['handle'] }
    this.owned.set(ref.id, entry)
    return {
      begin: () => {
        entry.operation?.abort(new UiNavigationSuperseded())
        const operation = new AbortController(); entry.operation = operation
        const signal = AbortSignal.any([operation.signal, this.controller.signal])
        const basis = this.runtime.dependencies(this).map(dependency => [dependency, this.runtime.read(dependency).revision] as const)
        return { signal, publish: value => {
          signal.throwIfAborted()
          if (entry.operation !== operation || basis.some(([dependency, revision]) => this.runtime.read(dependency).revision !== revision)) throw new UiNavigationSuperseded()
          this.runtime.publish(entry, { status: 'ready', value: clone(value) })
        } }
      },
      publish: value => this.runtime.publish(entry, { status: 'ready', value: clone(value) } as StateChange),
      pending: () => this.runtime.publish(entry, { status: 'pending' }),
      fail: cause => this.runtime.publish(entry, { status: 'failed', error: message(cause), ...failureMetadata(cause) }),
    }
  }
  navigation<Value>(ref: UiStateRef<Value, any>, provider: UiNavigationProvider<Value>) {
    if (this.active || this.disposed || this.navigator || this.declaration.navigation?.state !== ref.id || !this.owned.has(ref.id)) throw new Error(`Undeclared UI navigation owner: ${ref.id}`)
    this.navigator = { ref, provider: provider as UiNavigationProvider<unknown> }
  }
  dispose() {
    if (this.disposed) return
    this.refreshListeners.clear()
    this.disposed = true; this.active = false; this.controller.abort(new Error(`UI state owner retired: ${this.bundleId}`)); this.runtime.withdraw(this)
  }
}

export function orderUiStateBundles<T extends { id: string; uiExtensions?: UiExtensionsDeclaration }>(bundles: readonly T[], onInvalid?: (bundle: T, cause: unknown) => void): T[] {
  const providers = new Map<string, { bundle: T; ref: UiStateRef }>()
  for (const bundle of bundles) for (const ref of bundle.uiExtensions?.provides ?? []) {
    if (providers.has(ref.id)) throw new Error(`Duplicate UI state provider: ${ref.id}`)
    providers.set(ref.id, { bundle, ref })
  }
  const result: T[] = [], visiting = new Set<string>(), visited = new Set<string>()
  const visit = (bundle: T) => {
    if (visiting.has(bundle.id)) throw new Error(`Cyclic UI state dependency: ${bundle.id}`)
    if (visited.has(bundle.id)) return
    visiting.add(bundle.id)
    const discovered = (bundle.uiExtensions?.discovers ?? []).flatMap(point => bundles.flatMap(provider => (provider.uiExtensions?.contributes ?? []).filter(entry => entry.point.id === point.id && entry.point.version === point.version).map(entry => entry.state)))
    try { for (const ref of [...bundle.uiExtensions?.consumes ?? [], ...discovered]) {
      const provider = providers.get(ref.id)
      if (!provider || provider.ref.version !== ref.version) { if ('optional' in ref && ref.optional) continue; throw new Error(`Missing or incompatible UI state provider: ${ref.id}@${ref.version}`) }
      visit(provider.bundle)
    } } finally { visiting.delete(bundle.id) }
    visited.add(bundle.id); result.push(bundle)
  }
  for (const bundle of bundles) {
    try { visit(bundle) } catch (cause) { if (!onInvalid) throw cause; onInvalid(bundle, cause) }
  }
  return result
}

export const uiStateRuntime = new UiStateRuntime()
