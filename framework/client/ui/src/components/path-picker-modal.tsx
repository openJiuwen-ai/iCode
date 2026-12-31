// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Alert, Breadcrumb, Button, Empty, Input, Modal, Spin, Tooltip } from 'antd'
import { ArrowUpOutlined, EyeInvisibleOutlined, EyeOutlined, FileOutlined, FolderOutlined, HomeOutlined, HddOutlined, SearchOutlined } from '@ant-design/icons'
import { failureMessage, withDiagnosticId, type BrowserObservation } from '../contracts/browser-observation.js'
import type { PathPickOptions, PathPickSuggestion } from '../contracts/path-picker.js'
import type { FsListOptions, RemoteDirectoryEntry, RemoteDirectoryListing } from '../contracts/remote-endpoints.js'

export type FetchDirectoryListing = (targetPath?: string, options?: FsListOptions) => Promise<RemoteDirectoryListing>

export interface PathPickerViewProps {
  options: PathPickOptions
  remoteEndpointName?: string
  fetchDirectory: FetchDirectoryListing
  onSelect: (path: string) => void
  onCancel: () => void
  embedded?: boolean
}

export interface PathPickerModalProps {
  open: boolean
  options: PathPickOptions
  remoteEndpointName?: string
  fetchDirectory: FetchDirectoryListing
  onSelect: (path: string) => void
  onCancel: () => void
}

function splitPathSegments(currentPath: string): Array<{ label: string; target: string }> {
  if (!currentPath) return []
  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(currentPath)
  if (driveMatch) {
    const drive = `${driveMatch[1]}\\`
    const rest = driveMatch[2]!.replace(/[\\/]+$/, '')
    const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : []
    const items: Array<{ label: string; target: string }> = [{ label: drive, target: drive }]
    let acc = driveMatch[1]!
    for (const part of parts) {
      acc += `\\${part}`
      items.push({ label: part, target: acc })
    }
    return items
  }
  if (currentPath === '/') return [{ label: '/', target: '/' }]
  const trimmed = currentPath.replace(/\/+$/, '')
  const parts = trimmed.split('/').filter(Boolean)
  const items: Array<{ label: string; target: string }> = [{ label: '/', target: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    items.push({ label: part, target: acc })
  }
  return items
}

function parentOfPath(value: string): string | undefined {
  const trimmed = value.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return undefined
  if (/^[A-Za-z]:$/.test(trimmed)) return undefined
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (idx < 0) return undefined
  if (idx === 0) return '/'
  const prefix = trimmed.slice(0, idx)
  if (/^[A-Za-z]:$/.test(prefix)) return `${prefix}\\`
  return prefix
}

function hasHiddenSegment(value: string | undefined): boolean {
  if (!value) return false
  return value.split(/[\\/]+/).some(segment => segment.length > 1 && segment.startsWith('.'))
}

function matchesExtension(name: string, extensions?: readonly string[]): boolean {
  if (!extensions?.length) return true
  const lower = name.toLowerCase()
  return extensions.some(ext => {
    const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
    return lower.endsWith(normalized)
  })
}

export class DirectoryFetchError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'DirectoryFetchError'
  }
}

