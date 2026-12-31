// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Descriptions, Drawer, Empty, Input, Popconfirm, Select, Skeleton, Space, Table, Tabs, Tag, Typography } from 'antd'
import { DeleteOutlined, ExportOutlined, LinkOutlined, PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import {
  buildTaskExternalSourceProjection,
  type TaskExternalImportCandidate,
  type TaskExternalLinkCandidate,
  type TaskExternalRecordsInput,
  type TaskExternalRecordsIntent,
  type TaskLinkMaterial,
} from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ProjectRequestError } from '@icode-teams/plugin-sdk/ui/workspace'
import {
  EXTERNAL_RECORDS_ERROR_CODES,
  extractRecordKeyFromLink,
  formatExternalMaterialTitle,
  type ExternalAuthSource,
  type ExternalLoginRequired,
  type ExternalRecordBadge,
  type ExternalRecordDetail,
  type ExternalRecordGetResult,
  type ExternalRecordListResult,
  type ExternalRecordPage,
  type ExternalRecordSummary,
  type ExternalSectionItem,
  type ExternalSectionResult,
  type ExternalSourceDescriptor,
  type ExternalSourcesResult,
} from '@icode-teams/plugin-sdk/host'
import {
  EXTERNAL_RECORDS_CALL_TIMEOUT_MS,
  EXTERNAL_RECORDS_MAX_BATCH_SIZE,
  type ExternalBatchRecordItem,
  type ExternalProviderStatus,
  type ExternalProvidersResult,
  type ExternalRecordBatchResult,
  type ExternalRecordsCommand,
} from '../external-records-commands.js'

const AUTH_SETTINGS_HASH = '#extension/auth-management/auth-management-settings'

const statusRefreshListeners = new Set<() => void>()

export function notifyExternalRecordsRefresh(): void {
  for (const listener of statusRefreshListeners) listener()
}

interface MatchedLinkEntry {
  key: string
  link: TaskLinkMaterial
  materialIds: string[]
  removable: boolean
}

interface ProviderPreferences {
  sourceKey?: string
  view?: string | null
}

function preferenceStorageKey(context: UiMountContext, providerId: string): string {
  const identity = contextIdentity(context)
  return `icode.enterprise-connection.external-records-pref.v1:${encodeURIComponent(JSON.stringify([identity.subject, identity.serviceBindingId, providerId]))}`
}

function readPreferences(context: UiMountContext, providerId: string, validViews?: readonly string[]): ProviderPreferences {
  const raw = localStorage.getItem(preferenceStorageKey(context, providerId))
  if (raw === null) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('外部数据源偏好配置格式无效')
  }
  const row = parsed as Record<string, unknown>
  const view = row.view === null
    ? null
    : typeof row.view === 'string' && (!validViews || validViews.includes(row.view))
      ? row.view
      : undefined
  return {
    ...(typeof row.sourceKey === 'string' && row.sourceKey ? { sourceKey: row.sourceKey } : {}),
    ...(view !== undefined ? { view } : {}),
  }
}

function writePreferences(context: UiMountContext, providerId: string, patch: Partial<ProviderPreferences>) {
  const current = readPreferences(context, providerId)
  localStorage.setItem(preferenceStorageKey(context, providerId), JSON.stringify({ ...current, ...patch }))
}

function invokeDatasource<T>(context: UiMountContext, command: ExternalRecordsCommand, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  return ownerCall(
    context,
    'enterprise-connections',
    command,
    signal,
    timeoutMs !== undefined ? { timeoutMs } : command.action === 'datasource.providers' ? {} : { timeoutMs: EXTERNAL_RECORDS_CALL_TIMEOUT_MS },
  ) as Promise<T>
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError' || cause instanceof Error && cause.name === 'AbortError'
}

function errorMessage(cause: unknown): string {
  return failureMessage(cause)
}

function errorCode(cause: unknown): string | undefined {
  if (cause instanceof ProjectRequestError) return cause.code
  if (cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string') {
    return (cause as { code: string }).code
  }
  return undefined
}

function badgeColor(badge: ExternalRecordBadge): string | undefined {
  if (badge.tone === 'error') return 'error'
  if (badge.tone === 'warning') return 'warning'
  return undefined
}

function openAuthSettings(context: UiMountContext) {
  if (context.navigation) {
    void context.navigation.go(AUTH_SETTINGS_HASH).catch(context.reportError)
    return
  }
  window.location.hash = AUTH_SETTINGS_HASH
}

function LoginRequiredNotice({ context, displayName, sourceKey, onRetry }: { context: UiMountContext; displayName: string; sourceKey: string; onRetry(): void }) {
  return (
    <Alert
      type="warning"
      showIcon
      title={`当前${displayName}源（${sourceKey}）未登录，请前往「设置 → 外部系统鉴权设置」完成登录`}
      action={
        <Space size="small">
          <Button type="primary" size="small" onClick={() => openAuthSettings(context)}>
            前往外部系统鉴权设置
          </Button>
          <Button size="small" onClick={onRetry}>
            重新加载
          </Button>
        </Space>
      }
    />
  )
}

