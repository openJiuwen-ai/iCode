// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SkillMarketEntry } from '../contract.js'

export type SkillInvoke = (request: { path: string; method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>

const envelope = (body: unknown): unknown => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('市场响应信封无效')
  const { code, message, msg, data } = body as { code?: unknown; message?: unknown; msg?: unknown; data?: unknown }
  if (code !== 0 && code !== 200) throw new Error(`市场返回错误：${typeof message === 'string' ? message : typeof msg === 'string' ? msg : String(code)}`)
  return data
}
const completed = (result: { status: number; body: unknown }) => {
  if (result.status !== 200) throw new Error(`市场请求失败（${result.status}）`)
  return envelope(result.body)
}

export async function querySkills(invoke: SkillInvoke, query: { keyword?: string; page: number; pageSize: number }): Promise<{ records: Array<Record<string, unknown>>; total: number }> {
  const body: Record<string, unknown> = { pageNum: query.page, pageSize: query.pageSize }
  if (query.keyword) body.keyword = query.keyword
  const data = await completed(await invoke({ path: '/api/mcpService/external/skills/v2/query', method: 'POST', body }))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('市场列表响应无效')
  const container = data as Record<string, unknown>
  const records = ['records', 'items', 'list', 'data'].map(key => container[key]).find(Array.isArray) as Array<Record<string, unknown>> | undefined
  if (!records) throw new Error('市场列表响应无效')
  const total = [container.total, container.totalCount].find(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) as number | undefined
  return { records, total: total ?? records.length }
}

export async function fetchSkillDetail(invoke: SkillInvoke, skillId: string, version?: string): Promise<Record<string, unknown>> {
  const query = version ? `&version=${encodeURIComponent(version)}` : ''
  const data = await completed(await invoke({ path: `/api/mcpService/external/skills/v1/get?skillId=${encodeURIComponent(skillId)}${query}` }))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('市场详情响应无效')
  return data as Record<string, unknown>
}

export async function fetchSkillDownloadLink(invoke: SkillInvoke, skillId: string, version: string): Promise<string> {
  const data = await completed(await invoke({ path: `/api/mcpService/external/skills/link/v1/get?skillId=${encodeURIComponent(skillId)}&version=${encodeURIComponent(version)}` })) as Record<string, unknown>
  const url = [data.downloadUrl, data.download_url].find((value): value is string => typeof value === 'string' && value.length > 0)
  if (!url) throw new Error('市场未提供该条目的制品下载链接')
  return url
}

export async function fetchSkillLatestVersion(invoke: SkillInvoke, skillId: string, recordId: string): Promise<string> {
  const pageSize = 50
  for (let page = 1; page <= 20; page++) {
    const { records, total } = await querySkills(invoke, { keyword: skillId, page, pageSize })
    const hit = records.find(record => typeof record.id === 'string' && record.id === recordId)
    if (hit) {
      const version = [hit.latestVersion, hit.version].find((value): value is string => typeof value === 'string' && value.length > 0)
      return version ?? '0.0.0'
    }
    if (page * pageSize >= total) break
  }
  throw new Error('该市场条目已下架，无法检查更新')
}

const loopback = (hostname: string) => ['127.0.0.1', '[::1]', 'localhost'].includes(hostname)
const allowedTarget = (url: string) => {
  const parsed = new URL(url)
  if (parsed.username || parsed.password || parsed.hash) return null
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && loopback(parsed.hostname)) return parsed
  return null
}

export async function downloadSkillArtifact(rawUrl: string, options: { limitBytes?: number; timeoutMs?: number } = {}): Promise<Buffer> {
  const limitBytes = options.limitBytes ?? 100 * 1024 * 1024
  let current = allowedTarget(rawUrl)
  if (!current) throw new Error('制品下载链接必须是 https 地址')
  for (let hop = 0; hop < 3; hop++) {
    let response: Awaited<ReturnType<typeof fetch>>
    try {
      response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(options.timeoutMs ?? 60_000) })
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause
      const reason = cause instanceof Error ? `${cause.message}${'code' in cause ? ` (${(cause as { code: string }).code})` : ''}` : String(cause ?? error)
      throw new Error(`制品下载失败：${reason}`)
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) throw new Error('制品下载重定向缺少目标地址')
      const next = allowedTarget(new URL(location, current).toString())
      if (!next) throw new Error('制品下载重定向目标必须是 https 地址')
      current = next
      continue
    }
    if (!response.ok || !response.body) throw new Error(`制品下载失败（${response.status}）`)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limitBytes) { await reader.cancel(); throw new Error(`制品超过大小限制（${Math.floor(limitBytes / 1024 / 1024)} MiB）`) }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    const bytes = Buffer.concat(chunks)
    if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('制品不是有效的 zip 文件')
    return bytes
  }
  throw new Error('制品下载重定向次数过多')
}

export function mapSkillEntry(record: Record<string, unknown>): SkillMarketEntry | undefined {
  if (typeof record.id !== 'string' || !record.id || typeof record.skillId !== 'string' || !record.skillId || typeof record.name !== 'string' || !record.name) return undefined
  const description = [record.description, record.latestDescription].find((value): value is string => typeof value === 'string' && value.length > 0)
  const version = [record.latestVersion, record.version].find((value): value is string => typeof value === 'string' && value.length > 0)
  const publisher = [record.publisher, record.owner].find((value): value is string => typeof value === 'string' && value.length > 0)
  return {
    id: record.id,
    skillId: record.skillId,
    name: record.name,
    ...(description ? { description } : {}),
    version: version ?? '0.0.0',
    ...(publisher ? { publisher } : {}),
    ...(typeof record.updateTime === 'string' && record.updateTime ? { updatedAt: record.updateTime } : {}),
  }
}
