// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { createPageLease } from './page-lifecycle.js'

type Read<T> = (signal: AbortSignal) => Promise<T>

export function usePageRead<T>(read: Read<T>) {
  const [revision, setRevision] = useState(0)
  const [settled, setSettled] = useState<{ read: Read<T>; revision: number; result: T | Error }>()
  useEffect(() => {
    const lease = createPageLease()
    const finish = (result: T | Error) => {
      if (lease.active()) setSettled({ read, revision, result })
    }
    read(lease.signal()).then(finish, error => finish(error instanceof Error ? error : new Error(String(error))))
    return () => lease.dispose()
  }, [read, revision])
  return {
    result: settled?.read === read && settled.revision === revision ? settled.result : undefined,
    refresh: () => setRevision(value => value + 1),
  }
}