function RecordSectionTab({
  context,
  providerId,
  sourceKey,
  recordKey,
  sectionKey,
  sectionLabel,
  onLoginRequired,
}: {
  context: UiMountContext
  providerId: string
  sourceKey: string
  recordKey: string
  sectionKey: string
  sectionLabel: string
  onLoginRequired(sourceKey: string): void
}) {
  const [pageIndex, setPageIndex] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [page, setPage] = useState<ExternalRecordPage<ExternalSectionItem> | null>(null)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([context.signal, controller.signal])
    void invokeDatasource<ExternalSectionResult>(
      context,
      { action: 'datasource.items.section', providerId, sourceKey, key: recordKey, sectionKey, pageIndex, pageSize: 20 },
      signal,
    )
      .then(result => {
        if (signal.aborted) return
        if (result.state === 'login-required') {
          onLoginRequired(result.sourceKey)
          return
        }
        setPage(result.page)
        setError('')
        setLoading(false)
      })
      .catch(cause => {
        if (signal.aborted || isAbortError(cause)) return
        setError(errorMessage(cause))
        setLoading(false)
      })
    return () => controller.abort()
  }, [context, providerId, sourceKey, recordKey, sectionKey, pageIndex, nonce, onLoginRequired])

  const changePage = (next: number) => {
    setLoading(true)
    setError('')
    setPageIndex(next)
  }

  const reload = () => {
    setLoading(true)
    setError('')
    setNonce(value => value + 1)
  }

  if (loading && !page) return <Skeleton active paragraph={{ rows: 3 }} />
  if (error) return <Alert type="error" title={error} action={<Button size="small" onClick={reload}>重试</Button>} />
  if (!page?.items.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`暂无${sectionLabel}`} />

  return (
    <div style={s.stack}>
      {page.items.map((entry, idx) => (
        <article
          key={entry.id || `${page.pageIndex}:${idx}`}
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--ui-radius)',
            border: '1px solid var(--ui-color-border)',
            background: 'var(--ui-color-surface)',
            display: 'grid',
            gap: 6,
          }}
        >
          <div style={s.between}>
            {entry.url ? (
              <Typography.Link href={entry.url} target="_blank" rel="noopener noreferrer">
                {entry.title || entry.url} <ExportOutlined />
              </Typography.Link>
            ) : entry.title ? (
              <strong>{entry.title}</strong>
            ) : (
              <strong>{entry.author || '未知来源'}</strong>
            )}
            {entry.timestamp && (
              <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                {entry.timestamp}
              </Typography.Text>
            )}
          </div>
          {entry.body && (
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 'var(--ui-font-size-note)' }}>
              {entry.body}
            </div>
          )}
          {(entry.meta || (entry.title && entry.author)) && (
            <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
              {[entry.title && entry.author ? entry.author : '', entry.meta ?? ''].filter(Boolean).join(' · ')}
            </Typography.Text>
          )}
        </article>
      ))}
      <div style={s.between}>
        <Space>
          <Button size="small" disabled={loading || pageIndex <= 1} onClick={() => changePage(pageIndex - 1)}>上一页</Button>
          <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
            第 {pageIndex} 页{page.total !== undefined ? ` · 共 ${page.total} 条` : ''}
          </Typography.Text>
          <Button size="small" disabled={loading || !page.hasMore} onClick={() => changePage(pageIndex + 1)}>下一页</Button>
        </Space>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={reload}>刷新</Button>
      </div>
    </div>
  )
}

function RecordDetailDrawer({
  context,
  providerId,
  descriptor,
  sourceKey,
  item,
  fallbackUrl,
  onClose,
  onUpdated,
  onLoginRequired,
  onUnlink,
}: {
  context: UiMountContext
  providerId: string
  descriptor: ExternalSourceDescriptor
  sourceKey: string
  item: ExternalRecordDetail
  fallbackUrl: string
  onClose(): void
  onUpdated(next: ExternalRecordDetail): void
  onLoginRequired(sourceKey: string): void
  onUnlink?: () => void
}) {
  const [activeTab, setActiveTab] = useState<string>('detail')
  const [visitedSections, setVisitedSections] = useState<Record<string, boolean>>({})
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const refreshAbort = useRef<AbortController | null>(null)

  useEffect(() => () => refreshAbort.current?.abort(), [])

  const refresh = async () => {
    refreshAbort.current?.abort()
    const controller = new AbortController()
    refreshAbort.current = controller
    const signal = AbortSignal.any([context.signal, controller.signal])
    setRefreshing(true)
    setRefreshError('')
    try {
      const result = await invokeDatasource<ExternalRecordGetResult>(
        context,
        { action: 'datasource.items.get', providerId, sourceKey, key: item.key, bypassCache: true },
        signal,
      )
      if (signal.aborted) return
      if (result.state === 'login-required') {
        onLoginRequired(result.sourceKey)
        onClose()
        return
      }
      onUpdated(result.item)
    } catch (cause) {
      if (!signal.aborted && !isAbortError(cause)) setRefreshError(errorMessage(cause))
    } finally {
      if (!signal.aborted) setRefreshing(false)
    }
  }

  const handleChildLoginRequired = useCallback((key: string) => {
    onLoginRequired(key)
    onClose()
  }, [onLoginRequired, onClose])

  const openUrl = item.url || fallbackUrl
  const sections = descriptor.sections ?? []

  return (
    <Drawer
      open
      size={640}
      styles={{ wrapper: { maxWidth: '100vw' } }}
      title={
        <Space wrap size="small">
          <Typography.Text code style={{ margin: 0 }}>{item.key}</Typography.Text>
          {item.badge && <Tag color={badgeColor(item.badge)} style={{ margin: 0 }}>{item.badge.text}</Tag>}
          {item.status && <Tag style={{ margin: 0 }}>{item.status}</Tag>}
        </Space>
      }
      extra={
        <Space size="small">
          {openUrl && (
            <Button size="small" icon={<ExportOutlined />} href={openUrl} target="_blank" rel="noopener noreferrer">
              打开原文
            </Button>
          )}
          <Button size="small" icon={<ReloadOutlined />} loading={refreshing} onClick={() => void refresh()}>
            刷新
          </Button>
          {onUnlink && (
            <Popconfirm
              title={`移除关联 ${item.key}？`}
              okText="移除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={onUnlink}
            >
              <Button size="small" danger icon={<DeleteOutlined />}>
                移除关联
              </Button>
            </Popconfirm>
          )}
        </Space>
      }
      onClose={onClose}
      destroyOnHidden
    >
      <div style={s.stack}>
        <Typography.Title level={5} style={{ margin: 0 }}>{item.title || item.key}</Typography.Title>
        {item.subtitle && (
          <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
            {item.subtitle}
          </Typography.Text>
        )}
        {refreshError && <Alert type="error" title={refreshError} />}
        <Tabs
          activeKey={activeTab}
          onChange={key => {
            setActiveTab(key)
            if (key !== 'detail' && !visitedSections[key]) {
              setVisitedSections(prev => ({ ...prev, [key]: true }))
            }
          }}
          items={[
            {
              key: 'detail',
              label: '详情',
              children: item.attributes.length > 0 ? (
                <Descriptions
                  size="small"
                  column={1}
                  bordered
                  items={item.attributes.map((attr, idx) => ({
                    key: `${attr.label}:${idx}`,
                    label: attr.label,
                    children: <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{attr.value || '—'}</span>,
                  }))}
                />
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无更多详情字段" />
              ),
            },
            ...sections.map(section => ({
              key: section.key,
              label: section.label,
              children: visitedSections[section.key] ? (
                <RecordSectionTab
                  context={context}
                  providerId={providerId}
                  sourceKey={sourceKey}
                  recordKey={item.key}
                  sectionKey={section.key}
                  sectionLabel={section.label}
                  onLoginRequired={handleChildLoginRequired}
                />
              ) : null,
            })),
          ]}
        />
      </div>
    </Drawer>
  )
}

