// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../contracts/browser-observation.js'
import { admitPageContributions, registeredPages, contributionRoute, pageRouteHash, type ClientContext } from '../page-registry.js'
import { currentUiSlots } from '../extension-runtime.js'
import { prefersReducedMotion, type UiApiVersion } from '../contracts/ui.js'
import { Component, useCallback, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { Button, Input, Select, Space, Tag } from 'antd'
import { CloseOutlined, LinkOutlined, PlusOutlined, PoweroffOutlined, ReloadOutlined } from '@ant-design/icons'
import type { ExtensionContributions } from '../../../shared/extension-contracts/extension-manifest.js'
import type { ExtensionState } from '../../../plugins/contracts/extension-state.js'
import { useBrowserObservation } from '../browser-observation.js'

export interface ManagedExtension extends ExtensionState {
  uiApi?: UiApiVersion
  category?: 'business-adapter' | 'custom'
  entry?: string
  contributions?: ExtensionContributions
  manifest?: { entry?: string, contributions?: ExtensionContributions }
}

interface BridgeRequest {
  protocol: 'icode-teams'
  version: 1
  id: string
  method: 'client.state.read' | 'action.invoke' | 'navigation.open'
  params?: unknown
}

const bridgeMethods = new Set<BridgeRequest['method']>(['client.state.read', 'action.invoke', 'navigation.open'])

export class ExtensionErrorBoundary extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: '' }
  static getDerivedStateFromError(error: unknown) { return { error: failureMessage(error) } }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('extension UI failed', error, info.componentStack) }
  render() { return this.state.error ? <p className="error panel" role="alert">扩展界面异常：{this.state.error}</p> : this.props.children }
}

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Partial<BridgeRequest>
  return request.protocol === 'icode-teams'
    && request.version === 1
    && typeof request.id === 'string'
    && /^[a-zA-Z0-9._:-]{1,128}$/.test(request.id)
    && typeof request.method === 'string'
    && bridgeMethods.has(request.method as BridgeRequest['method'])
}

function extensionContributions(extension: ManagedExtension) {
  return extension.contributions ?? extension.manifest?.contributions ?? {}
}

function ExtensionFrame({ extension, pageId, onClose }: { pageId?: string; extension: ManagedExtension, onClose(): void }) {
  const { tracedFetch } = useBrowserObservation()
  const frame = useRef<HTMLIFrameElement>(null)
  const page = pageId ? extensionContributions(extension).pages?.find(page => page.id === pageId) : extensionContributions(extension).pages?.[0]
  const path = page?.path?.replace(/^\/+/, '') || 'index.html'
  const entry = extension.entry ?? extension.manifest?.entry
  const source = extension.extensionType === 'h5' && entry
    ? (pageId && page?.path ? new URL(page.path, entry).href : entry)
    : `/api/extensions/${encodeURIComponent(extension.id)}/content/${path.split('/').map(encodeURIComponent).join('/')}`
  const expectedOrigin = extension.extensionType === 'h5' && entry ? new URL(entry).origin : 'null'

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void tracedFetch('ui.extension.show', `/api/extensions/${encodeURIComponent(extension.id)}/show`, { method: 'POST' })
    const receive = async (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return
      if (event.origin !== expectedOrigin || !isBridgeRequest(event.data)) return
      const request = event.data
      const target = event.source as Window
      let payload: unknown
      try {
        const response = await tracedFetch('ui.extension.bridge', `/api/extensions/${encodeURIComponent(extension.id)}/bridge`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ origin: event.origin, message: request }), signal: controller.signal,
        })
        payload = await response.json()
        if (!response.ok) throw new Error((payload as { error?: string })?.error ?? `Bridge failed (${response.status})`)
        if (active && frame.current?.contentWindow === target) target.postMessage((payload as { response?: unknown }).response ?? payload, expectedOrigin === 'null' ? '*' : expectedOrigin)
      } catch (cause) {
        if (active && frame.current?.contentWindow === target) target.postMessage({ protocol: request.protocol, version: 1, id: request.id, error: cause instanceof Error ? cause.message : String(cause) }, expectedOrigin === 'null' ? '*' : expectedOrigin)
      }
    }
    window.addEventListener('message', receive)
    return () => {
      active = false
      controller.abort()
      window.removeEventListener('message', receive)
      void tracedFetch('ui.extension.hide', `/api/extensions/${encodeURIComponent(extension.id)}/hide`, { method: 'POST' })
    }
  }, [extension.id, extension.version, pageId, source, expectedOrigin, tracedFetch])

  useEffect(() => { document.getElementById(`extension-view-${extension.id}`)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'instant' : 'smooth', block: 'start' }) }, [extension.id])

  return <section id={`extension-view-${extension.id}`} className="extension-viewer panel" aria-labelledby="extension-viewer-title">
    <div className="panel-heading"><div><p className="eyebrow">{extension.extensionType}</p><h2 id="extension-viewer-title">{page?.title ?? extension.name}</h2></div><Button icon={<CloseOutlined />} onClick={onClose}>关闭</Button></div>
    <iframe ref={frame} title={page?.title ?? extension.name} sandbox={extension.extensionType === 'h5' ? 'allow-scripts allow-same-origin' : 'allow-scripts'} src={source} />
  </section>
}

