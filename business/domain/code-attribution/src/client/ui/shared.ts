// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { defineStatusPage, type StatusPageServices, element } from '@icode-teams/internal-data-tools/status-page'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type {
  ActorState, AttributionSource, AttributionStatusProjection, AttributionVerdict, CodeAttributionCommand,
  CoverageState, HookEntryState, LineCompleteness,
} from '../../contract.js'

export { CommandFailure, button, element, field, formatTime, section } from '@icode-teams/internal-data-tools/status-page'

export const ENDPOINT = '/api/bundles/code-attribution/call'

export const STATUS_POLL_MS = 20_000

export const DIRECT_READ_ACTIONS: ReadonlySet<CodeAttributionCommand['action']> = new Set([
  'status',
  'config.get',
])

export const ATTR_PAGE_SIZE = 20
export const DIFF_RENDER_ROWS = 400
export const DIFF_LINEONLY_ROWS = 200
export const DIFF_PAGE_BYTES = 128 * 1024

export const AUTH_LABEL: Record<AttributionStatusProjection['auth'], string> = {
  ready: '已登录',
  required: '未登录',
  'plugin-missing': '身份插件未加载',
  'not-configured': '未配置业务站点',
}

export const SERVER_LABEL: Record<AttributionStatusProjection['server'], string> = {
  ready: '已连通',
  unchecked: '尚未探测',
  unavailable: '不可用',
  'plugin-missing': '服务端组件未加载',
}

export const HOOK_ENTRY_LABEL: Record<HookEntryState, string> = {
  installed: '正常',
  missing: '缺失',
  drifted: '内容被改动',
  conflict: '存在冲突',
  disabled: '已停用',
  unregistered: '未登记',
  stale: '已失效',
}

export const VERDICT_LABEL: Record<AttributionVerdict, string> = {
  caused: '归因成立',
  partially_caused: '部分归因',
  not_caused: '归因不成立',
  undetermined: '无法判定',
}

export const VERDICT_CLASS: Record<AttributionVerdict, string> = {
  caused: `${ui.verdict} ${ui.verdictCaused}`,
  partially_caused: `${ui.verdict} ${ui.verdictPartial}`,
  not_caused: `${ui.verdict} ${ui.verdictNone}`,
  undetermined: `${ui.verdict} ${ui.verdictUndetermined}`,
}

export const VERDICT_ORDER: readonly AttributionVerdict[] = ['caused', 'partially_caused', 'not_caused', 'undetermined']

export const SOURCE_LABEL: Record<AttributionSource, string> = { commit: '提交', local_session: '本地' }

export const SOURCE_OF_TRUTH_LABEL: Record<'commit' | 'local_session' | 'mixed', string> = {
  commit: '提交判据',
  local_session: '本地补录',
  mixed: '提交判据与本地补录并存',
}

export const COVERAGE_LABEL: Record<CoverageState, string> = { complete: '完整', partial: '部分', none: '无' }

export const LINE_COMPLETENESS_LABEL: Record<LineCompleteness, string> = { complete: '完整', partial: '不完整', unknown: '未知' }

export const ACTOR_LABEL: Record<ActorState, string> = { matched: '已匹配', conflict: '身份冲突', unresolved: '未解析' }

export const CHANGE_KIND_LABEL: Record<string, string> = {
  create: '新增',
  modify: '修改',
  delete: '删除',
  rename: '重命名',
  unknown: '变更类型未知',
}

export const BLOCK_REASON_LABEL: Record<string, string> = {
  commit_judgment_exists: '数据已同步，请刷新',
  similarity_uncalibrated: '阈值尚未标定，暂不可补录',
  content_forbidden: '无权读取该 MR 的修改正文',
  diff_unavailable: '该 MR 的修改正文对象缺失',
  pull_request_url_invalid: '链接形状不合法（host / 仓库路径 / 编号）',
  pull_request_not_found: '代码仓里找不到该 MR/PR',
  repository_unmapped: '本机没有该仓库的归属（未登记采集范围）',
  scm_connection_not_found: '本机没有该仓库的代码仓连接',
  ambiguous_connection: '该 host 命中多个代码仓连接，需要人工确认',
  scm_unavailable: '代码仓暂时不可达，可稍后重试',
  authentication_failed: '代码仓令牌无效或已过期',
  scm_forbidden: '代码仓令牌无权访问该仓库',
  rate_limited: '代码仓限流，可稍后重试',
  commit_unobserved: '提交尚未被观察（数据还没同步到位）',
  coordinates_unavailable: '行坐标无法对齐（无法证明行号）',
  policy_mismatch: '客户端阈值集与服务端下发不一致，请升级插件后重试',
  budget_exceeded: '本次预算用尽，可继续',
  scale_exceeded: '规模超出上限',
  locate_failed: '定位失败（没有拿到可用的 MR）',
}

