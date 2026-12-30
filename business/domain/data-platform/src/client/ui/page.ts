// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountSessions } from './sessions.js'
import { createPageRoot, element, PRESENTATION_STYLE } from './shared.js'

declare const BUNDLE_VERSION: string

const PAGE_STYLE = [
  '[data-platform-page] [hidden]{display:none!important}',
  '[data-platform-page] [data-legacy-status]{font-size:var(--ui-font-size-caption);color:var(--ui-color-faint);margin-left:auto}',
  '[data-platform-page]{container-type:inline-size}',
  '#data-platform-sessions{grid-template-columns:minmax(0,1.7fr) minmax(0,1fr);gap:16px;align-items:start}',
  '@container (max-width:1450px){#data-platform-sessions{grid-template-columns:minmax(0,1fr)}}',
  '#data-platform-sessions[data-agent]:not([data-agent=icode]){grid-template-columns:minmax(0,1fr)}',
  '#data-platform-sessions .dp-sync-kpis{grid-column:1/-1;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}',
  '@media(max-width:860px){#data-platform-sessions .dp-sync-kpis{grid-template-columns:minmax(0,1fr)}}',
  '#data-platform-sessions .dp-kpi-card{display:flex;flex-direction:column;gap:8px;padding:15px 18px;background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);min-width:0}',
  '#data-platform-sessions .dp-kpi-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '#data-platform-sessions .dp-kpi-label{font-size:12.5px;font-weight:550;color:var(--ui-color-muted)}',
  '#data-platform-sessions .dp-kpi-main{display:flex;align-items:baseline;gap:8px;min-width:0}',
  '#data-platform-sessions .dp-kpi-val{font-size:24px;font-weight:650;line-height:1.15;letter-spacing:-.02em;color:var(--ui-color-text);font-variant-numeric:tabular-nums}',
  '#data-platform-sessions .dp-kpi-unit{font-size:12.5px;font-weight:500;color:var(--ui-color-muted);font-variant-numeric:tabular-nums}',
  '#data-platform-sessions .dp-kpi-sub{font-size:12px;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '#data-platform-sessions .ui-split-side{border-left:0;padding-left:0;gap:14px}',
  '#data-platform-sessions .ui-section{padding:0;gap:0;border-radius:var(--ui-radius-card);border:var(--ui-border-block);box-shadow:var(--ui-shadow-block);background:var(--ui-color-surface);overflow:hidden}',
  '#data-platform-sessions .ui-section>.ui-list{gap:0}',
  '#data-platform-sessions .ui-section>.ui-actions:empty{display:none}',
  '#data-platform-sessions .dp-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 18px;border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}',
  '#data-platform-sessions .dp-card-title-wrap{display:inline-flex;align-items:center;gap:8px;min-width:0}',
  '#data-platform-sessions .dp-card-head h4{margin:0;font-size:14px;font-weight:650;color:var(--ui-color-text)}',
  '#data-platform-sessions .dp-agents{flex-wrap:wrap;gap:2px;max-width:100%}',
  '#data-platform-sessions .dp-agents button{overflow-wrap:anywhere;padding:4px 11px;font-size:12.5px}',
  '#data-platform-sessions .dp-session-states{display:flex;flex-wrap:wrap;gap:4px;align-items:center}',
  '#data-platform-sessions .dp-session-states button{background:var(--ui-color-surface-sunken);color:var(--ui-color-text-secondary);border:1px solid var(--ui-color-border);border-radius:999px;font-size:11.5px;min-height:26px;padding:0 9px}',
  '#data-platform-sessions .dp-session-states button[aria-pressed=true]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);border-color:transparent;font-weight:600}',
  '#data-platform-sessions .dp-session-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 18px;border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}',
  '#data-platform-sessions .dp-search-wrap{position:relative;display:inline-flex;align-items:center;flex:1 1 170px;min-width:140px;max-width:230px}',
  '#data-platform-sessions .dp-sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}',
  '#data-platform-sessions .dp-search-ico{position:absolute;left:9px;display:inline-flex;align-items:center;color:var(--ui-color-muted);pointer-events:none}',
  '#data-platform-sessions .dp-session-toolbar .dp-search-input{width:100%;height:30px;box-sizing:border-box;padding:0 10px 0 28px;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);color:var(--ui-color-text);font:inherit;font-size:12.5px}',
  '#data-platform-sessions .dp-session-toolbar .dp-search-input:focus{outline:none;border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft)}',
  '#data-platform-sessions .dp-session-toolbar :is(.ui-button,.ui-button-secondary,.ui-button-primary){height:30px;min-height:30px;padding:0 11px;font-size:12.5px;border-radius:8px;box-sizing:border-box}',
  '#data-platform-sessions .dp-toolbar-spacer{flex:1 1 auto}',
  '#data-platform-sessions .dp-sync-banners{display:grid;gap:6px;padding:0}',
  '#data-platform-sessions .dp-sync-banners:not(:empty){padding:10px 18px;border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface-sunken)}',
  '#data-platform-sessions .dp-sync-scroll{overflow-x:auto;min-width:0;background:var(--ui-color-surface)}',
  '#data-platform-sessions .dp-sync-scroll>.ui-empty,#data-platform-sessions .dp-sync-scroll>p{margin:0;padding:40px 18px;text-align:center;color:var(--ui-color-muted)}',
  '#data-platform-sessions .dp-sync-table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px;text-align:left}',
  '#data-platform-sessions .dp-sync-table th{background:var(--ui-color-table-header);color:var(--ui-color-muted);font-size:12px;font-weight:550;height:36px;padding:0 14px;white-space:nowrap;border-bottom:1px solid var(--ui-color-divider)}',
  '#data-platform-sessions .dp-sync-table td{padding:0 14px;height:48px;white-space:nowrap;border-bottom:1px solid var(--ui-color-divider);vertical-align:middle}',
  '#data-platform-sessions .dp-sync-table tbody:hover tr:first-child td{background:var(--ui-color-primary-faint)}',
  '#data-platform-sessions .dp-sync-table tbody:last-child tr:last-child td{border-bottom:0}',
  '#data-platform-sessions .dp-sync-table :is(th,td):last-child:not([colspan]){position:sticky;right:0;z-index:1;box-shadow:-1px 0 var(--ui-color-divider)}',
  '#data-platform-sessions .dp-sync-table td:last-child:not([colspan]){background:var(--ui-color-surface)}',
  '#data-platform-sessions .dp-sync-table .dp-col-num{text-align:right;font-variant-numeric:tabular-nums}',
  '#data-platform-sessions .dp-sync-table .dp-col-time{font-variant-numeric:tabular-nums;font-size:12.5px;color:var(--ui-color-muted)}',
  '#data-platform-sessions .dp-sync-table .dp-session-title{min-width:150px;max-width:260px;font-weight:550;overflow:hidden;text-overflow:ellipsis}',
  '#data-platform-sessions .dp-sync-table .ui-status{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;font-size:12px;font-weight:550}',
  '#data-platform-sessions .dp-sync-table .ui-status::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}',
  '#data-platform-sessions .dp-sync-table button{font-size:12px;padding:0 9px;height:26px;min-height:26px;border-radius:7px;margin-right:4px}',
  '#data-platform-sessions .dp-sync-table .dp-session-card{background:var(--ui-color-surface-sunken);white-space:normal;overflow-wrap:anywhere;height:auto;padding:12px 16px}',
  '#data-platform-sessions .dp-session-card p{margin:0 0 4px}',
  '#data-platform-sessions .dp-session-card p:last-child{margin-bottom:0}',
  '#data-platform-sessions .dp-session-card summary{cursor:pointer}',
  '#data-platform-sessions .dp-sync-pager{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 18px;border-top:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}',
  '#data-platform-sessions .dp-sync-pager .ui-note{font-size:12px;font-variant-numeric:tabular-nums}',
  '#data-platform-sessions .dp-sync-pager button{height:28px;min-height:28px;padding:0 10px;font-size:12px;border-radius:7px}',
  '#data-platform-sessions .dp-queue-list{display:grid;gap:0}',
  '#data-platform-sessions .dp-queue-list>.ui-empty{margin:0;padding:32px 18px;text-align:center}',
  '#data-platform-sessions details.dp-task-item{padding:12px 18px;border:0;border-bottom:1px solid var(--ui-color-divider);border-left:3px solid transparent;border-radius:0;box-shadow:none;background:var(--ui-color-surface)}',
  '#data-platform-sessions details.dp-task-item[data-tone="ok"]{border-left-color:var(--ui-color-success)}',
  '#data-platform-sessions details.dp-task-item[data-tone="warn"]{border-left-color:var(--ui-color-warning)}',
  '#data-platform-sessions details.dp-task-item[data-tone="err"]{border-left-color:var(--ui-color-danger)}',
  '#data-platform-sessions details.dp-task-item[data-tone="info"]{border-left-color:var(--ui-color-info)}',
  '#data-platform-sessions details.dp-task-item:last-child{border-bottom:0}',
  '#data-platform-sessions details.dp-task-item[open]{background:var(--ui-color-surface-sunken)}',
  '#data-platform-sessions details.dp-task-item>p{margin:4px 0 0;font-size:12px}',
  '#data-platform-sessions .dp-path-card{display:grid;gap:8px;padding:14px 18px;background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block)}',
  '#data-platform-sessions .dp-path-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '#data-platform-sessions .dp-path-title{font-size:13.5px;font-weight:600;color:var(--ui-color-text)}',
  '#data-platform-sessions .dp-path-link{font-size:12px;font-weight:550;color:var(--ui-color-primary);text-decoration:none}',
  '#data-platform-sessions .dp-path-link:hover{text-decoration:underline}',
  '#data-platform-sessions .dp-path-value{font-family:var(--ui-font-family-mono);font-size:12px;color:var(--ui-color-muted);overflow-wrap:anywhere;line-height:1.5}',
  '.dp-view-switch{display:inline-flex;padding:3px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);border-radius:var(--ui-radius)}',
  '.dp-view-switch button{font:inherit;font-size:var(--ui-font-size-note);font-weight:500;padding:4px 12px;border:none;border-radius:calc(var(--ui-radius) - 2px);background:transparent;color:var(--ui-color-text-secondary);cursor:pointer}',
  '.dp-view-switch button:hover{color:var(--ui-color-text)}',
  '.dp-view-switch button[aria-pressed=true]{background:var(--ui-color-surface);color:var(--ui-color-text);font-weight:600;box-shadow:var(--ui-shadow-block)}',
  '.dp-view-switch button:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:-2px}',
].join('')