function useProviderSources(context: UiMountContext, providerId: string, reloadNonce: number) {
  const [sources, setSources] = useState<ExternalAuthSource[]>([])
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const [sourcesError, setSourcesError] = useState('')
  const [sourceKey, setSourceKey] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([context.signal, controller.signal])
    void invokeDatasource<ExternalSourcesResult>(context, { action: 'datasource.sources', providerId }, signal)
      .then(result => {
        if (signal.aborted) return
        const list = result.sources ?? []
        setSources(list)
        setSourcesLoaded(true)
        setSourcesError('')
        const pref = readPreferences(context, providerId)
        setSourceKey(current => {
          if (current && list.some(item => item.key === current)) return current
          if (pref.sourceKey && list.some(item => item.key === pref.sourceKey)) return pref.sourceKey
          return list.find(item => item.status === 'authenticated')?.key ?? list[0]?.key ?? ''
        })
      })
      .catch(cause => {
        if (signal.aborted || isAbortError(cause)) return
        setSourcesLoaded(true)
        setSourcesError(errorMessage(cause))
      })
    return () => controller.abort()
  }, [context, providerId, reloadNonce])

  const selectedSource = useMemo(() => sources.find(item => item.key === sourceKey), [sources, sourceKey])
  const sourceNeedsLogin = Boolean(selectedSource && selectedSource.status !== 'authenticated')
  return { sources, sourcesLoaded, sourcesError, sourceKey, setSourceKey, selectedSource, sourceNeedsLogin }
}

function useProviderRecordList({
  context,
  providerId,
  descriptor,
  sourceKey,
  enabled,
  onLoginRequired,
}: {
  context: UiMountContext
  providerId: string
  descriptor: ExternalSourceDescriptor
  sourceKey: string
  enabled: boolean
  onLoginRequired(sourceKey: string): void
}) {
  const views = useMemo(() => descriptor.views ?? [], [descriptor.views])
  const validViewKeys = useMemo(() => views.map(item => item.key), [views])
  const defaultViewKey = useMemo(() => views.find(item => item.default)?.key ?? views[0]?.key, [views])
  const initialPref = useMemo(() => readPreferences(context, providerId, validViewKeys), [context, providerId, validViewKeys])
  const initialView: string | undefined = views.length === 0
    ? undefined
    : initialPref.view === null
      ? undefined
      : (initialPref.view ?? defaultViewKey)

  const [view, setView] = useState<string | undefined>(initialView)
  const [query, setQuery] = useState('')
  const [pageIndex, setPageIndex] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [submitted, setSubmitted] = useState(() => ({
    view: initialView,
    query: '',
    pageIndex: 1,
    pageSize: 20,
    nonce: 0,
  }))
  const source = useMemo(() => enabled && sourceKey ? { providerId, sourceKey } : null, [enabled, providerId, sourceKey])
  type ListRequest = { source: NonNullable<typeof source>; submitted: typeof submitted }
  const [loaded, setLoaded] = useState<(ListRequest & { page: ExternalRecordPage<ExternalRecordSummary> }) | null>(null)
  type ListFailure = ExternalLoginRequired | { state: 'error'; display: string; code?: string }
  const [failure, setFailure] = useState<(ListRequest & ListFailure) | null>(null)
  const current = loaded?.source === source ? loaded : null
  const rejected = failure?.source === source && failure.submitted === submitted ? failure : null
  const loading = Boolean(source && !rejected && current?.submitted !== submitted)

  useEffect(() => {
    if (!source) return
    const controller = new AbortController()
    const signal = AbortSignal.any([context.signal, controller.signal])
    const trimmedQuery = submitted.query.trim().slice(0, 200)
    void invokeDatasource<ExternalRecordListResult>(
      context,
      {
        action: 'datasource.items.list',
        ...source,
        ...(submitted.view ? { view: submitted.view } : {}),
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        pageIndex: submitted.pageIndex,
        pageSize: submitted.pageSize,
      },
      signal,
    )
      .then(result => {
        if (signal.aborted) return
        if (result.state === 'login-required') {
          setFailure({ source, submitted, ...result })
          onLoginRequired(result.sourceKey)
          return
        }
        setLoaded({ source, submitted, page: result.page })
        setFailure(null)
      })
      .catch(cause => {
        if (signal.aborted || isAbortError(cause)) return
        const code = errorCode(cause)
        setFailure({ source, submitted, state: 'error', code, display: code === EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge
          ? failureMessage(cause, '单次响应超出 4 MiB 限制，请缩小每页条数或补充筛选条件')
          : errorMessage(cause) })
      })
    return () => controller.abort()
  }, [context, source, submitted, onLoginRequired])

  const triggerQuery = useCallback((overrides: Partial<typeof submitted> = {}) => {
    const nextView = 'view' in overrides ? overrides.view : view
    const nextPageIndex = overrides.pageIndex ?? 1
    const nextPageSize = overrides.pageSize ?? pageSize
    setPageIndex(nextPageIndex)
    setPageSize(nextPageSize)
    setSubmitted(prev => ({
      view: nextView,
      query: overrides.query ?? query,
      pageIndex: nextPageIndex,
      pageSize: nextPageSize,
      nonce: prev.nonce + 1,
    }))
  }, [view, pageSize, query])

  return {
    views, view, setView, query, setQuery, pageIndex, pageSize, loading, triggerQuery,
    error: rejected?.state === 'error' ? rejected : null,
    loginSource: rejected?.state === 'login-required' ? rejected.sourceKey : null,
    page: current?.page,
    ready: loading || rejected ? null : current,
  }
}

