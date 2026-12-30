// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createContext, useContext } from 'react'
import type { BrowserObservation } from './contracts/browser-observation.js'
import { isValidRemoteEndpointId, LOCAL_ENDPOINT_ID, REMOTE_ENDPOINT_HEADER } from './contracts/remote-endpoints.js'

const observationContext = createContext<BrowserObservation | undefined>(undefined)
export const BrowserObservationProvider = observationContext.Provider

export function useBrowserObservation(): BrowserObservation {
  const observation = useContext(observationContext)
  if (!observation) throw new Error('browser observation capability is not connected by UI assembly')
  return observation
}

const CONTENT_ROUTE_PATTERN = /^\/api\/business\/[a-z0-9][a-z0-9-]{0,127}\/content(?:-upload)?$/
const ALWAYS_LOCAL_BUNDLE_PATTERN = /^\/api\/bundles\/(?:account-access|auth-management|client-configuration)\//

function isLocalPinnedRoute(pathname: string): boolean {
  return pathname === '/api/observability/entry-facts'
    || ALWAYS_LOCAL_BUNDLE_PATTERN.test(pathname) || CONTENT_ROUTE_PATTERN.test(pathname)
}

export function shouldRouteRequestToRemoteEndpoint(input: RequestInfo | URL): boolean {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const baseHref = typeof location === 'undefined' ? 'http://localhost/' : location.href
  const parsed = new URL(rawUrl, baseHref)
  if (typeof location !== 'undefined' && parsed.origin !== location.origin) return false
  if (isLocalPinnedRoute(parsed.pathname)) return false
  if (/^\/api\/bundles\/[a-z0-9-]+\/ui\.js$/.test(parsed.pathname)) return false
  return parsed.pathname.startsWith('/api/bundles/')
    || parsed.pathname === '/api/events'
}

export function createLocalPinnedObservation(base: BrowserObservation): BrowserObservation {
  const pinLocal = (input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const baseHref = typeof location === 'undefined' ? 'http://localhost/' : location.href
    const parsed = new URL(rawUrl, baseHref)
    if (typeof location !== 'undefined' && parsed.origin !== location.origin) return init
    if (!parsed.pathname.startsWith('/api/')) return init
    const headers = new Headers(init?.headers)
    if (!headers.has(REMOTE_ENDPOINT_HEADER)) headers.set(REMOTE_ENDPOINT_HEADER, LOCAL_ENDPOINT_ID)
    return { ...init, headers }
  }
  return {
    observeBrowserOperation: base.observeBrowserOperation,
    tracedFetch(name, input, init) {
      return base.tracedFetch(name, input, pinLocal(input, init))
    },
    tracedJson(name, input, init) {
      return base.tracedJson(name, input, pinLocal(input, init))
    },
  }
}

export function createEndpointScopedObservation(base: BrowserObservation, endpointId: string): BrowserObservation {
  if (endpointId === LOCAL_ENDPOINT_ID || !isValidRemoteEndpointId(endpointId)) return base
  const attachEndpoint = (input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined => {
    const headers = new Headers(init?.headers)
    if (headers.has(REMOTE_ENDPOINT_HEADER)) return init
    if (!shouldRouteRequestToRemoteEndpoint(input)) {
      if (isLocalPinnedRoute(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, typeof location === 'undefined' ? 'http://localhost/' : location.href).pathname)) {
        headers.set(REMOTE_ENDPOINT_HEADER, LOCAL_ENDPOINT_ID)
        return { ...init, headers }
      }
      return init
    }
    headers.set(REMOTE_ENDPOINT_HEADER, endpointId)
    return { ...init, headers }
  }
  return {
    observeBrowserOperation: base.observeBrowserOperation,
    tracedFetch(name, input, init) {
      return base.tracedFetch(name, input, attachEndpoint(input, init))
    },
    tracedJson(name, input, init) {
      return base.tracedJson(name, input, attachEndpoint(input, init))
    },
  }
}

const FETCH_PATCH_SYMBOL = Symbol.for('icode.teams.remoteEndpointFetchInterceptor')
type FetchInterceptorState = { originalFetch: typeof fetch; activeEndpointId: string }

export function setGlobalRemoteFetchEndpoint(endpointId: string): void {
  if (typeof globalThis.fetch !== 'function') return
  const host = globalThis as typeof globalThis & { [FETCH_PATCH_SYMBOL]?: FetchInterceptorState }
  const normalized = isValidRemoteEndpointId(endpointId) ? endpointId : LOCAL_ENDPOINT_ID
  if (!host[FETCH_PATCH_SYMBOL]) {
    const originalFetch = globalThis.fetch.bind(globalThis)
    const state: FetchInterceptorState = { originalFetch, activeEndpointId: normalized }
    host[FETCH_PATCH_SYMBOL] = state
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const currentEndpoint = state.activeEndpointId
      if (currentEndpoint === LOCAL_ENDPOINT_ID || !shouldRouteRequestToRemoteEndpoint(input)) {
        return state.originalFetch(input, init)
      }
      const existingHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      if (existingHeaders.has(REMOTE_ENDPOINT_HEADER)) {
        return state.originalFetch(input, init)
      }
      existingHeaders.set(REMOTE_ENDPOINT_HEADER, currentEndpoint)
      if (input instanceof Request) {
        return state.originalFetch(new Request(input, { ...init, headers: existingHeaders }))
      }
      return state.originalFetch(input, { ...init, headers: existingHeaders })
    }) as typeof fetch
  } else {
    host[FETCH_PATCH_SYMBOL].activeEndpointId = normalized
  }
}

export function resetGlobalRemoteFetchEndpoint(): void {
  const host = globalThis as typeof globalThis & { [FETCH_PATCH_SYMBOL]?: FetchInterceptorState }
  const state = host[FETCH_PATCH_SYMBOL]
  if (state) state.activeEndpointId = LOCAL_ENDPOINT_ID
}