function healthLabel(health: string): string {
  if (health === 'healthy') return '正常'
  if (health === 'critical') return '异常'
  if (health === 'offline') return '离线'
  return health
}

export function ExtensionDetails({ extension, showHealth = false }: { extension: ManagedExtension; showHealth?: boolean }) {
  return <>
    {showHealth && <p>运行健康：<Tag color={extension.health === 'healthy' ? 'green' : extension.health === 'critical' || extension.health === 'offline' ? 'red' : 'default'}>{healthLabel(extension.health)}</Tag></p>}
    <details><summary>扩展详情</summary><dl className="extension-facts"><div><dt>发布者</dt><dd>{extension.publisher}</dd></div><div><dt>来源</dt><dd>{extension.source}</dd></div><div><dt>承载</dt><dd>{extension.extensionType}</dd></div></dl>
      <p className="permissions"><strong>权限：</strong>{extension.permissions.length ? extension.permissions.join(' · ') : '无'}</p>
      {extension.extensionType === 'native' && !extension.source.startsWith('npm:') && !extension.source.startsWith('local:') && <p>更新由 Control 发布管理。</p>}
    </details>
    {extension.lastError && <p className="error">{extension.lastError}</p>}
  </>
}

const CARD_TONES = [
  'var(--ui-color-primary)',
  'var(--ui-color-remote-teal)',
  'var(--ui-color-remote-amber)',
  'var(--ui-color-remote-indigo)',
  'var(--ui-color-remote-rose)',
  'var(--ui-color-remote-emerald)',
] as const

function cardTone(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  return CARD_TONES[hash % CARD_TONES.length]!
}

