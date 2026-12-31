// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ExecutionFence {
  readonly key: string
  assertCurrent(): Promise<void>
}

export interface PluginExecution {
  readonly signal: AbortSignal
  readonly deadline: number
  readonly fence: ExecutionFence
  abort(reason?: unknown): void
  assertActive(): void
  remaining(): number
  onFinish(owner: object, cleanup: () => Promise<void>): void
  wait<T>(work: Promise<T>): Promise<T>
  finish(): Promise<void>
  settled(): Promise<void>
}
