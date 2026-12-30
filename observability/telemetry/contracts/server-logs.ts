// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type ServerLogLevel = 'debug' | 'info' | 'warn' | 'error'

export type ServerLogProcess = 'control' | 'service'

export interface ServerLogInput {
  at: string
  level: ServerLogLevel
  process: ServerLogProcess
  componentId: string
  pid: number
  message: string
  traceId?: string
  spanId?: string
  operationId?: string
}

export interface ServerLogEntry extends ServerLogInput {
  seq: number
}

export interface ServerLogStorageHealth {
  startedAt: string
  lastReceivedAt: string | null
  lastSavedAt: string | null
  retained: number
  queued: number
  dropped: number
  evicted: number
  saveFailures: number
  restoreFailures: number
  gap: boolean
}

export interface ServerLogCompleteness {
  status: 'retained-logs-only'
  reason: string
}

export interface ServerLogQueryResult {
  items: ServerLogEntry[]
  total: number
  truncated: boolean
  latestSeq: number
  components: string[]
  observedAt: string
  retained: number
  completeness: ServerLogCompleteness
  health: ServerLogStorageHealth
}

export const serverLogQueryLimit = 500
export const serverLogExportLimit = 5_000
export const serverLogBatchLimit = 200