function ExtensionCard({ extension, onChanged, onOpen }: { extension: ManagedExtension, onChanged(): Promise<void>, onOpen(): void }) {
  const { tracedFetch } = useBrowserObservation()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const contributions = extensionContributions(extension)
  const operate = async (action: 'enable' | 'disable' | 'check-update' | 'update') => {
    setBusy(action); setError('')
    try {
      const response = await tracedFetch(`ui.extension.${action}`, `/api/extensions/${encodeURIComponent(extension.id)}/${action}`, { method: 'POST' })
      const value = await response.json()
      if (!response.ok) throw new Error(value?.error ?? `${action} failed (${response.status})`)
      await onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy('') }
  }

  const toggleAction = extension.enabled ? 'disable' : 'enable'
  const updateAction = extension.extensionType === 'native' ? 'check-update' : 'update'
  const tone = cardTone(extension.id)
  return <article className="extension-card">
    <div className="extension-title">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <span aria-hidden style={{ width: 38, height: 38, borderRadius: 10, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 15, color: tone, background: `color-mix(in srgb, ${tone} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{(extension.name.trim().slice(0, 1) || 'E').toUpperCase()}</span>
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, lineHeight: 1.35 }}>{extension.name}</h3>
          {extension.name !== extension.id && <code style={{ fontSize: 11.5, color: 'var(--ui-color-muted)' }}>{extension.id}</code>}
        </div>
      </div>
      <Tag color={extension.health === 'healthy' ? 'green' : extension.health === 'critical' || extension.health === 'offline' ? 'red' : 'default'}>{healthLabel(extension.health)}</Tag>
    </div>
    <dl className="extension-facts">
      <div><dt>承载</dt><dd>{extension.extensionType}</dd></div><div className="extension-version"><dt>版本</dt><dd>{extension.version}</dd></div>
    </dl>
    <ExtensionDetails extension={extension} />
    {error && <p className="error" role="alert">{error}</p>}
    <div className="card-actions">
      <Button icon={<PoweroffOutlined />} loading={busy === toggleAction} disabled={!!busy} onClick={() => void operate(toggleAction)}>{extension.enabled ? '停用' : '启用'}</Button>
      {extension.extensionType !== 'native' && <Button icon={<ReloadOutlined />} loading={busy === updateAction} disabled={!!busy} onClick={() => void operate(updateAction)}>检查并更新</Button>}
      {contributions.pages?.length ? <Button icon={<LinkOutlined />} disabled={!extension.enabled || extension.health !== 'healthy'} onClick={extension.extensionType === 'native' ? () => location.assign(`#bundle-${extension.id}`) : onOpen}>打开页面</Button> : null}
    </div>
  </article>
}

export function ExtensionManager({ revision = 0, view = 'manage', openId, openPageId, embedded = false, excludeMarket = false, context = { device: 'local', preview: false } }: { openPageId?: string; revision?: number, view?: 'custom' | 'manage', openId?: string; embedded?: boolean; excludeMarket?: boolean; context?: ClientContext }) {
  const { tracedFetch } = useBrowserObservation()
  const [extensions, setExtensions] = useState<ManagedExtension[]>([])
  const [manifestUrl, setManifestUrl] = useState('')
  const [installType, setInstallType] = useState<'h5' | 'miniapp'>('h5')
  const [opened, setOpened] = useState<ManagedExtension>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const inventoryRequest = useRef<{ sequence: number; controller?: AbortController }>({ sequence: 0 })

  const refresh = useCallback(async () => {
    const sequence = ++inventoryRequest.current.sequence
    inventoryRequest.current.controller?.abort()
    const controller = new AbortController()
    inventoryRequest.current.controller = controller
    setError(''); setLoading(true)
    try {
      const response = await tracedFetch('ui.extensions.list', '/api/extensions', { cache: 'no-store', headers: { accept: 'application/json' }, signal: controller.signal })
      const value = await response.json()
      if (sequence !== inventoryRequest.current.sequence) return
      if (!response.ok) throw new Error(value?.error ?? `Extension request failed (${response.status})`)
      if (!Array.isArray(value.extensions)) throw new Error('Invalid extension inventory response')
      setExtensions(value.extensions)
    } catch (cause) {
      if (sequence === inventoryRequest.current.sequence && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    } finally { if (sequence === inventoryRequest.current.sequence) setLoading(false) }
  }, [tracedFetch])

  useEffect(() => {
    const requests = inventoryRequest.current
    void refresh()
    return () => { requests.sequence++; requests.controller?.abort() }
  }, [revision, refresh])
  useEffect(() => { setOpened(openId ? extensions.find(extension => extension.id === openId && extension.enabled) : undefined) }, [extensions, openId])

  const install = async () => {
    setError('')
    try {
      const url = new URL(manifestUrl)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('扩展源必须使用 HTTP 或 HTTPS')
      const body = { type: installType, source: url.href }
      const response = await tracedFetch('ui.extension.install', '/api/extensions/install', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      const value = await response.json()
      if (!response.ok) throw new Error(value?.error ?? `安装失败 (${response.status})`)
      setManifestUrl(''); await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }

  const business = extensions.filter(extension => extension.category === 'business-adapter')
  const custom = extensions.filter(extension => !business.includes(extension))
  const applicationPages = custom.filter(extension => extension.enabled && extension.extensionType !== 'native' && extensionContributions(extension).pages?.length)
  const admission = admitPageContributions(currentUiSlots(), context, applicationPages.flatMap(extension => {
    if (extension.extensionType !== 'h5' && extension.extensionType !== 'miniapp') return []
    const type = extension.extensionType
    return (extensionContributions(extension).pages ?? []).map(page => ({ ...page, id: extension.id, pageId: page.id, version: extension.version, uiApi: extension.uiApi, type, entry: extension.entry }))
  }))
  const externalPages = registeredPages(admission.slots, context, admission.externalPages).flatMap(page => page.external ? [page.external] : [])
  const visiblePage = (extension: ManagedExtension, page: NonNullable<ExtensionContributions['pages']>[number]) => externalPages.some(item => item.extensionId === extension.id && item.pageId === page.id && item.version === extension.version)
  const openedPage = opened && (openPageId ? extensionContributions(opened).pages?.find(page => page.id === openPageId) : extensionContributions(opened).pages?.[0])
  const cards = (items: ManagedExtension[]) => items.length
    ? <div className="extension-grid">{items.map(extension => <ExtensionCard key={extension.id} extension={extension} onChanged={refresh} onOpen={() => {
      const firstPage = extensionContributions(extension).pages?.[0]
      if (view === 'manage' && firstPage) location.hash = pageRouteHash({ route: contributionRoute(extension.id, firstPage.id) }, context)
      else setOpened(extension)
    }} />)}</div>
    : <p className="empty">暂无扩展。</p>

  return <>
    {view === 'custom' && error && <p role="alert">{error}</p>}
    {view === 'custom' && admission.issues.length > 0 && <p role="alert">{admission.issues.join('; ')}</p>}
    {view === 'custom' && loading && <p role="status">正在加载扩展…</p>}
    {view === 'custom' && !opened && <section className="panel application-pages" aria-labelledby="application-pages-heading"><div className="panel-heading"><div><p className="eyebrow">已安装应用</p><h2 id="application-pages-heading">自定义应用</h2><p>选择一个业务应用进入；承载技术只在应用详情和创建时展示。</p></div></div>{applicationPages.length ? <div className="page-launchers">{applicationPages.flatMap(extension => (extensionContributions(extension).pages ?? []).filter(page => visiblePage(extension, page)).map(page => <a key={extension.id + page.id} href={pageRouteHash({ route: contributionRoute(extension.id, page.id) }, context)}><span>{extension.extensionType}</span><strong>{page.title}</strong><small>{extension.publisher} · {extension.version}</small></a>))}</div> : <p className="empty">暂无自定义应用，请前往扩展管理创建。</p>}</section>}
    {view === 'manage' && <section className="panel" data-ui-editor aria-labelledby="extension-install-heading">
      <div className="panel-heading"><div>{embedded ? <h3 id="extension-install-heading">手动安装</h3> : <h2 id="extension-install-heading">Teams 扩展管理</h2>}<p>通过 Manifest URL 安装 H5 或 MiniApp 扩展。</p></div><Button icon={<ReloadOutlined />} onClick={() => void refresh()}>刷新</Button></div>
      <div className="extension-install">
        <span className="extension-install-label">承载类型</span>
        <Select value={installType} onChange={(value: 'h5' | 'miniapp') => setInstallType(value)} options={[{ value: 'h5', label: 'H5 Manifest' }, { value: 'miniapp', label: 'MiniApp 签名包' }]} />
        <span className="extension-install-label">Manifest URL</span>
        <Space.Compact className="extension-install-url">
          <Input type="url" required placeholder="https://example.com/manifest.json" value={manifestUrl} onChange={event => setManifestUrl(event.target.value)} onPressEnter={() => void install()} />
          <Button type="primary" icon={<PlusOutlined />} onClick={() => void install()}>安装</Button>
        </Space.Compact>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {loading && <p aria-live="polite">正在加载扩展…</p>}
    </section>}
    {view === 'manage' && <section className="panel" aria-labelledby="custom-apps-heading">{embedded ? <h3 id="custom-apps-heading">其他已安装扩展</h3> : <h2 id="custom-apps-heading">已安装扩展</h2>}<p>查看扩展的来源、版本、权限和健康状态，管理启停及更新。</p>{!loading && !error && cards(extensions.filter(extension => !excludeMarket || extension.extensionType !== 'native' || (!extension.source.startsWith('npm:') && !extension.source.startsWith('local:'))))}</section>}
    {view === 'manage' && !embedded && <p>市场扩展的安装、订阅和版本管理请前往 <a href="#extensions">扩展市场</a>或<a href="#extensions?tab=mine">我的扩展</a>。</p>}
    {view === 'custom' && openId && !loading && !opened && <p role="status">该扩展不可用或已停用。<a href="#extensions?tab=mine">查看我的扩展</a></p>}
    {view === 'custom' && opened && openPageId && !extensionContributions(opened).pages?.some(page => page.id === openPageId) && <p role="status">该扩展页面已移除。</p>}
    {view === 'custom' && opened && openedPage && !visiblePage(opened, openedPage) && <p role="status">当前上下文不可访问该扩展页面。</p>}
    {view === 'custom' && opened && openedPage && visiblePage(opened, openedPage) && <ExtensionFrame key={JSON.stringify([opened.id, opened.version, openPageId])} extension={opened} pageId={openPageId} onClose={() => { location.hash = '#custom'; setOpened(undefined) }} />}
  </>
}
