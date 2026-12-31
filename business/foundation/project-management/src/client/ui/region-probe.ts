// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, useSyncExternalStore } from 'react'
import type { UiMountContext, UiRegionTab } from '@icode-teams/plugin-sdk/ui'

const EMPTY_TABS: readonly UiRegionTab[] = Object.freeze([])
const noopSubscribe = () => () => {}

export function useRegionPresent(context: UiMountContext, target: string, fallback = true): boolean {
  const regions = context.regions
  const store = useMemo(() => {
    if (!regions?.has) {
      return { subscribe: noopSubscribe, read: () => fallback }
    }
    if (regions.observe) {
      return regions.observe(target)
    }
    const subscribe = regions.subscribe ? (listener: () => void) => regions.subscribe!(listener) : noopSubscribe
    return { subscribe, read: () => Boolean(regions.has!(target)) }
  }, [regions, target, fallback])
  return useSyncExternalStore(store.subscribe, store.read)
}

export function useRegionTabs(context: UiMountContext, target: string): readonly UiRegionTab[] {
  const regions = context.regions
  const store = useMemo(() => {
    if (!regions?.tabs) {
      return { subscribe: noopSubscribe, read: () => EMPTY_TABS }
    }
    return regions.tabs(target)
  }, [regions, target])
  return useSyncExternalStore(store.subscribe, store.read)
}
