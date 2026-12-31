// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'

export interface ObservedTraceCheck {
  contract: 'span' | 'operation'
  name: string
  componentId: string
  operationId?: string
  traceId: string
  spanId: string
  status: string
}
export const traceChecks = new AsyncLocalStorage<ObservedTraceCheck[]>()
export function noteTraceCheck(contract: ObservedTraceCheck['contract'], span: TelemetryRecord) {
  const checks = traceChecks.getStore()
  if (!checks) return
  if (checks.some(row => row.contract === contract && row.spanId === span.spanId && row.traceId === span.traceId)) return
  checks.push({ contract, name: span.name, componentId: span.componentId, operationId: span.operationId,
    traceId: span.traceId, spanId: span.spanId, status: span.status })
}
