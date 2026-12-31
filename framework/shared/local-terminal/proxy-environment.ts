// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readWindowsPersistedEnvironment, windowsNetworkEnvironmentKeys } from './windows-environment.js'

const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost'] as const
const PROXY_URL_KEY = /^(?:https?|all)_proxy$/i
const NO_PROXY_KEY = /^no_proxy$/i
const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

export function mergeEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>>,
  options: { platform?: NodeJS.Platform; unset?: readonly string[] } = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform
  const result: Record<string, string> = {}
  const unsetLower = new Set((options.unset ?? []).map(key => key.toLowerCase()))
  const unsetExact = new Set(options.unset ?? [])
  const overrideLower = new Set(Object.keys(overrides).map(key => key.toLowerCase()))

  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue
    if (platform === 'win32') {
      const lower = key.toLowerCase()
      if (unsetLower.has(lower) || overrideLower.has(lower)) continue
    } else if (unsetExact.has(key)) {
      continue
    }
    result[key] = value
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value !== 'string') continue
    if (platform === 'win32') {
      const lower = key.toLowerCase()
      for (const existing of Object.keys(result)) {
        if (existing.toLowerCase() === lower) delete result[existing]
      }
    }
    result[key] = value
  }
  return result
}

export function ensureLoopbackNoProxy(
  environment: Readonly<Record<string, string>>,
  options: { platform?: NodeJS.Platform; always?: boolean } = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform
  const result: Record<string, string> = { ...environment }

  let hasProxyUrl = false
  let hasNoProxyValue = false
  const existingEntries: string[] = []
  const seenLower = new Set<string>()
  const existingNoProxyKeys: string[] = []

  for (const [key, value] of Object.entries(result)) {
    if (typeof value !== 'string') continue
    if (PROXY_URL_KEY.test(key) && value.trim().length > 0) hasProxyUrl = true
    if (NO_PROXY_KEY.test(key)) {
      existingNoProxyKeys.push(key)
      if (value.trim().length > 0) hasNoProxyValue = true
      for (const rawPart of value.split(',')) {
        const part = rawPart.trim()
        if (!part) continue
        const lower = part.toLowerCase()
        if (seenLower.has(lower)) continue
        seenLower.add(lower)
        existingEntries.push(part)
      }
    }
  }

  const mustEnsureLoopback = options.always === true || platform === 'win32' || hasProxyUrl || hasNoProxyValue
  if (!mustEnsureLoopback) return result

  const isPureWildcard = existingEntries.length === 1 && existingEntries[0] === '*'
  if (!isPureWildcard) {
    for (const host of LOOPBACK_NO_PROXY_HOSTS) {
      if (!seenLower.has(host)) {
        seenLower.add(host)
        existingEntries.push(host)
      }
    }
  }

  const merged = existingEntries.join(',')
  if (platform === 'win32') {
    for (const key of existingNoProxyKeys) delete result[key]
    result.NO_PROXY = merged
  } else {
    for (const key of existingNoProxyKeys) result[key] = merged
    result.NO_PROXY = merged
    result.no_proxy = merged
  }
  return result
}

export interface NetworkEnvironmentPatch {
  set: Record<string, string>
  unset: string[]
}

export type WindowsPersistedEnvironmentReader = (keys: readonly string[]) => Promise<Record<string, string>>

export class WindowsNetworkEnvironmentTracker {
  private readonly observedPersistedKeys = new Set<string>()

  constructor(
    private readonly options: {
      platform?: NodeJS.Platform
      readWindows?: WindowsPersistedEnvironmentReader
    } = {},
  ) {}

  async refresh(extraKeys: Iterable<string> = []): Promise<NetworkEnvironmentPatch> {
    const platform = this.options.platform ?? process.platform
    if (platform !== 'win32') return { set: {}, unset: [] }
    const requested = new Set<string>(windowsNetworkEnvironmentKeys)
    for (const key of extraKeys) {
      if (typeof key === 'string' && VALID_ENV_KEY.test(key)) requested.add(key.toUpperCase())
    }
    const keyList = [...requested]
    const fresh = await (this.options.readWindows ?? readWindowsPersistedEnvironment)(keyList)
    const set: Record<string, string> = {}
    const freshKeys = new Set<string>()
    for (const [key, value] of Object.entries(fresh)) {
      if (typeof value !== 'string') continue
      const upper = key.toUpperCase()
      freshKeys.add(upper)
      this.observedPersistedKeys.add(upper)
      set[upper] = value
    }
    const unset: string[] = []
    for (const key of keyList) {
      if (this.observedPersistedKeys.has(key) && !freshKeys.has(key)) {
        this.observedPersistedKeys.delete(key)
        unset.push(key)
      }
    }
    return { set, unset }
  }
}

const sharedWindowsNetworkTracker = new WindowsNetworkEnvironmentTracker()

export function refreshWindowsNetworkEnvironment(extraKeys: Iterable<string> = []): Promise<NetworkEnvironmentPatch> {
  return sharedWindowsNetworkTracker.refresh(extraKeys)
}