export type PageServices = StatusPageServices<CodeAttributionCommand, AttributionStatusProjection>

export const { createInvoke, createPageRoot } = defineStatusPage<CodeAttributionCommand, AttributionStatusProjection>({
  endpoint: ENDPOINT,
  tracePrefix: 'code.attribution',
  status: { action: 'status' },
  direct: command => DIRECT_READ_ACTIONS.has(command.action),
  intervalMs: STATUS_POLL_MS,
})

export const selectField = (label: string, options: Array<{ value: string; label: string }>): { wrapper: HTMLLabelElement; select: HTMLSelectElement } => {
  const wrapper = element('label', ui.field, label)
  const select = element('select')
  fillSelect(select, options, '')
  wrapper.append(select)
  return { wrapper, select }
}

export const fillSelect = (select: HTMLSelectElement, options: Array<{ value: string; label: string }>, selected: string): void => {
  select.replaceChildren(...options.map(option => {
    const node = element('option', undefined, option.label)
    node.value = option.value
    return node
  }))
  select.value = selected
}

export const externalLink = (label: string, href: string): HTMLAnchorElement => {
  const link = element('a', ui.button, label)
  link.href = href
  link.target = '_blank'
  link.rel = 'noreferrer'
  return link
}

export const disclosure = (summary: string): { root: HTMLDetailsElement; body: HTMLElement; actions: HTMLElement } => {
  const root = element('details') as HTMLDetailsElement
  root.append(element('summary', undefined, summary))
  const body = element('div', ui.list)
  const actions = element('div', ui.actions)
  root.append(body, actions)
  return { root, body, actions }
}

export const infoIcon = (tooltip: string, ariaLabel: string): HTMLElement => {
  const badge = element('span', 'ca-info-icon', 'ⓘ')
  badge.setAttribute('role', 'img')
  badge.setAttribute('aria-label', ariaLabel)
  badge.title = tooltip
  return badge
}

export const PRESENTATION_STYLE = `
#code-attribution [hidden],#code-attribution-settings [hidden]{display:none!important}
#code-attribution .ui-split-main,#code-attribution .ui-split-side,#code-attribution-settings .ui-list{min-width:0}
#code-attribution .ui-section,#code-attribution-settings .ui-section{display:flex;flex-direction:column;gap:var(--ui-space-inner)}
#code-attribution .ui-section{border-radius:var(--ui-radius-card);border:var(--ui-border-block);box-shadow:var(--ui-shadow-block);padding:16px 20px}
#code-attribution .ui-section>h4{margin:0 0 12px;padding-bottom:10px;border-bottom:1px solid var(--ui-color-divider);font-size:14.5px;font-weight:650}
#code-attribution-settings .ui-section h3,#code-attribution-settings .ui-section h4{margin:0}
#code-attribution .ui-section p,#code-attribution-settings .ui-section p{margin:0;line-height:1.6;overflow-wrap:anywhere}
#code-attribution .ui-note,#code-attribution-settings .ui-note{min-width:0;overflow-wrap:anywhere}
#code-attribution .ui-actions,#code-attribution-settings .ui-actions{flex-wrap:wrap;gap:var(--ui-space-1);align-items:center}
#code-attribution .ui-field,#code-attribution-settings .ui-field{min-width:0}
#code-attribution .ui-field>input,#code-attribution-settings .ui-field>input{min-width:0;max-width:100%;box-sizing:border-box}
#code-attribution .ca-info-icon,#code-attribution-settings .ca-info-icon{display:inline-flex;align-items:center;justify-content:center;margin-left:6px;font-size:13px;font-weight:400;color:var(--ui-color-muted);cursor:help;vertical-align:middle}
#code-attribution .ca-filters,#code-attribution .ca-locate{align-items:flex-end;flex-wrap:wrap}
#code-attribution .ca-locate .ui-field{flex:1 1 360px}
#code-attribution .ca-locate input{width:100%}
#code-attribution .ca-overview>div+div{border-top:1px solid var(--ui-color-divider);padding-top:var(--ui-space-inner)}
#code-attribution .ca-overview strong{color:var(--ui-color-text);font-size:var(--ui-font-size-body)}
#code-attribution .ca-count-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--ui-space-2);align-items:baseline}
#code-attribution .ca-count-row b{font-variant-numeric:tabular-nums;color:var(--ui-color-text)}
#code-attribution .ca-heading-row{display:flex;align-items:center;gap:6px}
#code-attribution [data-page-status]{font-size:var(--ui-font-size-caption);color:var(--ui-color-faint);margin-left:auto}
`
