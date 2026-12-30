// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  defaultServerLocation, mergeServerLocation, parseServerLocation, sameServerLocation,
  type ServerLocation, type ServerLocationPatch,
} from '../pages/server/navigation.js'

export const controlViews = ['clients', 'server', 'diagnostics', 'agents', 'business', 'dependencies', 'versions'] as const
export type ControlView = typeof controlViews[number]

export const controlTabs = ['overview', 'components', 'diagnosis', 'release', 'evidence', 'traces', 'operations'] as const
export type ControlTab = typeof controlTabs[number]

export interface ControlWorkspace {
  node?: string
  nodes: string[]
  group?: string
  tab?: ControlTab
  diagnosis?: string
}

export type ControlLocation =
  | { view: Exclude<ControlView, 'server'>; workspace: ControlWorkspace; server?: never }
  | { view: Exclude<ControlView, 'server'>; workspace?: undefined; server?: never }
  | { view: 'server'; workspace?: ControlWorkspace; server: ServerLocation }

export interface NavigationEnvironment {
  location: { pathname: string; search: string }
  history: {
    pushState(data: unknown, unused: string, url?: string): void
    replaceState(data: unknown, unused: string, url?: string): void
  }
  addEventListener(type: 'popstate', listener: () => void): void
  removeEventListener(type: 'popstate', listener: () => void): void
}

export interface NavigationController {
  snapshot(): ControlLocation
  start(): () => void
  setView(view: ControlView): ControlLocation
  openServer?(patch: ServerLocationPatch, mode?: 'push' | 'replace'): ControlLocation
  openWorkspace(target: { node?: string; nodes?: string[]; group?: string; tab?: ControlTab }): ControlLocation
  setSelection(nodes: string[]): ControlLocation
  setTab(tab: ControlTab, diagnosis?: string): ControlLocation
  closeWorkspace(): ControlLocation
  subscribe(listener: (location: ControlLocation) => void): () => void
}

export interface ServerNavigationController extends NavigationController {
  openServer(patch: ServerLocationPatch, mode?: 'push' | 'replace'): ControlLocation
}

const isView = (value: string | null): value is ControlView => value !== null && controlViews.includes(value as ControlView)
const isTab = (value: string | null): value is ControlTab => value !== null && controlTabs.includes(value as ControlTab)
const clean = (value: string | null | undefined): string | undefined => {
  const normalized = value?.trim()
  return normalized ? normalized : undefined
}
const uniqueTargets = (values: string[] | undefined): string[] => [...new Set((values ?? []).map(value => value.trim()).filter(Boolean))]
const immutableServer = (location: ServerLocation): ServerLocation => Object.freeze({ ...location })
const locationForView = (view: ControlView, nodes: string[] = []): ControlLocation => {
  if (nodes.length) return view === 'server'
    ? { view, server: immutableServer(defaultServerLocation), workspace: { nodes } }
    : { view, workspace: { nodes } }
  return view === 'server' ? { view, server: immutableServer(defaultServerLocation) } : { view }
}

interface ParsedControlLocation {
  location: ControlLocation
  valid: boolean
}

function parseLocation(search: string): ParsedControlLocation {
  const params = new URLSearchParams(search)
  const requestedView = params.get('view')
  const view = isView(requestedView) ? requestedView : 'clients'
  let valid = requestedView === null || isView(requestedView)
  const group = clean(params.get('group'))
  const node = clean(params.get('node'))
  const nodes = uniqueTargets((params.get('nodes') ?? '').split(','))
  const requestedTab = params.get('tab')

  if (group || node) {
    const tab = isTab(requestedTab) ? requestedTab : undefined
    if (requestedTab && !tab) valid = false
    if (requestedView !== null && requestedView !== 'clients') valid = false
    return {
      location: { view: 'clients', workspace: { ...(group ? { group } : { node }), nodes: [], ...(tab ? { tab } : {}),
        ...(!group && tab === 'diagnosis' ? { diagnosis: params.get('diagnosis') ?? undefined } : {}) } },
      valid,
    }
  }

  if (view === 'server') {
    const parsed = parseServerLocation(search)
    const allowed = new Set(['view', 'tab', 'componentId', 'targetVersion', 'deploymentId', 'traceId', 'nodes'])
    const whitelisted = [...new Set(params.keys())].every(key => allowed.has(key))
    const canonicalTab = !params.has('tab') || parsed.location.tab !== 'overview'
    return {
      location: {
        view, server: immutableServer(parsed.location),
        ...(nodes.length ? { workspace: { nodes } } : {}),
      },
      valid: valid && parsed.valid && whitelisted && canonicalTab,
    }
  }

  const tab = isTab(requestedTab) ? requestedTab : undefined
  if (requestedTab && !tab && nodes.length) valid = false
  if (nodes.length) return { location: { view, workspace: { nodes, ...(tab ? { tab } : {}) } }, valid }
  return { location: { view }, valid }
}

