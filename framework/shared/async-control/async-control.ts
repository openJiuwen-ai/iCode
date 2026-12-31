// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface SingleFlight<T, Args extends unknown[] = []> {
  run(...args: Args): Promise<T>
  isRunning(): boolean
}

export function createSingleFlight<T, Args extends unknown[] = []>(
  fn: (...args: Args) => Promise<T>,
): SingleFlight<T, Args> {
  let inflight: Promise<T> | undefined
  let starting = false
  return {
    run(...args: Args): Promise<T> {
      if (inflight) return inflight
      starting = true
      let work: Promise<T>
      try {
        work = Promise.resolve(fn(...args))
      } catch (error) {
        starting = false
        return Promise.reject(error)
      }
      const tracked = work.finally(() => {
        if (inflight === tracked) inflight = undefined
      })
      inflight = tracked
      starting = false
      return tracked
    },
    isRunning(): boolean {
      return starting || inflight !== undefined
    },
  }
}

export interface LatestGuard {
  next(): number
  isCurrent(token: number): boolean
  invalidate(): void
}

export function createLatestGuard(): LatestGuard {
  let generation = 0
  let active: number | undefined
  return {
    next(): number {
      generation += 1
      active = generation
      return active
    },
    isCurrent(token: number): boolean {
      return active !== undefined && token === active
    },
    invalidate(): void {
      active = undefined
    },
  }
}

export function normalizeLockKey(key: string): string {
  let normalized = key.replaceAll('\\', '/')
  if (/^[A-Z]:\//.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1)
  }
  const uncPrefix = normalized.startsWith('//') ? '//' : ''
  const rest = uncPrefix ? normalized.slice(2) : normalized
  normalized = uncPrefix + rest.replace(/\/{2,}/g, '/')
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized) && normalized !== '//') {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

export interface KeyedMutex {
  acquire(key: string): Promise<() => void>
  tryAcquire(key: string): () => void
  run<T>(key: string, fn: () => Promise<T> | T): Promise<T>
  tryRun<T>(key: string, fn: () => Promise<T> | T): Promise<T>
  isLocked(key: string): boolean
}

export function createKeyedMutex(normalize: (key: string) => string = normalizeLockKey): KeyedMutex {
  const held = new Set<string>()
  const waiters = new Map<string, Array<() => void>>()

  const makeRelease = (normalized: string): () => void => {
    let released = false
    return () => {
      if (released) return
      released = true
      const queue = waiters.get(normalized)
      if (queue && queue.length > 0) {
        const next = queue.shift()!
        if (queue.length === 0) waiters.delete(normalized)
        next()
      } else {
        held.delete(normalized)
      }
    }
  }

  const acquire = async (key: string): Promise<() => void> => {
    const normalized = normalize(key)
    if (!held.has(normalized)) {
      held.add(normalized)
      return makeRelease(normalized)
    }
    await new Promise<void>(resolve => {
      let queue = waiters.get(normalized)
      if (!queue) {
        queue = []
        waiters.set(normalized, queue)
      }
      queue.push(resolve)
    })
    return makeRelease(normalized)
  }

  const tryAcquire = (key: string): () => void => {
    const normalized = normalize(key)
    if (held.has(normalized)) {
      throw new Error(`client operation lock failed: ${key} is already locked`)
    }
    held.add(normalized)
    return makeRelease(normalized)
  }

  const run = async <T>(key: string, fn: () => Promise<T> | T): Promise<T> => {
    const release = await acquire(key)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const tryRun = async <T>(key: string, fn: () => Promise<T> | T): Promise<T> => {
    const release = tryAcquire(key)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const isLocked = (key: string): boolean => held.has(normalize(key))

  return { acquire, tryAcquire, run, tryRun, isLocked }
}

const processMutex = createKeyedMutex(normalizeLockKey)

export const acquireProcessLock = (path: string): Promise<() => void> => processMutex.acquire(path)
export const tryAcquireProcessLock = (path: string): () => void => processMutex.tryAcquire(path)
export const withProcessLock = <T>(path: string, fn: () => Promise<T> | T): Promise<T> => processMutex.run(path, fn)
export const tryWithProcessLock = <T>(path: string, fn: () => Promise<T> | T): Promise<T> => processMutex.tryRun(path, fn)
