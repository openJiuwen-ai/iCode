// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationPort, ResourceCategory } from './configuration-contract.js'

export type ConfigurationRoute =
  | { kind: 'shared' }
  | { kind: 'native' }
  | { kind: 'empty'; reason: string; explicit: boolean }

const FALLBACK = '当前工具不支持此配置类别。'

export function routeConfiguration(
  port: Pick<ConfigurationPort, 'categories' | 'nativeOnly' | 'unavailableReason'>,
  category: ResourceCategory,
): ConfigurationRoute {
  if ((port.categories as readonly string[]).includes(category)) return { kind: 'shared' }
  if ((port.nativeOnly as readonly string[] | undefined)?.includes(category)) return { kind: 'native' }
  const reason = port.unavailableReason?.(category)
  return reason ? { kind: 'empty', reason, explicit: true } : { kind: 'empty', reason: FALLBACK, explicit: false }
}
