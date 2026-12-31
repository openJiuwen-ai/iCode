// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from 'react'
import { Button, ConfigProvider, Input, Tag, theme } from 'antd'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { prefersReducedMotion, reactRootIdentifierPrefix, ui } from '@icode-teams/plugin-sdk/ui'

export interface HookViewEntry {
  id: string
  name: string
  event: string
  action: string
  matcher?: string
  source: string
  state: string
  trust?: string
  details?: Record<string, unknown>
  readOnly?: boolean
}

export interface HookEntriesOptions {
  entries: HookViewEntry[]
  signal: AbortSignal
  selected?: string
  note: string
  events?: string[]
  select?(id: string): void
  edit?: {
    add(): void
    fields(container: HTMLElement, id: string): void
    remove(id: string): void
    error(message: string): void
  }
}

const HOOK_ENTRIES_CSS = [
  '[data-hook-entries]{display:grid;gap:var(--ui-space-2)}',
  '[data-hook-tools]{display:flex;gap:var(--ui-space-2);flex-wrap:wrap;align-items:center}',
  '[data-hook-tools] input{flex:1 1 200px;min-width:0}',
  '[data-hook-tools] input,[data-hook-tools] select{color:var(--ui-color-text);box-sizing:border-box;background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:8px var(--ui-space-2)}',
  '[data-hook-tools] input:focus,[data-hook-tools] select:focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}',
  '[data-hook-layout]{display:grid;grid-template-columns:minmax(200px,30%) minmax(0,1fr);gap:var(--ui-space-3);min-height:0}',
  '[data-hook-list]{display:grid;gap:2px;align-content:start;min-width:0;border-right:1px solid var(--ui-color-divider);padding-right:var(--ui-space-2)}',
  '[data-hook-list] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;gap:calc(var(--ui-space-1) / 2);text-align:left;white-space:normal;overflow-wrap:anywhere;border:1px solid transparent;border-left:3px solid transparent;border-radius:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2);color:var(--ui-color-text);cursor:pointer}',
  '[data-hook-list] button:hover{background:var(--ui-color-surface-sunken)}',
  '[data-hook-list] [aria-current=true]{background:var(--ui-color-primary-faint);border-left-color:var(--ui-color-primary);color:var(--ui-color-text)}',
  '[data-hook-list] small{color:var(--ui-color-muted);font-size:var(--ui-font-size-caption)}',
  '[data-hook-list] .hook-action-preview{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '[data-hook-detail]{display:grid;gap:var(--ui-space-1);min-width:0;align-content:start;padding-right:var(--ui-space-1)}',
  '[data-hook-detail] h4{margin:0 0 var(--ui-space-1);font-size:var(--ui-font-size-body);font-weight:600;overflow-wrap:anywhere}',
  '[data-hook-detail] p{margin:0;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);overflow-wrap:anywhere}',
  '[data-hook-detail] pre{margin:var(--ui-space-1) 0 0;padding:var(--ui-space-2);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);overflow:auto}',
  '[data-hook-detail] textarea{min-height:120px!important;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-note);background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);box-sizing:border-box;width:100%}',
  '[data-hook-detail] label{min-width:0}',
  '[data-hook-detail] .ui-field input,[data-hook-detail] .ui-field select{background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:8px var(--ui-space-2);box-sizing:border-box}',
  '@media(max-width:760px){[data-hook-layout]{grid-template-columns:minmax(0,1fr)}[data-hook-list]{border-right:0;border-bottom:1px solid var(--ui-color-divider);padding-right:0;padding-bottom:var(--ui-space-2);max-height:220px;overflow:auto}}',
].join('')

function antdThemeFor(doc: Document) {
  const rootEl = doc.documentElement
  const css = getComputedStyle(rootEl)
  const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
  return {
    algorithm: rootEl.dataset.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: color('primary'),
      colorText: color('text'),
      colorTextSecondary: color('text-secondary'),
      colorBgContainer: color('surface'),
      colorBgElevated: color('elevated') ?? color('surface'),
      colorBorder: color('border'),
      ...(prefersReducedMotion() ? { motion: false } : {}),
    },
  }
}

function EditableHookFields({
  entryId,
  mountFields,
}: {
  entryId: string
  mountFields(container: HTMLElement, id: string): void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = hostRef.current
    if (!node) return
    node.replaceChildren()
    mountFields(node, entryId)
    return () => {
      node.replaceChildren()
    }
  }, [entryId, mountFields])
  return <div ref={hostRef} style={{ display: 'contents' }} />
}