function urlFor(pathname: string, location: ControlLocation): string {
  const params = new URLSearchParams()
  if (location.server) {
    params.set('view', 'server')
    const server = location.server
    if (server.tab !== 'overview') params.set('tab', server.tab)
    if (server.componentId) params.set('componentId', server.componentId)
    if (server.targetVersion) params.set('targetVersion', server.targetVersion)
    if (server.deploymentId) params.set('deploymentId', server.deploymentId)
    if (server.traceId) params.set('traceId', server.traceId)
    if (location.workspace?.nodes.length) params.set('nodes', location.workspace.nodes.join(','))
  } else {
    if (location.view !== 'clients') params.set('view', location.view)
    const workspace = location.workspace
    if (workspace) {
      if (workspace.group) params.set('group', workspace.group)
      else if (workspace.node) params.set('node', workspace.node)
      else if (workspace.nodes.length) params.set('nodes', workspace.nodes.join(','))
      if (workspace.tab) params.set('tab', workspace.tab)
      if (workspace.node && workspace.tab === 'diagnosis' && workspace.diagnosis) params.set('diagnosis', workspace.diagnosis)
    }
  }
  const query = params.toString()
  return `${pathname}${query ? `?${query}` : ''}`
}

export function createNavigationController(environment: NavigationEnvironment): ServerNavigationController {
  let current = parseLocation(environment.location.search).location
  let dispose: (() => void) | undefined
  const listeners = new Set<(location: ControlLocation) => void>()
  const notify = () => { for (const listener of [...listeners]) listener(current) }
  const write = (mode: 'push' | 'replace') => {
    const url = urlFor(environment.location.pathname, current)
    if (mode === 'replace') environment.history.replaceState(null, '', url)
    else environment.history.pushState(null, '', url)
    notify()
    return current
  }
  const sync = () => {
    const parsed = parseLocation(environment.location.search)
    current = parsed.location
    if (parsed.valid) notify()
    else write('replace')
  }

  return {
    snapshot: () => current,
    start() {
      if (dispose) return dispose
      sync()
      environment.addEventListener('popstate', sync)
      dispose = () => {
        environment.removeEventListener('popstate', sync)
        dispose = undefined
      }
      return dispose
    },
    setView(view) {
      const next = locationForView(view, current.workspace?.nodes ?? [])
      if (urlFor(environment.location.pathname, current) === urlFor(environment.location.pathname, next)) return current
      current = next
      return write('push')
    },
    openServer(patch, mode = 'push') {
      const base = current.view === 'server' && current.server ? current.server : defaultServerLocation
      const server = mergeServerLocation(base, patch)
      if (current.view === 'server' && current.server && sameServerLocation(current.server, server)) return current
      current = {
        view: 'server', server: immutableServer(server),
        ...(current.view === 'server' && current.workspace ? { workspace: current.workspace } : {}),
      }
      return write(mode)
    },
    openWorkspace(target) {
      const group = clean(target.group)
      const node = clean(target.node)
      const nodes = uniqueTargets(target.nodes)
      if (!group && !node && !nodes.length) return current
      current = {
        view: current.view === 'server' ? 'clients' : current.view,
        workspace: {
          ...(group ? { group } : node ? { node } : { nodes }),
          nodes: group || node ? [] : nodes,
          tab: target.tab ?? current.workspace?.tab ?? 'overview',
        },
      }
      return write('push')
    },
    setSelection(nodes) {
      const selected = uniqueTargets(nodes)
      current = selected.length ? { view: current.view === 'server' ? 'clients' : current.view, workspace: { nodes: selected } } : locationForView(current.view)
      return write('replace')
    },
    setTab(tab, diagnosis) {
      if (!current.workspace || current.view === 'server') return current
      const workspace = { ...current.workspace, tab }
      if (tab === 'diagnosis' && diagnosis) workspace.diagnosis = diagnosis
      else delete workspace.diagnosis
      current = { view: current.view, workspace }
      return write('push')
    },
    closeWorkspace() {
      if (!current.workspace) return current
      const nodes = current.workspace.nodes
      current = nodes.length ? { view: current.view === 'server' ? 'clients' : current.view, workspace: { nodes } } : locationForView(current.view)
      return write('push')
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
