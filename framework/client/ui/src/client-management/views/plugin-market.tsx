// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Input, Radio, Select, Space, Tabs, Tooltip, Typography } from 'antd'
import { DownloadOutlined, InfoCircleOutlined, UploadOutlined } from '@ant-design/icons'
import { useBrowserObservation } from '../../browser-observation.js'
import type { BrowserObservation } from '../../contracts/browser-observation.js'
import { ExtensionDetails, ExtensionManager, type ManagedExtension } from '../../extensions/manager.js'
import { routeHash, type PageRoute } from '../../page-registry.js'

interface Entry {
  name: string
  description: string
  audience: 'all' | 'group'
  groupId?: string
  subscribed?: boolean
  publisherUserId: string
  latestVersion?: string
  subscriberCount?: number
  registeredAt?: string
}
interface Installed { id: string; version: string; enabled: boolean; previousVersion?: string; market: { name: string; registry: string } }
interface LocalInstalled { id: string; version: string; enabled: boolean; previousVersion?: string; local: { path: string } }
interface Version { version: string; description: string; releaseNotes: string; engines?: Record<string, string>; os?: string[]; cpu?: string[] }
interface ExtensionItem { name: string; entry?: Entry; local?: Installed }
export type ExtensionTab = 'market' | 'mine' | 'publish'

const EXT_TONES = [
  'var(--ui-color-cat-1)',
  'var(--ui-color-cat-2)',
  'var(--ui-color-cat-3)',
  'var(--ui-color-cat-4)',
  'var(--ui-color-cat-5)',
  'var(--ui-color-cat-6)',
] as const

function extTone(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  return EXT_TONES[hash % EXT_TONES.length]!
}

function extMonogram(name: string): string {
  const clean = name.replace(/^@[^/]+\//, '').trim()
  return (clean.slice(0, 1) || 'E').toUpperCase()
}

function formatCount(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(count)
}

function StatusPill({ tone, dot, children }: { tone?: 'ok' | 'warn' | 'err' | 'info' | 'acc'; dot?: boolean; children: string }) {
  return <span className="ui-pill" data-tone={tone} data-dot={dot ? 'true' : undefined}>{children}</span>
}

export function TeamsExtensionsView({ route, revision }: { route: PageRoute; revision: number }) {
  const tab = route.tab ?? 'market'
  if (!['market', 'mine', 'publish'].includes(tab)) return <p role="alert">Teams 扩展页签不存在。</p>
  return <section aria-label="Teams 扩展">
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 }}>
      <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>Teams 扩展</h1>
      {tab !== 'publish' && <Button icon={<UploadOutlined />} onClick={() => { location.hash = routeHash({ path: 'extensions', tab: 'publish' }) }}>发布扩展</Button>}
    </div>
    <Tabs activeKey={tab} onChange={key => { location.hash = routeHash({ path: 'extensions', tab: key === 'market' ? undefined : key }) }} items={[
      { key: 'market', label: '扩展市场' },
      { key: 'mine', label: '我的扩展' },
      { key: 'publish', label: '扩展发布' },
    ]} />
    <PluginMarketView page={tab as ExtensionTab} revision={revision} />
  </section>
}

async function requestWithObservation<T>(observation: Pick<BrowserObservation, 'tracedFetch'>, path: string, input?: unknown): Promise<T> {
  const { tracedFetch } = observation
  const session = input === undefined ? undefined : await tracedFetch('ui.market.session', '/api/browser-session', { method: 'POST' })
  const token = session && (await session.json() as { csrfToken?: string }).csrfToken
  if (session && (!session.ok || !token)) throw new Error('本机浏览器会话不可用')
  const response = await tracedFetch('ui.market.request', path, input === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-icode-csrf': token! }, body: JSON.stringify(input),
  })
  const value = await response.json() as T & { error?: string }
  if (!response.ok) throw new Error(value.error ?? `扩展请求失败 (${response.status})`)
  return value
}

