// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  CallClientPlugin,
  ClientPluginRequestContext,
  ClientRequestIdentity,
  PluginCall,
} from '../../shared/plugin-contracts/calls.js'
import type {
  ClientComponentInfo,
  ClientComponents,
  ClientComponentsSnapshot,
} from '../../shared/plugin-contracts/client-components.js'
import type {
  ClientDeviceManagement,
  ClientPluginCall,
  ClientPluginCaller,
  ClientPluginConfig,
  ClientPluginLauncher,
  NativeClientPluginCall,
} from '../../shared/plugin-contracts/client-service.js'
import type {
  BundleArtifact,
  ComponentDependency,
  FeatureBundleManifest,
  PluginScope,
} from '../../shared/plugin-contracts/declarations.js'
import type { BundleManifest } from '../../shared/plugin-contracts/bundle-manifest.js'
import type { BrowserCallContext, RemoteLease } from '../../shared/plugin-contracts/native-plugin.js'
import type {
  EvidenceAttributes,
  ObserveService,
  OperationScope,
} from '../../shared/plugin-contracts/observation.js'
import type {
  ClientPluginSchedules,
  PluginScheduleDeclaration,
  PluginScheduleInfo,
} from '../../shared/plugin-contracts/schedules.js'
import type { PluginService } from '../../shared/plugin-contracts/plugins.js'
import type {
  ClientPluginContext as SharedClientPluginContext,
  PluginDisposer,
  PluginEffectBody,
  PluginEffectHandle,
  PluginEffectResult,
  PluginLogger,
  PluginLoggerService,
} from '../../shared/plugin-contracts/plugin-context.js'
export { DisposableScope } from '../../shared/plugin-contracts/plugin-context.js'

export {
  bindPluginCall,
  businessCallLimit,
  businessResponseLimit,
  checkedClientRequestIdentity,
  clientRequestIdentityHeader,
} from '../../shared/plugin-contracts/calls.js'
export { bundleFiles } from '../../shared/plugin-contracts/bundle-manifest.js'
export { checkedClientComponentsSnapshot } from '../../shared/plugin-contracts/client-components.js'
export { PluginError, pluginStateError, pluginStateErrorCode } from '../../shared/plugin-contracts/plugins.js'

export type {
  BrowserCallContext,
  BundleArtifact,
  BundleManifest,
  CallClientPlugin,
  ClientComponentInfo,
  ClientComponents,
  ClientComponentsSnapshot,
  ClientDeviceManagement,
  ClientPluginCall,
  ClientPluginCaller,
  ClientPluginConfig,
  ClientPluginLauncher,
  ClientPluginRequestContext,
  ClientPluginSchedules,
  ClientRequestIdentity,
  ComponentDependency,
  EvidenceAttributes,
  FeatureBundleManifest,
  NativeClientPluginCall,
  ObserveService,
  OperationScope,
  PluginCall,
  PluginDisposer,
  PluginEffectBody,
  PluginEffectHandle,
  PluginEffectResult,
  PluginLogger,
  PluginLoggerService,
  PluginScheduleDeclaration,
  PluginScheduleInfo,
  PluginScope,
  PluginService,
  RemoteLease,
}

export const THIRD_PARTY_HOST_API = '6' as const

export const THIRD_PARTY_SOURCE_KIND = 'third-party' as const

export type ClientPluginContext<Service = ClientPluginService> = SharedClientPluginContext<Service>

export interface ClientPluginTerminalCapability {
  issue(terminalId: string, browser: BrowserCallContext): Promise<{ ticket: string; expiresAt: number }>
  consume(
    terminalId: string,
    ticket: string,
    browser: BrowserCallContext,
    onRevoke: () => void,
  ): Promise<{ target: string; headers?: Record<string, string>; canWrite(): boolean; close?(): void | Promise<void> }>
}

export interface ClientPluginService<Input = unknown, Output = unknown> {
  readonly version: string
  health(): boolean | Promise<boolean>
  call: NativeClientPluginCall<Input, Output>
  terminal?: ClientPluginTerminalCapability
  isBusy?(): boolean | Promise<boolean>
}

export interface PluginHttpError extends Error {
  status: number
  code: string
}

export function createPluginHttpError(status: number, code: string, message: string): PluginHttpError {
  if (!Number.isSafeInteger(status) || status < 400 || status > 599) {
    throw new RangeError(`plugin HTTP error status must be an integer between 400 and 599, got ${status}`)
  }
  if (!code || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(code)) {
    throw new RangeError('plugin HTTP error code must be a non-empty identifier')
  }
  return Object.assign(new Error(message), { status, code })
}

export interface ThirdPartyBundleManifest extends BundleManifest {
  hostApi: typeof THIRD_PARTY_HOST_API
  sourceKind: typeof THIRD_PARTY_SOURCE_KIND
  pluginScope: PluginScope
}

export type ThirdPartyManifestInput = Omit<ThirdPartyBundleManifest, 'hostApi' | 'sourceKind' | 'pluginScope'> & {
  pluginScope?: PluginScope
}

export function defineThirdPartyManifest(input: ThirdPartyManifestInput): ThirdPartyBundleManifest {
  return {
    ...input,
    hostApi: THIRD_PARTY_HOST_API,
    sourceKind: THIRD_PARTY_SOURCE_KIND,
    pluginScope: input.pluginScope ?? { layer: 'business', id: input.id },
  }
}

export interface ClientPluginDefinition<Input = unknown, Output = unknown> {
  readonly id: string
  readonly version: string
  setup(
    ctx: ClientPluginContext,
    config: ClientPluginConfig,
  ):
    | Omit<ClientPluginService<Input, Output>, 'version' | 'health'> & { health?: () => boolean | Promise<boolean> }
    | Promise<Omit<ClientPluginService<Input, Output>, 'version' | 'health'> & { health?: () => boolean | Promise<boolean> }>
}

export type ClientPluginEntry = (ctx: ClientPluginContext, config: ClientPluginConfig) => Promise<void>

export function defineClientPlugin<Input = unknown, Output = unknown>(
  definition: ClientPluginDefinition<Input, Output>,
): ClientPluginEntry {
  return async function clientPluginEntry(ctx: ClientPluginContext, config: ClientPluginConfig): Promise<void> {
    const implementation = await definition.setup(ctx, config)
    const service: ClientPluginService<Input, Output> = {
      version: definition.version,
      health: implementation.health ?? (() => true),
      call: implementation.call,
      ...(implementation.terminal ? { terminal: implementation.terminal } : {}),
      ...(implementation.isBusy ? { isBusy: implementation.isBusy } : {}),
    }
    ctx.provide(definition.id, service as ClientPluginService)
  }
}
