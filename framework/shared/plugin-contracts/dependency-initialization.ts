// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from './calls.js'

export interface DependencyInitializationConfig { version: 1; providers: string[] }
export interface DependencyInitializationService {
  initializeDependencies?(call: CallBusinessPlugin, signal: AbortSignal): Promise<void>
  initializeFromDependency?(input: unknown, caller: { componentId: string }, signal: AbortSignal): Promise<unknown>
  expectInitializers?(providers: string[], signal: AbortSignal): Promise<void>
}
