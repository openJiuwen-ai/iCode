// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type EvidenceAttributes = Record<string, string | number | boolean | undefined>

export interface OperationScope {
  readonly id: string
  readonly traceId?: string
  event(name: string, attributes?: EvidenceAttributes, sourceAt?: string): void
  result(attributes: EvidenceAttributes): void
}

export interface ObserveService {
  readonly enabled?: boolean
  watchChild?(child: object, receive: (sample: import('./agent-runtime.js').ProcessResources) => void): void
  headers(): Record<string, string>
  runSync<T>(name: string, attributes: EvidenceAttributes, callback: (operation: OperationScope) => T): T
  run<T>(name: string, attributes: EvidenceAttributes, callback: (operation: OperationScope) => T | Promise<T>, sourceStartedAt?: string, sourceEndedAt?: string): Promise<T>
  event(name: string, attributes?: EvidenceAttributes, error?: unknown, sourceAt?: string): void
}
