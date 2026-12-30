// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

export const acquireBuiltinSkillLock = (path: string) => acquireFileLock(path, { waitMs: 2_000 })

export function createBuiltinSkillSync(run: (signal: AbortSignal) => Promise<unknown>, failed: (error: unknown) => void, delays = [1000, 5000, 30000]) {
  let active: Promise<void> | undefined
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let closed = false
  let retries = 0
  const start = () => {
    if (closed || active || timer || !pending) return
    pending = false
    const current = new AbortController(); controller = current
    active = Promise.resolve().then(async () => {
      try { current.signal.throwIfAborted(); await run(current.signal); current.signal.throwIfAborted(); retries = 0 }
      catch (error) {
        if (current.signal.aborted && error === current.signal.reason) return
        failed(error)
        if (current.signal.aborted || (error as NodeJS.ErrnoException)?.code === 'EXDEV') return
        const retry = retries < delays.length, eventAtLimit = !retry && pending && delays.length > 0
        pending = false
        if (!closed && (retry || eventAtLimit)) {
          const delay = delays[retry ? retries++ : delays.length - 1]!
          timer = setTimeout(() => { timer = undefined; pending = true; start() }, delay); timer.unref()
        }
      }
    }).finally(() => { if (controller === current) controller = undefined; active = undefined; start() })
  }
  const cancel = () => { pending = false; retries = 0; if (timer) clearTimeout(timer); timer = undefined; controller?.abort() }
  return {
    request() { if (closed) return; if (!active && !timer) retries = 0; pending = true; start() },
    cancel,
    async close() { closed = true; cancel(); await active },
  }
}