export function createFsFetcher(
  observation: Pick<BrowserObservation, 'tracedFetch'>,
  endpointId?: string,
): FetchDirectoryListing {
  return async (targetPath, options) => {
    const params = new URLSearchParams()
    if (targetPath !== undefined && targetPath !== '') params.set('path', targetPath)
    if (options?.mode) params.set('mode', options.mode)
    if (options?.includeHidden !== undefined) params.set('includeHidden', options.includeHidden ? '1' : '0')
    if (options?.query) params.set('query', options.query)
    const serialized = params.toString()
    const query = serialized ? `?${serialized}` : ''
    const url = endpointId
      ? `/api/remote-endpoints/${encodeURIComponent(endpointId)}/fs/list${query}`
      : `/api/fs/list${query}`
    const opName = endpointId ? 'ui.remote-endpoints.fs.list' : 'ui.local-fs.list'
    const response = await observation.tracedFetch(opName, url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
    const text = await response.text()
    let payload: (RemoteDirectoryListing & { error?: unknown; code?: unknown }) | undefined
    if (text.trim()) {
      try {
        payload = JSON.parse(text) as RemoteDirectoryListing & { error?: unknown; code?: unknown }
      } catch {
        throw withDiagnosticId(new DirectoryFetchError(`目录响应格式无效 (${response.status})`, response.status), response)
      }
    }
    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : undefined
      const localized = code === 'sensitive-directory-denied'
        ? '出于安全限制，不允许浏览该敏感目录'
        : code === 'path-outside-root'
          ? '不允许访问超出允许根目录的路径'
          : code === 'permission-denied'
            ? '没有权限读取该目录'
            : undefined
      const fallbackText = response.status === 404 && !endpointId && !code
        ? '当前客户端 Core 版本不支持目录浏览，请升级客户端或直接输入绝对路径'
        : `目录读取失败 (${response.status})`
      const message = localized ?? (typeof payload?.error === 'string' && payload.error ? payload.error : fallbackText)
      throw withDiagnosticId(new DirectoryFetchError(message, response.status, code), response)
    }
    if (!payload || typeof payload.path !== 'string' || !Array.isArray(payload.entries)) {
      throw withDiagnosticId(new DirectoryFetchError('目录清单格式无效', 502), response)
    }
    return payload
  }
}