export function mountDataPlatformPage(container: HTMLElement, context: ObservedUiMountContext): () => void {
  const root = createPageRoot(container, context, BUNDLE_VERSION)
  const { services, status, failure } = root
  status.dataset.legacyStatus = ''

  const head = element('div', ui.panelHead)
  if (context.contributionId === 'session-sync') {
    head.append(status)
  } else {
    const settingsLink = element('a', ui.button, '采集设置')
    settingsLink.href = '#extension/data-platform/data-platform-settings'
    head.append(settingsLink)
  }

  const style = element('style')
  style.textContent = PAGE_STYLE + PRESENTATION_STYLE

  const sessionsPane = element('div', ui.split)
  sessionsPane.id = 'data-platform-sessions'

  container.id = 'data-platform'
  container.className = ui.stack
  container.setAttribute('data-platform-page', '')
  container.dataset.activeView = 'sessions'
  container.replaceChildren(...(context.contributionId === 'session-sync' ? [failure, head] : [status, failure, head]), sessionsPane, style)

  const sessions = mountSessions(sessionsPane, services)

  void services.guarded(async () => {
    await Promise.all([sessions.loadLocal(), services.loadStatus(), sessions.loadQueue()])
  })

  return () => {
    sessions.dispose()
    root.dispose()
    container.replaceChildren()
  }
}
