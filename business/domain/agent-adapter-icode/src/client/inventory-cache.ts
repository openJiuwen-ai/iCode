// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChrysConfigurationTarget } from '@icode-teams/internal-agent-domain/chrys-configuration'

interface Settled<T> { at: number; value: T }

export interface Cache<T> {
  read(key: string, fresh: boolean, load: () => Promise<T>): Promise<T>
  invalidate(): void
}

export function createCache<T>(ttlMs = 60_000): Cache<T> {
  const settled = new Map<string, Settled<T>>()
  const flights = new Map<string, Promise<T>>()
  let generation = 0
  return {
    async read(key, fresh, load) {
      if (fresh) settled.delete(key)
      if (!fresh) {
        const flight = flights.get(key)
        if (flight) return await flight
        const cached = settled.get(key)
        if (cached && Date.now() - cached.at < ttlMs) return cached.value
      }
      const started = generation
      const pending:Promise<T> = Promise.resolve().then(load).then(value => {
          if (started === generation && flights.get(key) === pending) settled.set(key, { at: Date.now(), value })
          return value
      }).finally(() => { if (flights.get(key) === pending) flights.delete(key) })
      flights.set(key, pending)
      return await pending
    },
    invalidate() { generation++; settled.clear(); flights.clear() },
  }
}

export const cacheKey = (target: ChrysConfigurationTarget, cwd: string | undefined, readMode?: 'file') =>
  JSON.stringify([target.entry, target.target, target.configRoot, target.version, target.runtimeBindingDigest ?? null, cwd ?? null, readMode ?? 'native'])