function HookEntriesView({ options, doc }: { options: HookEntriesOptions; doc: Document }) {
  const [search, setSearch] = useState('')
  const [eventFilter, setEventFilter] = useState('')
  const [selectedId, setSelectedId] = useState<string | undefined>(() => options.selected ?? options.entries[0]?.id)
  const [confirmingRemoveId, setConfirmingRemoveId] = useState<string | undefined>(undefined)
  const [, setThemeRevision] = useState(0)

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeRevision(value => value + 1))
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [doc])

  const attempt = (action: () => void) => {
    try {
      action()
    } catch (error) {
      options.edit?.error(failureMessage(error))
    }
  }

  const eventOptions = ['', ...new Set(options.entries.map(item => item.event))]
  const loweredSearch = search.toLocaleLowerCase()
  const filteredEntries = options.entries.filter(
    item => (!eventFilter || item.event === eventFilter)
      && `${item.name} ${item.event} ${item.action} ${item.source}`.toLocaleLowerCase().includes(loweredSearch),
  )
  const entry = options.entries.find(item => item.id === selectedId)
  const isReadOnly = !options.edit || entry?.readOnly === true
  const detailRows: Array<[string, string]> = entry
    ? [
        ['触发事件', entry.event],
        ['执行动作', entry.action],
        ['匹配条件', entry.matcher ?? '未设置'],
        ['来源', entry.source],
        ['状态', entry.state],
        ...(entry.trust ? [['信任', entry.trust] as [string, string]] : []),
      ]
    : []

  return (
    <ConfigProvider button={{ autoInsertSpace: false }} theme={antdThemeFor(doc)}>
      <style>{HOOK_ENTRIES_CSS}</style>
      <div data-hook-tools="">
        <Input
          aria-label="搜索 Hook"
          placeholder="搜索 Hook"
          value={search}
          onChange={event => setSearch(event.target.value)}
          style={{
            flex: '1 1 200px',
            minWidth: 0,
            background: 'var(--ui-color-surface)',
            color: 'var(--ui-color-text)',
            borderColor: 'var(--ui-color-border)',
            borderRadius: 'var(--ui-radius)',
          }}
        />
        <select
          aria-label="筛选 Hook 事件"
          value={eventFilter}
          onChange={event => setEventFilter(event.target.value)}
          style={{
            color: 'var(--ui-color-text)',
            background: 'var(--ui-color-surface)',
            border: '1px solid var(--ui-color-border)',
            borderRadius: 'var(--ui-radius)',
          }}
        >
          {eventOptions.map(item => (
            <option key={item || '__all__'} value={item}>
              {item || '全部事件'}
            </option>
          ))}
        </select>
        {options.edit ? (
          <Button
            htmlType="button"
            className={ui.button}
            onClick={() => attempt(() => options.edit!.add())}
          >
            ＋ 添加 Hook
          </Button>
        ) : null}
      </div>
      <p className={ui.note}>{options.note}</p>
      <div data-hook-layout="">
        <div data-hook-list="">
          {filteredEntries.length > 0
            ? filteredEntries.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={ui.button}
                  aria-current={selectedId === item.id ? 'true' : 'false'}
                  onClick={() => {
                    setSelectedId(item.id)
                    setConfirmingRemoveId(undefined)
                    options.select?.(item.id)
                  }}
                >
                  {item.name}
                  <small>{`${item.event} · ${item.state}`}</small>
                  <small className="hook-action-preview" title={item.action}>
                    {item.action.replace(/\s+/g, ' ').trim()}
                  </small>
                </button>
              ))
            : (options.entries.length ? '没有匹配的 Hook' : '暂无 Hook')}
        </div>
        <section data-hook-detail="">
          {!entry ? (
            options.entries.length ? '选择一条 Hook 查看详情' : '此范围没有可展示的 Hook'
          ) : (
            <>
              {isReadOnly ? (
                <header style={{ display: 'flex', alignItems: 'center', gap: 'var(--ui-space-1)' }}>
                  <h4>{entry.name}</h4>
                  <Tag data-read-only="" className={ui.note} style={{ margin: 0 }}>只读</Tag>
                </header>
              ) : (
                <h4>{entry.name}</h4>
              )}
              {detailRows.map(([label, value]) => (
                <p key={label}>{`${label}：${value}`}</p>
              ))}
              {isReadOnly ? (
                entry.details ? (
                  <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(entry.details, null, 2)}</pre>
                ) : null
              ) : (
                <>
                  <EditableHookFields entryId={entry.id} mountFields={options.edit!.fields} />
                  {confirmingRemoveId === entry.id ? (
                    <Button
                      htmlType="button"
                      danger
                      className={ui.button}
                      onClick={() => options.edit!.remove(entry.id)}
                    >
                      确认删除此条 Hook
                    </Button>
                  ) : (
                    <Button
                      htmlType="button"
                      className={ui.button}
                      onClick={() => setConfirmingRemoveId(entry.id)}
                    >
                      删除此条
                    </Button>
                  )}
                </>
              )}
            </>
          )}
        </section>
      </div>
    </ConfigProvider>
  )
}

interface MountedHookRoot {
  host: HTMLDivElement
  root: Root
  signal: AbortSignal
  version: number
  dispose(): void
}

const mountedRoots = new WeakMap<HTMLElement, MountedHookRoot>()
let renderingDepth = 0

export function mountHookEntries(container: HTMLElement, options: HookEntriesOptions) {
  const doc = container.ownerDocument
  container.dataset.hookEntries = ''
  container.dataset.wide = ''
  if (options.signal.aborted) {
    mountedRoots.get(container)?.dispose()
    container.replaceChildren()
    return
  }

  let mounted = mountedRoots.get(container)
  if (mounted && (!container.contains(mounted.host) || mounted.signal !== options.signal)) {
    mounted.dispose()
    mounted = undefined
  }

  if (!mounted) {
    container.replaceChildren()
    const host = doc.createElement('div')
    host.style.display = 'contents'
    container.append(host)
    const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      options.signal.removeEventListener('abort', dispose)
      if (mountedRoots.get(container) === record) mountedRoots.delete(container)
      root.unmount()
      host.remove()
    }
    const record: MountedHookRoot = { host, root, signal: options.signal, version: 0, dispose }
    mountedRoots.set(container, record)
    options.signal.addEventListener('abort', dispose, { once: true })
    mounted = record
  }

  mounted.version += 1
  const element = <HookEntriesView key={mounted.version} options={options} doc={doc} />
  if (renderingDepth > 0) {
    mounted.root.render(element)
  } else {
    renderingDepth += 1
    try {
      flushSync(() => mounted!.root.render(element))
    } finally {
      renderingDepth -= 1
    }
  }
}
