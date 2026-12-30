// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Modal } from 'antd'
import type { CommandSearchGroup, CommandSearchItem } from '../contracts/command-search.js'
import { uiIconSvg, uiToneForKey, type UiIconName } from '../contracts/ui-icons.js'
import { pageRouteHash, type ClientContext, type PageDefinition } from '../page-registry.js'

const GROUP_ORDER: ReadonlyArray<{ id: CommandSearchGroup; label: string }> = [
  { id: 'projects', label: '项目' },
  { id: 'pages', label: '页面与应用' },
  { id: 'resources', label: '共享资源' },
]

function pageGroupLabel(groupId?: string): string {
  if (groupId === 'personal') return '个人空间'
  if (groupId === 'team') return '团队空间'
  if (groupId === 'shared') return '共享能力'
  if (groupId === 'custom') return '自定义与扩展'
  if (groupId === 'settings') return '设置'
  return '应用页面'
}

function pageIcon(page: PageDefinition): UiIconName {
  if (page.id === 'home') return 'layers'
  if (page.id === 'agent') return 'bot'
  if (page.id === 'agent-sessions') return 'clock'
  if (page.id === 'projects') return 'folder-git-2'
  if (page.id === 'subscriptions') return 'package'
  if (page.id === 'resources') return 'store'
  if (page.id === 'publications') return 'sparkles'
  if (page.id === 'extensions') return 'puzzle'
  if (page.id === 'settings' || page.id === 'account') return 'sliders-horizontal'
  if (page.id === 'diagnostics') return 'activity'
  return 'sparkles'
}

function highlightMatch(text: string, query: string): ReactNode {
  const q = query.trim()
  if (!q) return text
  const lower = text.toLowerCase()
  const idx = lower.indexOf(q.toLowerCase())
  if (idx < 0) return text
  return (
    <>
      {text.slice(0, idx)}
      <span className="cmdk-match">{text.slice(idx, idx + q.length)}</span>
      {text.slice(idx + q.length)}
    </>
  )
}

export function CommandPaletteModal({
  open,
  onClose,
  pages,
  context,
  contributed,
}: {
  open: boolean
  onClose(): void
  pages: readonly PageDefinition[]
  context: ClientContext
  contributed: readonly CommandSearchItem[]
}) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [groupFilter, setGroupFilter] = useState<CommandSearchGroup | 'all'>('all')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveIndex(0)
      setGroupFilter('all')
      return
    }
    const timer = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(timer)
  }, [open])

  const allItems = useMemo<CommandSearchItem[]>(() => {
    const pageItems: CommandSearchItem[] = pages
      .filter(item => item.navigation !== 'hidden')
      .map(item => ({
        id: `page:${item.id}`,
        group: 'pages' as const,
        title: item.title,
        subtitle: pageGroupLabel(item.groupId),
        hash: pageRouteHash(item, context),
        icon: pageIcon(item),
        tone: uiToneForKey(item.id),
      }))
    return [...contributed, ...pageItems]
  }, [contributed, pages, context])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return allItems.filter(item => {
      if (groupFilter !== 'all' && item.group !== groupFilter) return false
      if (!q) return true
      const haystack = [item.title, item.subtitle ?? '', ...(item.keywords ?? [])].join(' ').toLowerCase()
      return haystack.includes(q)
    })
  }, [allItems, query, groupFilter])

  const grouped = useMemo(() => {
    const result: Array<{ id: CommandSearchGroup; label: string; items: CommandSearchItem[] }> = []
    for (const grp of GROUP_ORDER) {
      const items = filtered.filter(item => item.group === grp.id)
      if (items.length > 0) result.push({ ...grp, items })
    }
    return result
  }, [filtered])

  const flat = useMemo(() => grouped.flatMap(g => g.items), [grouped])
  const clampedIndex = flat.length > 0 ? Math.min(activeIndex, flat.length - 1) : -1

  const openItem = (item: CommandSearchItem) => {
    location.assign(item.hash)
    onClose()
  }

  const availableGroups = useMemo<Array<CommandSearchGroup | 'all'>>(() => {
    const present = GROUP_ORDER.map(g => g.id).filter(id => allItems.some(item => item.group === id))
    return ['all', ...present]
  }, [allItems])

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (flat.length) setActiveIndex(i => (i + 1) % flat.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (flat.length) setActiveIndex(i => (i - 1 + flat.length) % flat.length)
    } else if (event.key === 'Enter' && clampedIndex >= 0 && flat[clampedIndex]) {
      event.preventDefault()
      openItem(flat[clampedIndex])
    } else if (event.key === 'Tab') {
      event.preventDefault()
      const idx = availableGroups.indexOf(groupFilter)
      const next = availableGroups[(idx + 1) % availableGroups.length] ?? 'all'
      setGroupFilter(next)
      setActiveIndex(0)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }

  let runningIdx = 0

  return (
    <Modal
      className="cmdk-modal"
      open={open}
      footer={null}
      closable={false}
      width={620}
      destroyOnHidden
      onCancel={onClose}
    >
      <div className="cmdk-shell" onKeyDown={onKeyDown}>
        <div className="cmdk-input-bar">
          <span className="cmdk-search-icon" dangerouslySetInnerHTML={{ __html: uiIconSvg('search', 16) }} />
          <input
            ref={inputRef}
            className="cmdk-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="cmdk-listbox"
            aria-label="查找页面"
            placeholder="搜索项目、页面或共享资源…"
            value={query}
            onChange={event => { setQuery(event.target.value); setActiveIndex(0) }}
          />
          {groupFilter !== 'all' && (
            <button type="button" className="cmdk-filter-pill" onClick={() => setGroupFilter('all')}>
              {GROUP_ORDER.find(g => g.id === groupFilter)?.label} ×
            </button>
          )}
          <span className="cmdk-kbd">ESC</span>
        </div>

        <div id="cmdk-listbox" className="cmdk-results" role="listbox" aria-label="搜索结果">
          {grouped.length === 0 ? (
            <div className="cmdk-empty">未找到匹配的项目、页面或资源</div>
          ) : grouped.map(section => (
            <div key={section.id} className="cmdk-group">
              <div className="cmdk-group-title">{section.label} · {section.items.length}</div>
              {section.items.map(item => {
                const idx = runningIdx++
                const active = idx === clampedIndex
                const tone = item.tone ?? 'var(--ui-color-primary)'
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`cmdk-item${active ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => openItem(item)}
                  >
                    {item.monogram ? (
                      <span className="ui-mono-tile cmdk-tile" style={{ '--ui-tile-tone': tone } as CSSProperties} aria-hidden="true">{item.monogram}</span>
                    ) : (
                      <span className="ui-icon-tile cmdk-tile" style={{ '--ui-tile-tone': tone } as CSSProperties} aria-hidden="true" dangerouslySetInnerHTML={{ __html: uiIconSvg(item.icon ?? 'sparkles', 14) }} />
                    )}
                    <span className="cmdk-item-main">
                      <span className="cmdk-item-title">{highlightMatch(item.title, query)}</span>
                      {item.group === 'projects' && item.subtitle && <span className="cmdk-item-sub mono">{item.subtitle}</span>}
                    </span>
                    {item.group !== 'projects' && item.subtitle && <span className="cmdk-item-meta">{item.subtitle}</span>}
                    {active && <span className="cmdk-kbd">↵</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        <div className="cmdk-foot">
          <span>↑↓ 选择 · ↵ 打开 · Tab 切换分类</span>
          <span>共 {flat.length} 条结果</span>
        </div>
      </div>
    </Modal>
  )
}
