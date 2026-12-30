// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { createFeedback } from '@icode-teams/plugin-sdk/ui/agent'
import { confirmConfigurationClose } from './configuration-close-confirm.js'
import { pathTooltip } from '@icode-teams/plugin-sdk/ui/agent'
import { configurationTransport } from '@icode-teams/plugin-sdk/ui/agent'
import { instanceName, instanceState, instanceTone } from './instance-presentation.js'
import { mountConfigurationEditor } from './configuration-editor.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import { UI_STATE_API_VERSION, ui, uiIconSvg, uiMonogramFor, uiToneForKey, type ObservedUiMountContext, type UiIconName } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, agentCategories, type AgentCategory, type AgentConfigurationController, type AgentUiAdapter, type AgentUiInstance, type AgentUiModule, type AgentUiRegistration, type AgentMaintenanceSummary, type RemoteProbeInfo } from '@icode-teams/plugin-sdk/ui/agent'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_STATE_API_VERSION
export const uiExtensions = { provides: [], consumes: [] }
export const contributions: SlotContribution[] = [
  { id: 'agent-setup', slot: 'region', target: 'agent.setup', title: '准备 Agent' },
  { id: 'agent-management-page', slot: 'page', hostPage: 'agent', title: 'Agent 管理' },
]
let workflowPageAvailable = false

function requestedAgentConfiguration(hash: string): AgentCategory | undefined {
  const query = new URLSearchParams(hash.split('?')[1] ?? '')
  if (query.get('configuration') !== 'open') return undefined
  const category = query.get('category') ?? 'agent'
  if (!(agentCategories as readonly string[]).includes(category)) throw new Error('无法识别要打开的配置类型')
  return category as AgentCategory
}

function shortInstancePath(path?: string): string {
  if (!path) return ''
  const parts = path.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return path
  return parts.slice(-2).join('/')
}

function agentTileVisual(name: string): { monogram: string; color: string } {
  const clean = name.replace(/\s+\d[\d.]*.*$/, '').trim() || 'AG'
  return { monogram: uiMonogramFor(clean), color: uiToneForKey(clean) }
}

const CATEGORY_ICON_NAMES: Record<string, UiIconName> = {
  agent: 'bot',
  model: 'cpu',
  skill: 'sparkles',
  mcp: 'plug',
  hook: 'webhook',
  plugin: 'box',
  workflow: 'workflow',
}

