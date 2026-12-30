// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserObservation } from './browser-observation.js'
import type { SlotContribution } from './slot-contribution.js'

export interface UiStateRef<Value = unknown, Action = unknown> {
  readonly id: string
  readonly version: number
  readonly __value?: Value
  readonly __action?: Action
}
export interface UiContributionPoint<Data = unknown> {
  readonly id: string
  readonly version: number
  readonly __data?: Data
}
export interface UiDataContribution<Data = unknown> {
  readonly id: string
  readonly point: UiContributionPoint<Data>
  readonly state: UiStateRef
  readonly data: Data
}
export interface UiDiscoveredContribution<Data = unknown> extends UiDataContribution<Data> {
  readonly providerId: string
  readonly leaseId: number
  readonly status: 'ready' | 'incompatible'
}
export interface UiContributionSnapshot<Data = unknown> {
  readonly revision: number
  readonly entries: readonly UiDiscoveredContribution<Data>[]
}
export type UiStateSnapshot<Value> = Readonly<{ revision: number } & (
  | { status: 'ready'; value: Readonly<Value> }
  | { status: 'pending' | 'unavailable'; error?: string }
  | { status: 'failed'; error: string; errorCode?: string; errorStatus?: number }
)>
export interface UiStateAccess {
  readonly signal: AbortSignal
  read<Value>(ref: UiStateRef<Value, any>): UiStateSnapshot<Value>
  subscribe(ref: UiStateRef<any, any>, listener: () => void): () => void
  request<Value, Action, Result = unknown>(ref: UiStateRef<Value, Action>, action: Action, signal?: AbortSignal): Promise<Result>
  discover<Data>(point: UiContributionPoint<Data>): UiContributionSnapshot<Data>
  subscribeContributions(point: UiContributionPoint, listener: () => void): () => void
}
export interface UiStatePublication<Value> {
  readonly signal: AbortSignal
  publish(value: Value): void
}
export interface UiStateOwner<Value> {
  begin(): UiStatePublication<Value>
  publish(value: Value): void
  pending(): void
  fail(error: unknown): void
}
export interface UiNavigationLocation {
  readonly hash: string
  readonly path: string
  readonly params: Readonly<Record<string, string>>
}
export interface UiNavigationPreparation {
  readonly signal: AbortSignal
  readonly inputs: readonly unknown[]
  prepared<Value>(ref: UiStateRef<Value, any>): Readonly<Value>
  snapshot<Value>(ref: UiStateRef<Value, any>): UiStateSnapshot<Value>
}
export interface UiNavigationPlan<Value> {
  value?: Value
  commit(): void
}
export interface UiNavigationProvider<Value> {
  resolveInputs?(location: UiNavigationLocation, signal: AbortSignal): Promise<readonly { state: UiStateRef; input: unknown }[]>
  prepare(location: UiNavigationLocation, preparation: UiNavigationPreparation): Promise<UiNavigationPlan<Value>>
  context(value: Readonly<Value>): Readonly<Record<string, unknown>>
}
export interface UiExtensionsDeclaration {
  provides: UiStateRef[]
  consumes: (UiStateRef & { optional?: true })[]
  contributes?: UiDataContribution[]
  discovers?: UiContributionPoint[]
  navigation?: { state: string; contextKeys: string[] }
}
export interface UiPluginConfig {
  register(value: SlotContribution): () => void
  readonly signal: AbortSignal
  readonly observation: BrowserObservation
  onRefresh(listener: () => void): () => void
  readonly navigate: { go(hash: string, options?: { replace?: boolean }): Promise<boolean> }
  readonly state: UiStateAccess
  provide<Value, Action>(ref: UiStateRef<Value, Action>, handle?: (action: Action, signal: AbortSignal) => unknown | Promise<unknown>): UiStateOwner<Value>
  navigation<Value>(ref: UiStateRef<Value, any>, provider: UiNavigationProvider<Value>): void
}

export function requireUiState(context: { state?: UiStateAccess }): UiStateAccess {
  if (!context.state) throw new Error('UI API 8 state capability is required')
  return context.state
}
export function readyUiState<Value>(state: UiStateAccess, ref: UiStateRef<Value, any>): Readonly<Value> {
  const snapshot = state.read(ref)
  if (snapshot.status !== 'ready') throw new Error(`${ref.id}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`)
  return snapshot.value
}