function RecordPickerDrawer({
  context,
  providerId,
  descriptor,
  sourceKey,
  linkedKeys,
  onClose,
  onConfirm,
  onLoginRequired,
}: {
  context: UiMountContext
  providerId: string
  descriptor: ExternalSourceDescriptor
  sourceKey: string
  linkedKeys: ReadonlySet<string>
  onClose(): void
  onConfirm(items: TaskExternalLinkCandidate[]): void
  onLoginRequired(sourceKey: string): void
}) {
  const handleLogin = useCallback((key: string) => {
    onLoginRequired(key)
    onClose()
  }, [onLoginRequired, onClose])
  const { views, view, setView, query, setQuery, pageIndex, pageSize, loading, error, page, triggerQuery } = useProviderRecordList({
    context,
    providerId,
    descriptor,
    sourceKey,
    enabled: true,
    onLoginRequired: handleLogin,
  })
  const [selectedMap, setSelectedMap] = useState<Record<string, ExternalRecordSummary>>({})

  const selectedItems = Object.values(selectedMap)

  return (
    <Drawer
      open
      size={720}
      styles={{ wrapper: { maxWidth: '100vw' } }}
      title={`关联${descriptor.displayName}`}
      onClose={onClose}
      destroyOnHidden
      footer={
        <div style={s.between}>
          <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
            已选 {selectedItems.length} 项
          </Typography.Text>
          <Space>
            <Button onClick={onClose}>取消</Button>
            <Button
              type="primary"
              disabled={!selectedItems.length}
              onClick={() => {
                onConfirm(selectedItems.map(item => ({
                  title: formatExternalMaterialTitle(item.key, item.title),
                  url: item.url,
                })))
                onClose()
              }}
            >
              确认关联{selectedItems.length ? ` (${selectedItems.length})` : ''}
            </Button>
          </Space>
        </div>
      }
    >
      <div style={s.stack}>
        <Space wrap style={{ width: '100%' }}>
          {views.length > 0 && (
            <Select<string>
              aria-label="筛选视角"
              style={{ width: 140 }}
              value={view ?? ''}
              options={[
                { value: '', label: '全部视角' },
                ...views.map(item => ({ value: item.key, label: item.label })),
              ]}
              onChange={value => {
                const next = value === '' ? undefined : value
                setView(next)
                writePreferences(context, providerId, { view: next ?? null })
                triggerQuery({ view: next, pageIndex: 1 })
              }}
            />
          )}
          <Input
            aria-label="搜索编号或摘要"
            placeholder={`输入摘要关键词或${descriptor.itemLabel}编号`}
            prefix={<SearchOutlined />}
            allowClear
            style={{ width: 320, maxWidth: '100%' }}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onPressEnter={() => triggerQuery({ pageIndex: 1 })}
          />
          <Button type="primary" loading={loading} onClick={() => triggerQuery({ pageIndex: 1 })}>
            搜索
          </Button>
        </Space>

        {error && (
          <Alert
            type="error"
            title={error.display}
            action={
              error.code === EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge ? (
                <Button size="small" onClick={() => triggerQuery({ pageIndex: 1, pageSize: Math.max(5, Math.min(10, Math.floor(pageSize / 2))) })}>
                  缩减为每页 {Math.max(5, Math.min(10, Math.floor(pageSize / 2)))} 条重试
                </Button>
              ) : (
                <Button size="small" onClick={() => triggerQuery({ pageIndex })}>重试</Button>
              )
            }
          />
        )}

        <Table<ExternalRecordSummary>
          rowKey="key"
          size="small"
          loading={loading}
          pagination={false}
          dataSource={page?.items ?? []}
          scroll={{ x: 600 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`未找到匹配的${descriptor.displayName}`} /> }}
          rowSelection={{
            selectedRowKeys: Object.keys(selectedMap),
            preserveSelectedRowKeys: true,
            getCheckboxProps: record => ({
              disabled: linkedKeys.has(record.key) || !record.url,
            }),
            onChange: keys => {
              const catalog = {
                ...selectedMap,
                ...Object.fromEntries((page?.items ?? []).map(item => [item.key, item])),
              }
              const limited = keys.map(String).filter(key => !linkedKeys.has(key) && Boolean(catalog[key]?.url)).slice(0, 50)
              setSelectedMap(Object.fromEntries(limited.map(key => [key, catalog[key]!])) as Record<string, ExternalRecordSummary>)
            },
          }}
          columns={[
            {
              title: '编号',
              dataIndex: 'key',
              width: 170,
              render: (value: string, record) => (
                <Space size={4} wrap>
                  <Typography.Text code style={{ margin: 0 }}>{value}</Typography.Text>
                  {linkedKeys.has(value) && <Tag style={{ margin: 0 }}>已关联</Tag>}
                  {!record.url && <Tag color="warning" style={{ margin: 0 }}>无链接</Tag>}
                </Space>
              ),
            },
            {
              title: '摘要',
              dataIndex: 'title',
              render: (value: string) => <span style={{ overflowWrap: 'anywhere' }}>{value || '—'}</span>,
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 100,
              render: (value?: string) => value ? <Tag style={{ margin: 0 }}>{value}</Tag> : '—',
            },
            {
              title: '级别',
              dataIndex: 'badge',
              width: 96,
              render: (value?: ExternalRecordBadge) => value ? <Tag color={badgeColor(value)} style={{ margin: 0 }}>{value.text}</Tag> : '—',
            },
            {
              title: '负责人',
              dataIndex: 'owner',
              width: 110,
              render: (value?: string) => value || '—',
            },
          ]}
        />

        <div style={s.between}>
          <Space>
            <Button size="small" disabled={loading || pageIndex <= 1} onClick={() => triggerQuery({ pageIndex: pageIndex - 1 })}>
              上一页
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
              第 {pageIndex} 页{page?.total !== undefined ? ` · 共 ${page.total} 条` : ''}
            </Typography.Text>
            <Button size="small" disabled={loading || !page?.hasMore} onClick={() => triggerQuery({ pageIndex: pageIndex + 1 })}>
              下一页
            </Button>
          </Space>
        </div>
      </div>
    </Drawer>
  )
}

