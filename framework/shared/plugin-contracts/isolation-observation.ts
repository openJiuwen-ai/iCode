// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationScope } from './observation.js'

export interface PluginIsolationObservation {
  startup<T>(identity: { componentId: string; version: string; journalDirectory: string }, body: (operation: OperationScope) => Promise<T>): Promise<T>
  withContext<T>(headers: Record<string, string>, body: () => T): T
  replay(componentId: string, message: PluginObservationMessage, reportedError?: Error): Promise<unknown>
}

interface SerializedObservationError { name: string; message: string; stack?: string; status?: number }
export type PluginObservationMessage = {
  type: 'log'
  headers?: Record<string, string>
  level: string
  message: string
} | {
  type: 'observe-event' | 'observe-run'
  headers?: Record<string, string>
  name: string
  attributes?: Record<string, string | number | boolean | undefined>
  error?: SerializedObservationError
  at?: string
  startedAt?: string
  endedAt?: string
  events?: Array<{ name: string; attributes?: Record<string, string | number | boolean | undefined>; error?: SerializedObservationError; at?: string }>
  result?: Record<string, string | number | boolean | undefined>
}
