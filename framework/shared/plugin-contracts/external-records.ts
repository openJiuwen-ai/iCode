// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const EXTERNAL_RECORDS_CAPABILITY = 'external-records-v1' as const

export const EXTERNAL_RECORDS_DISPATCH_ACTIONS = [
  'datasource.describe',
  'datasource.sources',
  'datasource.items.list',
  'datasource.items.get',
  'datasource.items.section',
] as const

export type ExternalRecordsDispatchAction = typeof EXTERNAL_RECORDS_DISPATCH_ACTIONS[number]

export const EXTERNAL_RECORDS_ERROR_CODES = {
  notFound: 'datasource-not-found',
  responseTooLarge: 'datasource-response-too-large',
  incompatible: 'datasource-incompatible',
  unavailable: 'datasource-unavailable',
  invalidResponse: 'datasource-invalid-response',
  invalidInput: 'invalid-input',
  gatewayError: 'datasource-gateway-error',
  error: 'datasource-error',
} as const

export type ExternalRecordsErrorCode = typeof EXTERNAL_RECORDS_ERROR_CODES[keyof typeof EXTERNAL_RECORDS_ERROR_CODES]

export interface ExternalRecordsError extends Error {
  status: number
  code: ExternalRecordsErrorCode
}

export function externalRecordsError(status: number, code: ExternalRecordsErrorCode, message: string): ExternalRecordsError {
  return Object.assign(new Error(message), { status, code })
}

export function externalRecordNotFound(key: string): ExternalRecordsError {
  return externalRecordsError(404, EXTERNAL_RECORDS_ERROR_CODES.notFound, `external record not found: ${key}`)
}

export function externalRecordsResponseTooLarge(message = 'external record response exceeds the 4 MiB budget'): ExternalRecordsError {
  return externalRecordsError(413, EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge, message)
}

export interface ExternalSourceMatchRule {
  keyPrefixes?: string[]
  urlHosts?: string[]
}

export interface ExternalSourceView {
  key: string
  label: string
  default?: boolean
}

export interface ExternalSourceSection {
  key: string
  label: string
}

export type ExternalSourceFacetKind = 'text' | 'enum' | 'tags' | 'date' | 'badge'
export type ExternalSourceFacetTone = 'neutral' | 'info' | 'warning' | 'error' | 'success'

export interface ExternalSourceFacet {
  key: string
  label: string
  kind: ExternalSourceFacetKind
  value: string | string[]
  tone?: ExternalSourceFacetTone
  showInList?: boolean
  filterable?: boolean
}

export interface ExternalSourceColumn {
  key: string
  label: string
  filterable?: boolean
}

export interface ExternalSourceDescriptor {
  displayName: string
  itemLabel: string
  match: ExternalSourceMatchRule
  views?: ExternalSourceView[]
  sections?: ExternalSourceSection[]
  listColumns?: ExternalSourceColumn[]
}

export type ExternalAuthSourceStatus = 'authenticated' | 'anonymous' | 'expired' | 'error' | string

export interface ExternalAuthSource {
  key: string
  name: string
  status: ExternalAuthSourceStatus
}

export interface ExternalRecordBadge {
  text: string
  tone?: 'neutral' | 'warning' | 'error'
}

export interface ExternalRecordSummary {
  key: string
  title: string
  url: string
  status?: string
  badge?: ExternalRecordBadge
  subtitle?: string
  owner?: string
  facets?: ExternalSourceFacet[]
}

export interface ExternalRecordDetail extends ExternalRecordSummary {
  attributes: Array<{ label: string; value: string }>
}

export interface ExternalSectionItem {
  id: string
  title?: string
  body?: string
  author?: string
  timestamp?: string
  url?: string
  meta?: string
}

export interface ExternalRecordPage<T> {
  items: T[]
  pageIndex: number
  pageSize: number
  total?: number
  hasMore: boolean
}

export interface ExternalLoginRequired {
  state: 'login-required'
  sourceKey: string
}

export type ExternalDescribeResult = { state: 'ok'; descriptor: ExternalSourceDescriptor }
export type ExternalSourcesResult = { state: 'ok'; sources: ExternalAuthSource[] }
export type ExternalRecordListResult = { state: 'ok'; page: ExternalRecordPage<ExternalRecordSummary> } | ExternalLoginRequired
export type ExternalRecordGetResult = { state: 'ok'; item: ExternalRecordDetail } | ExternalLoginRequired
export type ExternalSectionResult = { state: 'ok'; page: ExternalRecordPage<ExternalSectionItem> } | ExternalLoginRequired

