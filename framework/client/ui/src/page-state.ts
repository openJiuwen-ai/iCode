// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState, type Dispatch, type SetStateAction } from 'react'
export function usePageState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    const saved = sessionStorage.getItem(`ui.page.${key}`)
    return saved === null ? initial : JSON.parse(saved) as T
  })
  const update: Dispatch<SetStateAction<T>> = next => setValue(previous => {
    const value = typeof next === 'function' ? (next as (previous: T) => T)(previous) : next
    sessionStorage.setItem(`ui.page.${key}`, JSON.stringify(value))
    return value
  })
  return [value, update]
}
