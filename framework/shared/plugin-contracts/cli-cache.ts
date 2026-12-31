// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_OPERATION_CACHE_ENTRIES = 1024

export interface CliOperationCache {
  get(operationId: string): { fingerprint: string; value: unknown } | undefined
  set(operationId: string, entry: { fingerprint: string; value: unknown }): void
}

export function createCliOperationCache(): CliOperationCache {
  const entries = new Map<string, { fingerprint: string; value: unknown }>()
  return {
    get: operationId => entries.get(operationId),
    set(operationId, entry) {
      if (!entries.has(operationId) && entries.size >= MAX_OPERATION_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      entries.set(operationId, entry)
    },
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item)
}