function AvailableProviderPanel({
  context,
  input,
  providerId,
  descriptor,
  parentNonce,
}: {
  context: UiMountContext
  input: TaskExternalRecordsInput
  providerId: string
  descriptor: ExternalSourceDescriptor
  parentNonce: number
}) {
  const [loginRequiredSource, setLoginRequiredSource] = useState<string | null>(null)
  const [batchLoading, setBatchLoading] = useState(false)
  const [batchError, setBatchError] = useState('')
  const [itemsByKey, setItemsByKey] = useState<Record<string, ExternalBatchRecordItem>>({})
  const [reloadState, setReloadState] = useState<{ nonce: number; bypassCache: boolean }>({ nonce: 0, bypassCache: false })
  const [pickerOpen, setPickerOpen] = useState(false)
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const { sources, sourcesLoaded, sourcesError, sourceKey, setSourceKey, sourceNeedsLogin } = useProviderSources(
    context,
    providerId,
    parentNonce + reloadState.nonce,
  )

  const matchedEntries = useMemo<MatchedLinkEntry[]>(() => {
    const byKey = new Map<string, MatchedLinkEntry>()
    for (const link of input.links) {
      const key = extractRecordKeyFromLink(link, descriptor.match)
      if (!key) continue
      const removable = link.removable !== false
      const existing = byKey.get(key)
      if (existing) {
        if (!existing.materialIds.includes(link.materialId)) {
          existing.materialIds.push(link.materialId)
        }
        existing.removable = existing.removable && removable
        continue
      }
      byKey.set(key, { key, link, materialIds: [link.materialId], removable })
    }
    return [...byKey.values()]
  }, [input.links, descriptor.match])

  const matchedKeysKey = useMemo(() => matchedEntries.map(entry => entry.key).join(','), [matchedEntries])
  const matchedKeySet = useMemo(() => new Set(matchedEntries.map(entry => entry.key)), [matchedEntries])

  useEffect(() => {
    if (!sourcesLoaded || !sourceKey || sourceNeedsLogin || !matchedEntries.length) return
    const controller = new AbortController()
    const signal = AbortSignal.any([context.signal, controller.signal])
    const keys = matchedEntries.map(entry => entry.key)
    const chunks: string[][] = []
    for (let offset = 0; offset < keys.length; offset += EXTERNAL_RECORDS_MAX_BATCH_SIZE) {
      chunks.push(keys.slice(offset, offset + EXTERNAL_RECORDS_MAX_BATCH_SIZE))
    }
    void (async () => {
      if (!signal.aborted) {
        setBatchLoading(true)
        setBatchError('')
        setLoginRequiredSource(null)
      }
      const merged: Record<string, ExternalBatchRecordItem> = {}
      for (const chunk of chunks) {
        if (signal.aborted) return
        const result = await invokeDatasource<ExternalRecordBatchResult>(
          context,
          { action: 'datasource.items.batch-get', providerId, sourceKey, keys: chunk, ...(reloadState.bypassCache ? { bypassCache: true } : {}) },
          signal,
        )
        if (signal.aborted) return
        if (result.state === 'login-required') {
          setLoginRequiredSource(result.sourceKey)
          setBatchLoading(false)
          return
        }
        for (const item of result.results) merged[item.key] = item
        setItemsByKey({ ...merged })
      }
      if (signal.aborted) return
      setLoginRequiredSource(null)
      setBatchError('')
      setBatchLoading(false)
    })().catch(cause => {
      if (signal.aborted || isAbortError(cause)) return
      setBatchError(errorMessage(cause))
      setBatchLoading(false)
    })
    return () => controller.abort()
  }, [sourcesLoaded, sourceKey, sourceNeedsLogin, matchedKeysKey, matchedEntries, context, providerId, parentNonce, reloadState])

  const triggerReload = useCallback((bypassCache = false) => {
    setLoginRequiredSource(null)
    setReloadState(prev => ({ nonce: prev.nonce + 1, bypassCache }))
  }, [])

  const handleClosePicker = useCallback(() => setPickerOpen(false), [])
  const handleCloseDetail = useCallback(() => setActiveKey(null), [])
  const handleLoginRequired = useCallback((key: string) => setLoginRequiredSource(key), [])
  const handleConfirmLink = useCallback((items: TaskExternalLinkCandidate[]) => {
    const intent: TaskExternalRecordsIntent = { type: 'task.materials.link', items }
    context.emitIntent?.(intent)
  }, [context])
  const handleUnlink = useCallback((entry: MatchedLinkEntry) => {
    if (input.readonly || !entry.removable || !entry.materialIds.length) return
    const intent: TaskExternalRecordsIntent = { type: 'task.materials.unlink', materialIds: entry.materialIds }
    context.emitIntent?.(intent)
    setActiveKey(prev => prev === entry.key ? null : prev)
  }, [context, input.readonly])
  const handleItemUpdated = useCallback((next: ExternalRecordDetail) => {
    setItemsByKey(prev => ({ ...prev, [next.key]: { key: next.key, status: 'ok', item: next } }))
  }, [])

  const effectiveLoginSource = loginRequiredSource ?? (sourceNeedsLogin ? sourceKey : null)
  const activeMatchedEntry = activeKey ? matchedEntries.find(entry => entry.key === activeKey) : undefined
  const activeEntry = activeMatchedEntry ? itemsByKey[activeMatchedEntry.key] : undefined
  const activeItem = activeEntry?.status === 'ok' ? activeEntry.item : undefined
  const activeFallbackUrl = activeMatchedEntry?.link.url ?? ''

  return (
    <section
      aria-label={`关联${descriptor.displayName}`}
      data-provider-id={providerId}
      style={{
        padding: 16,
        borderRadius: 'var(--ui-radius-card)',
        border: '1px solid var(--ui-color-border)',
        background: 'var(--ui-color-surface)',
        display: 'grid',
        gap: 12,
      }}
    >
      <div style={s.between}>
        <Space size="small" wrap>
          <strong style={{ fontSize: 14 }}>关联{descriptor.displayName}</strong>
          {matchedEntries.length > 0 && <Tag style={{ margin: 0 }}>{matchedEntries.length}</Tag>}
          {sources.length > 1 && (
            <Select
              aria-label={`${descriptor.displayName}鉴权源`}
              size="small"
              style={{ minWidth: 160 }}
              value={sourceKey || undefined}
              options={sources.map(item => ({
                value: item.key,
                label: item.status === 'authenticated' ? item.name : `${item.name}（未登录）`,
              }))}
              onChange={nextKey => {
                setSourceKey(nextKey)
                setLoginRequiredSource(null)
                setItemsByKey({})
                writePreferences(context, providerId, { sourceKey: nextKey })
              }}
            />
          )}
        </Space>
        <Space size="small" wrap>
          {matchedEntries.length > 0 && !effectiveLoginSource && (
            <Button size="small" icon={<ReloadOutlined />} loading={batchLoading} onClick={() => triggerReload(true)}>
              刷新
            </Button>
          )}
          {!input.readonly && (
            <Button
              size="small"
              icon={<PlusOutlined />}
              disabled={!sourceKey || Boolean(effectiveLoginSource)}
              onClick={() => setPickerOpen(true)}
            >
              关联{descriptor.displayName}
            </Button>
          )}
        </Space>
      </div>

      {sourcesError && (
        <Alert type="error" title={sourcesError} action={<Button size="small" onClick={() => triggerReload(false)}>重试</Button>} />
      )}

      {sourcesLoaded && !sourcesError && sources.length === 0 && (
        <Alert
          type="warning"
          showIcon
          title={`尚未配置可用的${descriptor.displayName}鉴权源，请前往「设置 → 外部系统鉴权设置」查看`}
          action={<Button size="small" onClick={() => openAuthSettings(context)}>前往设置</Button>}
        />
      )}

      {effectiveLoginSource && (
        <LoginRequiredNotice
          context={context}
          displayName={descriptor.displayName}
          sourceKey={effectiveLoginSource}
          onRetry={() => triggerReload(false)}
        />
      )}

      {batchError && !effectiveLoginSource && (
        <Alert type="error" title={batchError} action={<Button size="small" onClick={() => triggerReload(true)}>重试</Button>} />
      )}

      {matchedEntries.length === 0 ? (
        !effectiveLoginSource && sources.length > 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`暂未关联${descriptor.displayName}`} />
        ) : null
      ) : batchLoading && Object.keys(itemsByKey).length === 0 && !effectiveLoginSource ? (
        <Skeleton active paragraph={{ rows: 2 }} />
      ) : (
        <div style={s.stack}>
          {matchedEntries.map(entry => {
            const { key, link } = entry
            const fetched = !effectiveLoginSource ? itemsByKey[key] : undefined
            if (fetched?.status === 'ok') {
              const record = fetched.item
              const externalUrl = record.url || link.url
              return (
                <article
                  key={key}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 'var(--ui-radius)',
                    border: '1px solid var(--ui-color-border)',
                    background: 'var(--ui-color-workspace)',
                    display: 'grid',
                    gap: 6,
                  }}
                >
                  <div style={s.between}>
                    <Space size={6} wrap>
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0, height: 'auto', fontFamily: 'var(--ui-font-family-mono)', fontWeight: 600 }}
                        onClick={() => setActiveKey(key)}
                      >
                        {record.key}
                      </Button>
                      {record.badge && <Tag color={badgeColor(record.badge)} style={{ margin: 0 }}>{record.badge.text}</Tag>}
                      {record.status && <Tag style={{ margin: 0 }}>{record.status}</Tag>}
                    </Space>
                    <Space size={4}>
                      <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setActiveKey(key)}>
                        详情
                      </Button>
                      {externalUrl && (
                        <Button
                          size="small"
                          type="link"
                          aria-label={`打开原文 ${key}`}
                          icon={<ExportOutlined />}
                          href={externalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{ padding: 0 }}
                        />
                      )}
                      {!input.readonly && entry.removable && (
                        <Popconfirm
                          title={`移除关联 ${key}？`}
                          okText="移除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => handleUnlink(entry)}
                        >
                          <Button
                            size="small"
                            type="link"
                            danger
                            aria-label={`移除关联 ${key}`}
                            title="移除关联"
                            icon={<DeleteOutlined />}
                            style={{ padding: 0 }}
                          />
                        </Popconfirm>
                      )}
                    </Space>
                  </div>
                  <div style={{ fontSize: 'var(--ui-font-size-note)', overflowWrap: 'anywhere' }}>
                    {record.title || link.title}
                  </div>
                  {(record.subtitle || record.owner) && (
                    <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                      {record.subtitle || `负责人：${record.owner}`}
                    </Typography.Text>
                  )}
                </article>
              )
            }

            return (
              <article
                key={key}
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--ui-radius)',
                  border: '1px solid var(--ui-color-border)',
                  background: 'var(--ui-color-workspace)',
                  display: 'grid',
                  gap: 6,
                }}
              >
                <div style={s.between}>
                  <Space size={6} wrap>
                    <Typography.Text code style={{ margin: 0 }}>{key}</Typography.Text>
                    {fetched?.status === 'not-found' && <Tag color="warning" style={{ margin: 0 }}>记录不存在或无权查看</Tag>}
                    {fetched?.status === 'error' && <Tag color="error" style={{ margin: 0 }}>读取失败</Tag>}
                  </Space>
                  <Space size={4}>
                    {link.url && (
                      <Button
                        size="small"
                        type="link"
                        icon={<LinkOutlined />}
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ padding: 0 }}
                      >
                        打开原文
                      </Button>
                    )}
                    {!input.readonly && entry.removable && (
                      <Popconfirm
                        title={`移除关联 ${key}？`}
                        okText="移除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => handleUnlink(entry)}
                      >
                        <Button
                          size="small"
                          type="link"
                          danger
                          aria-label={`移除关联 ${key}`}
                          title="移除关联"
                          icon={<DeleteOutlined />}
                          style={{ padding: 0 }}
                        />
                      </Popconfirm>
                    )}
                  </Space>
                </div>
                <div style={{ fontSize: 'var(--ui-font-size-note)', overflowWrap: 'anywhere' }}>
                  {link.title}
                </div>
                {fetched?.status === 'error' && (
                  <Typography.Text type="danger" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                    {fetched.message}
                  </Typography.Text>
                )}
              </article>
            )
          })}
        </div>
      )}

      {pickerOpen && sourceKey && !effectiveLoginSource && (
        <RecordPickerDrawer
          context={context}
          providerId={providerId}
          descriptor={descriptor}
          sourceKey={sourceKey}
          linkedKeys={matchedKeySet}
          onClose={handleClosePicker}
          onLoginRequired={handleLoginRequired}
          onConfirm={handleConfirmLink}
        />
      )}

      {activeItem && sourceKey && (
        <RecordDetailDrawer
          context={context}
          providerId={providerId}
          descriptor={descriptor}
          sourceKey={sourceKey}
          item={activeItem}
          fallbackUrl={activeFallbackUrl}
          onClose={handleCloseDetail}
          onLoginRequired={handleLoginRequired}
          onUpdated={handleItemUpdated}
          onUnlink={!input.readonly && activeMatchedEntry?.removable ? () => handleUnlink(activeMatchedEntry) : undefined}
        />
      )}
    </section>
  )
}

