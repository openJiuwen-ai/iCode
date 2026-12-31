// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type MarketInvoke = (request: { path: string; method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>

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

export async function queryMcps(invoke: MarketInvoke, query: { keyword?: string; page: number; pageSize: number }): Promise<{ records: Array<Record<string, unknown>>; total: number }> {
  const body: Record<string, unknown> = { pageNum: query.page, pageSize: query.pageSize }
  if (query.keyword) body.keyWord = query.keyword
  const data = await completed(await invoke({ path: '/api/mcpService/external/v2/mcps/query', method: 'POST', body }))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('市场列表响应无效')
  const container = data as Record<string, unknown>
  const records = ['records', 'items', 'list', 'data'].map(key => container[key]).find(Array.isArray) as Array<Record<string, unknown>> | undefined
  if (!records) throw new Error('市场列表响应无效')
  const total = [container.total, container.totalCount].find(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) as number | undefined
  return { records, total: total ?? records.length }
}

export async function fetchMcpDetail(invoke: MarketInvoke, id: string, publisherId: string, version?: string): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({ publisherId })
  if (version) query.set('version', version)
  const data = await completed(await invoke({ path: `/api/external/v1/mcps/${encodeURIComponent(id)}/detail?${query.toString()}` }))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('市场详情响应无效')
  return data as Record<string, unknown>
}
