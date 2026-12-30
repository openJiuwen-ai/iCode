// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiNavigationLocation } from './contracts/ui-state.js'
import { uiStateRuntime } from './ui-state-runtime.js'

export function navigationLocation(hash: string): UiNavigationLocation {
  const normalized = hash.replace(/^#\/?/, '') || 'home'
  const split = normalized.indexOf('?')
  const path = split < 0 ? normalized : normalized.slice(0, split)
  const query = new URLSearchParams(split < 0 ? '' : normalized.slice(split + 1))
  const params: Record<string, string> = {}
  for (const [key, value] of query) { if (Object.hasOwn(params, key)) throw new Error(`Duplicate navigation parameter: ${key}`); params[key] = value }
  return Object.freeze({ hash: `#${normalized}`, path, params: Object.freeze(params) })
}

export class UiNavigationController {
  private current?: AbortController
  private location?: UiNavigationLocation
  private listeners = new Set<() => void>()
  read = () => this.location
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  constructor(
    private prepare: (location: UiNavigationLocation, signal: AbortSignal) => Promise<() => void>,
    private confirm: (signal: AbortSignal) => Promise<boolean>,
    private accept: (location: UiNavigationLocation, replace: boolean) => void,
  ) {}
  async initialize(hash: string): Promise<boolean> {
    if (this.current) throw new Error('UI navigation has already started')
    return this.navigate(hash, { replace: true }, false)
  }
  go(hash: string, options?: { replace?: boolean }): Promise<boolean> {
    return this.navigate(hash, options, true)
  }
  private async navigate(hash: string, options: { replace?: boolean } | undefined, requireConfirmation: boolean): Promise<boolean> {
    this.current?.abort()
    const request = new AbortController(); this.current = request
    try {
      const location = navigationLocation(hash)
      const commit = await this.prepare(location, request.signal)
      request.signal.throwIfAborted()
      if (requireConfirmation && !await this.confirm(request.signal)) return false
      request.signal.throwIfAborted()
      commit(); this.location = location; this.accept(location, options?.replace === true)
      for (const listener of this.listeners) listener()
      return true
    } catch (cause) { if (request.signal.aborted) return false; throw cause }
  }
  dispose() { this.current?.abort() }
}

const navigationListeners = new Set<() => void>()
let active: UiNavigationController | undefined
export function installUiNavigation(controller: UiNavigationController) {
  active?.dispose(); active = controller
  const unsubscribe = controller.subscribe(() => { for (const listener of navigationListeners) listener() })
  return () => { unsubscribe(); if (active === controller) { controller.dispose(); active = undefined } }
}
export const uiNavigation = {
  current: () => active?.read(),
  subscribe(listener: () => void) { navigationListeners.add(listener); return () => { navigationListeners.delete(listener) } },
  go(hash: string, options?: { replace?: boolean }) {
    if (!active) return Promise.reject(new Error('UI navigation host is not ready'))
    return active.go(hash, options)
  },
}
export const prepareUiNavigation = uiStateRuntime.prepareNavigation.bind(uiStateRuntime)


export function installBrowserUiNavigation(options: {
  prepare?: (location: UiNavigationLocation, signal: AbortSignal) => Promise<() => void>
  confirm(signal: AbortSignal): Promise<boolean>
  dirty(): boolean
  accept(location: UiNavigationLocation): void
  failed(cause: unknown, meta?: { initial?: boolean }): void
}) {
    const indexKey = '__teamsUiHistory'
    let accepted = location.hash || '#home'
    let acceptedIndex = Number(history.state?.[indexKey] ?? 0)
    let native: { hash: string; index: number } | undefined
    let restoring = false
    history.replaceState({ ...history.state, [indexKey]: acceptedIndex }, '', accepted)
    const controller = new UiNavigationController(options.prepare ?? prepareUiNavigation, options.confirm, (next, replace) => {
      const traversal = native?.hash === next.hash ? native : undefined
      const index = traversal?.index ?? (replace ? acceptedIndex : acceptedIndex + 1)
      const state = { ...history.state, [indexKey]: index }
      if (replace || traversal) history.replaceState(state, '', next.hash)
      else history.pushState(state, '', next.hash)
      native = undefined; accepted = next.hash; acceptedIndex = index
      options.accept(next)
    })
    const uninstall = installUiNavigation(controller)
    const failed = options.failed
    const restore = (requested: string, index: number) => {
      if (location.hash !== requested) return
      native = undefined
      const delta = acceptedIndex - index
      if (delta) { restoring = true; history.go(delta) }
      else history.replaceState({ ...history.state, [indexKey]: acceptedIndex }, '', accepted)
    }
    const select = () => {
      if (restoring) { if (location.hash === accepted) restoring = false; return }
      const requested = location.hash || '#home'
      if (requested === accepted || native?.hash === requested) return
      const index = Number(history.state?.[indexKey] ?? acceptedIndex + 1)
      history.replaceState({ ...history.state, [indexKey]: index }, '', requested)
      native = { hash: requested, index }
      void controller.go(requested, { replace: true }).then(ok => { if (!ok) restore(requested, index) }, cause => { failed(cause, { initial: false }); restore(requested, index) })
    }
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : undefined
      if (!anchor || anchor.download || anchor.target && anchor.target !== '_self') return
      const url = new URL(anchor.href, location.href)
      if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search || !url.hash) return
      event.preventDefault()
      void controller.go(url.hash).catch(cause => failed(cause, { initial: false }))
    }
    const unload = (event: BeforeUnloadEvent) => { if (options.dirty()) { event.preventDefault(); event.returnValue = '' } }
    void controller.initialize(accepted).catch(cause => failed(cause, { initial: true }))
    addEventListener('hashchange', select)
    addEventListener('popstate', select)
    document.addEventListener('click', click)
    addEventListener('beforeunload', unload)
    return () => { uninstall(); removeEventListener('hashchange', select); removeEventListener('popstate', select); document.removeEventListener('click', click); removeEventListener('beforeunload', unload) }
}
