// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function skillMarketCache(ttlMs = 60_000, max = 50) {
  const entries = new Map<string, { at: number; value: unknown }>()
  return {
    get<T>(key: string): T | undefined {
      const hit = entries.get(key)
      if (!hit) return undefined
      if (Date.now() - hit.at > ttlMs) { entries.delete(key); return undefined }
      return hit.value as T
    },
    set(key: string, value: unknown) {
      if (entries.size >= max) entries.delete(entries.keys().next().value!)
      entries.set(key, { at: Date.now(), value })
    },
    clear() { entries.clear() },
  }
}
