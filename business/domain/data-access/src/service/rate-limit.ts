// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { positiveInteger } from './env.js'

const rateLimited = () => Object.assign(new Error('rate_limited: too many data-access requests, retry later'), { status: 429 })

export interface RateLimiter {
  check(subject: string): void
}

const WINDOW_MS = 60_000
const MAX_SUBJECTS = 10_000

export function createRateLimiter(): RateLimiter {
  const limit = positiveInteger('ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN', 120)
  const windows = new Map<string, { start: number; count: number }>()
  return {
    check(subject: string) {
      const now = Date.now()
      if (windows.size > MAX_SUBJECTS) {
        for (const [key, window] of windows) {
          if (now - window.start >= WINDOW_MS) windows.delete(key)
        }
      }
      const window = windows.get(subject)
      if (!window || now - window.start >= WINDOW_MS) {
        windows.set(subject, { start: now, count: 1 })
        return
      }
      window.count += 1
      if (window.count > limit) throw rateLimited()
    },
  }
}
