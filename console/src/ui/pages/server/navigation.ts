// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const serverTabs = ['overview', 'components', 'deployment', 'traces', 'logs'] as const
export type ServerTab = typeof serverTabs[number]
export interface ServerLocation {
  tab: ServerTab
  componentId?: string
  targetVersion?: string
  deploymentId?: string
  traceId?: string
}
export type ServerLocationPatch = Partial<ServerLocation>
export type ServerNavigate = (patch: ServerLocationPatch, mode?: 'push' | 'replace') => void

export const defaultServerLocation: ServerLocation = { tab: 'overview' }
const clean = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const deploymentId = (value: unknown) => {
  const normalized = clean(value)
  return normalized && /^[a-f0-9]{64}$/.test(normalized) ? normalized : undefined
}
const traceId = (value: unknown) => {
  const normalized = clean(value)
  return normalized && /^[a-f0-9]{32}$/i.test(normalized) ? normalized.toLowerCase() : undefined
}

function normalize(input: ServerLocationPatch): ServerLocation {
  const tab = input.tab && serverTabs.includes(input.tab) ? input.tab : 'overview'
  const location: ServerLocation = { tab }
  if (tab === 'components') {
    const componentId = clean(input.componentId)
    if (componentId) location.componentId = componentId
    const targetVersion = clean(input.targetVersion)
    if (componentId && targetVersion) location.targetVersion = targetVersion
  } else if (tab === 'deployment') {
    const id = deploymentId(input.deploymentId)
    if (id) location.deploymentId = id
  } else if (tab === 'traces') {
    const id = traceId(input.traceId)
    if (id) location.traceId = id
  } else if (tab === 'logs') {
    const id = traceId(input.traceId)
    if (id) location.traceId = id
    const componentId = clean(input.componentId)
    if (componentId) location.componentId = componentId
  }
  return location
}

export function parseServerLocation(search: string): { location: ServerLocation; valid: boolean } {
  const params = new URLSearchParams(search)
  const requestedTab = params.get('tab')
  const tab = requestedTab && serverTabs.includes(requestedTab as ServerTab) ? requestedTab as ServerTab : 'overview'
  const input: ServerLocationPatch = {
    tab,
    ...(params.has('componentId') ? { componentId: params.get('componentId') ?? undefined } : {}),
    ...(params.has('targetVersion') ? { targetVersion: params.get('targetVersion') ?? undefined } : {}),
    ...(params.has('deploymentId') ? { deploymentId: params.get('deploymentId') ?? undefined } : {}),
    ...(params.has('traceId') ? { traceId: params.get('traceId') ?? undefined } : {}),
  }
  const location = normalize(input)
  const valid = (!requestedTab || requestedTab === location.tab)
    && (!params.has('componentId') || Boolean(location.componentId) && location.componentId === clean(params.get('componentId')))
    && (!params.has('targetVersion') || Boolean(location.targetVersion) && location.targetVersion === clean(params.get('targetVersion')))
    && (!params.has('deploymentId') || Boolean(location.deploymentId) && location.deploymentId === deploymentId(params.get('deploymentId')))
    && (!params.has('traceId') || Boolean(location.traceId) && location.traceId === clean(params.get('traceId')))
  return { location, valid }
}

export function mergeServerLocation(current: ServerLocation, patch: ServerLocationPatch): ServerLocation {
  const tabChanged = patch.tab !== undefined && patch.tab !== current.tab
  const next = { ...current, ...patch }
  if (tabChanged) {
    for (const key of ['componentId', 'targetVersion', 'deploymentId', 'traceId'] as const) {
      if (!Object.hasOwn(patch, key)) delete next[key]
    }
  }
  return normalize(next)
}

export function sameServerLocation(left: ServerLocation, right: ServerLocation): boolean {
  return left.tab === right.tab && left.componentId === right.componentId && left.targetVersion === right.targetVersion
    && left.deploymentId === right.deploymentId && left.traceId === right.traceId
}