function UnavailableProviderPanel({
  provider,
  onRecheck,
}: {
  provider: Extract<ExternalProviderStatus, { status: 'inactive' | 'incompatible' }>
  onRecheck(): void
}) {
  const title = provider.status === 'inactive'
    ? `外部数据源（${provider.providerId}）已安装但未启用，启用后可查看和关联外部记录`
    : `外部数据源（${provider.providerId}@${provider.version}）协议不兼容：${provider.error}`
  return (
    <section
      aria-label={`外部数据源 ${provider.providerId}`}
      data-provider-id={provider.providerId}
      style={{
        padding: 16,
        borderRadius: 'var(--ui-radius-card)',
        border: '1px solid var(--ui-color-border)',
        background: 'var(--ui-color-surface)',
        display: 'grid',
        gap: 12,
      }}
    >
      <div style={s.between}>
        <strong style={{ fontSize: 14 }}>外部数据源 · {provider.providerId}</strong>
        <Button size="small" icon={<ReloadOutlined />} onClick={onRecheck}>
          重新检测
        </Button>
      </div>
      <Alert type="warning" showIcon title={title} />
    </section>
  )
}

type ProjectImportRow = ExternalRecordSummary & {
  source: { providerId: string; sourceKey: string }
  identityKey: string
}

function ProjectImportProviderPanel({
  context,
  input,
  providerId,
  descriptor,
  parentNonce,
}: {
  context: UiMountContext
  input: TaskExternalRecordsInput
  providerId: string
  descriptor: ExternalSourceDescriptor
  parentNonce: number
}) {
  const [selection, setSelection] = useState<ProjectImportRow[]>([])
  const [sourceReloadNonce, setSourceReloadNonce] = useState(0)

  const { sources, sourcesLoaded, sourcesError, sourceKey, setSourceKey, selectedSource } = useProviderSources(
    context,
    providerId,
    parentNonce + sourceReloadNonce,
  )
  const handleLoginRequired = useCallback(() => setSelection([]), [])
  const { views, view, setView, query, setQuery, pageIndex, loading, error: listErrorObj, loginSource, ready, triggerQuery } = useProviderRecordList({
    context,
    providerId,
    descriptor,
    sourceKey,
    enabled: sourcesLoaded && !sourcesError && selectedSource?.status === 'authenticated',
    onLoginRequired: handleLoginRequired,
  })
  const effectiveLoginSource = loginSource ?? (selectedSource && selectedSource.status !== 'authenticated' ? selectedSource.key : null)
  const listError = listErrorObj?.display ?? ''
  const page = ready?.page
  const rows = useMemo<ProjectImportRow[]>(() => ready ? ready.page.items.map(item => ({
    ...item,
    source: ready.source,
    identityKey: JSON.stringify([ready.source.providerId, ready.source.sourceKey, item.key]),
  })) : [], [ready])

  const existingByIdentity = useMemo(
    () => new Map((input.existingSources ?? []).map(item => [item.identityKey, item])),
    [input.existingSources],
  )

  const emitImport = (items: ProjectImportRow[]) => {
    if (input.readonly || context.signal.aborted || !ready || !items.length) return
    if (items.some(item => item.source !== ready.source || item.source.providerId !== providerId || item.source.sourceKey !== sourceKey)) return
    const candidates: TaskExternalImportCandidate[] = items.map(item => ({
      title: item.title || item.key,
      externalSource: buildTaskExternalSourceProjection({
        ...item.source,
        providerName: descriptor.displayName,
        item,
      }),
    }))
    const intent: TaskExternalRecordsIntent = { type: 'task.external.import', items: candidates }
    context.emitIntent?.(intent)
    setSelection([])
  }

  const facetColumns = useMemo(() => {
    if (descriptor.listColumns?.length) return descriptor.listColumns
    const seen = new Map<string, string>()
    for (const item of page?.items ?? []) {
      for (const facet of item.facets ?? []) {
        if (facet.showInList !== false && !seen.has(facet.key)) seen.set(facet.key, facet.label)
      }
    }
    return [...seen.entries()].slice(0, 4).map(([key, label]) => ({ key, label }))
  }, [descriptor.listColumns, page?.items])

  const selectedItems = selection.filter(item => item.source === ready?.source)

  return (
    <section
      aria-label={`导入${descriptor.displayName}`}
      data-provider-id={providerId}
      style={{
        padding: 16,
        borderRadius: 'var(--ui-radius-card)',
        border: '1px solid var(--ui-color-border)',
        background: 'var(--ui-color-surface)',
        display: 'grid',
        gap: 12,
      }}
    >
      <div style={s.between}>
        <Space size={8} wrap>
          <strong style={{ fontSize: 14 }}>{descriptor.displayName}</strong>
          {sources.length > 1 && (
            <Select<string>
              size="small"
              aria-label={`${descriptor.displayName}鉴权源`}
              style={{ minWidth: 140 }}
              value={sourceKey || undefined}
              options={sources.map(item => ({ value: item.key, label: item.name }))}
              onChange={next => {
                setSourceKey(next)
                setSelection([])
                writePreferences(context, providerId, { sourceKey: next })
                triggerQuery({ pageIndex: 1 })
              }}
            />
          )}
        </Space>
        <Space size={8}>
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => {
            if (sourcesError || !selectedSource || effectiveLoginSource) setSourceReloadNonce(v => v + 1)
            triggerQuery()
          }}>
            刷新
          </Button>
          {!input.readonly && (
            <Button
              size="small"
              type="primary"
              disabled={!selectedItems.length}
              onClick={() => emitImport(selectedItems)}
            >
              导入为任务{selectedItems.length ? ` (${selectedItems.length})` : ''}
            </Button>
          )}
        </Space>
      </div>

      {!sourcesLoaded ? (
        <Skeleton active paragraph={{ rows: 3 }} />
      ) : sourcesError ? (
        <Alert type="error" title={sourcesError} />
      ) : effectiveLoginSource ? (
        <LoginRequiredNotice
          context={context}
          displayName={descriptor.displayName}
          sourceKey={effectiveLoginSource}
          onRetry={() => { setSourceReloadNonce(v => v + 1); triggerQuery({ pageIndex: 1 }) }}
        />
      ) : (
        <>
          <Space wrap style={{ width: '100%' }}>
            {views.length > 0 && (
              <Select<string>
                aria-label="筛选视角"
                style={{ width: 150 }}
                value={view ?? ''}
                options={[{ value: '', label: '全部视角' }, ...views.map(item => ({ value: item.key, label: item.label }))]}
                onChange={next => {
                  const resolved = next === '' ? undefined : next
                  setView(resolved)
                  writePreferences(context, providerId, { view: resolved ?? null })
                  triggerQuery({ view: resolved, pageIndex: 1 })
                }}
              />
            )}
            <Input
              aria-label={`搜索${descriptor.itemLabel}`}
              placeholder={`搜索${descriptor.itemLabel}编号或标题`}
              prefix={<SearchOutlined />}
              allowClear
              style={{ width: 280, maxWidth: '100%' }}
              value={query}
              onChange={event => setQuery(event.target.value)}
              onPressEnter={() => triggerQuery({ pageIndex: 1 })}
            />
            <Button onClick={() => triggerQuery({ pageIndex: 1 })}>搜索</Button>
          </Space>
          {listError && <Alert type="error" title={listError} />}
          <Table<ProjectImportRow>
            rowKey="identityKey"
            size="small"
            loading={loading}
            pagination={false}
            dataSource={rows}
            rowSelection={input.readonly ? undefined : {
              selectedRowKeys: selectedItems.map(item => item.identityKey),
              preserveSelectedRowKeys: true,
              getCheckboxProps: record => ({
                disabled: existingByIdentity.has(record.identityKey),
              }),
              onChange: keys => {
                const byIdentity = new Map([...selectedItems, ...rows].map(item => [item.identityKey, item]))
                setSelection(keys.map(key => byIdentity.get(String(key))).filter(item => item !== undefined))
              },
            }}
            columns={[
              {
                title: descriptor.itemLabel,
                key: 'key',
                width: 150,
                render: (_, record) => (
                  <Space size={4} wrap>
                    <Typography.Text code style={{ margin: 0 }}>{record.key}</Typography.Text>
                    {record.badge && <Tag color={badgeColor(record.badge)} style={{ margin: 0 }}>{record.badge.text}</Tag>}
                  </Space>
                ),
              },
              {
                title: '标题',
                key: 'title',
                render: (_, record) => (
                  <div>
                    <div style={{ fontWeight: 500 }}>{record.title || record.key}</div>
                    {record.subtitle && <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>{record.subtitle}</Typography.Text>}
                  </div>
                ),
              },
              ...facetColumns.map(col => ({
                title: col.label,
                key: `facet:${col.key}`,
                width: 130,
                render: (_: unknown, record: ExternalRecordSummary) => {
                  const facet = record.facets?.find(item => item.key === col.key)
                  if (!facet) return <Typography.Text type="secondary">—</Typography.Text>
                  if (Array.isArray(facet.value)) {
                    return <Space size={4} wrap>{facet.value.slice(0, 3).map(v => <Tag key={v} style={{ margin: 0 }}>{v}</Tag>)}</Space>
                  }
                  return <Tag style={{ margin: 0 }}>{facet.value || '—'}</Tag>
                },
              })),
              {
                title: '外部状态',
                key: 'status',
                width: 100,
                render: (_, record) => record.status ? <Tag style={{ margin: 0 }}>{record.status}</Tag> : <Typography.Text type="secondary">—</Typography.Text>,
              },
              {
                title: '操作',
                key: 'action',
                width: 110,
                render: (_, record) => {
                  const existing = existingByIdentity.get(record.identityKey)
                  if (existing) {
                    return (
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: 0 }}
                        onClick={() => context.emitIntent?.({ type: 'task.external.open', taskId: existing.taskId } satisfies TaskExternalRecordsIntent)}
                      >
                        查看任务
                      </Button>
                    )
                  }
                  if (input.readonly) return null
                  return (
                    <Button size="small" type="link" style={{ padding: 0 }} onClick={() => emitImport([record])}>
                      导入为任务
                    </Button>
                  )
                },
              },
            ]}
          />
          {page && (
            <div style={s.between}>
              <Space>
                <Button size="small" disabled={loading || pageIndex <= 1} onClick={() => triggerQuery({ pageIndex: Math.max(1, pageIndex - 1) })}>上一页</Button>
                <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                  第 {pageIndex} 页{page.total !== undefined ? ` · 共 ${page.total} 条` : ''}
                </Typography.Text>
                <Button size="small" disabled={loading || !page.hasMore} onClick={() => triggerQuery({ pageIndex: pageIndex + 1 })}>下一页</Button>
              </Space>
            </div>
          )}
        </>
      )}
    </section>
  )
}

