// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'

const noopSubscribe = () => () => {}

export function useAvailableRegions(
  context: UiMountContext,
  targets: readonly string[],
): ReadonlySet<string> | undefined {
  const regions = context.regions
  const subscribe = useCallback(
    (listener: () => void) => (regions?.has && regions.subscribe ? regions.subscribe(listener) : noopSubscribe()),
    [regions],
  )
  const getSnapshot = useCallback(
    () => (regions?.has ? targets.filter(target => regions.has!(target)).join('\0') : null),
    [regions, targets],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  return useMemo(
    () => (snapshot === null ? undefined : new Set(snapshot ? snapshot.split('\0') : [])),
    [snapshot],
  )
}

export function useRegionAvailable(context: UiMountContext, target: string): boolean {
  const regions = context.regions
  const subscribe = useCallback(
    (listener: () => void) => (regions?.has && regions.subscribe ? regions.subscribe(listener) : noopSubscribe()),
    [regions],
  )
  const getSnapshot = useCallback(
    () => (regions?.has ? regions.has(target) : true),
    [regions, target],
  )
  return useSyncExternalStore(subscribe, getSnapshot)
}