export type ExternalRecordsProviderRequest =
  | { action: 'datasource.describe' }
  | { action: 'datasource.sources' }
  | { action: 'datasource.items.list'; sourceKey: string; view?: string; query?: string; pageIndex?: number; pageSize?: number }
  | { action: 'datasource.items.get'; sourceKey: string; key: string }
  | { action: 'datasource.items.section'; sourceKey: string; key: string; sectionKey: string; pageIndex?: number; pageSize?: number }

const RECORD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SECTION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const FACET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const KEY_PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]{1,15}$/
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const FACET_KINDS = new Set<string>(['text', 'enum', 'tags', 'date', 'badge'])
const FACET_TONES = new Set<string>(['neutral', 'info', 'warning', 'error', 'success'])

export function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
}

export function isValidExternalRecordKey(value: string): boolean {
  return RECORD_KEY_RE.test(value)
}

export function isValidExternalSectionKey(value: string): boolean {
  return SECTION_KEY_RE.test(value)
}

export function isValidKeyPrefix(prefix: string): boolean {
  return KEY_PREFIX_RE.test(prefix)
}

export function isValidMatchHost(host: string): boolean {
  return host.length <= 253 && HOST_RE.test(host.toLowerCase())
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, `外部数据源返回格式无效（${label}）`)
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function parseNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, `外部数据源返回了无效的 ${label}`)
  }
  return value
}

function asSafeUrl(value: unknown): string {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源返回了无效的 URL 类型')
  }
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (!URL.canParse(trimmed)) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源返回了格式无效的 URL')
  }
  const parsed = new URL(trimmed)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源返回了不受支持的 URL 协议或凭据')
  }
  return parsed.href
}

function parseLoginRequired(value: Record<string, unknown>, fallbackSourceKey: string): ExternalLoginRequired | null {
  if (value.state !== 'login-required') return null
  const sourceKey = typeof value.sourceKey === 'string' && value.sourceKey.trim() ? value.sourceKey.trim() : fallbackSourceKey
  return { state: 'login-required', sourceKey }
}

function parseAuthSource(raw: unknown): ExternalAuthSource {
  const row = asRecord(raw, 'source')
  const key = asString(row.key).trim()
  if (!key) throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源鉴权源缺少 key')
  return {
    key,
    name: asString(row.name, key),
    status: asString(row.status, 'anonymous'),
  }
}

function parseBadge(raw: unknown): ExternalRecordBadge | undefined {
  if (raw === undefined || raw === null) return undefined
  const row = asRecord(raw, 'badge')
  const text = asString(row.text).trim()
  if (!text) return undefined
  const tone = row.tone === 'warning' || row.tone === 'error' || row.tone === 'neutral' ? row.tone : undefined
  return { text, ...(tone ? { tone } : {}) }
}

export function checkedExternalSourceFacets(raw: unknown, errorCode: ExternalRecordsErrorCode = EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, status = 502): ExternalSourceFacet[] {
  if (!Array.isArray(raw) || raw.length > 16) {
    throw externalRecordsError(status, errorCode, '外部源属性 facets 必须为最多 16 项的数组')
  }
  const seen = new Set<string>()
  const output: ExternalSourceFacet[] = []
  for (const entry of raw) {
    const row = asRecord(entry, 'facet')
    const key = typeof row.key === 'string' ? row.key.trim() : ''
    const label = typeof row.label === 'string' ? row.label.trim() : ''
    if (!key || !FACET_KEY_RE.test(key) || seen.has(key) || !label || label.length > 64) {
      throw externalRecordsError(status, errorCode, '外部源属性 facet 的 key 或 label 无效')
    }
    if (typeof row.kind !== 'string' || !FACET_KINDS.has(row.kind)) {
      throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的 kind 无效`)
    }
    const kind = row.kind as ExternalSourceFacetKind
    let value: string | string[]
    if (kind === 'tags') {
      if (!Array.isArray(row.value) || row.value.length > 20) {
        throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的标签值无效`)
      }
      const tags: string[] = []
      const seenTags = new Set<string>()
      for (const item of row.value) {
        if (typeof item !== 'string') throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的标签项必须为字符串`)
        const trimmed = item.trim()
        if (!trimmed || trimmed.length > 64 || [...trimmed].some(ch => ch.charCodeAt(0) < 32)) {
          throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的标签项格式无效`)
        }
        if (!seenTags.has(trimmed)) { seenTags.add(trimmed); tags.push(trimmed) }
      }
      value = tags
    } else {
      if (typeof row.value !== 'string' || row.value.length > 256 || [...row.value].some(ch => ch.charCodeAt(0) < 32)) {
        throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的值无效`)
      }
      const trimmed = row.value.trim()
      if (kind === 'date' && trimmed && !isValidIsoCalendarDate(trimmed)) {
        throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的日期格式无效（应为 YYYY-MM-DD）`)
      }
      value = trimmed
    }
    if (row.tone !== undefined && (typeof row.tone !== 'string' || !FACET_TONES.has(row.tone))) {
      throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的 tone 无效`)
    }
    if (row.showInList !== undefined && typeof row.showInList !== 'boolean') {
      throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的 showInList 必须为布尔值`)
    }
    if (row.filterable !== undefined && typeof row.filterable !== 'boolean') {
      throw externalRecordsError(status, errorCode, `外部源属性 ${key} 的 filterable 必须为布尔值`)
    }
    seen.add(key)
    output.push({
      key,
      label,
      kind,
      value,
      ...(row.tone !== undefined ? { tone: row.tone as ExternalSourceFacetTone } : {}),
      ...(row.showInList !== undefined ? { showInList: row.showInList } : {}),
      ...(row.filterable !== undefined ? { filterable: row.filterable } : {}),
    })
  }
  return output
}

