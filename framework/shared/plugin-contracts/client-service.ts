// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientBuiltinResources } from './builtin-skills.js'
import type { ClientComponents } from './client-components.js'
import type { PluginExtensionRegistry } from './extensions.js'
import type { CallClientPlugin, ClientPluginRequestContext } from './calls.js'
import type { BrowserCallContext } from './native-plugin.js'
import type { RemoteDelegationBridge, RemoteDesktopCapabilities } from './remote-delegation.js'
import type { ClientPluginSchedules } from './schedules.js'
export interface ClientDeviceManagement {
  nodeId: string
  pending?: true
  bind(claimToken: string): Promise<unknown>
  pluginUsage?(): Promise<unknown>
  pluginMarket?(): Promise<unknown>
  pluginSubscription?(name: string, subscribed: boolean): Promise<unknown>
  pluginPublications?(): Promise<unknown>
  pluginPublisherGroups?(): Promise<unknown>
  registerPlugin?(token: string, input: unknown): Promise<unknown>
  withdrawPlugin?(token: string, name: string): Promise<unknown>
}
export interface ClientPluginConfig { components?: ClientComponents; extensions?: PluginExtensionRegistry; resources?: ClientBuiltinResources; lifecycle?: 'installation-validation'; dataDir: string; businessUrl?: string; localGatewayUrl?: string; launcher?: ClientPluginLauncher; device?: ClientDeviceManagement; dependencies?: { call(pluginId: string, input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> }; dispatch?: { call(target: string, input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> }; schedules?: ClientPluginSchedules; remoteDelegation?: RemoteDelegationBridge; remoteDesktop?: RemoteDesktopCapabilities }

export interface ClientPluginLauncher {
  root: string
  profile: 'prod' | 'test' | 'source'
  commandPath: string
  invocation: { command: string; args: string[] }
}

function expandWindowsEnvVars(value: string, env: Readonly<Record<string, string | undefined>>): string {
  const map = new Map<string, string>()
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) map.set(k.toLowerCase(), v)
  }
  return value.replace(/%([^%]+)%/g, (match, name: string) => map.get(name.toLowerCase()) ?? match)
}

function readPathSegments(env: Readonly<Record<string, string | undefined>>, platform: string): string[] {
  const parts: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (value && (platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH')) {
      for (const segment of value.split(platform === 'win32' ? ';' : ':')) {
        const trimmed = segment.trim().replace(/^"+|"+$/g, '')
        if (!trimmed) continue
        if (platform === 'win32') {
          parts.push(expandWindowsEnvVars(trimmed, env).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase())
        } else {
          parts.push(trimmed.replace(/\/+$/, '') || '/')
        }
      }
    }
  }
  return parts
}

export function resolveUserCliCommand(
  launcher?: { commandPath?: string } | null,
  env: Readonly<Record<string, string | undefined>> = {},
  platform = 'linux',
): string {
  const commandPath = launcher?.commandPath?.trim()
  if (!commandPath) return 'icode-teams'
  const pathSegments = readPathSegments(env, platform)
  if (platform === 'win32') {
    const normalized = commandPath.replaceAll('/', '\\')
    const separator = normalized.lastIndexOf('\\')
    if (separator > 0) {
      const dir = normalized.slice(0, separator).replace(/\\+$/, '').toLowerCase()
      const file = normalized.slice(separator + 1)
      const bare = file.replace(/\.cmd$/i, '')
      if (pathSegments.includes(dir) && bare) return bare
    }
    return /\s/.test(normalized) ? `"${normalized}"` : normalized
  }
  const separator = commandPath.lastIndexOf('/')
  if (separator >= 0) {
    const dir = separator === 0 ? '/' : commandPath.slice(0, separator).replace(/\/+$/, '')
    const file = commandPath.slice(separator + 1)
    if (pathSegments.includes(dir) && file) return file
  }
  return /[\s'"\\$`]/.test(commandPath) ? `'${commandPath.replaceAll("'", "'\\''")}'` : commandPath
}

export interface ClientPluginCaller { readonly componentId: string; readonly sourceKind?: 'teams' | 'third-party' }

export type ClientPluginCall<Input = unknown, Output = unknown> = (input: Input, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller, request?: ClientPluginRequestContext) => Promise<Output>
export type NativeClientPluginCall<Input = unknown, Output = unknown> = (input: Input, browser: BrowserCallContext | undefined, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller, request?: ClientPluginRequestContext) => Promise<Output>
