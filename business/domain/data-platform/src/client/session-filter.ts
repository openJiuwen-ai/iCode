// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface FilterableSession {
  sessionId: string
  directory?: string
  workingDirectory?: string
  modelId?: string
  excerpt: string
}

export function matchSession(row: FilterableSession, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return true
  const compactId = row.sessionId.toLowerCase().replace(/-/g, '')
  const compactDirectory = (row.directory ?? '').toLowerCase()
  const title = [row.excerpt, row.workingDirectory, row.modelId].join(' ').toLowerCase()
  return terms.every(term => {
    const compact = term.replace(/-/g, '')
    return (compact !== '' && (compactId.includes(compact) || compactDirectory.includes(compact))) || title.includes(term)
  })
}

export interface SessionPageSlice<T> {
  items: T[]
  page: number
  pageCount: number
  start: number
  pageSize: number
}

export function paginateSessions<T>(rows: readonly T[], options: { open: boolean; page: number; compactLimit: number; pageSize: number }): SessionPageSlice<T> {
  const pageSize = options.open ? options.pageSize : options.compactLimit
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.min(Math.max(options.page, 0), pageCount - 1)
  const start = page * pageSize
  return { items: rows.slice(start, start + pageSize), page, pageCount, start, pageSize }
}

export interface StorageProbe {
  detected: boolean
  configuredRoot?: string
}

export function storageWarning(input: { storage: StorageProbe; probed: readonly string[] }): string | undefined {
  if (input.storage.detected) return undefined
  if (input.storage.configuredRoot !== undefined) {
    return `配置的 iCode 会话根不可用：${input.storage.configuredRoot}。请核对路径后点「检测目录」。`
  }
  const searched = input.probed.length ? input.probed.join('、') : '平台默认位置'
  return `没有探测到 iCode 会话存储（依次找过：${searched}）。请填写 iCode 存储目录后点「检测目录」。`
}
