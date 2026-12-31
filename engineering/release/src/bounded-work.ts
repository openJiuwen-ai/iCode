// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export async function forEachReleaseItem<T>(items: readonly T[], action: (item: T) => Promise<void>, concurrency = 4): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('positive artifact concurrency required')
  let next = 0, failed = false
  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && next < items.length) {
      const item = items[next++]!
      try { await action(item) } catch (error) { failed = true; throw error }
    }
  }))
  const failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}
