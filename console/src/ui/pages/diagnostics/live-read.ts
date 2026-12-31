// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { createPageLease } from '../../shell/page-lifecycle.js'

type Read<T> = (signal: AbortSignal) => Promise<T>

export function followDiagnostics<T>(read: Read<T>, publish: (result: T | Error) => void,
  intervalMs: number, page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>) {
  let lease: ReturnType<typeof createPageLease> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(timer)
    lease?.dispose()
  }
  const load = async () => {
    stop()
    if (intervalMs && page.hidden) return
    const current = createPageLease()
    lease = current
    const finish = (result: T | Error) => {
      if (!current.active()) return
      stop()
      publish(result)
      if (intervalMs) timer = setTimeout(load, intervalMs)
    }
    if (intervalMs) timer = setTimeout(() => finish(new Error('更新超时，当前状态未知')), Math.max(intervalMs, 10_000))
    try {
      const result = await read(current.signal())
      finish(result)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  }
  void load()
  if (intervalMs) page.addEventListener('visibilitychange', load)
  return () => {
    page.removeEventListener('visibilitychange', load)
    stop()
  }
}

export function useDiagnosticRead<T>(read: Read<T>, intervalMs: number | null) {
  const [revision, setRevision] = useState(0)
  const [settled, setSettled] = useState<{ read: Read<T>; result: T | Error }>()
  useEffect(() => intervalMs === null ? undefined : followDiagnostics(read, result => setSettled({ read, result }), intervalMs, document),
    [read, revision, intervalMs])
  return {
    result: settled?.read === read ? settled.result : undefined,
    refresh: () => setRevision(value => value + 1),
  }
}
