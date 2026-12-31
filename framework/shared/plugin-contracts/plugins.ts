// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface FeatureGateway {
  call(featureId: string, input: unknown, operationId: string): Promise<unknown>
  download(featureId: string, url: string, destination: string, signal?: AbortSignal): Promise<{ size: number }>
}

export interface PluginService {
  version: string
  health(): unknown
  call(input: unknown): Promise<unknown>
  start?(signal?: AbortSignal): void | Promise<void>
  stop?(): void | Promise<void>
}

export class PluginError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PluginError' }
}

export const pluginStateErrorCode = 'PLUGIN_STATE_INVALID'

export const pluginStateError = (message: string) => new PluginError(pluginStateErrorCode, message)