export function TaskExternalRecordsPanel({ context, input }: { context: UiMountContext; input: TaskExternalRecordsInput }) {
  const [providers, setProviders] = useState<ExternalProviderStatus[] | null>(null)
  const [providersError, setProvidersError] = useState('')
  const [nonce, setNonce] = useState(0)

  const hasUnavailable = Boolean(providers?.some(item => item.status !== 'available'))
  const hasAnyProvider = Boolean(providers?.length)

  useEffect(() => {
    const refresh = () => setNonce(prev => prev + 1)
    statusRefreshListeners.add(refresh)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (!hasAnyProvider || hasUnavailable)) refresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      statusRefreshListeners.delete(refresh)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [hasAnyProvider, hasUnavailable])

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([context.signal, controller.signal])
    void invokeDatasource<ExternalProvidersResult>(context, { action: 'datasource.providers' }, signal)
      .then(result => {
        if (signal.aborted) return
        setProviders(result.providers ?? [])
        setProvidersError('')
      })
      .catch(cause => {
        if (signal.aborted || isAbortError(cause)) return
        setProvidersError(errorMessage(cause))
      })
    return () => controller.abort()
  }, [context, nonce])

  const recheck = useCallback(() => setNonce(prev => prev + 1), [])

  if (providersError) {
    return (
      <section style={{ ...s.panel, marginBottom: 0 }}>
        <Alert type="error" title={`外部数据源状态读取失败：${providersError}`} action={<Button size="small" onClick={recheck}>重试</Button>} />
      </section>
    )
  }

  if (!providers || providers.length === 0) {
    if (input.mode === 'project-import') {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前未安装外部记录数据源插件" />
    }
    return null
  }

  return (
    <div style={s.stack}>
      {providers.map(provider => provider.status === 'available' ? (
        input.mode === 'project-import' ? (
          <ProjectImportProviderPanel
            key={provider.providerId}
            context={context}
            input={input}
            providerId={provider.providerId}
            descriptor={provider.descriptor}
            parentNonce={nonce}
          />
        ) : (
          <AvailableProviderPanel
            key={provider.providerId}
            context={context}
            input={input}
            providerId={provider.providerId}
            descriptor={provider.descriptor}
            parentNonce={nonce}
          />
        )
      ) : (
        <UnavailableProviderPanel
          key={provider.providerId}
          provider={provider}
          onRecheck={recheck}
        />
      ))}
    </div>
  )
}