export function PluginMarketView({ page, revision = 0 }: { page: ExtensionTab; revision?: number }) {
  const observation = useBrowserObservation()
  const { tracedFetch } = observation
  const request = useCallback(<T,>(path: string, input?: unknown) => requestWithObservation<T>(observation, path, input), [observation])
  const [entries, setEntries] = useState<Entry[]>([])
  const [published, setPublished] = useState<Entry[]>([])
  const [registry, setRegistry] = useState('')
  const [installed, setInstalled] = useState<Installed[]>([])
  const [localPlugins, setLocalPlugins] = useState<LocalInstalled[]>([])
  const [localPluginsError, setLocalPluginsError] = useState('')
  const [publisherGroups, setPublisherGroups] = useState<Array<{ id: string; name: string }>>([])
  const [selected, setSelected] = useState('')
  const [versions, setVersions] = useState<Version[]>([])
  const [version, setVersion] = useState('')
  const [versionLoading, setVersionLoading] = useState(false)
  const [name, setName] = useState('')
  const [release, setRelease] = useState('')
  const [description, setDescription] = useState('')
  const [audience, setAudience] = useState<'all' | 'group'>('all')
  const [groupId, setGroupId] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [packageFile, setPackageFile] = useState<File | null>(null)
  const [search, setSearch] = useState('')
  const [publisher, setPublisher] = useState('')
  const [localRevision, setLocalRevision] = useState(0)
  const [runtimeExtensions, setRuntimeExtensions] = useState<ManagedExtension[]>([])
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeError, setRuntimeError] = useState('')
  const [marketError, setMarketError] = useState('')
  const [installedError, setInstalledError] = useState('')
  const [publishedError, setPublishedError] = useState('')
  const [groupsError, setGroupsError] = useState('')
  const [marketLoading, setMarketLoading] = useState(true)
  const refresh = useCallback(async (active: () => boolean = () => true) => {
    const readSource = async <T,>(path: string, apply: (value: T) => void, report: (error: string) => void) => {
      try { const value = await request<T>(path); if (active()) { apply(value); report('') } }
      catch (cause) { if (active()) report(cause instanceof Error ? cause.message : String(cause)) }
    }
    if (active()) setMarketLoading(true)
    await Promise.all([
      readSource<{ registry: string; entries: Entry[] }>('/api/plugin-market', market => { setEntries(market.entries); setRegistry(market.registry) }, cause => { setMarketError(cause); if (cause) setRegistry('') })
        .finally(() => { if (active()) setMarketLoading(false) }),
      readSource<{ plugins: Installed[] }>('/api/plugin-market/installed', local => setInstalled(local.plugins), setInstalledError),
      ...(page === 'mine' ? [
        readSource<{ plugins?: LocalInstalled[] }>('/api/local-plugins', local => {
          if (!Array.isArray(local.plugins)) throw new Error('本地插件清单格式错误')
          setLocalPlugins(local.plugins)
        }, setLocalPluginsError),
      ] : []),
      ...(page === 'publish' ? [
        readSource<{ entries: Entry[] }>('/api/plugin-market/publications', own => setPublished(own.entries), setPublishedError),
        readSource<{ groups: Array<{ id: string; name: string }> }>('/api/plugin-market/publisher-groups', managed => setPublisherGroups(managed.groups), setGroupsError),
      ] : []),
    ])
  }, [page, request])
  useEffect(() => {
    let active = true
    setLoading(true); setError('')
    void refresh(() => active).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [refresh, revision])
  useEffect(() => { setSelected('') }, [page])
  useEffect(() => {
    if (page !== 'mine') return
    let active = true
    setRuntimeLoading(true); setRuntimeError('')
    void request<{ extensions: ManagedExtension[] }>('/api/extensions').then(result => {
      if (!Array.isArray(result.extensions)) throw new Error('扩展运行清单格式错误')
      if (active) setRuntimeExtensions(result.extensions)
    }).catch(cause => { if (active) setRuntimeError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (active) setRuntimeLoading(false) })
    return () => { active = false }
  }, [page, request, revision, localRevision])
  useEffect(() => {
    let active = true
    setVersions([]); setVersion(''); setVersionLoading(!!selected)
    if (selected) {
      void request<{ versions: Version[] }>(`/api/plugin-market/versions?name=${encodeURIComponent(selected)}`)
        .then(result => { if (active) { setVersions(result.versions); setVersion(result.versions.at(-1)?.version ?? '') } })
        .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)) })
        .finally(() => { if (active) setVersionLoading(false) })
    }
    return () => { active = false }
  }, [selected, request])
  const operate = async (path: string, input: unknown, message: string) => {
    setBusy(true); setError(''); setNotice('')
    try { await request(path, input); await refresh(); setLocalRevision(value => value + 1); setNotice(message) }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  const catalog = page === 'publish' ? publishedError ? [] : published : marketError || marketLoading ? [] : entries
  const items = new Map<string, ExtensionItem>()
  for (const entry of catalog) {
    if (page !== 'mine' || entry.subscribed) items.set(entry.name, { name: entry.name, entry })
  }
  for (const local of installedError ? [] : installed) {
    const item = items.get(local.market.name)
    if (item) item.local = local
    else if (page === 'mine') items.set(local.market.name, { name: local.market.name, local, entry: catalog.find(entry => entry.name === local.market.name) })
  }
  const query = search.trim().toLowerCase()
  const visible = [...items.values()].filter(item => item.name.toLowerCase().includes(query) && (!publisher || item.entry?.publisherUserId === publisher))
  const visibleLocal = page === 'mine' && !localPluginsError && !publisher
    ? localPlugins.filter(item => item.id.toLowerCase().includes(query) || item.local.path.toLowerCase().includes(query))
    : []
  const publishFile = async () => {
    if (!packageFile) return
    setBusy(true); setError(''); setNotice('')
    try {
      if (packageFile.size > 200 * 1024 * 1024) throw new Error(`包大小 ${packageFile.size} 字节超过页面上限 209715200 字节；实际身份额度由 Registry 确认`)
      const sessionResponse = await tracedFetch('ui.market.session', '/api/browser-session', { method: 'POST' })
      const session = await sessionResponse.json() as { csrfToken?: string; error?: string }
      if (!sessionResponse.ok || !session.csrfToken) throw new Error(session.error ?? '本机浏览器会话不可用')
      const response = await tracedFetch('ui.market.publish', '/api/plugin-market/publish', { method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-icode-csrf': session.csrfToken }, body: packageFile })
      const result = await response.json() as { npm?: { name: string; version: string }; error?: string }
      if (!response.ok || !result.npm) throw new Error(result.error ?? `npm 发布失败 (${response.status})`)
      setName(result.npm.name); setRelease(result.npm.version)
      setNotice(`npm 已发布 ${result.npm.name}@${result.npm.version}；请设置受众并登记市场。`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  const selectedItem = selected ? items.get(selected) : undefined
  return <section className="plugin-market" aria-label={page === 'mine' ? '我的市场扩展' : page === 'publish' ? '扩展发布内容' : '可用市场扩展'} style={{ display: 'grid', gap: 16, paddingTop: 12 }}>
    {error && <p role="alert" className="error" style={{ margin: 0 }}>{error}</p>}
    {notice && <p role="status" style={{ margin: 0 }}>{notice}</p>}
    {loading && <p role="status" style={{ margin: 0, color: 'var(--ui-color-muted)' }}>正在加载扩展…</p>}
    {marketError && <p role="alert" className="error" style={{ margin: 0 }}>市场及订阅目录不可用：{marketError}。市场状态未知；本机安装管理独立可用。</p>}
    {installedError && <p role="alert" className="error" style={{ margin: 0 }}>本机安装清单不可用：{installedError}。安装状态未知。</p>}
    {page === 'mine' && localPluginsError && <p role="alert" className="error" style={{ margin: 0 }}>本地插件清单不可用：{localPluginsError}。</p>}
    {page === 'publish' && publishedError && <p role="alert" className="error" style={{ margin: 0 }}>发布清单不可用：{publishedError}</p>}
    {page === 'publish' && groupsError && <p role="alert" className="error" style={{ margin: 0 }}>发布团队清单不可用：{groupsError}</p>}
    {page === 'mine' && runtimeError && <p role="alert" className="error" style={{ margin: 0 }}>运行详情读取失败：{runtimeError}</p>}
    <div className="panel" hidden={page !== 'publish'} style={{ margin: 0, padding: '20px 24px', display: 'grid', gap: 16, borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', paddingBottom: 12, borderBottom: '1px solid var(--ui-color-divider)' }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 650, display: 'inline-flex', alignItems: 'center', gap: 8 }}>发布扩展版本<Tooltip title="上传 npm pack 生成的标准 .tgz，或在命令行使用 npm publish 向同一 Registry 发布；发布成功后设置受众并登记市场。包名须使用所属用户或团队的 Teams scope。"><InfoCircleOutlined style={{ fontSize: 14, color: 'var(--ui-color-muted)' }} /></Tooltip></h2>
        {registry && <Typography.Text copyable={{ text: registry }} style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)', fontFamily: 'var(--ui-font-family-mono)', padding: '2px 8px', borderRadius: 6, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}>Registry: {registry}</Typography.Text>}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 280px) minmax(0, 1fr)', gap: 20, alignItems: 'stretch' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 20, border: '1.5px dashed var(--ui-color-border-strong)', borderRadius: 10, background: 'var(--ui-color-surface-sunken)', textAlign: 'center' }}>
          <span aria-hidden="true" style={{ width: 38, height: 38, borderRadius: 10, display: 'inline-grid', placeItems: 'center', color: 'var(--ui-color-cat-1)', background: 'color-mix(in srgb, var(--ui-color-cat-1) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--ui-color-cat-1) 22%, transparent)', fontSize: 17 }}><UploadOutlined /></span>
          <label className="ui-file-picker" style={{ background: 'var(--ui-color-surface)', borderStyle: 'solid' }}>
            <input aria-label="选择 npm pack 包" type="file" accept=".tgz,application/octet-stream" onChange={event => setPackageFile(event.target.files?.[0] ?? null)} />
            <span className="ui-file-picker-trigger"><UploadOutlined />选择 .tgz 包</span>
            <span className="ui-file-picker-name">{packageFile?.name ?? '未选择制品文件'}</span>
          </label>
          <Button disabled={!packageFile || busy || !registry} loading={busy} onClick={() => void publishFile()}>发布 npm 包</Button>
        </div>
        <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 140px', gap: 12 }}>
            <div style={{ display: 'grid', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--ui-color-text-secondary)' }}>扩展包名</span>
              <Input aria-label="npm 包名" style={{ fontFamily: 'var(--ui-font-family-mono)' }} placeholder="@teams-user-UUID/plugin" value={name} onChange={event => setName(event.target.value)} />
            </div>
            <div style={{ display: 'grid', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--ui-color-text-secondary)' }}>版本号</span>
              <Input aria-label="发布版本" style={{ fontFamily: 'var(--ui-font-family-mono)' }} placeholder="1.0.0" value={release} onChange={event => setRelease(event.target.value)} />
            </div>
          </div>
          <div style={{ display: 'grid', gap: 5 }}>
            <span style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--ui-color-text-secondary)' }}>扩展描述</span>
            <Input aria-label="插件描述" placeholder="描述" value={description} onChange={event => setDescription(event.target.value)} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', paddingTop: 4 }}>
            <Space wrap>
              <Radio.Group aria-label="可见范围" value={audience} onChange={event => setAudience(event.target.value)} options={[{ label: '全员', value: 'all' }, { label: '指定团队', value: 'group' }]} />
              {audience === 'group' && <Select aria-label="选择可管理团队" placeholder="选择可管理团队" value={groupId || undefined} onChange={setGroupId} style={{ width: 240 }} options={publisherGroups.map(group => ({ value: group.id, label: group.name }))} />}
            </Space>
            <Button type="primary" icon={<UploadOutlined />} loading={busy} disabled={loading || !!groupsError || !registry || !name || !release || audience === 'group' && !groupId} onClick={() => void operate('/api/plugin-market/register', { name, version: release, description, audience, ...(audience === 'group' ? { groupId } : {}) }, '市场登记成功')}>登记版本及受众</Button>
          </div>
        </div>
      </div>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
      <Space wrap>
        <Input aria-label="搜索市场扩展" placeholder="搜索扩展包名" allowClear value={search} onChange={event => setSearch(event.target.value)} style={{ width: 280 }} />
        <Select aria-label="筛选发布者" value={publisher} onChange={setPublisher} style={{ width: 200 }} options={[{ value: '', label: '全部发布者' },
          ...[...new Set(catalog.map(entry => entry.publisherUserId))].map(id => ({ value: id, label: id }))]} />
        {page === 'mine' && <Tooltip title="取消订阅或市场下架不会移除本机已安装的扩展实例。"><InfoCircleOutlined style={{ color: 'var(--ui-color-muted)' }} /></Tooltip>}
      </Space>
      {page === 'publish' && published.length > 0 && <span className="ui-count-badge">已发布 {published.length}</span>}
    </div>
    <div className="resource-grid">{visible.map(({ name: itemName, entry, local }) => {
      const tone = extTone(itemName)
      const displayVersion = entry?.latestVersion ?? local?.version
      return <article className="resource-card" key={itemName} style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 18, borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <span aria-hidden="true" style={{ width: 42, height: 42, borderRadius: 10, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 16, color: tone, background: `color-mix(in srgb, ${tone} 12%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{extMonogram(itemName)}</span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={itemName}>{itemName}</h3>
            {entry && <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--ui-color-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>发布者：{entry.publisherUserId}</p>}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {local ? <StatusPill tone={local.enabled ? 'ok' : undefined} dot>{local.enabled ? '已安装' : '已停用'}</StatusPill>
              : entry?.subscribed ? <StatusPill tone="info">已订阅</StatusPill> : null}
          </div>
        </div>
        {entry ? <p style={{ margin: 0, fontSize: 13, color: 'var(--ui-color-text-secondary)', lineHeight: 1.55 }}>{entry.description}</p>
          : <p style={{ margin: 0, fontSize: 13, color: 'var(--ui-color-text-secondary)', lineHeight: 1.55 }}>{marketLoading ? '市场目录正在加载，本机安装可独立管理。' : marketError ? '市场状态未知，本机安装可独立管理。' : '此扩展当前不在可见市场目录中，仍可管理本机安装。'}</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {displayVersion && <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 11.5, fontWeight: 600, padding: '1px 7px', borderRadius: 6, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', color: 'var(--ui-color-text-secondary)' }}>v{displayVersion}</span>}
          {typeof entry?.subscriberCount === 'number' && <span data-subscriber-count={entry.subscriberCount} title={`${entry.subscriberCount} 人订阅`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-muted)', padding: '1px 6px' }}><DownloadOutlined style={{ fontSize: 12 }} />{formatCount(entry.subscriberCount)}</span>}
          {entry && <StatusPill tone={entry.audience === 'all' ? 'info' : 'acc'}>{entry.audience === 'all' ? '全员可见' : `团队 ${entry.groupId}`}</StatusPill>}
          {entry?.subscribed && local && <StatusPill tone="info">已订阅</StatusPill>}
        </div>
        <div style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--ui-color-muted)' }}>
          <p style={{ margin: 0, fontSize: 12, fontFamily: 'var(--ui-font-family-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={local?.market.registry ?? registry}>来源：{local?.market.registry ?? registry}</p>
          {local && <p style={{ margin: 0, fontSize: 12, color: 'var(--ui-color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>本机 {local.version} · {local.enabled ? '已启用' : '已停用'}</p>}
        </div>
        {local && page === 'mine' && (runtimeLoading ? <p style={{ margin: 0 }}>正在加载运行详情…</p> : runtimeError ? <p style={{ margin: 0 }}>运行详情不可用。</p> : runtimeExtensions.some(item => item.id === local.id)
          ? <ExtensionDetails extension={runtimeExtensions.find(item => item.id === local.id)!} showHealth />
          : <p role="status" style={{ margin: 0 }}>本机运行清单未包含该扩展。</p>)}
        <Space wrap size={6} style={{ marginTop: 'auto', paddingTop: 12, borderTop: '1px solid var(--ui-color-divider)' }}>
          {entry && page !== 'publish' && <Button size="small" disabled={busy} onClick={() => void operate(`/api/plugin-market/${entry.subscribed ? 'unsubscribe' : 'subscribe'}`, { name: itemName }, entry.subscribed ? '已取消订阅' : '已订阅')}>{entry.subscribed ? '取消订阅' : '订阅'}</Button>}
          {entry && page !== 'publish' && <Button size="small" type={local ? 'default' : 'primary'} ghost={!local} onClick={() => setSelected(itemName)}>查看版本与安装</Button>}
          {page === 'publish' && <Button size="small" danger disabled={busy} onClick={() => void operate('/api/plugin-market/withdraw', { name: itemName }, '已下架，不影响已安装实例')}>下架</Button>}
          {local && page === 'mine' && <><Button size="small" disabled={busy} onClick={() => void operate(`/api/plugin-market/${encodeURIComponent(local.id)}/${local.enabled ? 'disable' : 'enable'}`, {}, '本机状态已更新')}>{local.enabled ? '停用' : '启用'}</Button>
            {local.previousVersion && <Button size="small" disabled={busy} onClick={() => void operate(`/api/plugin-market/${encodeURIComponent(local.id)}/rollback`, {}, '已回滚')}>回滚至 {local.previousVersion}</Button>}
            <Button size="small" danger disabled={busy} onClick={() => void operate(`/api/plugin-market/${encodeURIComponent(local.id)}/uninstall`, {}, '已从本机卸载')}>卸载</Button>
            {local.enabled && <a href={`#bundle-${local.id}`} style={{ fontSize: 12.5, fontWeight: 550 }}>打开扩展</a>}
          </>}
        </Space>
      </article>
    })}
    {visibleLocal.map(item => {
      const tone = extTone(item.id)
      return <article className="resource-card" key={`local:${item.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 18, borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <span aria-hidden="true" style={{ width: 42, height: 42, borderRadius: 10, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 16, color: tone, background: `color-mix(in srgb, ${tone} 12%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{extMonogram(item.id)}</span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.id}>{item.id}</h3>
            <p style={{ margin: '2px 0 0', fontSize: 12, fontFamily: 'var(--ui-font-family-mono)', color: 'var(--ui-color-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.local.path}>来源：{item.local.path}</p>
          </div>
          <StatusPill tone={item.enabled ? 'ok' : undefined} dot>{item.enabled ? '已安装' : '已停用'}</StatusPill>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 11.5, fontWeight: 600, padding: '1px 7px', borderRadius: 6, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', color: 'var(--ui-color-text-secondary)' }}>v{item.version}</span>
          <StatusPill tone="warn">本地安装</StatusPill>
        </div>
        <p style={{ margin: 0, fontSize: 12, color: 'var(--ui-color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>本机 {item.version} · {item.enabled ? '已启用' : '已停用'}</p>
        {runtimeLoading ? <p style={{ margin: 0 }}>正在加载运行详情…</p> : runtimeError ? <p style={{ margin: 0 }}>运行详情不可用。</p> : runtimeExtensions.some(ext => ext.id === item.id)
          ? <ExtensionDetails extension={runtimeExtensions.find(ext => ext.id === item.id)!} showHealth />
          : <p role="status" style={{ margin: 0 }}>本机运行清单未包含该扩展。</p>}
        <Space wrap size={6} style={{ marginTop: 'auto', paddingTop: 12, borderTop: '1px solid var(--ui-color-divider)' }}>
          <Button size="small" disabled={busy} onClick={() => void operate(`/api/local-plugins/${encodeURIComponent(item.id)}/${item.enabled ? 'disable' : 'enable'}`, {}, '本机状态已更新')}>{item.enabled ? '停用' : '启用'}</Button>
          <Button size="small" disabled={busy} onClick={() => void operate(`/api/local-plugins/${encodeURIComponent(item.id)}/reload`, {}, '已重新加载本地插件')}>重载</Button>
          {item.previousVersion && <Button size="small" disabled={busy} onClick={() => void operate(`/api/local-plugins/${encodeURIComponent(item.id)}/rollback`, {}, '已回滚')}>回滚至 {item.previousVersion}</Button>}
          <Button size="small" danger disabled={busy} onClick={() => void operate(`/api/local-plugins/${encodeURIComponent(item.id)}/uninstall`, {}, '已从本机卸载')}>卸载</Button>
          {item.enabled && <a href={`#bundle-${item.id}`} style={{ fontSize: 12.5, fontWeight: 550 }}>打开扩展</a>}
        </Space>
      </article>
    })}</div>
    {!loading && !error && !marketError && !installedError && !(page === 'mine' && localPluginsError) && !(page === 'publish' && publishedError) && !visible.length && !visibleLocal.length && <div className="panel" style={{ margin: 0, padding: '36px 24px', textAlign: 'center', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)' }}><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={search.trim() || publisher ? '没有匹配的扩展。' : page === 'mine' ? '暂无已安装或已订阅的扩展。' : page === 'publish' ? '暂无已发布的扩展。' : '暂无可见扩展。'} /></div>}
    {selected && <div className="panel" style={{ margin: 0, padding: '20px 24px', display: 'grid', gap: 14, borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-card)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 12, borderBottom: '1px solid var(--ui-color-divider)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <span aria-hidden="true" style={{ width: 36, height: 36, borderRadius: 9, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 15, color: extTone(selected), background: `color-mix(in srgb, ${extTone(selected)} 12%, transparent)`, border: `1px solid color-mix(in srgb, ${extTone(selected)} 22%, transparent)` }}>{extMonogram(selected)}</span>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650, fontFamily: 'var(--ui-font-family-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selected}</h2>
            {selectedItem?.entry && <div style={{ fontSize: 12, color: 'var(--ui-color-muted)', marginTop: 2 }}>发布者：{selectedItem.entry.publisherUserId}{typeof selectedItem.entry.subscriberCount === 'number' ? ` · ${formatCount(selectedItem.entry.subscriberCount)} 人订阅` : ''}</div>}
          </div>
        </div>
        <Button onClick={() => setSelected('')}>关闭</Button>
      </div>
      {versionLoading && <p role="status" style={{ margin: 0, color: 'var(--ui-color-muted)' }}>正在加载版本…</p>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Select aria-label="npm 版本" value={version || undefined} style={{ width: 200 }} onChange={setVersion} options={versions.map(item => ({ label: item.version, value: item.version }))} />
        <Button type="primary" loading={busy} disabled={versionLoading || !version || !registry} onClick={() => void operate('/api/plugin-market/install', { name: selected, version, registry }, `已在本机安装 ${version}`)}>安装 / 更新至选定版本</Button>
      </div>
      {versions.filter(item => item.version === version).map(item => <div key={item.version} style={{ display: 'grid', gap: 8, padding: '12px 14px', borderRadius: 9, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', fontSize: 13 }}>
        <p style={{ margin: 0, color: 'var(--ui-color-text)' }}>{item.description}</p>
        <p style={{ margin: 0, color: 'var(--ui-color-text-secondary)' }}>更新说明：{item.releaseNotes || '未提供'}</p>
        <p style={{ margin: 0, fontSize: 12, fontFamily: 'var(--ui-font-family-mono)', color: 'var(--ui-color-muted)' }}>兼容要求：{JSON.stringify({ engines: item.engines, os: item.os, cpu: item.cpu })}</p>
      </div>)}
    </div>}
    {page === 'mine' && <details><summary>手动安装与其他扩展</summary><ExtensionManager embedded excludeMarket revision={revision + localRevision} /></details>}
  </section>
}
