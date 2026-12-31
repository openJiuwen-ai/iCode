// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PluginDatabaseLimits {
  maxConnections: number
  acquisitionTimeoutMs: number
  inFlightCeiling: number
  statementTimeoutMs: number
  idleInTransactionTimeoutMs: number
}

export const defaultPluginDatabaseLimits: PluginDatabaseLimits = {
  maxConnections: 2, acquisitionTimeoutMs: 5_000, inFlightCeiling: 16,
  statementTimeoutMs: 15_000, idleInTransactionTimeoutMs: 10_000,
}

export type Result<Row = Record<string, unknown>> = { rows: Row[]; rowCount: number }
export interface Driver {
  execute(sql: string, values: unknown[]): Promise<Result>
  interrupt?(): Promise<void>
  close(): Promise<void>
}
