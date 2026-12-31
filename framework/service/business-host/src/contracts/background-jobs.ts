// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginExecution } from '../../../../shared/plugin-contracts/host-execution.js'

export interface BackgroundJobStart { componentId: string; jobId: string; subject: string; authorizer: string; payload: unknown; credential: string }
export interface BackgroundJobBatch extends BackgroundJobStart { signal: AbortSignal; execution: PluginExecution }
export interface BackgroundJobOptions { batchTimeoutMs?: number; leaseMs?: number; pollIntervalMs?: number }
export interface BackgroundJobState { jobId: string; state: string; failure?: string | null }
export interface BackgroundJobService {
  submit(job: BackgroundJobStart): Promise<BackgroundJobState>
  get(componentId: string, jobId: string, subject: string): Promise<BackgroundJobState>
  cancel(componentId: string, jobId: string, subject: string): Promise<BackgroundJobState>
  retry(componentId: string, jobId: string, subject: string, credential: string): Promise<BackgroundJobState>
  close(): Promise<void>
  releaseInterrupted(): Promise<void>
}
export interface BackgroundJobDatabase {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
  connect(): Promise<{ query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>; release(): void }>
}