function parseRecordSummary(raw: unknown): ExternalRecordSummary {
  const row = asRecord(raw, 'item')
  const key = asString(row.key).trim()
  if (!key) throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录缺少 key')
  const badge = parseBadge(row.badge)
  const status = asString(row.status).trim()
  const subtitle = asString(row.subtitle).trim()
  const owner = asString(row.owner).trim()
  const facets = row.facets !== undefined ? checkedExternalSourceFacets(row.facets) : undefined
  return {
    key,
    title: asString(row.title),
    url: asSafeUrl(row.url),
    ...(status ? { status } : {}),
    ...(badge ? { badge } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(owner ? { owner } : {}),
    ...(facets ? { facets } : {}),
  }
}

function parseRecordDetail(raw: unknown): ExternalRecordDetail {
  const summary = parseRecordSummary(raw)
  const row = asRecord(raw, 'item-detail')
  const attributes: Array<{ label: string; value: string }> = []
  if (row.attributes !== undefined) {
    if (!Array.isArray(row.attributes)) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录详情 attributes 格式无效')
    }
    for (const entry of row.attributes) {
      const item = asRecord(entry, 'attribute')
      const label = asString(item.label).trim()
      if (!label) continue
      const rawValue = item.value
      if (typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean') {
        attributes.push({ label, value: String(rawValue) })
      }
    }
  }
  return { ...summary, attributes }
}

