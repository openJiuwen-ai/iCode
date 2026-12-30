// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { mountUiOverlay, ui } from '@icode-teams/plugin-sdk/ui'
import type { McpInstallationView } from '../../shared/local-resource-contract.js'

type Installation = McpInstallationView
interface Manager {
  signal: AbortSignal
  items(): Installation[]
  dates(): Promise<Record<string, { createdAt: string } | { problem: string }>>
  users(item: Installation): string
  run(work: () => Promise<void>): Promise<void>
  change(item: Installation, operation: 'reinstall' | 'cleanup'): Promise<boolean>
}

export function mcpDirectory(doc: Document, directory: string, run: Manager['run']) {
  const row = doc.createElement('div')
  row.className = 'arc-mcp-directory'
  const path = doc.createElement('code')
  path.textContent = directory
  const copy = doc.createElement('button')
  copy.type = 'button'
  let reset: ReturnType<typeof setTimeout> | undefined
  const feedback = (copied: boolean) => {
    copy.title = copied ? '已复制' : '复制路径'
    copy.setAttribute('aria-label', copy.title)
    copy.classList.toggle('is-copied', copied)
  }
  feedback(false)
  copy.onclick = () => void run(async () => {
    await writeClipboardText(directory, doc.defaultView!.navigator)
    if (!copy.isConnected) return
    feedback(true)
    clearTimeout(reset)
    reset = setTimeout(() => feedback(false), 1600)
  })
  row.append(path, copy)
  return row
}

