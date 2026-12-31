// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '@icode-teams/plugin-sdk/ui'
import { da } from './styles.js'
import { formatTime, pad2 } from './format.js'
import {
  STATS_DIMENSIONS, PERSONAL_STATS_DIMENSIONS, type ProductBlock, type RecordViewState,
  type StatsDimension, type StatsDimensionBucket,
} from './types.js'

export const PAGE_SIZE = 20
const STATS_PANEL_WINDOWS: Array<{ label: string; days?: number }> = [
  { label: '全部' }, { label: '近7天', days: 7 }, { label: '近30天', days: 30 }, { label: '近90天', days: 90 },
]

const localDate = (offsetDays: number): string => {
  const date = new Date()
  date.setDate(date.getDate() - offsetDays)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export const filtersOf = (block: ProductBlock): Record<string, unknown> | undefined => {
  const filters: Record<string, unknown> = {}
  if (block.query.trim()) filters.query = block.query.trim()
  if (block.startedFrom) filters.started_from = block.startedFrom
  if (block.startedBefore) filters.started_before = block.startedBefore
  if (block.teamId.length) filters.team_id = block.teamId
  if (block.userId.length) filters.user_id = block.userId
  if (block.sessionId.length) filters.session_id = block.sessionId
  return Object.keys(filters).length ? filters : undefined
}

export function createRecordStats({ options, mountedSignal, teamNames, userNames, displayTeam }: RecordViewState) {
  const { call } = options
  const personal = options.scope === 'personal'
  const displayUser = (id: string): string => userNames.get(id) ?? id
  const describeFilters = (filters?: Record<string, unknown>): string => {
    if (!filters) return '未筛选'
    const parts: string[] = []
    if (filters.query) parts.push(`搜索 ${String(filters.query)}`)
    if (filters.started_from) parts.push(`开始≥${String(filters.started_from)}`)
    if (filters.started_before) parts.push(`开始<${String(filters.started_before)}`)
    if (filters.team_id) parts.push(`团队 ${(filters.team_id as string[]).map(displayTeam).join('、')}`)
    if (filters.user_id) parts.push(`用户 ${(filters.user_id as string[]).map(displayUser).join('、')}`)
    if (filters.session_id) parts.push(`会话 ${(filters.session_id as string[]).join('、')}`)
    return parts.join(' · ')
  }

  const statsText = (block: ProductBlock): string => {
    if (!filtersOf(block) && !block.groupId.length) return block.product.stats ? `${block.product.stats.records} 条记录 · ${block.product.stats.objects} 个资源` : '统计未知'
    if (block.statsState === 'loading' || block.statsState === undefined) return '统计计算中…'
    if (block.statsState === 'error') return '统计获取失败'
    const scope = block.product.stats ? `授权 ${block.product.stats.records} 条 · ` : ''
    return `${scope}筛选命中 ${block.statsState.records} 条记录 · ${block.statsState.objects} 个资源`
  }

  const pageInfoText = (block: ProductBlock): string => {
    const totalRecords = (filtersOf(block) || block.groupId.length)
      ? (typeof block.statsState === 'object' ? block.statsState.records : undefined)
      : block.product.stats?.records
    return `第 ${block.cursors.length} 页${totalRecords !== undefined ? ` · 共 ${Math.ceil(totalRecords / PAGE_SIZE)} 页` : ''} · ${describeFilters(filtersOf(block))}`
  }

  const renderStats = (block: ProductBlock): void => {
    block.statsSpan.textContent = statsText(block)
    if (block.pageInfo) block.pageInfo.textContent = pageInfoText(block)
  }

  const renderStatsPanel = (block: ProductBlock): void => {
    block.panel.hidden = !block.panelOpen
    if (!block.panelOpen) return
    const detail = block.statsDetail
    const scope = Object.assign(document.createElement('p'), { className: ui.note })
    scope.textContent = filtersOf(block)
      ? `当前口径：筛选命中 ${detail && typeof detail === 'object' ? detail.records : '…'} 条 · ${block.freshSpan.textContent}`
      : `当前口径：${personal ? '个人' : '授权'}范围全量 · ${block.freshSpan.textContent}`
    const windows = document.createElement('div')
    windows.className = da.statsWindows
    for (const win of STATS_PANEL_WINDOWS) {
      const value = win.days === undefined ? '' : localDate(win.days)
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = block.startedFrom === value ? `${ui.chip} ${ui.chipOnPrimary}` : ui.chip
      chip.textContent = win.label
      chip.setAttribute('aria-pressed', String(block.startedFrom === value))
      chip.addEventListener('click', () => block.applyStartedFrom?.(value))
      windows.append(chip)
    }
    if (!detail || detail === 'loading') {
      block.panel.replaceChildren(scope, windows,
        Object.assign(document.createElement('p'), { className: ui.empty, textContent: '统计计算中…' }))
      return
    }
    if (detail === 'error') {
      block.panel.replaceChildren(scope, windows,
        Object.assign(document.createElement('p'), { className: `${ui.note} error`, textContent: '统计获取失败' }))
      return
    }
    const grid = document.createElement('div')
    grid.className = da.statGrid
    const statCard = (value: number, label: string) => {
      const card = document.createElement('div')
      card.className = da.statCard
      card.append(
        Object.assign(document.createElement('span'), { className: da.statValue, textContent: String(value) }),
        Object.assign(document.createElement('span'), { className: da.statLabel, textContent: label }),
      )
      return card
    }
    grid.append(
      statCard(detail.records, '记录'), statCard(detail.objects, '资源'),
      ...(personal ? [] : [statCard(detail.users, '活跃用户'), statCard(detail.teams, '活跃团队')]),
    )
    const messagesLine = Object.assign(document.createElement('p'), { className: ui.note })
    if (detail.messages) {
      const m = detail.messages
      messagesLine.textContent = `消息合计：输入 ${m.input} · 思考 ${m.thinking} · 输出 ${m.output} · 工具调用 ${m.tool_call} · 工具结果 ${m.tool_result} · 其他 ${m.other} · 轮次 ${m.turns}`
        + (m.enriched_records < detail.records ? `（富化中：已覆盖 ${m.enriched_records}/${detail.records} 条）` : '')
    } else {
      messagesLine.textContent = '消息统计富化中…'
    }
    const dims = document.createElement('div')
    dims.className = da.statsDims
    const sections: Array<{ key: StatsDimension; label: string; name: (value: string) => string }> = [
      { key: 'model', label: '模型', name: value => value },
      { key: 'team', label: '团队', name: value => teamNames.get(value) ?? value },
      { key: 'user', label: '用户', name: value => userNames.get(value) ?? value },
      { key: 'tool', label: '工具种类', name: value => value },
      { key: 'skill', label: 'Skill', name: value => value },
      { key: 'mcp', label: 'MCP', name: value => value },
    ]
    for (const section of sections) {
      if (personal && (section.key === 'team' || section.key === 'user')) continue
      const dim = document.createElement('div')
      dim.className = da.statsDim
      dim.append(Object.assign(document.createElement('div'), { className: da.statsDimHead, textContent: section.label }))
      const buckets: StatsDimensionBucket[] = detail.by_dimension?.[section.key] ?? []
      if (!buckets.length) {
        dim.append(Object.assign(document.createElement('p'), { className: ui.empty, textContent: section.key === 'tool' && detail.messages?.tool_call ? '未提取工具种类' : '暂无数据' }))
      } else {
        for (const bucket of buckets) {
          const percent = detail.records ? Math.round((bucket.records / detail.records) * 100) : 0
          const row = document.createElement('div')
          row.className = da.statsRow
          row.textContent = `${section.name(bucket.value)} · ${bucket.records} 条 (${percent}%)`
          row.title = bucket.value
          dim.append(row)
        }
      }
      dims.append(dim)
    }
    if (personal) {
      block.panel.replaceChildren(scope, windows, grid, messagesLine, dims)
      return
    }
    const userActivity = document.createElement('div')
    userActivity.className = da.statsDim
    userActivity.append(Object.assign(document.createElement('div'), { className: da.statsDimHead, textContent: '用户活跃' }))
    const userBuckets = detail.by_dimension?.user_detail ?? []
    if (!userBuckets.length) {
      userActivity.append(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '暂无数据' }))
    } else {
      const table = document.createElement('table')
      table.className = `${ui.table} ${da.statsUserTable}`
      const head = table.createTHead().insertRow()
      for (const title of ['用户', '会话数', '最后活跃', '主要模型']) {
        head.append(Object.assign(document.createElement('th'), { textContent: title }))
      }
      const tbody = table.createTBody()
      for (const bucket of userBuckets) {
        const row = tbody.insertRow()
        const userCell = row.insertCell()
        userCell.textContent = userNames.get(bucket.value) ?? bucket.value
        userCell.title = bucket.value
        row.insertCell().textContent = String(bucket.records)
        row.insertCell().textContent = bucket.last_active ? formatTime(bucket.last_active) : '—'
        row.insertCell().textContent = bucket.top_model ?? '—'
      }
      userActivity.append(table)
    }
    block.panel.replaceChildren(scope, windows, grid, messagesLine, dims, userActivity)
  }

  const fetchStats = async (block: ProductBlock): Promise<void> => {
    const seq = ++block.statsSeq
    const filters = filtersOf(block)
    if (!filters && !block.groupId.length && !block.panelOpen) {
      block.statsState = undefined
      renderStats(block)
      return
    }
    block.statsState = 'loading'
    renderStats(block)
    if (block.panelOpen) {
      block.statsDetail = 'loading'
      renderStatsPanel(block)
    }
    try {
      const response = await call('stats.query', {
        product: block.product.id,
        ...(filters ? { filters } : {}),
        ...(block.groupId.length ? { group_ids: block.groupId } : {}),
        ...(block.panelOpen ? { dimensions: personal ? PERSONAL_STATS_DIMENSIONS : STATS_DIMENSIONS, messages: true } : {}),
      }, mountedSignal)
      if (typeof response.records !== 'number') throw new Error('会话记录响应缺少统计')
      if (seq !== block.statsSeq) return
      block.statsState = { records: response.records, objects: response.objects, users: response.users }
      if (block.panelOpen) {
        block.statsDetail = {
          records: response.records, objects: response.objects, users: response.users,
          teams: response.teams, by_dimension: response.by_dimension,
          ...(response.messages ? { messages: response.messages } : {}),
        }
      }
    } catch {
      if (seq !== block.statsSeq) return
      block.statsState = 'error'
      if (block.panelOpen) block.statsDetail = 'error'
    }
    renderStats(block)
    if (block.panelOpen) renderStatsPanel(block)
  }

  return { renderStats, renderStatsPanel, fetchStats, pageInfoText }
}