function parseSectionItem(raw: unknown): ExternalSectionItem {
  const row = asRecord(raw, 'section-item')
  const id = asString(row.id).trim()
  const title = asString(row.title)
  const body = asString(row.body)
  const author = asString(row.author)
  const timestamp = asString(row.timestamp)
  const url = asSafeUrl(row.url)
  const meta = asString(row.meta)
  return {
    id,
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(author ? { author } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(url ? { url } : {}),
    ...(meta ? { meta } : {}),
  }
}

export function checkedExternalSourceDescriptor(raw: unknown): ExternalSourceDescriptor {
  const row = asRecord(raw, 'descriptor')
  const displayName = asString(row.displayName).trim()
  const itemLabel = asString(row.itemLabel).trim()
  if (!displayName || displayName.length > 64 || !itemLabel || itemLabel.length > 32) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源描述缺少有效的 displayName 或 itemLabel')
  }
  const matchRow = asRecord(row.match, 'descriptor.match')
  let keyPrefixes: string[] | undefined
  if (matchRow.keyPrefixes !== undefined) {
    if (!Array.isArray(matchRow.keyPrefixes) || matchRow.keyPrefixes.length > 16) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 match.keyPrefixes 无效')
    }
    keyPrefixes = matchRow.keyPrefixes.map(item => {
      if (typeof item !== 'string' || !isValidKeyPrefix(item.trim())) {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 match.keyPrefixes 项无效')
      }
      return item.trim().toUpperCase()
    })
  }
  let urlHosts: string[] | undefined
  if (matchRow.urlHosts !== undefined) {
    if (!Array.isArray(matchRow.urlHosts) || matchRow.urlHosts.length > 16) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 match.urlHosts 无效')
    }
    urlHosts = matchRow.urlHosts.map(item => {
      if (typeof item !== 'string' || !isValidMatchHost(item.trim())) {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 match.urlHosts 项无效')
      }
      return item.trim().toLowerCase()
    })
  }
  if (!keyPrefixes?.length && !urlHosts?.length) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 match 至少需要 keyPrefixes 或 urlHosts 之一')
  }

  let views: ExternalSourceView[] | undefined
  if (row.views !== undefined) {
    if (!Array.isArray(row.views) || row.views.length > 32) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 views 格式无效')
    }
    const seen = new Set<string>()
    views = row.views.map(item => {
      const v = asRecord(item, 'view')
      const key = asString(v.key).trim()
      const label = asString(v.label).trim()
      if (!key || key.length > 64 || !label || label.length > 64 || seen.has(key)) {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 view 项无效')
      }
      seen.add(key)
      return { key, label, ...(v.default === true ? { default: true } : {}) }
    })
  }

  let sections: ExternalSourceSection[] | undefined
  if (row.sections !== undefined) {
    if (!Array.isArray(row.sections) || row.sections.length > 16) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 sections 格式无效')
    }
    const seen = new Set<string>()
    sections = row.sections.map(item => {
      const s = asRecord(item, 'section')
      const key = asString(s.key).trim()
      const label = asString(s.label).trim()
      if (!key || !SECTION_KEY_RE.test(key) || !label || label.length > 64 || seen.has(key)) {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 section 项无效')
      }
      seen.add(key)
      return { key, label }
    })
  }

  let listColumns: ExternalSourceColumn[] | undefined
  if (row.listColumns !== undefined) {
    if (!Array.isArray(row.listColumns) || row.listColumns.length > 12) {
      throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 listColumns 格式无效')
    }
    const seen = new Set<string>()
    listColumns = row.listColumns.map(item => {
      const col = asRecord(item, 'listColumn')
      const key = asString(col.key).trim()
      const label = asString(col.label).trim()
      if (!key || !FACET_KEY_RE.test(key) || !label || label.length > 64 || seen.has(key)) {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 listColumn 项无效')
      }
      if (col.filterable !== undefined && typeof col.filterable !== 'boolean') {
        throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源 listColumn.filterable 必须为布尔值')
      }
      seen.add(key)
      return { key, label, ...(col.filterable !== undefined ? { filterable: col.filterable } : {}) }
    })
  }

  return {
    displayName,
    itemLabel,
    match: {
      ...(keyPrefixes?.length ? { keyPrefixes } : {}),
      ...(urlHosts?.length ? { urlHosts } : {}),
    },
    ...(views?.length ? { views } : {}),
    ...(sections?.length ? { sections } : {}),
    ...(listColumns?.length ? { listColumns } : {}),
  }
}

export function checkedExternalDescribeResponse(raw: unknown): ExternalDescribeResult {
  const response = asRecord(raw, 'datasource.describe')
  if (response.state !== 'ok') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源描述状态无效')
  }
  return { state: 'ok', descriptor: checkedExternalSourceDescriptor(response.descriptor) }
}

export function checkedExternalSourcesResponse(raw: unknown): ExternalSourcesResult {
  const response = asRecord(raw, 'datasource.sources')
  if (response.state !== 'ok' || !Array.isArray(response.sources)) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部数据源鉴权源响应格式无效')
  }
  return { state: 'ok', sources: response.sources.map(parseAuthSource) }
}

export function checkedExternalRecordListResponse(raw: unknown, pageIndex: number, pageSize: number, fallbackSourceKey: string): ExternalRecordListResult {
  const response = asRecord(raw, 'datasource.items.list')
  const login = parseLoginRequired(response, fallbackSourceKey)
  if (login) return login
  if (response.state !== 'ok') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录列表响应状态无效')
  }
  const pageRow = asRecord(response.page, 'page')
  if (!Array.isArray(pageRow.items) || typeof pageRow.hasMore !== 'boolean') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录列表响应缺少有效的 items 或 hasMore')
  }
  const items = pageRow.items.map(parseRecordSummary)
  const total = pageRow.total === undefined ? undefined : parseNonNegativeInt(pageRow.total, 'total')
  return {
    state: 'ok',
    page: { items, pageIndex, pageSize, ...(total !== undefined ? { total } : {}), hasMore: pageRow.hasMore },
  }
}

export function checkedExternalRecordGetResponse(raw: unknown, fallbackSourceKey: string): ExternalRecordGetResult {
  const response = asRecord(raw, 'datasource.items.get')
  const login = parseLoginRequired(response, fallbackSourceKey)
  if (login) return login
  if (response.state !== 'ok') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录详情状态无效')
  }
  return { state: 'ok', item: parseRecordDetail(response.item) }
}

