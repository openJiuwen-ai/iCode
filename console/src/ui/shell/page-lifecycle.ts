// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PageLease {
  active(): boolean
  signal(): AbortSignal
  dispose(): void
}

export function createPageLease(): PageLease {
  const controller = new AbortController()
  let active = true
  return {
    active: () => active,
    signal: () => controller.signal,
    dispose() {
      if (!active) return
      active = false
      controller.abort()
    },
  }
}
