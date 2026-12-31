// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export function canonical(value: unknown): string {
  let size = 0
  const add = (s: string) => { size += s.length; if (size > 2097152) throw new Error('canonical data exceeds limit'); return s }
  const encode = (v: unknown, depth: number): string => {
    if (depth > 80) throw new Error('canonical nesting exceeds limit')
    if (Array.isArray(v)) return add('[') + v.map(x => encode(x, depth + 1)).join(add(',')) + add(']')
    if (v !== null && typeof v === 'object') return add('{') + Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => add(JSON.stringify(k) + ':') + encode(x, depth + 1)).join(add(',')) + add('}')
    const encoded = JSON.stringify(v)
    if (encoded === undefined) throw new Error('canonical data must be JSON')
    return add(encoded)
  }
  return encode(value, 0)
}