export function checkedExternalSectionResponse(raw: unknown, pageIndex: number, pageSize: number, fallbackSourceKey: string): ExternalSectionResult {
  const response = asRecord(raw, 'datasource.items.section')
  const login = parseLoginRequired(response, fallbackSourceKey)
  if (login) return login
  if (response.state !== 'ok') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录扩展区响应状态无效')
  }
  const pageRow = asRecord(response.page, 'section.page')
  if (!Array.isArray(pageRow.items)) {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录扩展区响应缺少有效 items')
  }
  if (pageRow.hasMore !== undefined && typeof pageRow.hasMore !== 'boolean') {
    throw externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.invalidResponse, '外部记录扩展区响应缺少有效 hasMore')
  }
  const items = pageRow.items.map(parseSectionItem)
  const total = parseNonNegativeInt(pageRow.total, 'total')
  const hasMore = typeof pageRow.hasMore === 'boolean' ? pageRow.hasMore : pageIndex * pageSize < total
  return {
    state: 'ok',
    page: { items, pageIndex, pageSize, total, hasMore },
  }
}

function matchPrefixedToken(rawToken: string, normalizedPrefixes: readonly string[]): string | null {
  const trimmed = rawToken.trim()
  if (trimmed.length < 4 || trimmed.length > 64 || !RECORD_KEY_RE.test(trimmed)) return null
  const upper = trimmed.toUpperCase()
  for (const prefix of normalizedPrefixes) {
    if (!upper.startsWith(prefix)) continue
    const suffix = upper.slice(prefix.length)
    if (!suffix.length || !/^[A-Z0-9_-]+$/.test(suffix) || !/[0-9]/.test(suffix)) continue
    return upper
  }
  return null
}

function parseHttpUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || !URL.canParse(trimmed)) return null
  const parsed = new URL(trimmed)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null
  return parsed
}

export function extractRecordKeyFromLink(link: { title: string; url: string }, match: ExternalSourceMatchRule): string | null {
  const prefixes = (match.keyPrefixes ?? []).map(item => item.trim().toUpperCase()).filter(Boolean)
  const hosts = (match.urlHosts ?? []).map(item => item.trim().toLowerCase()).filter(Boolean)
  if (!prefixes.length && !hosts.length) return null

  const parsedUrl = parseHttpUrl(link.url)
  const hostAllowed = !hosts.length || Boolean(parsedUrl && hosts.includes(parsedUrl.hostname.toLowerCase()))

  if (prefixes.length) {
    if (hostAllowed) {
      const trimmedTitle = link.title.trim()
      if (trimmedTitle) {
        const firstToken = trimmedTitle.split(/[\s·:\-—|]+/)[0] ?? ''
        const boundaryEnd = trimmedTitle.search(/[\s·:—|]/)
        const candidate = boundaryEnd >= 0 ? trimmedTitle.slice(0, boundaryEnd) : trimmedTitle
        const fromTitle = matchPrefixedToken(candidate, prefixes) ?? matchPrefixedToken(firstToken, prefixes)
        if (fromTitle) return fromTitle
      }
    }
    if (!parsedUrl || !hostAllowed) return null
    for (const segment of parsedUrl.pathname.split('/')) {
      const matched = matchPrefixedToken(segment, prefixes)
      if (matched) return matched
    }
    for (const value of parsedUrl.searchParams.values()) {
      const matched = matchPrefixedToken(value, prefixes)
      if (matched) return matched
    }
    if (parsedUrl.hash) {
      for (const segment of parsedUrl.hash.slice(1).split(/[/?&=]/)) {
        const matched = matchPrefixedToken(segment, prefixes)
        if (matched) return matched
      }
    }
    return null
  }

  if (!parsedUrl || !hostAllowed) return null
  const segments = parsedUrl.pathname.split('/').filter(Boolean)
  const tail = segments[segments.length - 1]?.trim()
  return tail && RECORD_KEY_RE.test(tail) ? tail : null
}

export function formatExternalMaterialTitle(key: string, title: string): string {
  const trimmedKey = key.trim()
  if (!RECORD_KEY_RE.test(trimmedKey)) {
    throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'invalid-input: key')
  }
  const summary = title.replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!summary) return trimmedKey
  const combined = summary.toUpperCase().startsWith(trimmedKey.toUpperCase())
    ? summary
    : `${trimmedKey} · ${summary}`
  return combined.length <= 255 ? combined : `${combined.slice(0, 254)}…`
}
