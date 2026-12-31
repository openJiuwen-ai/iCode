// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ConfigProvider, Pagination, theme } from 'antd'
import { cloneElement, isValidElement } from 'react'
import { createRoot } from 'react-dom/client'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { prefersReducedMotion } from '@icode-teams/plugin-sdk/ui'
import { resourcePageSizes, type ResourcePageMeta } from '../../shared/pagination.js'

const pageLabels = { prev: '上一页', next: '下一页' }

export function resourcePagination(doc: Document, signal: AbortSignal, changed: () => void) {
  const element = doc.createElement('nav'); element.setAttribute('aria-label', '资源分页')
  element.style.cssText = 'margin-top:var(--ui-space-2);padding-block:var(--ui-space-1);width:100%;min-width:0'
  const root = createRoot(element, { identifierPrefix: reactRootIdentifierPrefix() })
  let requested = { page: 1, pageSize: 10 }, committed: ResourcePageMeta | undefined, loading = false
  const render = () => {
    if (signal.aborted) return
    element.hidden = !committed || committed.total === 0 || committed.total <= resourcePageSizes[0] && committed.pageSize === resourcePageSizes[0]
    if (element.hidden || !committed) { root.render(null); return }
    const css = getComputedStyle(doc.documentElement)
    const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
    root.render(<ConfigProvider theme={{ algorithm: doc.documentElement.dataset.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: { colorPrimary: color('primary'), colorText: color('text'), colorTextSecondary: color('text-secondary'), colorBgContainer: color('surface'), colorBgElevated: color('surface'), colorBorder: color('border'), ...(prefersReducedMotion() ? { motion: false } : {}) } }}>
      <Pagination current={committed.page} pageSize={committed.pageSize} total={committed.total} disabled={loading}
        pageSizeOptions={[...resourcePageSizes]} showSizeChanger showQuickJumper={committed.total > committed.pageSize}
        showTotal={total => `共 ${total} 条`} style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 'var(--ui-space-1)' }}
        locale={{ items_per_page: '条/页', jump_to: '跳至', jump_to_confirm: '确定', page: '页', prev_page: pageLabels.prev, next_page: pageLabels.next, prev_5: '向前 5 页', next_5: '向后 5 页', prev_3: '向前 3 页', next_3: '向后 3 页' }}
        itemRender={(_, type, item) => (type === 'prev' || type === 'next') && isValidElement<{ 'aria-label'?: string }>(item)
          ? cloneElement(item, { 'aria-label': pageLabels[type] }) : item}
        onChange={(page, pageSize) => { requested = { page: pageSize === committed!.pageSize ? page : 1, pageSize }; changed() }} />
    </ConfigProvider>)
  }
  const observer = new MutationObserver(render); observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  signal.addEventListener('abort', () => { observer.disconnect(); root.unmount() }, { once: true })
  return { element, get query() { return { ...requested } }, get loaded() { return committed !== undefined }, get total() { return committed?.total ?? 0 },
    request(query: { page: number; pageSize: number }) { requested = { page: query.page, pageSize: query.pageSize } },
    reset() { requested.page = 1 }, clear() { requested = { page: 1, pageSize: 10 }; committed = undefined; loading = false; render() },
    commit(meta: ResourcePageMeta) { committed = meta; requested = { page: meta.page, pageSize: meta.pageSize }; render() },
    loading(value: boolean) { loading = value; render() } }
}

export function resourceSearch(input: HTMLInputElement, signal: AbortSignal, submit: () => void, active = () => true) {
  let timer: ReturnType<typeof setTimeout> | undefined, composing = false
  const commit = () => { clearTimeout(timer); if (active()) submit() }
  input.addEventListener('compositionstart', () => { composing = true; clearTimeout(timer) }, { signal })
  input.addEventListener('compositionend', () => { composing = false; if (active()) { clearTimeout(timer); timer = setTimeout(commit, 300) } }, { signal })
  input.addEventListener('input', () => { clearTimeout(timer); if (!active() || composing) return; if (!input.value) commit(); else timer = setTimeout(commit, 300) }, { signal })
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing && !composing) commit() }, { signal })
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
}