export function manageMcpPrograms(doc: Document, manager: Manager): Promise<void> {
  return new Promise(resolve => {
    const overlay = doc.createElement('div')
    overlay.className = ui.dialog + ' resource-dialog'
    overlay.dataset.noCopy = ''
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.setAttribute('aria-label', '管理 MCP 程序')
    const panel = doc.createElement('div')
    panel.className = ui.dialogCard
    panel.style.cssText = 'width:min(720px,92vw);display:flex;flex-direction:column;overflow:hidden'
    const title = doc.createElement('h3')
    title.textContent = '管理 MCP 程序'
    const intro = doc.createElement('p')
    intro.className = ui.note
    intro.textContent = '更新或重装后，旧程序会保留在本机。“可清理”表示 Teams 未发现关联，删除前请确认其他工具也不再使用。'
    const list = doc.createElement('div')
    list.style.cssText = 'display:grid;grid-auto-rows:max-content;gap:var(--ui-space-2);min-width:0;min-height:0;overflow:auto;overflow-wrap:anywhere;scrollbar-width:thin;scrollbar-color:var(--ui-color-muted) transparent;scrollbar-gutter:stable'
    list.addEventListener('click', event => {
      const summary = event.target instanceof Element ? event.target.closest('summary') : null
      const details = summary?.parentElement
      if (!(details instanceof HTMLDetailsElement) || details.open) return
      requestAnimationFrame(() => {
        if (!details.open || !details.isConnected) return
        const end = details.querySelector(':scope > details > summary') ?? details
        const viewport = list.getBoundingClientRect()
        const overflow = end.getBoundingClientRect().bottom - viewport.bottom
        if (overflow > 0) list.scrollTop += Math.ceil(Math.min(overflow + 8, Math.max(0, details.getBoundingClientRect().top - viewport.top)))
      })
    })
    const footer = doc.createElement('div')
    footer.className = ui.actions
    const close = doc.createElement('button')
    close.type = 'button'; close.className = ui.button; close.textContent = '关闭'
    footer.append(close)
    panel.append(title, intro, list, footer)
    overlay.append(panel)
    const focus = doc.activeElement
    let busy = false
    const finish = () => {
      if (busy && !manager.signal.aborted) return
      unmount()
      if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
      resolve()
    }
    close.onclick = finish
    overlay.onkeydown = event => {
      if (event.key === 'Escape') { event.stopPropagation(); finish() }
      if (event.key !== 'Tab') return
      const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled),summary')].filter(node => node.getClientRects().length)
      if (event.shiftKey && doc.activeElement === controls[0]) { event.preventDefault(); close.focus() }
      else if (!event.shiftKey && doc.activeElement === close) { event.preventDefault(); controls[0]?.focus() }
    }
    const action = (text: string, work: () => Promise<boolean>) => {
      const button = doc.createElement('button')
      button.type = 'button'; button.className = ui.button; button.textContent = text
      button.onclick = () => void manager.run(async () => {
        if (busy || manager.signal.aborted) return
        busy = true; list.inert = true; close.disabled = true
        try {
          if (await work() && !manager.signal.aborted) paint()
        } finally {
          busy = false; list.inert = false; close.disabled = false
          if (button.isConnected) button.focus({ preventScroll: true })
          else if (close.isConnected) close.focus({ preventScroll: true })
        }
      })
      return button
    }
    const badge = (text: string, tone: 'primary' | 'muted' | 'success' | 'warning' | 'danger') => {
      const tag = doc.createElement('span')
      tag.textContent = text
      tag.style.cssText = 'display:inline-block;padding:1px 8px;border-radius:999px;font-size:var(--ui-font-size-caption);font-weight:600;line-height:1.7'
      tag.style.background = tone === 'muted' ? 'var(--ui-color-fill)' : 'var(--ui-color-' + tone + '-soft)'
      tag.style.color = tone === 'muted' ? 'var(--ui-color-text-secondary)' : tone === 'primary' ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-' + tone + ')'
      return tag
    }
    let version = 0
    const paint = (stamps?: Awaited<ReturnType<Manager['dates']>>) => {
      const render = ++version
      const time = (item: Installation) => {
        const stamp = stamps?.[item.id]
        return stamp && 'createdAt' in stamp ? Date.parse(stamp.createdAt) : 0
      }
      const scroll = list.scrollTop
      const expanded = new Set([...list.querySelectorAll('details[data-installation][open]')].map(node => node.getAttribute('data-installation')))
      const openHistory = new Set([...list.querySelectorAll('details[data-history][open]')].map(node => node.getAttribute('data-history')))
      const dates = new Map<string, HTMLElement>()
      const canClean = (item: Installation) => (item.state === 'history' || item.state === 'retained') &&
        !item.blocked && !item.agents.length && !!time(item)
      const groups = new Map<string, Installation[]>()
      for (const item of manager.items()) {
        const group = groups.get(item.resourceId) ?? []
        group.push(item)
        groups.set(item.resourceId, group)
      }
      list.replaceChildren()
      if (!groups.size) list.textContent = '暂无已安装的 MCP 程序'
      const ordered = [...groups.values()].map(group => ({ group, latest: Math.max(...group.map(time)) }))
      ordered.sort((a, b) => b.latest - a.latest)
      for (const { group } of ordered) {
        group.sort((a, b) => Number(b.state === 'current') - Number(a.state === 'current') || time(b) - time(a))
        const section = doc.createElement('section')
        section.className = ui.section
        const heading = doc.createElement('strong')
        heading.textContent = group[0]!.name
        section.append(heading)
        const history = group.filter(item => item.state === 'history')
        const fold = doc.createElement('details')
        if (history.length) {
          fold.dataset.history = group[0]!.resourceId
          fold.open = openHistory.has(fold.dataset.history)
          const summary = doc.createElement('summary')
          const linked = history.filter(item => item.agents.length).length
          const pending = history.some(item => item.blocked && !item.agents.length)
          summary.textContent = '历史程序（' + history.length + ' 份' + (linked ? '，其中 ' + linked + ' 份仍有关联' : '') + (pending ? '，有待核对项' : '') + '）'
          const cleanable = history.filter(canClean).length
          if (cleanable) summary.append(' ', badge(cleanable + ' 份可清理', 'muted'))
          fold.append(summary)
        }
        for (const item of group) {
          const row = doc.createElement('div')
          row.className = ui.actions
          row.style.cssText = 'flex-wrap:wrap;margin-top:var(--ui-space-2)'
          if (item !== group[0]) {
            row.style.borderTop = '1px solid var(--ui-color-divider)'
            row.style.paddingTop = 'var(--ui-space-2)'
          }
          const label = doc.createElement('span')
          label.style.flex = '1 1 14rem'
          const [state, tone] = ({
            current: ['当前程序', 'primary'], history: ['历史程序', 'muted'],
            retained: ['留存程序', 'muted'], deleting: ['清理未完成', 'danger'],
          } as const)[item.state]
          const users = manager.users(item)
          label.append(badge(state, tone))
          if (users) label.append(' · 已关联 ' + users)
          else if (item.blocked) label.append(' ', badge(item.reason, 'warning'))
          else if (item.state !== 'deleting') label.append(' · 暂无关联 Agent')
          if (stamps && !time(item) && item.state !== 'deleting') label.append(' ', badge('需核对', 'warning'))
          else if (canClean(item)) label.append(' ', badge('可清理', 'success'))
          const date = doc.createElement('span')
          date.className = ui.note
          date.style.display = 'block'
          dates.set(item.id, date)
          if (item.state === 'retained') {
            const explanation = doc.createElement('span')
            explanation.className = ui.note
            explanation.style.display = 'block'
            explanation.textContent = '对应的 MCP 已从「我的资源」移除，程序文件仍保存在本机。'
            label.append(explanation)
          }
          label.append(date)
          row.append(label)
          if (item.canReinstall) row.append(action('重新安装', () => manager.change(item, 'reinstall')))
          if (!item.blocked) {
            const remove = action(item.state === 'deleting' ? '继续清理' : '删除程序文件', () => manager.change(item, 'cleanup'))
            remove.className = ui.buttonDanger
            row.append(remove)
          }
          const details = doc.createElement('details')
          details.dataset.installation = item.id
          details.open = expanded.has(item.id)
          const summary = doc.createElement('summary')
          summary.textContent = '文件详情'
          const digest = doc.createElement('p')
          digest.className = ui.note; digest.textContent = '程序摘要 ' + item.digest.slice(0, 12)
          details.append(summary, mcpDirectory(doc, item.directory, manager.run), digest)
          const parent = item.state === 'history' ? fold : section
          parent.append(row, details)
        }
        if (history.length) section.append(fold)
        list.append(section)
      }
      list.scrollTop = scroll
      if (!stamps && dates.size) void manager.run(async () => {
        const next = await manager.dates()
        if (!manager.signal.aborted && render === version && list.isConnected) paint(next)
      })
      if (stamps) for (const [id, date] of dates) {
        const stamp = stamps[id]
        if (!stamp) date.textContent = '安装记录已变化，请刷新'
        else if ('problem' in stamp) date.textContent = '无法确认安装时间 · ' + stamp.problem
        else date.textContent = '安装于 ' + new Date(stamp.createdAt).toLocaleString('zh-CN', { hour12: false })
      }
    }
    paint()
    const unmount = mountUiOverlay(overlay, manager.signal, () => resolve())
    close.focus({ preventScroll: true })
  })
}