export function PathPickerView({
  options,
  remoteEndpointName,
  fetchDirectory,
  onSelect,
  onCancel,
  embedded = false,
}: PathPickerViewProps) {
  const mode = options.mode
  const initialTrimmed = options.initialPath?.trim() || undefined
  const [listing, setListing] = useState<RemoteDirectoryListing | undefined>(undefined)
  const [pathInput, setPathInput] = useState(initialTrimmed ?? '')
  const [filterQuery, setFilterQuery] = useState('')
  const [showHidden, setShowHidden] = useState(() => Boolean(options.showHidden) || hasHiddenSegment(initialTrimmed))
  const [selectedFile, setSelectedFile] = useState<string | undefined>(undefined)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const requestEpoch = useRef(0)
  const pathInputDirty = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const initialized = useRef(false)

  const navigate = useCallback(async (
    targetPath?: string,
    overrides?: { includeHidden?: boolean; query?: string; allowInitialRecovery?: boolean; preserveInputIfDirty?: boolean },
  ) => {
    const epoch = ++requestEpoch.current
    if (!overrides?.preserveInputIfDirty) pathInputDirty.current = false
    const hiddenFlag = overrides?.includeHidden ?? showHidden
    const queryValue = overrides?.query ?? filterQuery
    setLoading(true)
    setError('')
    if (!overrides?.allowInitialRecovery) setNotice('')
    try {
      const next = await fetchDirectory(targetPath, {
        mode,
        includeHidden: hiddenFlag,
        ...(queryValue.trim() ? { query: queryValue.trim() } : {}),
      })
      if (epoch !== requestEpoch.current) return
      setListing(next)
      if (!overrides?.preserveInputIfDirty || !pathInputDirty.current) setPathInput(next.path)
      setActiveIndex(-1)
      if (mode === 'file') {
        setSelectedFile(current => (current && next.entries.some(item => item.kind === 'file' && item.path === current) ? current : undefined))
      } else {
        setSelectedFile(undefined)
      }
    } catch (cause) {
      if (epoch !== requestEpoch.current) return
      if (overrides?.allowInitialRecovery && targetPath && cause instanceof DirectoryFetchError && (cause.code === 'not-a-directory' || cause.code === 'not-found')) {
        const expectedFile = cause.code === 'not-a-directory' && mode === 'file' ? targetPath : undefined
        let probe = parentOfPath(targetPath)
        let attempts = 0
        while (probe && attempts < 4) {
          attempts += 1
          try {
            const recovered = await fetchDirectory(probe, { mode, includeHidden: hiddenFlag })
            if (epoch !== requestEpoch.current) return
            setListing(recovered)
            if (!overrides?.preserveInputIfDirty || !pathInputDirty.current) setPathInput(recovered.path)
            setActiveIndex(-1)
            setSelectedFile(expectedFile && recovered.entries.some(item => item.kind === 'file' && item.path === expectedFile) ? expectedFile : undefined)
            setNotice(cause.code === 'not-a-directory' ? '已定位到所在目录' : '原路径不存在，已定位到上级目录')
            return
          } catch (retryCause) {
            if (retryCause instanceof DirectoryFetchError && retryCause.code === 'not-found') {
              probe = parentOfPath(probe)
              continue
            }
            break
          }
        }
        try {
          const homeListing = await fetchDirectory(undefined, { mode, includeHidden: hiddenFlag })
          if (epoch !== requestEpoch.current) return
          setListing(homeListing)
          if (!overrides?.preserveInputIfDirty || !pathInputDirty.current) setPathInput(homeListing.path)
          setActiveIndex(-1)
          setNotice('原路径不存在，已打开主目录')
          return
        } catch (homeCause) {
          if (epoch !== requestEpoch.current) return
          setError(failureMessage(homeCause))
          return
        }
      }
      setError(failureMessage(cause))
    } finally {
      if (epoch === requestEpoch.current) setLoading(false)
    }
  }, [fetchDirectory, filterQuery, mode, showHidden])

  useEffect(() => {
    if (initialized.current) return
    initialized.current = true
    void navigate(initialTrimmed, { allowInitialRecovery: Boolean(initialTrimmed), preserveInputIfDirty: true })
  }, [initialTrimmed, navigate])

  const entries = useMemo(() => {
    const raw = listing?.entries ?? []
    if (mode !== 'file' || !options.extensions?.length) return raw
    return [...raw].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      if (a.kind === 'file') {
        const am = matchesExtension(a.name, options.extensions)
        const bm = matchesExtension(b.name, options.extensions)
        if (am !== bm) return am ? -1 : 1
      }
      return a.name.localeCompare(b.name)
    })
  }, [listing?.entries, mode, options.extensions])

  const quickLocations = useMemo(() => {
    const seen = new Set<string>()
    const items: Array<{ label: string; path: string; kind: 'home' | 'root' | 'drive' | 'suggested' }> = []
    for (const root of listing?.roots ?? []) {
      if (seen.has(root.path)) continue
      seen.add(root.path)
      items.push(root)
    }
    for (const suggestion of (options.suggestedPaths ?? []) as readonly PathPickSuggestion[]) {
      const value = suggestion.path.trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      const tail = value.replace(/[\\/]+$/, '').split(/[\\/]+/).at(-1) || value
      items.push({ label: suggestion.label || tail, path: value, kind: 'suggested' })
    }
    return items
  }, [listing?.roots, options.suggestedPaths])

  const segments = useMemo(() => splitPathSegments(listing?.path ?? pathInput), [listing?.path, pathInput])
  const selectedResult = mode === 'file' ? selectedFile : (listing?.path || pathInput.trim() || undefined)
  const heading = options.title ?? (
    remoteEndpointName
      ? (mode === 'file' ? `选择远端文件 · ${remoteEndpointName}` : `选择远端目录 · ${remoteEndpointName}`)
      : (mode === 'file' ? '选择文件' : '选择目录')
  )
  const confirmLabel = options.confirmText ?? (mode === 'file' ? '选择文件' : '选择当前目录')

  const activateEntry = (entry: RemoteDirectoryEntry) => {
    if (entry.kind === 'directory') {
      setFilterQuery('')
      void navigate(entry.path, { query: '' })
      return
    }
    if (mode === 'file') {
      setSelectedFile(entry.path)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target
    const inTextInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
      return
    }
    if (inTextInput) return
    if (event.key === 'ArrowDown' && entries.length > 0) {
      event.preventDefault()
      const next = activeIndex < entries.length - 1 ? activeIndex + 1 : 0
      setActiveIndex(next)
      if (mode === 'file' && entries[next]?.kind === 'file') setSelectedFile(entries[next]!.path)
      return
    }
    if (event.key === 'ArrowUp' && entries.length > 0) {
      event.preventDefault()
      const next = activeIndex > 0 ? activeIndex - 1 : entries.length - 1
      setActiveIndex(next)
      if (mode === 'file' && entries[next]?.kind === 'file') setSelectedFile(entries[next]!.path)
      return
    }
    if (event.key === 'Enter' && activeIndex >= 0 && entries[activeIndex]) {
      event.preventDefault()
      const entry = entries[activeIndex]!
      if (entry.kind === 'directory') {
        activateEntry(entry)
      } else if (mode === 'file') {
        onSelect(entry.path)
      }
      return
    }
    if (event.key === 'Backspace' && listing?.parent && !loading) {
      event.preventDefault()
      setFilterQuery('')
      void navigate(listing.parent, { query: '' })
    }
  }

  return (
    <div className="path-picker-view" onKeyDown={handleKeyDown} tabIndex={-1}>
      {!embedded && (
        <header className="path-picker-head">
          <h3>{heading}</h3>
          <Button type="text" size="small" aria-label="关闭" onClick={onCancel}>×</Button>
        </header>
      )}

      <div className="path-picker-body">
        <div className="remote-dir-input-row">
          <Button
            icon={<ArrowUpOutlined />}
            aria-label="上一级目录"
            disabled={loading || !listing?.parent}
            onClick={() => {
              if (!listing?.parent) return
              setFilterQuery('')
              void navigate(listing.parent, { query: '' })
            }}
          />
          <Input
            aria-label="绝对路径"
            value={pathInput}
            placeholder={listing?.platform === 'win32' ? 'C:\\workspace\\project' : '/workspace/project'}
            onChange={event => {
              pathInputDirty.current = true
              setPathInput(event.target.value)
            }}
            onPressEnter={() => {
              const target = pathInput.trim() || undefined
              const nextHidden = showHidden || hasHiddenSegment(target)
              if (nextHidden !== showHidden) setShowHidden(nextHidden)
              setFilterQuery('')
              void navigate(target, { includeHidden: nextHidden, query: '' })
            }}
          />
          <Button
            onClick={() => {
              const target = pathInput.trim() || undefined
              const nextHidden = showHidden || hasHiddenSegment(target)
              if (nextHidden !== showHidden) setShowHidden(nextHidden)
              setFilterQuery('')
              void navigate(target, { includeHidden: nextHidden, query: '' })
            }}
          >
            前往
          </Button>
        </div>

        {quickLocations.length > 0 && (
          <div className="path-picker-quick" role="group" aria-label="快捷位置">
            {quickLocations.map(item => (
              <Tooltip key={`${item.kind}:${item.path}`} title={item.path}>
                <button
                  type="button"
                  className={`path-picker-chip${listing?.path === item.path ? ' active' : ''}`}
                  disabled={loading}
                  onClick={() => {
                    setFilterQuery('')
                    void navigate(item.path, { query: '' })
                  }}
                >
                  {item.kind === 'home' ? <HomeOutlined /> : item.kind === 'drive' ? <HddOutlined /> : <FolderOutlined />}
                  <span>{item.label}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        )}

        <div className="path-picker-toolbar">
          <div className="path-picker-crumbs">
            {segments.length > 0 && (
              <Breadcrumb
                className="remote-dir-breadcrumb"
                separator="›"
                items={segments.map(segment => ({
                  title: (
                    <button
                      type="button"
                      className="remote-dir-crumb-btn"
                      onClick={() => {
                        setFilterQuery('')
                        void navigate(segment.target, { query: '' })
                      }}
                    >
                      {segment.label}
                    </button>
                  ),
                }))}
              />
            )}
          </div>
          <div className="path-picker-filter-controls">
            <Input
              size="small"
              allowClear
              aria-label="按名称筛选"
              prefix={<SearchOutlined />}
              placeholder="筛选名称"
              value={filterQuery}
              style={{ width: 156 }}
              onChange={event => {
                const value = event.target.value
                setFilterQuery(value)
                void navigate(listing?.path ?? (pathInput.trim() || undefined), { query: value })
              }}
            />
            <Tooltip title={showHidden ? '隐藏以 . 开头的项目' : '显示以 . 开头的隐藏项目'}>
              <Button
                size="small"
                type={showHidden ? 'primary' : 'default'}
                ghost={showHidden}
                aria-label="切换隐藏项"
                aria-pressed={showHidden}
                icon={showHidden ? <EyeOutlined /> : <EyeInvisibleOutlined />}
                onClick={() => {
                  const next = !showHidden
                  setShowHidden(next)
                  void navigate(listing?.path ?? (pathInput.trim() || undefined), { includeHidden: next })
                }}
              >
                隐藏项
              </Button>
            </Tooltip>
          </div>
        </div>

        {notice && <Alert type="info" showIcon title={notice} />}
        {error && <Alert type="error" showIcon title={error} />}

        <div className="remote-dir-list" ref={listRef} role="listbox" aria-label={mode === 'file' ? '目录与文件列表' : '目录列表'}>
          {loading ? (
            <div className="remote-dir-loading">
              <Spin size="small" />
            </div>
          ) : entries.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filterQuery.trim() ? '没有匹配项' : '此目录为空'} />
          ) : (
            entries.map((entry, idx) => {
              const isSelected = (mode === 'file' && selectedFile === entry.path) || idx === activeIndex
              const mutedFile = mode === 'file' && entry.kind === 'file' && !matchesExtension(entry.name, options.extensions)
              return (
                <button
                  key={entry.path}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`remote-dir-entry ${entry.kind}${isSelected ? ' selected' : ''}${mutedFile ? ' muted' : ''}`}
                  onClick={() => {
                    setActiveIndex(idx)
                    activateEntry(entry)
                  }}
                  onDoubleClick={() => {
                    if (entry.kind === 'file' && mode === 'file') onSelect(entry.path)
                  }}
                >
                  {entry.kind === 'directory' ? <FolderOutlined /> : <FileOutlined />}
                  <span className="remote-dir-entry-name">{entry.name}</span>
                </button>
              )
            })
          )}
        </div>

        {listing?.truncated && (
          <div className="path-picker-truncated">
            仅显示前 {listing.entries.length} 项（共 {listing.totalEntries} 项），可输入名称筛选
          </div>
        )}
      </div>

      {!embedded && (
        <footer className="path-picker-foot">
          <span className="path-picker-selected-preview" title={selectedResult ?? ''}>
            {selectedResult ?? (mode === 'file' ? '请选择文件' : '')}
          </span>
          <div className="path-picker-foot-actions">
            <Button onClick={onCancel}>取消</Button>
            <Button
              type="primary"
              disabled={!selectedResult || loading}
              onClick={() => { if (selectedResult) onSelect(selectedResult) }}
            >
              {confirmLabel}
            </Button>
          </div>
        </footer>
      )}
    </div>
  )
}

export function PathPickerModal({
  open,
  options,
  remoteEndpointName,
  fetchDirectory,
  onSelect,
  onCancel,
}: PathPickerModalProps) {
  const heading = options.title ?? (
    remoteEndpointName
      ? (options.mode === 'file' ? `选择远端文件 · ${remoteEndpointName}` : `选择远端目录 · ${remoteEndpointName}`)
      : (options.mode === 'file' ? '选择文件' : '选择目录')
  )
  return (
    <Modal
      open={open}
      title={heading}
      footer={null}
      onCancel={onCancel}
      width={620}
      destroyOnHidden
    >
      <PathPickerView
        options={options}
        remoteEndpointName={remoteEndpointName}
        fetchDirectory={fetchDirectory}
        onSelect={onSelect}
        onCancel={onCancel}
      />
    </Modal>
  )
}