export function validateUiExtensions(bundleId: string, uiApi: unknown, declaration: unknown): asserts declaration is UiExtensionsDeclaration | undefined {
  if (uiApi !== '8' && uiApi !== '9' && uiApi !== '10' && uiApi !== '11' && uiApi !== '12' && uiApi !== '13' && uiApi !== '14') {
    if (declaration !== undefined) throw new Error('UI extensions require UI API 8, 9, 10, 11, 12, 13 or 14')
    return
  }
  if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) throw new Error(`UI API ${uiApi} requires uiExtensions`)
  const value = declaration as UiExtensionsDeclaration
  if (uiApi === '8' && (value.contributes !== undefined || value.discovers !== undefined)) throw new Error('UI data discovery requires UI API 9')
  if (Object.keys(value).some(key => !['provides', 'consumes', 'navigation', 'contributes', 'discovers'].includes(key))) throw new Error('Unknown UI extension declaration')
  const check = (refs: (UiStateRef & { optional?: true })[], own: boolean) => {
    if (!Array.isArray(refs)) throw new Error('UI state declarations must be arrays')
    const ids = new Set<string>()
    for (const ref of refs) {
      if (!ref || Object.keys(ref).some(key => !['id', 'version', ...(!own ? ['optional'] : [])].includes(key)) || ref.optional !== undefined && ref.optional !== true || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(ref.id) || !Number.isSafeInteger(ref.version) || ref.version < 1 || ids.has(ref.id)) throw new Error('Invalid or duplicate UI state declaration')
      if (own && !ref.id.startsWith(`${bundleId}.`)) throw new Error(`UI state namespace does not belong to ${bundleId}: ${ref.id}`)
      ids.add(ref.id)
    }
  }
  check(value.provides, true); check(value.consumes, false)
  if (value.discovers !== undefined) {
    check(value.discovers, false)
    if (value.discovers.some(point => Object.keys(point).sort().join(',') !== 'id,version')) throw new Error('Invalid UI discovery contract')
  }
  if (value.contributes !== undefined) {
    if (!Array.isArray(value.contributes)) throw new Error('UI contributions must be an array')
    const ids = new Set<string>()
    for (const entry of value.contributes) {
      if (!entry || Object.keys(entry).sort().join(',') !== 'data,id,point,state' || typeof entry.id !== 'string' || !entry.id.startsWith(`${bundleId}.`) || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(entry.id) || ids.has(entry.id)) throw new Error('Invalid or duplicate UI data contribution')
      check([entry.point], false)
      if (Object.keys(entry.point).sort().join(',') !== 'id,version') throw new Error('Invalid UI contribution point')
      check([entry.state], true)
      if (!value.provides.some(ref => ref.id === entry.state.id && ref.version === entry.state.version)) throw new Error(`UI contribution requires an owned state: ${entry.id}`)
      ids.add(entry.id)
    }
  }
  if (value.consumes.some(ref => value.provides.some(own => own.id === ref.id))) throw new Error('UI state cannot depend on itself')
  const nav = value.navigation
  if (nav !== undefined && (!nav || Object.keys(nav).some(key => !['state', 'contextKeys'].includes(key)) || !value.provides.some(ref => ref.id === nav.state) || !Array.isArray(nav.contextKeys) || new Set(nav.contextKeys).size !== nav.contextKeys.length || nav.contextKeys.some(key => !/^[a-z][A-Za-z0-9]*$/.test(key) || ['device', 'preview', 'objectId', 'tab', 'signal', 'state', 'navigation', 'route', 'observation', 'notifications', 'regions', 'appearance', 'filePreview', 'globalPanel', 'reportError', 'setDirty', 'contributionId', 'regionInput', 'inputs', 'emitIntent'].includes(key)))) throw new Error('Invalid UI navigation declaration')
}

export async function waitUiState<Value>(state: UiStateAccess, ref: UiStateRef<Value, any>, signal: AbortSignal): Promise<Readonly<Value>> {
  const combined = AbortSignal.any([state.signal, signal])
  combined.throwIfAborted()
  const snapshot = state.read(ref)
  if (snapshot.status !== 'pending') return readyUiState(state, ref)
  return new Promise((resolve, reject) => {
    const done = () => { unsubscribe(); combined.removeEventListener('abort', aborted) }
    const aborted = () => { done(); reject(combined.reason) }
    const unsubscribe = state.subscribe(ref, () => {
      const next = state.read(ref)
      if (next.status === 'pending') return
      done()
      if (next.status === 'ready') resolve(next.value)
      else reject(new Error(`${ref.id}: ${next.status}${next.error ? ` (${next.error})` : ''}`))
    })
    combined.addEventListener('abort', aborted, { once: true })
    if (combined.aborted) aborted()
  })
}