export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  container.id = 'agent-management'; container.className = ui.list
  container.innerHTML = `<header data-agent-page-head><div><h1>Agent 管理</h1><p data-agent-page-meta class="${ui.note}"></p></div><div class="${ui.actions}"><button data-refresh class="${ui.button}" aria-label="检查状态">${uiIconSvg('refresh-cw', 14)}<span>检查状态</span></button><button data-add class="${ui.buttonPrimary}" aria-label="添加 Agent">${uiIconSvg('plus', 14)}<span>添加 Agent</span></button></div></header>
    <p data-status class="${ui.note}" role="status"></p>
    <div data-agent-split>
    <aside data-instance-rail class="${ui.section}" aria-label="Agent 实例列表"></aside>
    <section data-detail><header data-object class="${ui.section}"><div data-hero-row><span data-hero-tile aria-hidden="true"></span><div data-hero-main><div data-object-name><h2><button data-all class="${ui.button}" aria-label="切换 Agent" aria-expanded="false"><span data-title>读取实例…</span></button></h2><button data-work-default class="${ui.button}" hidden></button><span data-object-state class="${ui.pill}" data-dot="true"></span></div><p data-summary class="${ui.note}"></p></div><div data-hero-actions class="${ui.actions}"><button data-update class="${ui.button}" hidden></button><button data-quick-action class="${ui.button}" hidden></button><button data-attach class="${ui.buttonPrimary}" hidden></button><button data-install class="${ui.buttonPrimary}" hidden></button><button data-instance-settings class="${ui.overflowBtn}" data-bordered="true" aria-label="实例管理">${uiIconSvg('ellipsis', 15)}</button></div></div><div data-all-panel hidden class="${ui.section}"><input data-search type="search" aria-label="搜索 Agent" placeholder="搜索名称或安装路径"><div data-results></div></div></header>
    <p data-setup-hint hidden class="${ui.note}">安装或接入已有工具后即可启动。<button data-setup-adopt class="${ui.button}">接入已有工具</button></p>
    <section data-startup hidden class="${ui.section}"><div data-startup-head><h3>启动</h3><span data-startup-info aria-hidden="true">${uiIconSvg('info', 14)}</span></div><div data-launch-form><div data-cwd-box><input data-cwd aria-label="工作目录"><button data-directory type="button" aria-label="选择工作目录" title="选择工作目录">${uiIconSvg('folder-open', 15)}</button></div><label data-terminal-field><span class="ui-chip-k">终端</span><select data-terminal aria-label="终端"></select></label><button data-start class="${ui.buttonPrimary}">${uiIconSvg('play', 13)}<span data-start-label>启动</span></button></div><label data-recent-field hidden class="${ui.field}">最近目录<select data-recent aria-label="最近目录"></select></label><p data-use-hint class="${ui.note}" hidden></p><div data-launch-guide hidden><pre data-launch-instructions></pre><button data-launch-copy class="${ui.button}">复制启动命令</button></div></section>
    <details data-config-summary hidden open><summary data-config-overview-title><span data-config-title-group><span data-config-title-text>配置</span><span data-config-shared-info hidden>${uiIconSvg('info', 14)}</span></span><span data-config-sync-meta></span></summary><div data-config-entries></div></details></section>
    </div>
    <dialog data-config-dialog aria-labelledby="agent-config-title"><header data-config-header><div><div data-config-tool-wrap><h2 id="agent-config-title"><button data-config-tool type="button" aria-label="切换配置的 Agent 工具" aria-expanded="false"><span data-config-tool-title></span><span data-config-tool-arrow aria-hidden="true">▾</span></button></h2><div data-config-tool-list hidden aria-label="可切换的 Agent 工具"></div></div><p data-config-owner class="${ui.note}"></p></div><button data-config-close class="${ui.button}" aria-label="关闭配置">×</button></header><p data-config-switch-status class="${ui.note}" role="status" hidden></p><div data-config-body></div></dialog>
    <dialog data-maintenance-dialog aria-label="实例管理"><header class="${ui.actions}"><h2>实例管理</h2><button data-maintenance-close class="${ui.button}" aria-label="关闭实例管理">×</button></header><div data-maintenance-body><div data-maintenance-panel></div></div></dialog>
    <dialog data-add-panel aria-label="添加 Agent"><header data-add-header><h2>添加 Agent</h2><button data-add-close class="${ui.button}" aria-label="关闭添加 Agent">×</button></header><nav data-adapter-picker aria-label="Agent 工具"></nav><div data-adoption-body></div></dialog>
    <dialog data-workflow-dialog aria-label="iCode 工作流"><header data-workflow-header><h2>iCode 工作流</h2><button data-workflow-close class="${ui.button}" aria-label="关闭 iCode 工作流">×</button></header><div data-workflow-body></div></dialog>`
  const style = document.createElement('style')
  style.textContent = `#agent-management{width:100%;max-width:none;min-width:0;grid-template-columns:minmax(0,1fr);container-type:inline-size;box-sizing:border-box;gap:var(--ui-space-2)}#agent-management [hidden]{display:none!important}#agent-management h2,#agent-management h3{margin:0}#agent-management h2{font-size:var(--ui-font-size-h3)}#agent-management p{margin:var(--ui-space-1) 0}#agent-management [data-status]:empty{display:none}#agent-management [data-object]{display:block;margin:var(--ui-space-2) 0}#agent-management [data-object-name]{display:flex;align-items:center;gap:var(--ui-space-2);flex-wrap:wrap}#agent-management [data-all]{border:0;background:transparent;padding:0;font-size:var(--ui-font-size-h3);font-weight:700;color:var(--ui-color-text)}#agent-management [data-object-state]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:3px var(--ui-space-2)}#agent-management [data-object-name]>button{width:30px;height:30px;min-height:30px;padding:0}#agent-management [data-object-name]>[data-update]{width:auto;padding:0 var(--ui-space-2);color:var(--ui-color-primary)}#agent-management [data-summary]{color:var(--ui-color-muted)}#agent-management [data-all-panel]{position:absolute;z-index:10;width:min(340px,calc(100vw - 32px));padding:var(--ui-space-2);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}#agent-management [data-search]{box-sizing:border-box;width:100%}#agent-management [data-results]{max-height:320px;overflow:auto;display:grid;gap:var(--ui-space-1);margin-top:var(--ui-space-2)}#agent-management [data-results] button{display:grid;text-align:left;padding:var(--ui-space-2);border:0}#agent-management [data-results] small{color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#agent-management [data-startup],#agent-management [data-config-summary]{padding:var(--ui-space-2) var(--ui-space-3);margin-bottom:var(--ui-space-2)}#agent-management [data-launch-form]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--ui-space-2);margin:var(--ui-space-2) 0}#agent-management [data-launch-form] select,#agent-management [data-recent]{box-sizing:border-box;padding:0 28px 0 10px;text-overflow:ellipsis;overflow:hidden;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background-color:var(--ui-color-surface);background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2714%27 height=%2714%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%237a8699%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 8px center;background-size:14px 14px;color:var(--ui-color-text);appearance:none;-webkit-appearance:none}#agent-management [data-start]{height:32px;min-height:32px;white-space:nowrap;padding-top:0;padding-bottom:0}#agent-management [data-directory]{white-space:nowrap;min-height:32px;padding-top:0;padding-bottom:0}#agent-management [data-config-entries]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2);margin-top:var(--ui-space-2)}#agent-management [data-config-entry]{min-width:0;overflow-wrap:anywhere;display:flex;align-items:center;gap:var(--ui-space-2);text-align:left;padding:var(--ui-space-2);min-height:64px;background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);color:var(--ui-color-text);font:inherit;cursor:pointer}#agent-management [data-config-entry]>span:first-child{min-width:0;display:grid;gap:var(--ui-space-1);flex:1}#agent-management [data-config-entry] small{color:var(--ui-color-muted);font-size:var(--ui-font-size-note)}#agent-management [data-config-entry]>span:last-child{flex-shrink:0;color:var(--ui-color-primary)}#agent-management dialog{box-sizing:border-box;background:var(--ui-color-surface);color:var(--ui-color-text);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-3);box-shadow:var(--ui-shadow-block)}#agent-management dialog::backdrop{background:var(--ui-color-workspace-overlay)}#agent-management [data-config-dialog]{width:min(1320px,calc(100vw - 64px));height:min(840px,calc(100dvh - 64px));max-width:none;max-height:none;overflow:hidden}#agent-management [data-config-dialog][open]{display:flex;flex-direction:column;gap:var(--ui-space-1)}#agent-management [data-config-header]{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--ui-color-divider);padding-bottom:var(--ui-space-2)}#agent-management [data-config-header]>div{display:flex;align-items:center;gap:var(--ui-space-3);flex-wrap:wrap}#agent-management [data-config-body]{flex:1;min-height:0}#agent-management [data-config-body]>section{margin:0;border:0;padding:0;background:transparent;height:100%}#agent-management [data-add-panel][open]{width:min(880px,calc(100vw - 48px));max-height:calc(100dvh - 48px);overflow:hidden;padding:0;display:flex;flex-direction:column;gap:0}#agent-management [data-maintenance-dialog][open]{width:min(760px,calc(100vw - 48px));max-height:calc(100dvh - 48px);overflow:hidden;padding:0}#agent-management [data-maintenance-dialog] [data-instance-details]{width:auto;max-width:100%}#agent-management [data-maintenance-dialog]>header,#agent-management [data-add-panel]>header{justify-content:space-between;margin-bottom:var(--ui-space-3)}#agent-management [data-maintenance-facts]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2);margin-bottom:var(--ui-space-3)}#agent-management [data-maintenance-facts] p{overflow-wrap:anywhere}#agent-management [data-adapter-picker]{margin-bottom:var(--ui-space-2)}@container(max-width:620px){#agent-management [data-summary]{overflow-wrap:anywhere}}@media(max-width:760px){#agent-management [data-maintenance-facts]{grid-template-columns:1fr}#agent-management [data-config-dialog]{width:calc(100vw - 16px);height:calc(100dvh - 16px);padding:var(--ui-space-2)}}`
  style.textContent += '#agent-management [data-config-tool-wrap]{position:relative}#agent-management [data-config-tool]{display:inline-flex;align-items:center;gap:var(--ui-space-2);font:inherit;font-weight:inherit;color:inherit;background:transparent;border:0;padding:4px 6px;margin-left:-6px;min-height:0;width:auto;border-radius:var(--ui-radius);cursor:pointer}#agent-management [data-config-tool]:hover{background:var(--ui-color-surface-sunken)}#agent-management [data-config-tool]:focus:not(:focus-visible){outline:none;box-shadow:none}#agent-management [data-config-tool]:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:2px}#agent-management [data-config-tool-arrow]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}#agent-management [data-config-tool-list]{position:absolute;top:calc(100% + 8px);left:0;z-index:20;box-sizing:border-box;width:300px;max-width:calc(100vw - 64px);max-height:320px;overflow:auto;padding:var(--ui-space-1);background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);box-shadow:var(--ui-shadow-block);display:grid;gap:var(--ui-space-1)}#agent-management [data-config-tool-list] button{display:flex;justify-content:space-between;text-align:left;width:100%;border:0;white-space:normal;overflow-wrap:anywhere}#agent-management [data-config-tool-list] button[aria-current=true]{color:var(--ui-color-primary);background:var(--ui-color-surface-sunken)}'
  style.textContent += '#agent-management [data-object-name]>[data-install],#agent-management [data-object-name]>[data-attach],#agent-management [data-object-name]>[data-quick-action],#agent-management [data-object-name]>[data-work-default]{width:auto;height:30px;min-height:30px;padding:0 var(--ui-space-2);font-size:var(--ui-font-size-note)}#agent-management [data-object-name]>[data-work-default][data-active=true]{color:var(--ui-color-primary);background:var(--ui-color-surface-sunken);border-color:var(--ui-color-primary)}'
  style.textContent += '#agent-management [data-workflow-dialog]{width:min(1080px,calc(100vw - 48px));height:min(840px,calc(100dvh - 64px));border:1px solid var(--ui-color-border);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);color:var(--ui-color-text);padding:0}#agent-management [data-workflow-dialog][open]{display:flex;flex-direction:column}#agent-management [data-workflow-header]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:var(--ui-space-2) var(--ui-space-3);border-bottom:1px solid var(--ui-color-divider)}#agent-management [data-workflow-header] h2{flex:1;min-width:0}#agent-management [data-workflow-header] button{flex:none;width:30px;height:30px;min-height:30px;padding:0}#agent-management [data-workflow-body]{flex:1;min-height:0;overflow:auto;padding:var(--ui-space-2) var(--ui-space-3)}'
  style.textContent += '#agent-management [data-add-panel]>header{display:flex;flex:none;align-items:center;justify-content:space-between;gap:var(--ui-space-2);margin:0;padding:var(--ui-space-2) var(--ui-space-3);border-bottom:1px solid var(--ui-color-divider)}#agent-management [data-add-panel]>header>h2{flex:1;min-width:0;font-size:var(--ui-font-size-h3)}#agent-management [data-add-panel]>header>button{flex:none;width:30px;height:30px;min-height:30px;padding:0}'
  style.textContent += '#agent-management [data-adapter-picker]{flex:none;display:flex;align-items:stretch;gap:var(--ui-space-1);margin:0;padding:0 var(--ui-space-3);background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider);overflow-x:auto}#agent-management [data-adapter-picker]:empty{display:none}'
  style.textContent += '#agent-management [data-adapter-picker] button{height:auto;min-height:0;padding:var(--ui-space-2) var(--ui-space-2);margin-bottom:-1px;border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);font-size:var(--ui-font-size-note);font-weight:700;white-space:nowrap}#agent-management [data-adapter-picker] button:hover{background:transparent;color:var(--ui-color-primary)}#agent-management [data-adapter-picker] button[aria-current=true]{background:var(--ui-color-surface);color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary)}#agent-management [data-adapter-picker] button:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:-2px}'
  style.textContent += '#agent-management [data-adoption-body]{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:var(--ui-space-3);padding:var(--ui-space-3) var(--ui-space-3) 0}#agent-management [data-adoption-body]>section{margin:0;border:0;padding:0;background:transparent;display:flex;flex-direction:column;gap:var(--ui-space-3);min-width:0}#agent-management [data-adoption-body]>section:not(:has(>[data-adoption-footer])){padding-bottom:var(--ui-space-3)}'
  style.textContent += '#agent-management [data-adoption-body]>section:has(>[data-adoption-footer]){flex:1 1 auto;min-height:0;overflow:hidden;gap:0}'
  style.textContent += '#agent-management{display:block}#agent-management>header{margin-bottom:var(--ui-space-3)}#agent-management>[data-status]:not([data-collected]){overflow-wrap:anywhere;padding:8px 12px;border-radius:var(--ui-radius);background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:var(--ui-font-size-caption);margin:0 0 var(--ui-space-2)}#agent-management [data-use-hint]:empty{display:none}#agent-management [data-config-entry]{background:var(--ui-color-surface);border-color:var(--ui-color-border);border-radius:var(--ui-radius-card);padding:14px 16px;transition:border-color .15s ease,background-color .15s ease,box-shadow .15s ease}#agent-management [data-config-entry]:not(:disabled):hover{background:var(--ui-color-surface);border-color:var(--ui-color-ring);box-shadow:var(--ui-shadow-block)}#agent-management [data-all-panel]{box-sizing:border-box;max-width:100%;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius)}#agent-management [data-config-entry]:disabled{cursor:default;opacity:.65}#agent-management [data-config-entry]>span:last-child{white-space:nowrap}@container(max-width:620px){#agent-management [data-config-entries]{grid-template-columns:1fr}}'
  style.textContent += '#agent-management [data-maintenance-dialog][open]{display:flex;flex-direction:column;gap:0;overflow:hidden;width:min(560px,calc(100vw - 48px));height:fit-content;max-height:min(760px,calc(100dvh - 48px));border-radius:var(--ui-radius-card)}#agent-management [data-maintenance-dialog]>header{flex:none;align-items:center;margin:0;padding:14px 12px 14px 24px;border-bottom:0;background:var(--ui-color-surface)}#agent-management [data-maintenance-dialog]>header h2{font-size:15px;font-weight:600}#agent-management [data-maintenance-dialog]>header [data-maintenance-close]{border-color:transparent;background:transparent;color:var(--ui-color-muted);width:28px;min-height:28px;padding:0;border-radius:6px}#agent-management [data-maintenance-dialog]>header [data-maintenance-close]:hover{background:var(--ui-color-fill);color:var(--ui-color-text)}#agent-management [data-maintenance-dialog]>header [data-maintenance-close]:focus{outline:none;box-shadow:none}#agent-management [data-maintenance-dialog]>header [data-maintenance-close]:focus-visible{box-shadow:0 0 0 2px var(--ui-color-ring)}#agent-management [data-maintenance-body]{flex:0 1 auto;min-height:0;overflow:auto;display:block;padding:0 24px 8px}#agent-management [data-maintenance-panel]{display:flex;flex-direction:column;gap:0}#agent-management [data-maintenance-panel]>section{margin:0}#agent-management [data-maintenance-dialog] [data-fold-card]{border:1px solid transparent;border-radius:var(--ui-radius-card);background:var(--ui-color-surface-sunken);padding:var(--ui-space-1) var(--ui-space-2);margin:0;transition:background .15s,border-color .15s}#agent-management [data-maintenance-dialog] details[data-fold-card]:hover{background:var(--ui-color-fill)}#agent-management [data-maintenance-dialog] [data-fold-card][open]{background:var(--ui-color-surface);border-color:var(--ui-color-border);padding-bottom:var(--ui-space-2)}#agent-management [data-maintenance-dialog] [data-fold-card]>summary{list-style:none;cursor:pointer;font-weight:600;color:var(--ui-color-text);display:flex;align-items:center;gap:var(--ui-space-1);padding:var(--ui-space-1) 0;margin:0;line-height:1.4;font-size:var(--ui-font-size-note);min-height:28px}#agent-management [data-maintenance-dialog] [data-fold-card]>summary::marker{content:\'\'}#agent-management [data-maintenance-dialog] [data-fold-card]>summary::before{content:\'▸\';color:var(--ui-color-muted)}#agent-management [data-maintenance-dialog] [data-fold-card][open]>summary::before{content:\'▾\'}#agent-management [data-maintenance-dialog] [data-fold-card] details{border:0;background:transparent;padding:0;border-radius:0}#agent-management [data-maintenance-dialog] [data-fold-card] details>summary{font-weight:400;color:var(--ui-color-primary);padding:var(--ui-space-1) 0}#agent-management [data-maintenance-dialog] [data-fold-card] [data-form]{display:flex;flex-wrap:wrap;align-items:flex-end;gap:var(--ui-space-2);margin:var(--ui-space-1) 0 0}#agent-management [data-maintenance-dialog] [data-fold-card] [data-form]>label{order:0;flex:0 1 220px;min-width:0;margin:0}#agent-management [data-maintenance-dialog] [data-fold-card] [data-form]>.ui-actions{order:1;flex:0 0 auto;margin:0}#agent-management [data-maintenance-dialog] [data-fold-card] [data-form]>p{order:2;flex:1 1 100%;margin:0}#agent-management [data-maintenance-dialog] [data-fold-card] [data-current-version]{font-weight:600;color:var(--ui-color-text)}#agent-management [data-maintenance-facts]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2);margin:0}#agent-management [data-recent-field]{display:flex;align-items:center;gap:var(--ui-space-2);margin:var(--ui-space-2) 0;min-width:0}#agent-management [data-recent]{flex:1;min-width:0;max-width:100%;box-sizing:border-box}#agent-management [data-config-overview-title]{font-weight:600;cursor:pointer}#agent-management [data-setup-hint]{display:flex;align-items:center;gap:var(--ui-space-2);flex-wrap:wrap;margin:var(--ui-space-2) 0}'
  style.textContent += '#agent-management [data-config-entry] strong{display:flex;align-items:center;flex-wrap:wrap;gap:var(--ui-space-1)}#agent-management [data-config-drafts]{display:inline-flex;flex:none;padding:0 calc(var(--ui-space-1) / 2);border-radius:var(--ui-radius);background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:var(--ui-font-size-caption);font-weight:600;white-space:nowrap}'
  style.textContent += '#agent-management [data-results] button{width:100%;min-width:0;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-items:start;white-space:normal}#agent-management [data-results] strong{overflow-wrap:anywhere}#agent-management [data-results] small{max-width:100%;font-family:var(--ui-font-family);font-weight:400}#agent-management [data-object-state][data-tone=success]{color:var(--ui-color-success);background:var(--ui-color-success-soft);border-color:transparent}#agent-management [data-object-state][data-tone=danger]{color:var(--ui-color-danger);background:var(--ui-color-danger-soft);border-color:transparent}#agent-management [data-object-state][data-tone=warning]{color:var(--ui-color-warning);background:var(--ui-color-warning-soft);border-color:transparent}#agent-management [data-config-entry][aria-busy=true]>span:last-child{color:var(--ui-color-muted)}#agent-management [data-config-entry][data-load-error=true] small{color:var(--ui-color-danger)}'
  style.textContent += `#agent-management [data-agent-page-head]{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--ui-space-3);margin:0 0 18px;flex-wrap:wrap}#agent-management [data-agent-page-head] h1{margin:0;font-size:22px;font-weight:650;letter-spacing:-.015em;line-height:1.25}#agent-management [data-agent-page-meta]{margin:4px 0 0;font-size:13px;color:var(--ui-color-muted)}#agent-management [data-agent-page-head] button{display:inline-flex;align-items:center;gap:6px}#agent-management [data-agent-split]{display:grid;grid-template-columns:264px minmax(0,1fr);gap:20px;align-items:start}#agent-management [data-instance-rail]{padding:8px;display:grid;gap:2px;margin:0}#agent-management [data-instance-rail]:empty{display:none}#agent-management [data-rail-group]{font-size:11px;font-weight:600;letter-spacing:.05em;color:var(--ui-color-faint);padding:12px 10px 6px}#agent-management [data-rail-group]:first-child{padding-top:6px}#agent-management [data-rail-item]{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:var(--ui-color-text);text-align:left;cursor:pointer;font:inherit;transition:background-color .14s ease,box-shadow .14s ease}#agent-management [data-rail-item]:hover{background:var(--ui-color-fill)}#agent-management [data-rail-item][aria-current=true]{background:var(--ui-color-primary-faint);box-shadow:inset 0 0 0 1px var(--ui-color-ring)}#agent-management [data-rail-item][data-uninstalled=true]{opacity:.72}#agent-management [data-rail-tile]{width:30px;height:30px;border-radius:8px;flex:none;display:grid;place-items:center;color:var(--ui-color-avatar-text);font-size:12px;font-weight:700;letter-spacing:-.02em}#agent-management [data-rail-meta]{flex:1;min-width:0;display:grid;gap:1px}#agent-management [data-rail-meta] strong{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#agent-management [data-rail-meta] small{font-family:var(--ui-font-family-mono);font-size:11.5px;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#agent-management [data-rail-tag]{flex:none;font-size:11px;font-weight:600;padding:1px 6px;border-radius:5px;background:var(--ui-color-primary-soft);color:var(--ui-color-primary)}#agent-management [data-rail-dot]{width:7px;height:7px;border-radius:50%;flex:none;background:var(--ui-color-success)}#agent-management [data-rail-dl]{flex:none;color:var(--ui-color-muted);display:inline-flex}#agent-management [data-detail]{min-width:0;display:grid;gap:16px}#agent-management [data-object]{position:relative;margin:0;padding:20px 22px}#agent-management [data-all-panel]{top:calc(100% + 6px);left:0}#agent-management [data-hero-row]{display:flex;align-items:flex-start;gap:16px;flex-wrap:wrap}#agent-management [data-hero-tile]{width:52px;height:52px;border-radius:14px;flex:none;display:grid;place-items:center;color:var(--ui-color-avatar-text);font-size:19px;font-weight:700;letter-spacing:-.02em}#agent-management [data-hero-main]{flex:1;min-width:200px;display:grid;gap:4px}#agent-management [data-hero-main] [data-all]{font-size:20px;font-weight:680;letter-spacing:-.015em;line-height:1.25}#agent-management [data-hero-main] [data-summary]{margin:0;font-family:var(--ui-font-family-mono);font-size:12px;color:var(--ui-color-muted)}#agent-management [data-hero-actions]{flex:none;align-items:center;gap:8px}#agent-management [data-object-state]{border:0}#agent-management [data-object-name]>[data-work-default]{height:22px;min-height:22px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:550;width:auto;border-color:transparent;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}#agent-management [data-startup]{margin:0;padding:18px 22px}#agent-management [data-startup-head]{display:flex;align-items:center;gap:6px;margin:0 0 14px}#agent-management [data-startup-head] h3{font-size:14.5px;font-weight:650;margin:0}#agent-management [data-startup-info]{display:inline-flex;color:var(--ui-color-faint);cursor:help}#agent-management [data-launch-form]{display:flex;align-items:center;gap:10px;flex-wrap:nowrap;margin:0}#agent-management [data-cwd-box]{box-sizing:border-box;flex:1 1 auto;min-width:200px;display:flex;align-items:stretch;gap:0;height:34px;padding:0;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);color:var(--ui-color-muted);overflow:hidden}#agent-management [data-cwd-box]:focus-within{border-color:var(--ui-color-primary);box-shadow:0 0 0 2px var(--ui-color-primary-soft)}#agent-management [data-cwd-box] input{flex:1;min-width:0;border:0;outline:0;background:transparent;height:100%;padding:0 10px 0 12px;font-family:var(--ui-font-family-mono);font-size:12.5px;color:var(--ui-color-text)}#agent-management [data-cwd-box] [data-directory]{border:0;border-left:1px solid var(--ui-color-border);border-radius:0;background:transparent;width:34px;min-width:34px;min-height:0;height:100%;padding:0;display:inline-flex;align-items:center;justify-content:center;color:var(--ui-color-text-secondary);cursor:pointer;flex:none}#agent-management [data-cwd-box] [data-directory]:hover{background:var(--ui-color-surface-sunken);color:var(--ui-color-primary)}#agent-management [data-terminal-field]{box-sizing:border-box;flex:0 1 auto;min-width:0;max-width:240px;display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 8px 0 11px;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);font-size:13px;white-space:nowrap;margin:0}#agent-management [data-terminal-field]:focus-within{border-color:var(--ui-color-primary);box-shadow:0 0 0 2px var(--ui-color-primary-soft)}#agent-management [data-terminal-field] .ui-chip-k{color:var(--ui-color-muted);flex:none}#agent-management [data-terminal-field] select{flex:1 1 auto;width:auto;min-width:86px;max-width:100%;border:0;outline:0;background-color:transparent;background-position:right 2px center;height:30px;padding:0 22px 0 2px;font-weight:500}#agent-management [data-start]{height:34px;min-height:34px;padding:0 14px;display:inline-flex;align-items:center;gap:6px;flex:none}#agent-management [data-use-hint]{margin:10px 0 0;font-size:12px;color:var(--ui-color-warning);line-height:1.5}#agent-management [data-config-summary]{margin:0;padding:0;border:0;background:transparent;box-shadow:none}#agent-management [data-config-overview-title]{font-size:15px;font-weight:650;margin:0 0 12px;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px}#agent-management [data-config-title-group]{display:inline-flex;align-items:center;gap:6px}#agent-management [data-config-shared-info]{display:inline-flex;color:var(--ui-color-faint);cursor:help}#agent-management [data-config-overview-title]::-webkit-details-marker{display:none}#agent-management [data-config-sync-meta]{font-size:12px;font-weight:450;color:var(--ui-color-muted)}#agent-management [data-config-entries]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:0}#agent-management [data-config-entry]{display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto 1fr;justify-content:stretch;justify-items:stretch;align-content:start;gap:10px;padding:14px 16px;min-height:112px;background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);text-align:left;white-space:normal}#agent-management [data-config-entry]:not(:disabled):hover{border-color:var(--ui-color-primary);box-shadow:var(--ui-shadow-card)}#agent-management [data-config-entry]:disabled{background:var(--ui-color-surface-sunken);border-color:var(--ui-color-divider);box-shadow:none;opacity:.58}#agent-management [data-entry-top]{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%}#agent-management [data-entry-icon]{width:30px;height:30px;border-radius:8px;display:grid;place-items:center;background:var(--ui-color-primary-soft);color:var(--ui-color-primary)}#agent-management [data-config-entry]:disabled [data-entry-icon]{background:var(--ui-color-fill);color:var(--ui-color-muted)}#agent-management [data-entry-arrow]{color:var(--ui-color-faint);display:inline-flex}#agent-management [data-entry-mid]{display:flex;align-items:baseline;justify-content:space-between;gap:8px;width:100%}#agent-management [data-entry-mid] strong{font-size:13.5px;font-weight:600;color:var(--ui-color-text)}#agent-management [data-entry-count]{font-size:18px;font-weight:650;line-height:1.1;color:var(--ui-color-text);white-space:nowrap;font-variant-numeric:tabular-nums}#agent-management [data-config-entry]:disabled [data-entry-count]{font-size:12px;color:var(--ui-color-muted);font-weight:500}#agent-management [data-config-entry] small{font-size:12px;color:var(--ui-color-muted);line-height:1.45;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}@container(max-width:960px){#agent-management [data-config-entries]{grid-template-columns:repeat(2,minmax(0,1fr))}#agent-management [data-launch-form]{flex-wrap:wrap}}@container(max-width:780px){#agent-management [data-agent-split]{grid-template-columns:minmax(0,1fr)}#agent-management [data-instance-rail]{display:none}}@container(max-width:620px){#agent-management [data-cwd-box]{flex:1 1 100%;min-width:0}#agent-management [data-terminal-field]{flex:1 1 160px;max-width:none}}@container(max-width:520px){#agent-management [data-config-entries]{grid-template-columns:1fr}}`
  container.append(style)
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!
  style.textContent += `
    #agent-management [data-config-tool]:disabled{opacity:1;cursor:default;background:transparent}
    #agent-management [data-config-entry-state]{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:var(--ui-space-2);color:var(--ui-color-text-secondary);text-align:center;overflow-wrap:anywhere}
    #agent-management [data-config-entry-state][aria-busy=true]::before{content:'';width:24px;height:24px;border:3px solid var(--ui-color-border);border-top-color:var(--ui-color-primary);border-radius:50%;animation:agent-config-loading 1s linear infinite}
    @keyframes agent-config-loading{to{transform:rotate(1turn)}}
    @media(prefers-reduced-motion:reduce){#agent-management [data-config-entry-state][aria-busy=true]::before{animation:none}}
  `
  const status = get('[data-status]')
  const showStatus = createFeedback(message => { status.textContent = message }, abort.signal)
  const adapters = new Map<string, { registration: AgentUiRegistration; adapter: AgentUiAdapter; module: string }>()
  const instances = new Map<string, { instance: AgentUiInstance; adapterId: string }>()
  const configurations = new Map<string, { controller: AgentConfigurationController; panel: HTMLElement }>()
  const cwdDrafts = new Map<string, string>()
  const recentDirectories: Record<string, string[]> = {}
  const directoryGenerations = new Map<string, number>()
  let configurationOverviewKey: string | undefined
  const uncertainLaunches = new Set<string>()
  const clearGuide = () => { get('[data-launch-guide]').hidden = true; get('[data-launch-instructions]').textContent = '' }
  const dirty = new Map<string, boolean>()
  let refreshGeneration = 0, selectionExplicit = false
  let selected: string | undefined, refreshPending = false, operationPending = false, refreshAgain = false, refreshAgainFresh = false
  let workDefaultState: { effectiveOwner: { adapterId: string; instanceId: string } | null; supportedKeys: Set<string> } = { effectiveOwner: null, supportedKeys: new Set() }
  let configurationKey: string | undefined, configurationOpener: HTMLElement | undefined, configurationCategory: AgentCategory = 'agent'
  let configurationEntryCategory: AgentCategory | undefined
  const summaryRetries = new Set<string>()
  const maintenance = new Map<string, { panel: HTMLElement; instance: AgentUiInstance; dispose: () => void }>()
  const maintenanceSummaries = new Map<string, AgentMaintenanceSummary>()
  const maintenanceSubscriptions = new Map<string, () => void>()
  const taskOverview = document.createElement('div'); taskOverview.dataset.maintenanceOverview = ''; get('[data-object]').after(taskOverview)
  const taskConfiguration = document.createElement('div'); taskConfiguration.dataset.maintenanceStrip = ''; get('[data-config-header]').after(taskConfiguration)
  style.textContent += '#agent-management [data-maintenance-summary]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:var(--ui-space-2) var(--ui-space-3);border:1px solid var(--ui-color-border);border-left:3px solid var(--ui-color-primary);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken);margin:var(--ui-space-2) 0}#agent-management [data-maintenance-summary][data-tone=danger]{border-left-color:var(--ui-color-danger)}#agent-management [data-maintenance-summary] p{margin:0}#agent-management [data-maintenance-summary] small{color:var(--ui-color-muted)}#agent-management [data-maintenance-strip]{flex:none;padding:0 var(--ui-space-3)}'
  const adoption = new Map<string, { panel: HTMLElement; dispose: () => void }>()
  const childContext = (key: string): ObservedUiMountContext => ({ ...context, signal: abort.signal, setDirty(value) { dirty.set(key, value); context.setDirty([...dirty.values()].some(Boolean)); if (key.startsWith('configuration:')) queueMicrotask(drawConfigurationDrafts) } })
  let remoteTools = false
  type Modules = { bundles: Array<{ id: string; version: string; module: string; contributions?: Array<{ id?: string; slot?: string; target?: string }> }> }
  let catalog: { registrations: AgentUiRegistration[]; modules: Modules; directories: Record<string, string> } | undefined
  const diagnostics = new Map<string, RemoteProbeInfo>()
  const lookupResults = new Map<string, unknown>()
  let reuseTarget: string | undefined
  const pendingTargets = new Set<string>()
  const call = async <T>(command: Record<string, unknown>): Promise<T> => {
    const action = String(command.action)
    if (action === 'adapter.call') {
      const request = command.command as Record<string, unknown>
      const key = JSON.stringify([command.adapterId, request.id])
      if (request.action === 'attachment.remove' && configurations.get(key)?.controller.hasDrafts()) throw new Error('此实例有未保存的配置草稿，请先处理草稿，再从 Teams 移除')
    }
    return context.observation.observeBrowserOperation('agent.management.request', { action }, async operation => {
      const pickerLifecycle=action==='terminal.agent-file.start'||action==='terminal.agent-file.cancel'
      const signal=pickerLifecycle?AbortSignal.timeout(10_000):AbortSignal.any([abort.signal,AbortSignal.timeout(60_000)])
      const { response, value } = await context.observation.tracedJson<{ result: T; error?: string }>('agent.management.http', '/api/bundles/agent-management/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command), signal,...(action==='terminal.agent-file.cancel'?{keepalive:true}:{}) })
      operation.event('agent.management.response', { action, status: response.status })
      if (!response.ok) throw withDiagnosticId(new Error(value.error ?? `管理请求失败 (${response.status})`), response)
      if (action === 'adapter.list') remoteTools = (value.result as {remoteTools?: boolean}).remoteTools === true
      if (remoteTools && action === 'adapter.call' && (command.command as {action: string}).action === 'adapter.probe') {
        const result = value.result as { remote?: RemoteProbeInfo }
        if (result.remote) diagnostics.set(String(command.adapterId), result.remote)
      }
      return value.result
    })
  }
  const button = (label: string, action: () => void) => { const value = document.createElement('button'); value.type = 'button'; value.className = ui.button; value.textContent = label; value.addEventListener('click', action, { signal: abort.signal }); return value }
  const current = () => selected ? instances.get(selected)?.instance : undefined
  const maintenanceFor = (key: string | undefined) => {
    const item = key ? instances.get(key) : undefined
    const summary = item && maintenanceSummaries.get(item.adapterId)
    return summary && !summary.standalone && (!summary.instanceId || summary.instanceId === item!.instance.id) ? summary : undefined
  }
  const drawMaintenance = () => {
    if (abort.signal.aborted) return
    taskOverview.replaceChildren(); taskConfiguration.replaceChildren()
    const drawSummary = (key: string | undefined, target: HTMLElement) => {
      const summary = maintenanceFor(key)
      if (!summary || !key) return
      const row = document.createElement('div'); row.dataset.maintenanceSummary = ''; row.dataset.tone = summary.tone
      const text = document.createElement('div'), title = document.createElement('strong'), detail = document.createElement('p')
      title.textContent = summary.title; detail.className = ui.note; detail.textContent = summary.detail; text.append(title, detail)
      const link = button('查看升级', () => void run(() => openMaintenance(key)))
      text.style.flex = '1'
      row.append(text)
      const cancel = summary.cancel
      if (cancel) row.append(button('取消升级', () => void run(cancel)))
      row.append(link)
      if (summary.dismiss) {
        const close = button('×', summary.dismiss)
        close.setAttribute('aria-label', '关闭升级提示')
        row.append(close)
      }
      target.append(row)
    }
    drawSummary(selected, taskOverview)
    drawSummary(configurationKey, taskConfiguration)
    const start = get<HTMLButtonElement>('[data-start]')
    if (maintenanceFor(selected)?.blocking) { start.disabled = true; start.title = '当前安装正在维护，请查看升级任务' }
  }
  const activeConfiguration = () => configurationKey ? configurations.get(configurationKey)?.controller : undefined
  const hasDrafts = () => [...configurations.values()].some(item => item.controller.hasDrafts())
  const pending = (value: boolean) => { operationPending = value; for (const item of container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('[data-startup] input,[data-startup] select,[data-startup] button')) item.disabled = value; if (!value) draw() }
  const run = async (work: () => Promise<void>) => { if (operationPending || abort.signal.aborted) return; if (selected) selectionExplicit = true; pending(true); try { await work() } catch (error) { if (!abort.signal.aborted) showStatus(`操作未完成：${failureMessage(error)}`) } finally { if (!abort.signal.aborted) pending(false) } }
  const pickerTooltips:Array<()=>void>=[]
  const selectInstance = (key: string) => {
    const item = instances.get(key)
    if (!item) return
    if (hasDrafts() && key !== selected) { showStatus('当前实例有未保存配置，请先保存或放弃各项草稿，再切换实例。'); return }
    void run(async () => {
      selected = key; selectionExplicit = true; clearGuide()
      if (remoteTools) {
        const redraw = () => { if (selected === key && !abort.signal.aborted) drawConfigEntries() }
        const cwd = cwdDrafts.get(key)
        if (cwd && item.instance.setWorkingDirectory) await item.instance.setWorkingDirectory(cwd, redraw)
        else await item.instance.refreshSummary?.(redraw)
      }
      get('[data-all-panel]').hidden = true; get('[data-all]').setAttribute('aria-expanded', 'false'); draw()
    })
  }
  const drawRail = () => {
    const rail = get('[data-instance-rail]')
    const installed: Array<[string, { instance: AgentUiInstance; adapterId: string }]> = []
    const available: Array<[string, { instance: AgentUiInstance; adapterId: string }]> = []
    const nameCounts = new Map<string, number>()
    for (const entry of instances) {
      nameCounts.set(entry[1].instance.name, (nameCounts.get(entry[1].instance.name) ?? 0) + 1)
      if (entry[1].instance.installLabel || entry[1].instance.attachLabel) available.push(entry)
      else installed.push(entry)
    }
    const pageMeta = get('[data-agent-page-meta]')
    pageMeta.textContent = installed.length || available.length
      ? `${installed.length} 个已安装${available.length ? ` · ${available.length} 个可接入` : ''}`
      : refreshPending ? '正在发现本机 Agent…' : ''
    if (!instances.size) { rail.replaceChildren(); return }
    const nodes: HTMLElement[] = []
    const appendGroup = (title: string, items: typeof installed, uninstalled: boolean) => {
      if (!items.length) return
      const head = document.createElement('div'); head.dataset.railGroup = ''; head.textContent = `${title} · ${items.length}`
      nodes.push(head)
      for (const [key, item] of items) {
        const visual = agentTileVisual(instanceName(item.instance))
        const btn = document.createElement('button')
        btn.type = 'button'; btn.dataset.railItem = ''; btn.dataset.uninstalled = String(uninstalled)
        btn.setAttribute('aria-current', String(selected === key))
        if (item.instance.path) btn.title = item.instance.path
        const tileEl = document.createElement('span'); tileEl.dataset.railTile = ''; tileEl.style.background = visual.color; tileEl.textContent = visual.monogram
        const meta = document.createElement('span'); meta.dataset.railMeta = ''
        const titleEl = document.createElement('strong'); titleEl.textContent = item.instance.name
        const duplicateName = (nameCounts.get(item.instance.name) ?? 0) > 1
        const versionText = item.instance.version ? `v${item.instance.version.replace(/^v/i, '')}` : instanceState(item.instance.state)
        const shortPath = duplicateName ? shortInstancePath(item.instance.path) : ''
        const subEl = document.createElement('small'); subEl.textContent = shortPath ? `${versionText} · ${shortPath}` : versionText
        meta.append(titleEl, subEl)
        btn.append(tileEl, meta)
        const isDefault = Boolean(workDefaultState.effectiveOwner && workDefaultState.effectiveOwner.adapterId === item.adapterId && workDefaultState.effectiveOwner.instanceId === item.instance.id)
        if (isDefault) {
          const tag = document.createElement('span'); tag.dataset.railTag = ''; tag.textContent = '默认'; btn.append(tag)
        } else if (!uninstalled) {
          const dot = document.createElement('span'); dot.dataset.railDot = ''; dot.setAttribute('aria-hidden', 'true'); btn.append(dot)
        } else {
          const dl = document.createElement('span'); dl.dataset.railDl = ''; dl.innerHTML = uiIconSvg('download', 13); btn.append(dl)
        }
        btn.addEventListener('click', () => selectInstance(key), { signal: abort.signal })
        nodes.push(btn)
      }
    }
    appendGroup('已安装', installed, false)
    appendGroup('可安装', available, true)
    rail.replaceChildren(...nodes)
  }
  const drawPicker = () => {
    for(const dispose of pickerTooltips.splice(0))dispose()
    const query = get<HTMLInputElement>('[data-search]').value.toLocaleLowerCase()
    get('[data-results]').replaceChildren(...[...instances].filter(([, item]) => `${item.instance.name} ${item.instance.path ?? ''} ${item.instance.version ?? ''}`.toLocaleLowerCase().includes(query)).map(([key, item]) => {
      const control = button('', () => selectInstance(key))
      const title = document.createElement('strong'), note = document.createElement('small'); title.textContent = `${instanceName(item.instance)} · ${instanceState(item.instance.state)}`; note.textContent = item.instance.path ?? item.instance.kind; pickerTooltips.push(pathTooltip(control,()=>item.instance.path??item.instance.kind,abort.signal)); control.append(title, note); control.setAttribute('aria-current', String(selected === key)); return control
    }))
    for (const { standalone } of maintenanceSummaries.values()) {
      if (!standalone || !standalone.label.toLocaleLowerCase().includes(query)) continue
      get('[data-results]').append(button(standalone.label, () => {
        get('[data-all-panel]').hidden = true
        get('[data-all]').setAttribute('aria-expanded', 'false')
        const dialog = get<HTMLDialogElement>('[data-maintenance-dialog]')
        const panel = document.createElement('section')
        get('[data-maintenance-panel]').replaceChildren(panel)
        const dispose = standalone.mount(panel)
        dialog.addEventListener('close', dispose, { once: true, signal: abort.signal })
        dialog.showModal()
      }))
    }
    if (!get('[data-results]').childElementCount) get('[data-results]').textContent = '没有匹配的 Agent'
    drawRail()
  }
  const drawStartup = () => {
    const instance = current(), startup = instance?.startup
    get('[data-startup]').hidden = !startup || !!instance?.installLabel || !!instance?.attachLabel
    if (!startup) return
    get<HTMLInputElement>('[data-cwd]').value = selected && cwdDrafts.has(selected) ? cwdDrafts.get(selected)! : startup.cwd
    const terminal = get<HTMLSelectElement>('[data-terminal]'); terminal.replaceChildren(...startup.terminals.map(item => Object.assign(document.createElement('option'), { value: item.id, textContent: item.name }))); terminal.value = startup.selectedTerminal ?? ''
    const recent = selected ? recentDirectories[selected] ?? [] : []
    get('[data-recent-field]').hidden = recent.length < 2
    const choices = get<HTMLSelectElement>('[data-recent]')
    choices.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '选择最近目录…' }), ...recent.map(path => Object.assign(document.createElement('option'), { value: path, textContent: path })))
    choices.value = recent.includes(get<HTMLInputElement>('[data-cwd]').value) ? get<HTMLInputElement>('[data-cwd]').value : ''
    const unknown = selected && uncertainLaunches.has(selected) ? '启动请求的结果尚未核对，请检查状态后再启动。' : undefined
    const hintText = unknown ?? startup.disabledReason ?? startup.hint ?? ''
    const infoEl = get('[data-startup-info]')
    infoEl.title = hintText || '选择工作目录与终端后启动当前 Agent'
    infoEl.hidden = !hintText
    const useHint = get('[data-use-hint]')
    useHint.textContent = unknown ?? startup.disabledReason ?? ''
    useHint.hidden = !useHint.textContent
    const start = get<HTMLButtonElement>('[data-start]')
    const startLabel = start.querySelector<HTMLElement>('[data-start-label]')
    if (startLabel) startLabel.textContent = startup.launchLabel
    else start.textContent = startup.launchLabel
    start.disabled = operationPending || !!startup.disabledReason || !!unknown
    start.title = startup.disabledReason ?? ''
    get<HTMLSelectElement>('[data-terminal]').disabled = operationPending || startup.terminals.length === 0
  }
  const retrySummary = async (key: string, instance: AgentUiInstance) => {
    if (abort.signal.aborted || !instance.refreshSummary || summaryRetries.has(key)) return
    const generation = refreshGeneration
    selectionExplicit = true
    summaryRetries.add(key)
    try {
      await instance.refreshSummary(() => {
        if (!abort.signal.aborted && generation === refreshGeneration && instances.get(key)?.instance === instance && selected === key) drawConfigEntries()
      }, true)
    } catch (error) {
      if (!abort.signal.aborted && generation === refreshGeneration) showStatus(`摘要读取失败：${failureMessage(error)}`)
    } finally {
      summaryRetries.delete(key)
      if (!abort.signal.aborted && generation === refreshGeneration && instances.get(key)?.instance === instance && selected === key) drawConfigEntries()
    }
  }
  const setHeadingText = (element: HTMLElement, text: string) => {
    let textNode = element.firstChild
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) {
      textNode = document.createTextNode('')
      element.prepend(textNode)
    }
    textNode.textContent = text
  }
  const drawConfigEntries = () => {
    if (abort.signal.aborted) return
    const instance = current()
    const heroTile = get('[data-hero-tile]')
    if (instance) {
      const visual = agentTileVisual(instanceName(instance))
      heroTile.style.background = visual.color
      heroTile.textContent = visual.monogram
      heroTile.hidden = false
    } else {
      heroTile.hidden = true
    }
    get('[data-title]').textContent = instance ? instanceName(instance) : refreshPending ? '正在发现 Agent…' : '暂无接入实例'
    get('[data-all]').setAttribute('aria-label', `切换 Agent，当前 ${instance?.name ?? '无'}`)
    const stateEl = get('[data-object-state]')
    stateEl.textContent = instance ? instanceState(instance.state) : ''
    const tone = instance ? instanceTone(instance.state) : 'neutral'
    stateEl.dataset.tone = tone === 'success' ? 'ok' : tone === 'warning' ? 'warn' : tone === 'danger' ? 'err' : ''
    stateEl.hidden = !instance || !!instance.installLabel
    get('[data-summary]').textContent = [instance?.identity, instance?.path && !instance.identity.includes(instance.path) ? instance.path : undefined].filter(Boolean).join(' · ')
    get('[data-summary]').title = instance?.path ?? ''
    const update = get<HTMLButtonElement>('[data-update]'); update.hidden = !instance?.updateLabel; update.textContent = instance?.updateLabel ?? ''; update.disabled = operationPending || !!maintenanceFor(selected)?.blocking
    update.className = instance?.update ? ui.buttonPrimary : ui.button
    const entries = get('[data-config-entries]')
    const selectedAdapter = selected ? instances.get(selected)?.adapterId : undefined
    const showWorkflow = Boolean(selectedAdapter && adapters.get(selectedAdapter)?.registration.workflowEntry === true && workflowPageAvailable)
    const desiredKeys: string[] = [...agentCategories, ...(showWorkflow ? ['workflow'] : [])]
    const existing = [...entries.children].filter((node): node is HTMLButtonElement => node instanceof HTMLButtonElement)
    const reuse = existing.length === desiredKeys.length && existing.every((node, index) => node.dataset.configEntry === desiredKeys[index])
    const configEntries: HTMLButtonElement[] = []
    const acquireCard = (index: number, entryKey: string, onClick: (card: HTMLButtonElement) => void) => {
      if (reuse) {
        const card = existing[index]!
        return {
          card,
          label: card.querySelector<HTMLElement>('strong')!,
          description: card.querySelector<HTMLElement>('small')!,
          count: card.querySelector<HTMLElement>('[data-entry-count]')!,
          arrow: card.querySelector<HTMLElement>('[data-entry-arrow]')!,
        }
      }
      const card = button('', () => onClick(card))
      card.dataset.configEntry = entryKey
      const top = document.createElement('div'); top.dataset.entryTop = ''
      const icon = document.createElement('span'); icon.dataset.entryIcon = ''; icon.innerHTML = uiIconSvg(CATEGORY_ICON_NAMES[entryKey] ?? 'box', 15)
      const arrow = document.createElement('span'); arrow.dataset.entryArrow = ''; arrow.setAttribute('aria-hidden', 'true'); arrow.innerHTML = uiIconSvg('chevron-right', 14)
      top.append(icon, arrow)
      const mid = document.createElement('div'); mid.dataset.entryMid = ''
      const label = document.createElement('strong')
      const count = document.createElement('span'); count.dataset.entryCount = ''
      mid.append(label, count)
      const description = document.createElement('small')
      card.append(top, mid, description)
      configEntries.push(card)
      return { card, label, description, count, arrow }
    }
    let anyLoading = false
    agentCategories.forEach((category, index) => {
      const summary = instance?.categories.find(item => item.category === category)
      if (summary?.loading) anyLoading = true
      const { card, label, description, count, arrow } = acquireCard(index, category, targetCard => {
        const activeInstance = current(), activeKey = selected
        const activeSummary = activeInstance?.categories.find(item => item.category === category)
        if (!activeInstance || !activeKey || !activeSummary || activeSummary.unavailableReason) return
        if (activeSummary.loadError && activeInstance.refreshSummary) {
          void retrySummary(activeKey, activeInstance)
          return
        }
        void run(() => openConfiguration(category, targetCard))
      })
      card.setAttribute('aria-label', `管理 ${summary?.label ?? category} 配置`)
      setHeadingText(label, summary?.label ?? (category === 'mcp' ? 'MCP' : category[0].toUpperCase() + category.slice(1)))
      description.textContent = [...new Set([summary?.unavailableReason ?? summary?.loadError ?? summary?.description ?? '尚未取得配置能力', instance?.configurationPort?.versionWarning, summary?.readOnlyReason, summary?.observation?.state === 'error' ? '原生状态读取失败：' + summary.observation.error : undefined].filter(Boolean))].join(' · ')
      const paused = maintenanceFor(selected)?.blocking
      const isOff = !instance || !summary || !!summary.unavailableReason || !!paused
      if (paused && summary && !summary.unavailableReason) description.textContent = summary.loading ? '' : summary.description
      arrow.innerHTML = uiIconSvg(isOff ? 'lock' : 'chevron-right', 14)
      count.textContent = isOff ? '暂不可用' : summary.loading ? '读取中…' : summary.loadError ? '读取失败 →' : summary.counts ? summary.counts.map(row => `${row.label} ${row.count} 项`).join(' · ') + ' →' : summary.count === undefined ? '配置 →' : `${summary.countLabel ? summary.countLabel + ' ' : ''}${summary.count} 项 →`
      if (summary?.observation) {
        const state = summary.observation
        count.textContent += ' · ' + (state.state === 'ready' ? `原生发现 ${state.count} 项` : state.state === 'loading' ? '原生状态读取中' : state.count === undefined ? '原生状态读取失败' : `上次原生 ${state.count} 项 · ${state.readAt}`)
      }
      card.setAttribute('aria-busy', String(!paused && !!summary?.loading)); card.dataset.loadError = String(!paused && !!summary?.loadError)
      card.disabled = isOff
    })
    if (showWorkflow) {
      const { card, label, description, count, arrow } = acquireCard(agentCategories.length, 'workflow', targetCard => {
        void run(async () => { openWorkflowEntry(targetCard) })
      })
      card.setAttribute('aria-label', '编排工作流')
      const probed = !!instance?.configurationPort
      const reason = probed ? undefined : instance?.categories.find(item => item.category !== 'plugin')?.unavailableReason ?? '尚未取得配置能力'
      arrow.innerHTML = uiIconSvg(probed ? 'chevron-right' : 'lock', 14)
      setHeadingText(label, 'Workflow'); description.textContent = reason ?? '编排与管理工作流脚本'; count.textContent = probed ? '进入 →' : '暂不可用'; card.disabled = !probed
    }
    const sharedInfo = get('[data-config-shared-info]')
    const sharedPeers = instance?.sharedConfiguration?.filter(Boolean) ?? []
    sharedInfo.hidden = sharedPeers.length === 0
    if (sharedPeers.length) {
      const tip = `与以下实例共享配置目录：${sharedPeers.join('、')}`
      sharedInfo.title = tip
      sharedInfo.setAttribute('aria-label', tip)
    } else {
      sharedInfo.title = ''
      sharedInfo.removeAttribute('aria-label')
    }
    const syncMeta = get('[data-config-sync-meta]')
    if (syncMeta) syncMeta.textContent = anyLoading ? '正在读取本地配置…' : ''
    if (!reuse) entries.replaceChildren(...configEntries)
    drawConfigurationDrafts()
  }
  const draw = () => {
    if (abort.signal.aborted) return
    const instance = current()
    const workDefaultBtn = get<HTMLButtonElement>('[data-work-default]')
    const currentEntry = selected ? instances.get(selected) : undefined
    const isWorkSupported = Boolean(selected && workDefaultState.supportedKeys.has(selected) && !instance?.installLabel && !instance?.attachLabel)
    const isWorkDefault = Boolean(currentEntry && workDefaultState.effectiveOwner && workDefaultState.effectiveOwner.adapterId === currentEntry.adapterId && workDefaultState.effectiveOwner.instanceId === currentEntry.instance.id)
    workDefaultBtn.hidden = !isWorkSupported
    workDefaultBtn.textContent = isWorkDefault ? '默认协作工具' : '设为默认协作工具'
    workDefaultBtn.disabled = operationPending || isWorkDefault
    workDefaultBtn.dataset.active = String(isWorkDefault)
    const quickAction = get<HTMLButtonElement>('[data-quick-action]'); quickAction.hidden = !instance?.quickActionLabel; quickAction.textContent = instance?.quickActionLabel ?? ''; quickAction.disabled = operationPending
    const install = get<HTMLButtonElement>('[data-install]'); install.hidden = !instance?.installLabel; install.textContent = instance?.installLabel ?? ''; install.disabled = operationPending
    const attach = get<HTMLButtonElement>('[data-attach]'); attach.hidden = !instance?.attachLabel; attach.textContent = instance?.attachLabel ?? ''; attach.disabled = operationPending
    get<HTMLButtonElement>('[data-instance-settings]').disabled = !instance
    get('[data-config-summary]').hidden = !instance || !!instance.attachLabel
    get('[data-setup-hint]').hidden = !!instance && !instance.installLabel
    get<HTMLButtonElement>('[data-setup-adopt]').disabled = operationPending || adapters.size === 0
    const overviewKey = `${selected}:${!!instance?.installLabel}`
    if (overviewKey !== configurationOverviewKey) { get<HTMLDetailsElement>('[data-config-summary]').open = !instance?.installLabel; configurationOverviewKey = overviewKey }
    const titleNode = get('[data-config-title-text]')
    if (titleNode) titleNode.textContent = instance?.installLabel ? '查看配置与能力状态' : '配置'
    drawStartup(); drawPicker(); drawConfigEntries(); drawMaintenance()
  }
  function drawConfigurationDrafts() {
    if (abort.signal.aborted) return
    const counts = selected ? configurations.get(selected)?.controller.draftCounts?.() : undefined
    for (const card of get('[data-config-entries]').querySelectorAll<HTMLElement>('[data-config-entry]')) {
      const count = counts?.[card.dataset.configEntry as AgentCategory] ?? 0
      card.dataset.draftCount = String(count)
      let badge = card.querySelector<HTMLElement>('[data-config-drafts]')
      if (!badge) { badge = document.createElement('span'); badge.dataset.configDrafts = ''; card.querySelector('strong')?.append(badge) }
      badge.hidden = !count; badge.textContent = count > 1 ? '草稿 ' + count : count ? '草稿' : ''
      if (count) card.setAttribute('aria-description', count + ' 项未保存草稿'); else card.removeAttribute('aria-description')
    }
  }
  const drawConfigurationTools = () => {
    const requestedCategory=configurationEntryCategory?(activeConfiguration()?.getCategory?.()??configurationEntryCategory):undefined
    get('[data-config-tool-list]').replaceChildren(...[...instances].map(([key, item]) => {
      const name = `${item.instance.name}${[...instances.values()].filter(other => other.instance.name === item.instance.name).length > 1 ? ` · ${item.instance.path ?? item.instance.id}` : ''}`
      const control = button(name, () => switchConfigurationTool(key))
      const summary=requestedCategory?item.instance.categories.find(value=>value.category===requestedCategory):undefined
      const reason=requestedCategory?summary?.unavailableReason??(!summary?'此工具不支持当前配置类型':undefined):undefined
      control.disabled = !!reason || !item.instance.categories.some(summary => !summary.unavailableReason)
      if(reason){const note=document.createElement('small');note.className=ui.note;note.textContent=reason;control.append(note);control.title=reason}
      control.setAttribute('aria-current', String(key === selected))
      if (key === selected) { const check = document.createElement('span'); check.textContent = '✓'; check.setAttribute('aria-hidden', 'true'); control.append(check) }
      return control
    }))
  }
  const openConfiguration = async (category: AgentCategory, opener: HTMLElement, preserveCategory = false, nativeId?: string) => {
    if (!selected || !current()) return
    const openingEntry = entryPanel.isConnected
    const alreadyOpen = configDialog.open
    const instance = current()!
    if (abort.signal.aborted || (openingEntry && !entryPanel.isConnected) || (alreadyOpen && !configDialog.open)) return
    if (current() !== instance) throw new Error('Agent 已变更，请重新打开配置')
    configurationKey = selected; configurationOpener = opener
    let mounted = configurations.get(selected)
    const alreadyMounted = !!mounted
    if (!mounted) { const panel = document.createElement('section'); get('[data-config-body]').append(panel); const instance = current()!; const mount = childContext(`configuration:${selected}`); const controller = instance.configurationPort ? mountConfigurationEditor(panel, mount, instance.configurationPort, (container, context) => instance.mountConfiguration(container, context), {target: selected, status: () => call({action:'resource.library-status'}), client: {read:()=>call({action:'resource.list'}),isAcquired:async id=>(await call<{acquired:boolean}>({action:'resource.protected',id})).acquired,checkApplication:async (id,expectedRevision)=>{await call({action:'resource.apply.check',id,expectedRevision})},save:(definition,expectedRevision,id,provenance)=>call({action:'resource.save',definition,expectedRevision,...(id?{id}:{}),...(provenance?{provenance}:{})}),bind:(application,expectedRevision)=>call({action:'resource.bind',application,expectedRevision}),unbind:(target,category,nativeId,resourceId,expectedRevision)=>call({action:'resource.unbind',target,category,nativeId,resourceId,expectedRevision}),collectPlan:(request)=>call({action:'resource.collect.plan',...request}),collect:(request)=>call({action:'resource.collect',...request})}}) : instance.mountConfiguration(panel, mount); mounted = { panel, controller }; configurations.set(selected, mounted) }
    for (const [key, item] of configurations) item.panel.hidden = key !== selected
    mounted.controller.setWorkingDirectory?.(cwdDrafts.get(selected) ?? current()!.startup.cwd)
    if (!preserveCategory || !alreadyMounted) { mounted.controller.selectCategory(category, nativeId); configurationCategory = category }
    mounted.controller.activate(alreadyMounted)
    get('[data-config-tool-title]').textContent = `${instanceName(current()!)} 配置`
    drawConfigurationTools()
    get('[data-config-tool-list]').hidden = true; get('[data-config-tool]').setAttribute('aria-expanded', 'false')
    get('[data-config-header] h2').title = mounted.controller.getTargetLabel() ?? current()!.path ?? current()!.identity
    get('[data-config-owner]').textContent = '当前系统用户的本地配置'
    drawMaintenance()
    get('[data-config-switch-status]').hidden = true
    clearConfigurationEntry()
    if (!configDialog.open) configDialog.showModal()
  }
  let configurationClosePending = false
  const closeConfiguration = async () => {
    if (configurationClosePending || [...configurations.values()].some(item => item.controller.isBusy())) return
    const owners = [...configurations].filter(([, item]) => item.controller.hasDrafts())
    configurationClosePending = true
    try {
      const choice = owners.length ? await confirmConfigurationClose(container, abort.signal) : 'keep'
      if (abort.signal.aborted || choice === 'edit') return
      if ([...configurations.values()].some(item => item.controller.isBusy())) throw new Error('配置操作仍在进行，请完成后再关闭')
      if (choice === 'discard') {
        for (const [key, owner] of owners) {
          if (configurations.get(key) !== owner) throw new Error('草稿所属配置已变化，请重新核对后关闭')
          owner.controller.dispose(); owner.panel.remove(); configurations.delete(key); dirty.delete('configuration:' + key)
        }
        context.setDirty([...dirty.values()].some(Boolean)); drawConfigurationDrafts()
      }
      configDialog.close()
      clearConfigurationEntry()
      configurationEntryCategory = undefined
      configurationOpener?.focus()
    } catch (error) {
      if (!abort.signal.aborted) { get('[data-config-switch-status]').textContent = '关闭未完成：' + failureMessage(error); get('[data-config-switch-status]').hidden = false }
    } finally { configurationClosePending = false }
  }
  let workflowRegion: (() => void) | undefined
  let workflowOpener: HTMLElement | undefined
  const openWorkflowEntry = (opener?: HTMLElement) => {
    if (opener) workflowOpener = opener
    const regions = context.regions
    if (!regions) { context.reportError(new Error('宿主未提供 region 挂载通道，工作流入口打不开')); return }
    if (typeof regions.has === 'function' && !regions.has('agent.workflow')) {
      context.reportError(new Error('工作流编排插件未安装或未启用'))
      return
    }
    workflowRegion ??= regions.mount(get('[data-workflow-body]'), { target: 'agent.workflow', context })
    if (!get<HTMLDialogElement>('[data-workflow-dialog]').open) get<HTMLDialogElement>('[data-workflow-dialog]').showModal()
  }
  const closeWorkflowEntry = () => {
    workflowRegion?.(); workflowRegion = undefined
    get<HTMLDialogElement>('[data-workflow-dialog]').close()
    workflowOpener?.focus()
  }
  const updateTarget = (id: string) => {
    if (!remoteTools) { void refresh(); return }
    pendingTargets.add(id)
    queueMicrotask(nextTarget)
  }
  const nextTarget = () => {
    if (abort.signal.aborted || refreshPending) return
    const id = pendingTargets.values().next().value
    if (id) { pendingTargets.delete(id); void refresh(false, id) }
  }
  const workIdentity = (instance: AgentUiInstance) => JSON.stringify([
    instance.path, instance.version, instance.state, !!instance.installLabel, !!instance.attachLabel, !!instance.startup.disabledReason,
  ])
  const readWorkDefaults = (changedAdapterId?: string) =>
    call<{ effectiveOwner?: { adapterId: string; instanceId: string } | null; instances?: Array<{ owner: { adapterId: string; instanceId: string }; disabledReason?: string; capability: { status: string } }> }>({
      action: 'work.default.get', ...(changedAdapterId ? { changedAdapterId } : {}),
    })
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const applyWorkDefaults = (result: Awaited<ReturnType<typeof readWorkDefaults>>, errors: Map<string, string>) => {
    const supportedKeys = new Set<string>()
    if (!result.ok) {
      workDefaultState = { effectiveOwner: null, supportedKeys }
      errors.set('work-default', `默认协作工具状态读取失败：${failureMessage(result.error)}`)
      return
    }
    for (const item of result.value?.instances ?? []) {
      if (!item.disabledReason && item.capability?.status === 'supported') {
        supportedKeys.add(JSON.stringify([item.owner.adapterId, item.owner.instanceId]))
      }
    }
    workDefaultState = { effectiveOwner: result.value?.effectiveOwner ?? null, supportedKeys }
  }
  const refresh = async (fresh = false, only?: string) => {
    if (refreshPending) { refreshAgain = true; refreshAgainFresh ||= fresh; return }
    if (fresh) for (const item of configurations.values()) item.controller.invalidate?.()
    const generation = ++refreshGeneration
    const preferenceGenerations = new Map(directoryGenerations)
    refreshPending = true; get<HTMLButtonElement>('[data-refresh]').disabled = true
    const errors = new Map<string, string>(), loading = new Map<string, string>()
    const report = () => { showStatus([...errors.values(), ...(loading.size ? [`正在读取 ${[...loading.values()].join('、')}…`] : [])].join('；')) }
    showStatus(only ? '' : '正在发现本机 Agent…'); draw()
    try {
      const cached = only ? catalog : undefined
      reuseTarget = only
      if (!only) lookupResults.clear()
      if (fresh && remoteTools) await call({ action: 'environment.refresh' })
      const [{ adapters: registrations }, preferences, workDefaultsResult] = await Promise.all([
        cached ? { adapters: cached.registrations } : call<{ adapters: AgentUiRegistration[] }>({ action: 'adapter.list' }),
        cached ? { directories: cached.directories, recentDirectories } : call<{ directories: Record<string, string>; recentDirectories: Record<string, string[]> }>({ action: 'working-directory.list' }),
        only ? undefined : readWorkDefaults(),
      ])
      if (workDefaultsResult) applyWorkDefaults(workDefaultsResult, errors)
      const { directories: savedDirectories } = preferences
      for (const [key, paths] of Object.entries(preferences.recentDirectories)) if (directoryGenerations.get(key) === preferenceGenerations.get(key)) recentDirectories[key] = paths
      let value: Modules
      if (cached) value = cached.modules
      else {
        const result = await context.observation.tracedJson<Modules>('agent.ui.modules', '/api/bundles/contributions', { signal: abort.signal })
        if (!result.response.ok) throw withDiagnosticId(new Error('插件界面目录读取失败 (' + result.response.status + ')'), result.response)
        value = result.value
      }
      workflowPageAvailable = value.bundles.some(bundle => bundle.id === 'workflow-designer' && bundle.contributions?.some(item => item.slot === 'region' && item.target === 'agent.workflow'))
      const publish = () => {
        const ordered = [...instances].sort((a, b) => registrations.findIndex(r => r.id === a[1].adapterId) - registrations.findIndex(r => r.id === b[1].adapterId))
        instances.clear(); for (const [key, item] of ordered) instances.set(key, item)
        const preferred = workDefaultState.effectiveOwner
          ? JSON.stringify([workDefaultState.effectiveOwner.adapterId, workDefaultState.effectiveOwner.instanceId])
          : undefined
        if (!selected || !instances.has(selected) || !selectionExplicit) {
          selected = (preferred && instances.has(preferred) ? preferred : undefined)
            ?? instances.keys().next().value
        }
        draw(); if (get<HTMLDialogElement>('[data-config-dialog]').open) drawConfigurationTools()
        report()
      }
      if (registrations.some(registration => {const old = adapters.get(registration.id);return old && old.module !== value.bundles.find(bundle => bundle.id === registration.uiBundleId)?.module})
        && (hasDrafts() || [...dirty.values()].some(Boolean) || [...configurations.values()].some(item => item.controller.isBusy()))) throw new Error('插件已更新，请先处理未保存配置或等待当前操作完成，再刷新界面')
      if (!only) catalog = { registrations, modules: value, directories: savedDirectories }
      const targets = only ? registrations.filter(item => item.id === only) : registrations
      for (const registration of targets) loading.set(registration.id, registration.name)
      report()
      await Promise.all(targets.map(async registration => {
        try {
          const bundle = value.bundles.find(item => item.id === registration.uiBundleId)
          if (!bundle) throw new Error(`${registration.name} 的界面插件未加载`)
          let entry = adapters.get(registration.id)
          if (entry && entry.module !== bundle.module) {
            for (const [key, mounted] of configurations) if (instances.get(key)?.adapterId === registration.id) { mounted.controller.dispose(); mounted.panel.remove(); configurations.delete(key) }
            for (const [key, mounted] of maintenance) if (instances.get(key)?.adapterId === registration.id) { mounted.dispose(); mounted.panel.remove(); maintenance.delete(key) }
            for (const key of [registration.id, `${registration.id}:install`]) { const adoptionPanel = adoption.get(key); if (adoptionPanel) { adoptionPanel.dispose(); adoptionPanel.panel.remove(); adoption.delete(key) } }
            maintenanceSubscriptions.get(registration.id)?.(); maintenanceSubscriptions.delete(registration.id); maintenanceSummaries.delete(registration.id)
            entry.adapter.dispose(); adapters.delete(registration.id); entry = undefined
          }
          if (!entry) {
            const module = await import(/* @vite-ignore */ bundle.module) as AgentUiModule & { version: string }
            if (abort.signal.aborted) return
            if (module.agentUiApi !== AGENT_UI_API || module.version !== bundle.version || typeof module.createAgentUi !== 'function') throw new Error(`${registration.name} 界面扩展契约不匹配`)
            const id = registration.id
            const transport = configurationTransport(async <T>(request: Record<string, unknown>): Promise<T> => {
              const probe = request.action === 'adapter.call' && (request.command as { action?: string }).action === 'adapter.probe'
              if (probe && reuseTarget === id && lookupResults.has(id)) {
                const reused = lookupResults.get(id) as T
                lookupResults.delete(id)
                return reused
              }
              return call<T>(request)
            }, id)
            const adapter = module.createAgentUi({
              ...childContext(`adapter:${id}`), call: transport, terminal: command => call(command), changed: () => updateTarget(id),
              ...(remoteTools ? {
                refreshEnvironment: async () => {
                  const info = await call<RemoteProbeInfo>({ action: 'environment.refresh', adapterId: id })
                  diagnostics.set(id, info)
                  return info
                },
                remoteProbe: () => diagnostics.get(id),
                lookupCompleted: (value: unknown) => { lookupResults.set(id, value); updateTarget(id) },
              } : {}),
            })
            entry = { adapter, registration, module: bundle.module }; adapters.set(registration.id, entry)
            if (adapter.watchMaintenance) maintenanceSubscriptions.set(registration.id, adapter.watchMaintenance(summary => { if (summary) maintenanceSummaries.set(registration.id, summary); else maintenanceSummaries.delete(registration.id); drawConfigEntries(); drawMaintenance(); if (!get('[data-all-panel]').hidden) drawPicker() }))
          }
          const loaded = await entry.adapter.loadInstances({ fresh }), next = new Map<string, {instance: AgentUiInstance;adapterId: string}>()
          if (abort.signal.aborted || generation !== refreshGeneration) return
          for (const instance of loaded) {
            const key = JSON.stringify([registration.id, instance.id])
            if (next.has(key)) throw new Error('适配器返回了重复实例')
            const cwd = cwdDrafts.get(key) ?? savedDirectories[key]
            if (cwd !== undefined) { cwdDrafts.set(key, cwd); instance.startup.cwd = cwd }
            next.set(key, { instance, adapterId: registration.id })
          }
          for (const [key, item] of instances) if (item.adapterId === registration.id && !next.has(key) && configurations.get(key)?.controller.hasDrafts()) throw new Error('草稿所属实例已不可用，草稿仍保留；请先处理后刷新')
          const previous = only && [...instances].filter(([, item]) => item.adapterId === only)
          const workChanged = previous && (previous.length !== next.size || previous.some(([key, item]) => {
            const replacement = next.get(key)
            return !replacement || workIdentity(item.instance) !== workIdentity(replacement.instance)
          }))
          for (const [key, item] of instances) if (item.adapterId === registration.id) {
            const replacement=next.get(key)?.instance,mounted=configurations.get(key)
            const configurationIdentity=(instance:AgentUiInstance)=>JSON.stringify([instance.path,instance.version,instance.configurationPort?.context,Boolean(instance.configurationPort)])
            if(replacement&&mounted&&configurationIdentity(item.instance)!==configurationIdentity(replacement)){
              if(replacement.configurationPort&&mounted.controller.rebindConfiguration)mounted.controller.rebindConfiguration(replacement.configurationPort,(container,context)=>replacement.mountConfiguration(container,context))
              else if(!mounted.controller.hasDrafts()&&!mounted.controller.isBusy()){mounted.controller.dispose();mounted.panel.remove();configurations.delete(key)}
            }
            if (!next.has(key)) {
              const mounted = configurations.get(key);mounted?.controller.dispose();mounted?.panel.remove();configurations.delete(key)
              const panel = maintenance.get(key); if (panel?.panel.isConnected && !panel.panel.hidden) get<HTMLDialogElement>('[data-maintenance-dialog]').close(); panel?.dispose(); panel?.panel.remove(); maintenance.delete(key); dirty.delete(`maintenance:${key}`)
            }
            instances.delete(key)
          }
          for (const [key, item] of next) { instances.set(key, item);uncertainLaunches.delete(key) }
          loading.delete(registration.id);publish()
          if (workChanged) {
            const result = await readWorkDefaults(only)
            if (abort.signal.aborted || generation !== refreshGeneration) return
            applyWorkDefaults(result, errors)
          }
          if(selected&&configurationKey===selected&&current())get('[data-config-tool-title]').textContent=`${instanceName(current()!)} 配置`
          if(selected&&next.has(selected)&&configurationKey===selected&&!configurations.has(selected)&&get<HTMLDialogElement>('[data-config-dialog]').open)await openConfiguration(configurationCategory,configurationOpener??get('[data-config-dialog]'))
          const refreshedSummaryKeys = new Set<string>()
          for (const [key, item] of next) if ((!remoteTools || selected === key) && cwdDrafts.has(key) && item.instance.setWorkingDirectory) {
            configurations.get(key)?.controller.setWorkingDirectory?.(cwdDrafts.get(key)!)
            refreshedSummaryKeys.add(key)
            void item.instance.setWorkingDirectory(cwdDrafts.get(key)!, () => { if (!abort.signal.aborted && generation === refreshGeneration && instances.get(key)?.instance === item.instance && selected === key) drawConfigEntries() }, fresh)
              .catch(error => { if (!abort.signal.aborted && generation === refreshGeneration) { errors.set(registration.id, `工作目录配置读取失败：${failureMessage(error)}`); report() } })
          }
          for (const [key, item] of next) if ((!remoteTools || selected === key) && !refreshedSummaryKeys.has(key) && item.instance.refreshSummary) void item.instance.refreshSummary(() => {
            if (!abort.signal.aborted && generation === refreshGeneration && instances.get(key)?.instance === item.instance && selected === key) drawConfigEntries()
          }, fresh).catch(error => {if (!abort.signal.aborted && generation === refreshGeneration) {errors.set(registration.id, `${registration.name} 摘要读取失败：${failureMessage(error)}`);report()}})
        } catch (error) {
          if (!abort.signal.aborted) {
            const message = `${registration.name} 读取失败：${failureMessage(error)}`
            errors.set(registration.id, message)
            for (const item of instances.values()) if (item.adapterId === registration.id) {item.instance.state='读取失败';item.instance.startup.disabledReason=message;for (const summary of item.instance.categories) summary.unavailableReason=message}
          }
        } finally { loading.delete(registration.id);if (!abort.signal.aborted) publish() }
      }))
      if (!only) for (const [key, item] of instances) if (!registrations.some(r => r.id === item.adapterId)) {
        const mounted = configurations.get(key)
        if (mounted?.controller.hasDrafts()) {item.instance.state='插件已卸载';item.instance.startup.disabledReason='插件已卸载；草稿保留';errors.set(item.adapterId,'草稿所属插件已卸载，草稿仍保留');for (const summary of item.instance.categories) summary.unavailableReason='草稿所属插件已卸载，草稿仍保留'} else {mounted?.controller.dispose();mounted?.panel.remove();configurations.delete(key);const panel=maintenance.get(key);if(panel&&!panel.panel.hidden)get<HTMLDialogElement>('[data-maintenance-dialog]').close();panel?.dispose();panel?.panel.remove();maintenance.delete(key);dirty.delete(`maintenance:${key}`);instances.delete(key)}
      }
      publish()
      if (errors.size) return [...errors.values()].join('；')
    } catch (error) {
      const message = '读取失败：' + failureMessage(error)
      if (!abort.signal.aborted) showStatus(message)
      return message
    }
    finally { if (only) lookupResults.delete(only); reuseTarget = undefined; refreshPending = false; if (!abort.signal.aborted) { get<HTMLButtonElement>('[data-refresh]').disabled = false; draw(); if (refreshAgain) { const nextFresh = refreshAgainFresh; refreshAgain = false; refreshAgainFresh = false; void refresh(nextFresh) } else nextTarget() } }
  }
  get('[data-all]').addEventListener('click', () => { const panel = get('[data-all-panel]'); panel.hidden = !panel.hidden; get('[data-all]').setAttribute('aria-expanded', String(!panel.hidden)); if (!panel.hidden) get('[data-search]').focus() }, { signal: abort.signal })
  container.ownerDocument.addEventListener('click', event => {
    if (!(event.target instanceof Node) || get('[data-all-panel]').contains(event.target) || event.target === get('[data-all]') || get('[data-all]').contains(event.target)) return
    get('[data-all-panel]').hidden = true; get('[data-all]').setAttribute('aria-expanded', 'false')
  }, { signal: abort.signal })
  get('[data-search]').addEventListener('input', drawPicker, { signal: abort.signal })
  const updateWorkingDirectory = async (key: string, cwd: string) => {
    const entry = instances.get(key)
    if (!entry) throw new Error('当前 Agent 实例已不可用')
    const draft = cwdDrafts.get(key)
    const generation = (directoryGenerations.get(key) ?? 0) + 1
    directoryGenerations.set(key, generation)
    const result = await call<{ recentDirectories: Record<string, string[]> }>({ action: 'working-directory.set', adapterId: entry.adapterId, instanceId: entry.instance.id, cwd })
    if (abort.signal.aborted || directoryGenerations.get(key) !== generation) return
    directoryGenerations.set(key, generation + 1)
    recentDirectories[key] = result.recentDirectories[key]
    if (cwdDrafts.get(key) !== draft) return
    cwdDrafts.set(key, cwd)
    if (selected === key) { clearGuide(); drawStartup() }
    configurations.get(key)?.controller.setWorkingDirectory?.(cwd)
    await instances.get(key)?.instance.setWorkingDirectory?.(cwd, () => { if (selected === key) drawConfigEntries() })
  }
  get('[data-cwd]').addEventListener('change', () => {
    if (selected) void updateWorkingDirectory(selected, get<HTMLInputElement>('[data-cwd]').value.trim()).catch(error => { if (!abort.signal.aborted) showStatus(`工作目录保存失败：${failureMessage(error)}`) })
  }, { signal: abort.signal })
  get('[data-cwd]').addEventListener('input', () => { if (selected) { selectionExplicit = true; cwdDrafts.set(selected, get<HTMLInputElement>('[data-cwd]').value) }; clearGuide() }, { signal: abort.signal })
  get('[data-detail]').addEventListener('pointerdown', () => { if (selected) selectionExplicit = true }, { signal: abort.signal })
  get('[data-refresh]').addEventListener('click', () => void refresh(true), { signal: abort.signal })
  get('[data-directory]').addEventListener('click', () => void run(async () => {
    const instance = current(), key = selected
    if (!instance || !key) return
    const currentCwd = get<HTMLInputElement>('[data-cwd]').value.trim()
    const result = context.pathPicker
      ? await context.pathPicker.pick({
        mode: 'directory',
        title: '选择工作目录',
        initialPath: currentCwd || undefined,
        suggestedPaths: (recentDirectories[key] ?? []).map(path => ({ path })),
      }).then(picked => ({ cancelled: picked.cancelled, cwd: picked.path }))
      : await instance.startup.chooseDirectory(currentCwd)
    if (!result.cancelled && result.cwd !== undefined) {
      cwdDrafts.set(key, result.cwd)
      await updateWorkingDirectory(key, result.cwd)
      clearGuide()
      if (selected === key) get<HTMLInputElement>('[data-cwd]').value = result.cwd
    }
  }), { signal: abort.signal })
  get('[data-recent]').addEventListener('change', () => void run(async () => { const key = selected, cwd = get<HTMLSelectElement>('[data-recent]').value; if (!key || !cwd) return; await updateWorkingDirectory(key, cwd); clearGuide() }), { signal: abort.signal })
  get('[data-terminal]').addEventListener('change', () => void run(async () => { const instance = current(); if (!instance) return; await instance.startup.selectTerminal(get<HTMLSelectElement>('[data-terminal]').value); await refresh() }), { signal: abort.signal })
  get('[data-start]').addEventListener('click', () => void run(async () => {
    const instance = current(), owner = selected; if (!instance || !owner) return
    try {
      const result = await instance.startup.launch({ cwd: get<HTMLInputElement>('[data-cwd]').value.trim(), terminal: get<HTMLSelectElement>('[data-terminal]').value })
      showStatus(result.message, result.instructions ? undefined : 'transient'); get('[data-launch-guide]').hidden = !result.instructions; get('[data-launch-instructions]').textContent = result.instructions ?? ''
    } catch (error) { uncertainLaunches.add(owner); clearGuide(); throw error }
  }), { signal: abort.signal })
  const instructions = get<HTMLElement>('[data-launch-instructions]')
  textCopy([{ label: '复制启动命令', copy: () => instructions.innerText }], { block: true })(instructions)
  get('[data-launch-copy]').addEventListener('click', () => void run(async () => { await writeClipboardText(get('[data-launch-instructions]').textContent ?? ''); showStatus('已复制启动命令。', 'transient') }), { signal: abort.signal })
  const switchConfigurationTool = (key: string) => {
    const picker = get<HTMLButtonElement>('[data-config-tool]'), previous = selected
    get('[data-config-tool-list]').hidden = true; picker.setAttribute('aria-expanded', 'false')
    const feedback = get('[data-config-switch-status]')
    if (operationPending || activeConfiguration()?.isBusy()) { feedback.textContent = '当前操作进行中，请完成后再切换。'; feedback.hidden = false; return }
    const item = instances.get(key)
    if (!item || key === selected) return
    const requestedCategory=configurationEntryCategory?(activeConfiguration()?.getCategory?.()??configurationEntryCategory):undefined
    if(requestedCategory&&!item.instance.categories.some(summary=>summary.category===requestedCategory&&!summary.unavailableReason)){
      feedback.textContent=item.instance.categories.find(summary=>summary.category===requestedCategory)?.unavailableReason??'此工具不支持当前配置类型';feedback.hidden=false;return
    }
    const category = requestedCategory ?? item.instance.categories.find(summary => summary.category === configurationCategory && !summary.unavailableReason)?.category ?? item.instance.categories.find(summary => !summary.unavailableReason)?.category
    if (!category) return
    picker.disabled = true
    void run(async () => {
      try {
        selected = key; selectionExplicit = true
        await openConfiguration(category, configurationOpener ?? picker, configurationEntryCategory===undefined)
        clearGuide(); draw()
      } catch (error) {
        selected = previous
        feedback.textContent = `切换未完成：${failureMessage(error)}`; feedback.hidden = false
      } finally { picker.disabled = false }
    })
  }
  get('[data-config-tool]').addEventListener('click', () => {
    const list = get('[data-config-tool-list]'),opening=list.hidden
    if(opening)drawConfigurationTools()
    list.hidden = !opening
    get('[data-config-tool]').setAttribute('aria-expanded', String(!list.hidden))
  }, { signal: abort.signal })
  container.ownerDocument.addEventListener('click', event => {
    if (!(event.target instanceof Node) || get('[data-config-tool-wrap]').contains(event.target)) return
    get('[data-config-tool-list]').hidden = true; get('[data-config-tool]').setAttribute('aria-expanded', 'false')
  }, { signal: abort.signal })
  get('[data-config-close]').addEventListener('click', () => void closeConfiguration(), { signal: abort.signal })
  const configDialog = get<HTMLDialogElement>('[data-config-dialog]')
  configDialog.addEventListener('cancel', event => { event.preventDefault(); void closeConfiguration() }, { signal: abort.signal })
  configDialog.addEventListener('click', event => {
    if (event.target !== configDialog || event.detail === 0) return
    const rect = configDialog.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) void closeConfiguration()
  }, { signal: abort.signal })
  const openMaintenance = async (key = selected) => {
    const instance = key ? instances.get(key)?.instance : undefined; if (!instance || !key) return
    let mounted = maintenance.get(key)
    if (mounted && mounted.instance !== instance) { mounted.dispose(); mounted.panel.remove(); maintenance.delete(key); mounted = undefined }
    const created = !mounted
    if (created) { const panel = document.createElement('section'); get('[data-maintenance-panel]').replaceChildren(panel); mounted = { panel, instance, dispose: instance.mountMaintenance(panel, childContext(`maintenance:${key}`)) }; maintenance.set(key, mounted) }
    else if (!get('[data-maintenance-panel]').contains(mounted!.panel)) get('[data-maintenance-panel]').replaceChildren(mounted!.panel)
    if (!created && mounted) mounted.panel.dispatchEvent(new CustomEvent('chrys-lifecycle-refresh'))
    for (const [owner, item] of maintenance) item.panel.hidden = owner !== key
    if (!mounted) return
    let details = mounted.panel.querySelector<HTMLDetailsElement>('[data-instance-details]')
    if (!details) {
      details = document.createElement('details')
      details.dataset.instanceDetails = ''
      if (!mounted.panel.hasAttribute('data-maintenance-guide')) details.dataset.foldCard = ''
      details.innerHTML = '<summary>实例信息</summary><div data-maintenance-facts></div>'
      const view = mounted.panel.querySelector<HTMLElement>('[data-lifecycle-view=maintenance]')
      const removal = view?.querySelector<HTMLElement>('[data-removal-card]') ?? mounted.panel.querySelector<HTMLElement>('[data-removal-card]')
      ;(view ?? mounted.panel).insertBefore(details, removal ?? null)
    }
    details.open = false
    details.querySelector('[data-maintenance-facts]')!.replaceChildren(...instance.facts.map(fact => { const item = document.createElement('p'), label = document.createElement('strong'); label.textContent = `${fact.label}：`; item.append(label, document.createTextNode(fact.value)); return item }))
    if (!get<HTMLDialogElement>('[data-maintenance-dialog]').open) get<HTMLDialogElement>('[data-maintenance-dialog]').showModal()
  }
  get('[data-instance-settings]').addEventListener('click', () => void run(() => openMaintenance()), { signal: abort.signal })
  get('[data-work-default]').addEventListener('click', () => void run(async () => {
    const entry = selected ? instances.get(selected) : undefined
    if (!entry) return
    const result = await call<{ effectiveOwner?: { adapterId: string; instanceId: string } | null }>({
      action: 'work.default.set',
      owner: { adapterId: entry.adapterId, instanceId: entry.instance.id, environment: 'local' },
    })
    workDefaultState.effectiveOwner = result?.effectiveOwner ?? { adapterId: entry.adapterId, instanceId: entry.instance.id }
    draw()
  }), { signal: abort.signal })
  get('[data-update]').addEventListener('click', () => {
    const update = current()?.update
    if (update) void run(async () => {
      try { await update() }
      catch (error) {
        if (!abort.signal.aborted) await refresh(false, remoteTools && selected ? instances.get(selected)?.adapterId : undefined)
        throw error
      }
    })
    else get<HTMLButtonElement>('[data-instance-settings]').click()
  }, { signal: abort.signal })
  get('[data-maintenance-close]').addEventListener('click', () => get<HTMLDialogElement>('[data-maintenance-dialog]').close(), { signal: abort.signal })
  const showAdoption = (id: string, install = false) => {
    const entry = adapters.get(id); if (!entry) return
    for (const tab of get('[data-adapter-picker]').querySelectorAll('button')) tab.setAttribute('aria-current', String(tab.dataset.adapterId === id))
    const key = install ? `${id}:install` : id
    const mount = install ? entry.adapter.mountInstallation : entry.adapter.mountAdoption
    if (!mount) throw new Error('当前工具未提供安装引导')
    let mounted = adoption.get(key)
    if (mounted) for (const panel of mounted.panel.querySelectorAll('[data-attachment-choices]')) panel.dispatchEvent(new CustomEvent('attachment-refresh'))
    if (!mounted) { const panel = document.createElement('section'); get('[data-adoption-body]').append(panel); mounted = { panel, dispose: mount.call(entry.adapter, panel, childContext(`adoption:${key}`), () => updateTarget(id)) }; adoption.set(key, mounted) }
    for (const [owner, item] of adoption) item.panel.hidden = owner !== key
  }
  get('[data-add]').addEventListener('click', () => {
    get('[data-add-panel] h2').textContent = '添加 Agent'
    const picker = get('[data-adapter-picker]')
    picker.replaceChildren(...[...adapters].map(([id, item]) => { const tab = button(item.registration.name, () => showAdoption(id)); tab.dataset.adapterId = id; return tab }))
    const first = adapters.keys().next().value; if (first) showAdoption(first)
    get<HTMLDialogElement>('[data-add-panel]').showModal()
  }, { signal: abort.signal })
  get('[data-setup-adopt]').addEventListener('click', () => get<HTMLButtonElement>('[data-add]').click(), { signal: abort.signal })
  get('[data-install]').addEventListener('click', () => {
    const id = selected && instances.get(selected)?.adapterId
    if (!id || !current()?.installLabel) return
    get('[data-add-panel] h2').textContent = current()!.installLabel!
    get('[data-adapter-picker]').replaceChildren()
    showAdoption(id, true)
    get<HTMLDialogElement>('[data-add-panel]').showModal()
  }, { signal: abort.signal })
  get('[data-attach]').addEventListener('click', () => {
    const instance = current()
    if (instance?.attach) {
      void run(async () => { await instance.attach!() })
      return
    }
    const id = selected && instances.get(selected)?.adapterId
    if (!id || !instance?.attachLabel) return
    get('[data-add-panel] h2').textContent = '添加 Agent'
    const picker = get('[data-adapter-picker]')
    picker.replaceChildren(...[...adapters].map(([adapterId, item]) => { const tab = button(item.registration.name, () => showAdoption(adapterId)); tab.dataset.adapterId = adapterId; return tab }))
    showAdoption(id, false)
    get<HTMLDialogElement>('[data-add-panel]').showModal()
  }, { signal: abort.signal })
  get('[data-quick-action]').addEventListener('click', () => void run(async () => {
    const message = await current()?.quickAction?.()
    if (message && !abort.signal.aborted) {
      await refresh(true)
      if (!abort.signal.aborted && !status.textContent) showStatus(message)
    }
  }), { signal: abort.signal })
  get('[data-add-close]').addEventListener('click', () => get<HTMLDialogElement>('[data-add-panel]').close(), { signal: abort.signal })
  get('[data-workflow-close]').addEventListener('click', closeWorkflowEntry, { signal: abort.signal })
  get<HTMLDialogElement>('[data-workflow-dialog]').addEventListener('cancel', event => { event.preventDefault(); closeWorkflowEntry() }, { signal: abort.signal })
  container.addEventListener('keydown', event => { if (event.key === 'Escape' && !get('[data-all-panel]').hidden) { event.preventDefault(); get('[data-all-panel]').hidden = true; get('[data-all]').setAttribute('aria-expanded', 'false'); get('[data-all]').focus() } }, { signal: abort.signal })
  const entryPanel = document.createElement('div')
  entryPanel.dataset.configEntryState = ''
  entryPanel.setAttribute('role', 'status')
  const entryPicker = get<HTMLButtonElement>('[data-config-tool]')
  const clearConfigurationEntry = () => {
    entryPanel.remove()
    entryPicker.disabled = false
    get('[data-config-tool-arrow]').hidden = false
  }
  const loadConfigurationEntry = async (category: AgentCategory, selection?: { target: string; nativeId: string }, retry = false) => {
    entryPanel.textContent = '正在查找可用的 Agent…'
    entryPanel.setAttribute('aria-busy', 'true')
    try {
      const error = await refresh(retry)
      if (abort.signal.aborted || !entryPanel.isConnected) return
      const available = [...instances].filter(([, { instance }]) => !instance.installLabel && !instance.attachLabel && instance.categories.some(summary => !summary.unavailableReason))
      if (!available.length) {
        if (error) throw new Error(error)
        entryPanel.textContent = '暂无可读取配置的 Agent，请先接入或安装工具'
        get('[data-setup-hint]').hidden = false
        if (adapters.size) entryPanel.append(button('接入已有工具', () => {
          void closeConfiguration().then(() => { if (!abort.signal.aborted && !configDialog.open) get('[data-setup-adopt]').click() })
        }))
        return
      }
      const supporting = available.filter(([, {instance}]) => instance.categories.some(summary => summary.category === category && !summary.unavailableReason))
      const candidates = supporting.length ? supporting : available
      if (selection) {
        if (!supporting.some(([key]) => key === selection.target)) throw new Error('目标 Agent 不可用，无法打开这条 MCP 连接。')
        selected = selection.target
      } else if (!candidates.some(([key]) => key === selected)) selected = candidates[0]![0]
      selectionExplicit = true
      draw()
      entryPanel.textContent = '正在读取配置…'
      await openConfiguration(category, get('[data-all]'), false, selection?.nativeId)
      if (abort.signal.aborted || !configDialog.open) return
      if (!selection && available.length > 1) {
        get('[data-config-tool-list]').hidden = false
        entryPicker.setAttribute('aria-expanded', 'true')
        get('[data-config-tool-list]').querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
      }
    } catch (error) {
      if (abort.signal.aborted || !entryPanel.isConnected) return
      entryPanel.textContent = failureMessage(error)
      entryPanel.append(button('重试', () => void loadConfigurationEntry(category, selection, true)))
    } finally {
      entryPanel.removeAttribute('aria-busy')
    }
  }
  const startPage = async () => {
    const query = new URLSearchParams(location.hash.split('?')[1])
    if (query.get('configuration') !== 'open') return refresh()
    const hash = location.hash
    const target = query.get('target'), nativeId = query.get('nativeId')
    query.delete('configuration'); query.delete('category'); query.delete('target'); query.delete('nativeId')
    history.replaceState(history.state, '', `#agent${query.size ? `?${query}` : ''}`)
    try {
      const category = requestedAgentConfiguration(hash)!
      configurationEntryCategory = category
      configurationOpener = get('[data-all]')
      entryPicker.disabled = true
      get('[data-config-tool-title]').textContent = 'Agent 配置'
      get('[data-config-tool-arrow]').hidden = true
      get('[data-config-body]').append(entryPanel)
      configDialog.showModal()
      if (target !== null || nativeId !== null) {
        if (!target || !nativeId || category !== 'mcp') { entryPanel.textContent = 'MCP 配置链接不完整。'; return }
        await loadConfigurationEntry(category, { target, nativeId })
      } else await loadConfigurationEntry(category)
    } catch (error) {
      await refresh()
      if (!abort.signal.aborted) showStatus('配置入口未打开：' + failureMessage(error))
    }
  }
  void startPage()
  const workflowOpen = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('workflow')
  if (workflowOpen === 'open') {
    try { openWorkflowEntry() } catch (error) { context.reportError(error) }
    const rest = new URLSearchParams(location.hash.split('?')[1] ?? '')
    rest.delete('workflow')
    history.replaceState(history.state, '', `#agent${rest.size ? `?${rest}` : ''}`)
  }
  return () => { abort.abort(); workflowRegion?.(); for (const dispose of maintenanceSubscriptions.values()) dispose(); for (const item of maintenance.values()) item.dispose(); for (const item of adoption.values()) item.dispose(); for (const item of configurations.values()) item.controller.dispose(); for (const item of adapters.values()) item.adapter.dispose(); context.setDirty(false); container.replaceChildren() }
}
export default function agentManagementUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) { return contributions.map(config.register) }
