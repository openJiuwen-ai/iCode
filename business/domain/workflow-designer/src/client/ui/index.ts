// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { createVisibilityAwarePoller, ui, UI_STRUCTURE_API_VERSION, type ObservedUiMountContext, type VisibilityAwarePoller } from '@icode-teams/plugin-sdk/ui'
import { createLatestGuard } from '@icode-teams/plugin-sdk/host/async-control'
import {
  MAX_TITLE_CHARS, SCRIPT_ID_PATTERN, SCRIPT_KEY_PATTERN, WORKFLOW_DESIGNER_COMPONENT, isAbsolutePath,
  type ChatAnswer, type ChatEvent, type ChatInputRequest, type ChatModes, type ChatPermission, type ChatPreparation, type ChatQuestion, type ChatRead,
  type EngineManifest, type EngineManifestNode, type ExpressiblePredicateForm,
  type PreviewOrigin, type ScriptCreateResult, type ScriptEdit, type ScriptEntry, type ScriptPreview, type ScriptSaveResult,
  type ScriptView, type ScriptsOverview, type DirectoryListing,
} from '../../contract.js'
import { KIND_LABEL, NODE_WIDTH, emptyManualLayout, renderGraph, type GraphView, type ManualLayout } from './ui-graph.js'
import { renderMarkdown } from './ui-markdown.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_STRUCTURE_API_VERSION

export const contributions: SlotContribution[] = [
  { id: 'workflow-entry', slot: 'region', target: 'agent.workflow', title: '工作流' },
  { id: 'workflow-designer-page', slot: 'page', title: '工作流编排', navigation: 'hidden' },
]

export default function workflowDesignerUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}

const ROUTE = `extension/${WORKFLOW_DESIGNER_COMPONENT}/workflow-designer-page`

const AGENT_WORKFLOW_HASH = '#agent?workflow=open'


const RETRY_SCOPE_LABEL: Record<string, string> = {
  wire: '模型请求线路',
  turn: '模型请求线路',
  run: '整轮模型运行',
  compaction: '上下文压缩',
  connection: '连接',
}

const MIN_VIEW_HEIGHT = 240

const ENTRY_GROUPS: Array<{ id: ScriptEntry['source']; label: string }> = [
  { id: 'global', label: '全局' },
  { id: 'project', label: '项目' },
  { id: 'builtin', label: '内置示例' },
]

function composeProjectDirectory(raw: string): string {
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  return /(?:^|[\\/])\.chrys[\\/]workflows(?:[\\/]|$)/.test(trimmed) ? trimmed : `${trimmed}/.chrys/workflows`
}
function middleEllipsis(text: string, budget: number): string {
  if (text.length <= budget) return text
  const head = Math.ceil((budget - 1) * 0.6)
  const tail = budget - 1 - head
  return `${text.slice(0, head)}…${text.slice(-tail)}`
}

type OrchChatState = 'preparing' | 'idle' | 'editing' | 'error'

const ORCH_STATE_LABEL: Record<OrchChatState, string> = {
  preparing: '正在准备', idle: '空闲', editing: '正在修改', error: '出错',
}

type OrchMessage =
  | { kind: 'text'; role: 'user' | 'agent'; text: string; messageIds: string[] }
  | {
      kind: 'thought'
      text: string
      key: string
      messageId?: string
      channel?: 'reasoning' | 'reasoning_summary'
    }
  | { kind: 'tool'; toolCallId: string; title: string; status: string; toolKind?: string }
  | { kind: 'info'; text: string }
  | { kind: 'notice'; level: 'warning' | 'error'; text: string }
  | { kind: 'divider' }

type InputDraft = { picks: string[][]; free: string[]; notes: string[] }


const style = `[data-workflow-designer]{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--ui-space-3);align-content:start;width:100%;min-width:0}
[data-workflow-designer] [data-view][hidden],[data-workflow-designer] [data-dialog][hidden]{display:none}
[data-workflow-designer] [hidden],[data-workflow-designer] [hidden][class]{display:none}
[data-workflow-designer='entry']{align-content:stretch;grid-template-rows:minmax(0,1fr);height:100%}
[data-workflow-designer] [data-view='entry'],[data-workflow-designer] [data-view='orchestrator']{display:flex;flex-direction:column;gap:var(--ui-space-2);min-width:0}
[data-workflow-designer] [data-view='orchestrator']{height:var(--wd-fill,auto);min-height:0}
[data-workflow-designer] header{margin-bottom:0}
[data-workflow-designer] .wd-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0;padding:10px 14px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
[data-workflow-designer] .wd-toolbar>button{flex:none;white-space:nowrap}
[data-workflow-designer] .wd-toolbar [data-action='entry-new']{font-weight:600}
[data-workflow-designer] .wd-spacer{flex:1 1 auto}
[data-workflow-designer] .wd-error{margin:0;padding:10px 14px;border-radius:var(--ui-radius);background:var(--ui-color-danger-soft);border:1px solid color-mix(in srgb,var(--ui-color-danger) 24%,transparent);font-size:var(--ui-font-size-note);color:var(--ui-color-danger);overflow-wrap:anywhere}
[data-workflow-designer] .wd-error[hidden]{display:none}
[data-workflow-designer] .wd-entry-list{display:grid;gap:16px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);padding:18px;flex:1;min-height:0}
[data-workflow-designer] .wd-entry-list>.wd-empty{grid-column:1 / -1}
[data-workflow-designer] .wd-entry-group{display:grid;gap:10px;align-content:start;align-self:stretch;overflow-y:auto;min-height:0}
[data-workflow-designer] .wd-entry-list>.wd-entry-group+.wd-entry-group{border-left:1px solid var(--ui-color-divider);padding-left:16px}
[data-workflow-designer] .wd-entry-group>header{display:flex;align-items:center;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--ui-color-divider);font-size:14px;font-weight:650;color:var(--ui-color-text)}
[data-workflow-designer] .wd-entry-group>header h3{margin:0;font-size:14px;font-weight:650;color:var(--ui-color-text)}
[data-workflow-designer] .wd-entry-note{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);font-weight:400}
[data-workflow-designer] .wd-tag[data-entry-directory]{max-width:min(40vw,440px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-workflow-designer] .wd-entry-count{margin-left:auto;color:var(--ui-color-muted);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;padding:1px 8px;border-radius:999px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider)}
[data-workflow-designer] .wd-entry-item{display:flex;align-items:stretch;gap:6px;border:var(--ui-border-block);border-radius:12px;background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);color:var(--ui-color-text);overflow:hidden;transition:border-color .15s ease,box-shadow .15s ease}
[data-workflow-designer] .wd-entry-item:hover{border-color:var(--ui-color-ring);box-shadow:var(--ui-shadow-card)}
[data-workflow-designer] .wd-entry-main{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,.6fr);gap:6px 10px;padding:13px 15px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left;transition:background-color .14s ease}
[data-workflow-designer] .wd-entry-main:hover{background:var(--ui-color-primary-faint)}
[data-workflow-designer] .wd-entry-main:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:-2px;border-radius:var(--ui-radius)}
[data-workflow-designer] .wd-entry-delete{flex:none;align-self:center;margin-right:10px;padding:3px 10px;font-size:12px;font-weight:500;border:1px solid var(--ui-color-border);border-radius:999px;background:transparent;color:var(--ui-color-text-secondary);cursor:pointer;transition:border-color .14s ease,color .14s ease,background-color .14s ease}
[data-workflow-designer] .wd-entry-delete:hover{border-color:var(--ui-color-danger);color:var(--ui-color-danger);background:var(--ui-color-danger-soft)}
[data-workflow-designer] .wd-entry-meta{grid-column:1 / -1;display:flex;align-items:center;gap:var(--ui-space-1);min-width:0}
[data-workflow-designer] .wd-entry-meta small{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ui-font-family-mono);font-size:11.5px;color:var(--ui-color-muted)}
[data-workflow-designer] .wd-entry-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;overflow:hidden;overflow-wrap:anywhere;min-width:0;line-height:1.45;font-size:14px;font-weight:650;color:var(--ui-color-text)}
[data-workflow-designer] .wd-entry-badges{display:flex;align-items:center;gap:4px;min-width:0;justify-content:flex-end}
[data-workflow-designer] .wd-entry-badges .wd-tag{display:block;max-width:100%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--ui-font-family-mono);font-size:11.5px}
[data-workflow-designer] .wd-tag{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border:1px solid var(--ui-color-divider);border-radius:999px;font-size:var(--ui-font-size-caption);font-weight:550;color:var(--ui-color-text-secondary);background:var(--ui-color-surface-sunken)}
[data-workflow-designer] .wd-tag[data-tone='warn']::before,[data-workflow-designer] .wd-tag[data-tone='ok']::before,[data-workflow-designer] .wd-tag[data-tone='danger']::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
[data-workflow-designer] .wd-tag[data-tone='warn']{border-color:transparent;color:var(--ui-color-warning);background:var(--ui-color-warning-soft)}
[data-workflow-designer] .wd-tag[data-tone='ok']{border-color:transparent;color:var(--ui-color-success);background:var(--ui-color-success-soft)}
[data-workflow-designer] .wd-tag[data-tone='danger']{border-color:transparent;color:var(--ui-color-danger);background:var(--ui-color-danger-soft)}
[data-workflow-designer] .wd-empty{margin:0;padding:36px 0;text-align:center;font-size:var(--ui-font-size-note);color:var(--ui-color-muted);overflow-wrap:anywhere}
[data-workflow-designer] .wd-detail-bar{display:flex;flex-wrap:wrap;gap:var(--ui-space-1);align-items:center}
[data-workflow-designer] .wd-title{font-size:16px;font-weight:680;letter-spacing:-.01em;color:var(--ui-color-text);min-width:0;overflow-wrap:anywhere}
[data-workflow-designer] .wd-detail-bar .wd-tag{max-width:100%;min-width:0;overflow-wrap:anywhere}
[data-workflow-designer] .wd-orch-bar{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);gap:var(--ui-space-1);padding:10px 14px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
[data-workflow-designer] .wd-orch-identity,[data-workflow-designer] .wd-orch-tools{display:flex;align-items:center;gap:8px;min-width:0}
[data-workflow-designer] .wd-orch-identity>button{flex:none}
[data-workflow-designer] .wd-orch-identity .wd-title{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-workflow-designer] .wd-orch-identity [data-orch-workflow-id]{flex:0 1 auto;max-width:40%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--ui-font-family-mono)}
[data-workflow-designer] .wd-orch-tools [data-orch-path]{display:block;flex:0 1 auto;max-width:min(44vw,480px);min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--ui-font-family-mono)}
[data-workflow-designer] .wd-orch-tools .wd-zoom,[data-workflow-designer] .wd-orch-tools [data-orch-save],[data-workflow-designer] .wd-orch-tools [data-orch-dirty]{flex:none}
[data-workflow-designer] .wd-info-tip{position:relative;display:inline-flex;align-items:center;justify-content:center;color:var(--ui-color-muted);font-size:var(--ui-font-size-note);line-height:1;cursor:default;padding:2px 4px;border-radius:var(--ui-radius)}
[data-workflow-designer] .wd-info-tip:hover,[data-workflow-designer] .wd-info-tip:focus-visible{color:var(--ui-color-text);outline:none}
[data-workflow-designer] .wd-info-tip:focus-visible{outline:2px solid var(--ui-color-ring)}
[data-workflow-designer] .wd-info-tip::after{content:attr(data-tip);position:absolute;left:0;top:calc(100% + 6px);z-index:20;width:max-content;max-width:300px;padding:6px 10px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-elevated);color:var(--ui-color-text);box-shadow:var(--ui-shadow-card);font-size:var(--ui-font-size-caption);font-weight:400;line-height:1.5;white-space:normal;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .12s ease}
[data-workflow-designer] .wd-info-tip:hover::after,[data-workflow-designer] .wd-info-tip:focus-visible::after{opacity:1;visibility:visible}
[data-workflow-designer] .wd-save-feedback[data-state='saved']{color:var(--ui-color-success)}
@media(max-width:700px){[data-workflow-designer] .wd-orch-tools{flex-wrap:wrap}[data-workflow-designer] .wd-orch-tools [data-orch-path]{max-width:100%;flex-basis:100%}}
[data-workflow-designer] .wd-note{margin:0;font-size:var(--ui-font-size-note);color:var(--ui-color-muted);overflow-wrap:anywhere}
[data-workflow-designer] .wd-canvas{box-sizing:border-box;position:relative;overflow:auto;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background-color:var(--ui-color-surface-sunken);background-image:radial-gradient(circle,var(--ui-color-border-strong) 1px,transparent 1px);background-size:18px 18px;width:100%;height:100%}
[data-workflow-designer] .wd-scale{position:relative;transform-origin:top left}
[data-workflow-designer] .wd-graph{position:absolute}
[data-workflow-designer] .wd-edges{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
[data-workflow-designer] .wd-edge-hit{fill:none;stroke:transparent;stroke-width:12;pointer-events:stroke;cursor:pointer}
[data-workflow-designer] .wd-edges path{fill:none;stroke:var(--ui-color-border-strong);stroke-width:1.5}
[data-workflow-designer] .wd-edges path[data-conditional='true']{stroke-dasharray:5 4;stroke:var(--ui-color-primary)}
[data-workflow-designer] .wd-edges path[data-switch-default='true']{stroke:var(--ui-color-warning)}
[data-workflow-designer] .wd-edges text{font-size:10px;fill:var(--ui-color-muted)}
[data-workflow-designer] .wd-node{position:absolute;display:grid;gap:3px;width:${NODE_WIDTH}px;padding:10px 12px;border:1px solid var(--ui-color-border);border-left:3px solid var(--ui-color-border);border-radius:10px;background:var(--ui-color-surface);box-shadow:var(--ui-shadow-card);color:var(--ui-color-text);text-align:left;cursor:pointer;font:inherit;transition:box-shadow .14s ease,border-color .14s ease}
[data-workflow-designer] .wd-node:hover{border-color:var(--ui-color-ring)}
[data-workflow-designer] .wd-node[data-kind='agent']{border-left-color:var(--ui-color-primary)}
[data-workflow-designer] .wd-node[data-kind='python']{border-left-color:var(--ui-color-nav)}
[data-workflow-designer] .wd-node[data-kind='loop']{border-left-color:var(--ui-color-warning)}
[data-workflow-designer] .wd-node[data-kind='join']{border-left-color:var(--ui-color-success)}
[data-workflow-designer] .wd-node-id{font-weight:700;font-size:var(--ui-font-size-note)}
[data-workflow-designer] .wd-node-kind{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
[data-workflow-designer] .wd-loop-box{position:absolute;border:1px dashed var(--ui-color-warning);border-radius:var(--ui-radius);background:var(--ui-color-surface);font:inherit;text-align:left}
[data-workflow-designer] .wd-loop-box[data-action]{cursor:pointer}
[data-workflow-designer] .wd-canvas[data-draggable='true'] .wd-node{cursor:grab;touch-action:none}
[data-workflow-designer] .wd-canvas[data-draggable='true'] .wd-loop-box[data-action]{cursor:grab;touch-action:none}
[data-workflow-designer] .wd-canvas[data-draggable='true'] .wd-node:active,[data-workflow-designer] .wd-canvas[data-draggable='true'] .wd-loop-box:active{cursor:grabbing}
[data-workflow-designer] .wd-loop-head{position:absolute;left:0;right:0;top:0;height:26px;display:flex;align-items:center;padding:0 10px;border-bottom:1px dashed var(--ui-color-warning);border-radius:var(--ui-radius) var(--ui-radius) 0 0;background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:var(--ui-font-size-caption);font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-workflow-designer] .wd-dialog-card{width:min(560px,calc(100% - 2 * var(--ui-block-padding-x)));max-height:min(86vh,720px);overflow:auto;padding-top:0;box-shadow:var(--ui-shadow-elevated);border-radius:var(--ui-radius-block)}
[data-workflow-designer] .wd-dialog-card>*{min-width:0}
[data-workflow-designer] .wd-dialog-card>header{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:var(--ui-space-2);background:var(--ui-color-surface);padding-top:var(--ui-block-padding-y)}
[data-workflow-designer] .wd-dialog-card>header h3{margin:0;flex:1 1 auto;min-width:0}
[data-workflow-designer] .wd-breadcrumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:var(--ui-font-size-caption)}
[data-workflow-designer] .wd-breadcrumb button{font:inherit;font-size:var(--ui-font-size-caption);padding:3px 8px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-primary-faint);color:var(--ui-color-primary-deep);cursor:pointer;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-workflow-designer] .wd-breadcrumb button:hover{border-color:var(--ui-color-ring)}
[data-workflow-designer] .wd-breadcrumb button[aria-current='true']{background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] .wd-breadcrumb button.wd-crumb-up{margin-right:var(--ui-space-1);background:var(--ui-color-surface);font-weight:700}
[data-workflow-designer] .wd-crumb-sep{color:var(--ui-color-disabled)}
[data-workflow-designer] .wd-directory-box{display:grid;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);overflow:hidden}
[data-workflow-designer] .wd-directory-list{display:grid;gap:0;max-height:min(38vh,300px);overflow:auto}
[data-workflow-designer] .wd-directory-item{display:block;width:100%;text-align:left;font:inherit;padding:7px 10px;border:0;border-bottom:1px solid var(--ui-color-divider);background:transparent;color:var(--ui-color-text);cursor:pointer}
[data-workflow-designer] .wd-directory-item:last-child{border-bottom:0}
[data-workflow-designer] .wd-directory-item:hover{background:var(--ui-color-primary-faint)}
[data-workflow-designer] .wd-directory-list .wd-empty{padding:var(--ui-space-2) var(--ui-space-2)}
[data-workflow-designer] .wd-path-row{display:flex;gap:8px;align-items:stretch}
[data-workflow-designer] .wd-path-row [data-action^='new-scope-'][aria-pressed='true']{border-color:var(--ui-color-primary);color:var(--ui-color-primary);font-weight:700}
[data-workflow-designer] .wd-path-row > input{flex:1 1 auto;min-width:0}
[data-workflow-designer] .wd-path-row .ui-button{flex:0 0 auto}
[data-workflow-designer] .wd-path-input{box-sizing:border-box;min-height:32px;padding:0 10px;font:inherit;font-size:var(--ui-font-size-note);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] .wd-go-row{display:flex;gap:8px;align-items:stretch}
[data-workflow-designer] .wd-go-row > input{flex:1 1 auto;min-width:0}
[data-workflow-designer] .wd-go-row .ui-button{flex:0 0 auto;display:inline-flex;align-items:center;min-height:32px}
[data-workflow-designer] .wd-field-row{display:grid;grid-template-columns:1fr 1fr;gap:var(--ui-space-1)}
[data-workflow-designer] .wd-input{width:100%;box-sizing:border-box;font:inherit;font-size:var(--ui-font-size-note);padding:6px 8px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] textarea.wd-input{resize:vertical;min-height:56px}
[data-workflow-designer] .wd-orchestrator{display:grid;grid-template-columns:minmax(360px,500px) minmax(0,1fr);grid-template-rows:minmax(0,1fr);gap:var(--ui-space-2);align-items:stretch;flex:1;min-height:0}
@media (max-width:900px){[data-workflow-designer] [data-view='orchestrator']{height:auto}[data-workflow-designer] .wd-orchestrator{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto;flex:none}}
[data-workflow-designer] .wd-session{box-sizing:border-box;display:grid;grid-template-rows:auto minmax(0,1fr) minmax(0,auto) auto;gap:var(--ui-space-1);padding:var(--ui-space-2);border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);min-width:0;height:100%}
[data-workflow-designer] .wd-session-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid var(--ui-color-divider)}
[data-workflow-designer] .wd-session-head h3{margin:0;font-size:14px;font-weight:650;color:var(--ui-color-text)}
[data-workflow-designer] .wd-messages{display:grid;gap:10px;align-content:start;overflow:auto;min-height:0;padding-right:2px}
[data-workflow-designer] .wd-msg{display:grid;gap:3px;padding:9px 12px;border:1px solid var(--ui-color-border);border-radius:12px;background:var(--ui-color-surface-sunken);color:var(--ui-color-text);font-size:var(--ui-font-size-note);line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-width:88%}
[data-workflow-designer] .wd-msg[data-role='user']{justify-self:end;background:var(--ui-color-primary-soft);border-color:var(--ui-color-ring);color:var(--ui-color-primary-deep)}
[data-workflow-designer] .wd-msg[data-role='agent']{justify-self:start;background:var(--ui-color-surface-sunken);border-color:var(--ui-color-border)}
[data-workflow-designer] .wd-msg-role{font-size:var(--ui-font-size-eyebrow);font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--ui-color-muted)}
[data-workflow-designer] .wd-msg[data-role='user'] .wd-msg-role{text-align:right;color:var(--ui-color-primary-deep)}
[data-workflow-designer] .wd-msg-body{white-space:normal}
[data-workflow-designer] .wd-msg[data-role='tool'],[data-workflow-designer] .wd-msg[data-role='info']{font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary)}
[data-workflow-designer] .wd-msg[data-role='notice']{border-color:var(--ui-color-warning);background:var(--ui-color-warning-soft);color:var(--ui-color-warning)}
[data-workflow-designer] .wd-msg[data-role='notice'][data-level='error']{border-color:var(--ui-color-danger);background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
[data-workflow-designer] .wd-divider{height:1px;background:var(--ui-color-border)}
[data-workflow-designer] .wd-msg[data-role='thought']{font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary)}
[data-workflow-designer] .wd-thought-head{display:flex;align-items:baseline;gap:6px;width:100%;min-width:0;padding:0;border:0;background:transparent;font:inherit;color:inherit;cursor:pointer;text-align:left}
[data-workflow-designer] .wd-thought-head:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:1px;border-radius:var(--ui-radius)}
[data-workflow-designer] .wd-thought-arrow{flex:0 0 auto;color:var(--ui-color-muted)}
[data-workflow-designer] .wd-thought-label{flex:0 0 auto;font-weight:700}
[data-workflow-designer] .wd-thought-tail{flex:1;min-width:0;overflow:hidden;color:var(--ui-color-muted)}
[data-workflow-designer] .wd-msg[data-live='true'] .wd-thought-tail{display:flex;justify-content:flex-end}
[data-workflow-designer] .wd-msg[data-live='true'] .wd-thought-tail>span{white-space:nowrap}
[data-workflow-designer] .wd-msg[data-live='false'] .wd-thought-tail>span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-workflow-designer] .wd-msg-body[data-thought-body]{max-height:min(40vh,320px);overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
[data-workflow-designer] .wd-md{display:grid;gap:4px}
[data-workflow-designer] .wd-md-p{margin:0}
[data-workflow-designer] .wd-md-head{margin:0;font-weight:800}
[data-workflow-designer] .wd-md-h1{font-size:var(--ui-font-size-h3)}
[data-workflow-designer] .wd-md-h2{font-size:var(--ui-font-size-note)}
[data-workflow-designer] .wd-md-h3,[data-workflow-designer] .wd-md-h4,[data-workflow-designer] .wd-md-h5,[data-workflow-designer] .wd-md-h6{font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary)}
[data-workflow-designer] .wd-md-list{margin:0;padding-left:18px;display:grid;gap:2px}
[data-workflow-designer] .wd-md-list .wd-md-list{margin-top:2px}
[data-workflow-designer] .wd-md-li{overflow-wrap:anywhere}
[data-workflow-designer] .wd-md-quote{margin:0;padding-left:8px;border-left:2px solid var(--ui-color-border);color:var(--ui-color-text-secondary)}
[data-workflow-designer] .wd-md-code{padding:0 4px;border-radius:var(--ui-radius);background:var(--ui-color-fill);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:var(--ui-font-size-caption);overflow-wrap:anywhere}
[data-workflow-designer] .wd-md-pre{margin:0;padding:6px 8px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);overflow:auto;white-space:pre;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:var(--ui-font-size-caption)}
[data-workflow-designer] .wd-md-pre code{font:inherit;white-space:pre}
[data-workflow-designer] .wd-md-lang{display:block;color:var(--ui-color-muted);font-size:var(--ui-font-size-eyebrow);text-transform:uppercase;letter-spacing:.06em}
[data-workflow-designer] .wd-md-rule{height:1px;margin:2px 0;border:0;background:var(--ui-color-divider)}
[data-workflow-designer] .wd-md-link{color:var(--ui-color-primary);overflow-wrap:anywhere}
[data-workflow-designer] .wd-cards{display:grid;gap:var(--ui-space-1);box-sizing:border-box;max-height:min(30vh,240px);overflow-y:auto;min-height:0;padding-block:2px;padding-right:2px}
[data-workflow-designer] .wd-cards:empty{padding-block:0}
[data-workflow-designer] .wd-card{display:grid;gap:6px;padding:8px 10px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);font-size:var(--ui-font-size-note)}
[data-workflow-designer] .wd-card[data-kind='approval']{border-color:var(--ui-color-warning);background:var(--ui-color-warning-soft)}
[data-workflow-designer] .wd-card[data-kind='input']{border-color:var(--ui-color-primary)}
[data-workflow-designer] .wd-card code{display:block;box-sizing:border-box;max-height:140px;overflow:auto;overflow-wrap:anywhere;color:var(--ui-color-text-secondary)}
[data-workflow-designer] .wd-card-actions{display:flex;gap:6px;flex-wrap:wrap}
[data-workflow-designer] .wd-card-issue{margin:0;font-size:var(--ui-font-size-caption);color:var(--ui-color-danger);overflow-wrap:anywhere}
[data-workflow-designer] .wd-card-reason{margin:0;font-size:var(--ui-font-size-caption);color:var(--ui-color-warning);overflow-wrap:anywhere}
[data-workflow-designer] .wd-input-question{display:grid;gap:4px}
[data-workflow-designer] .wd-input-header{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);text-transform:uppercase;letter-spacing:.05em}
[data-workflow-designer] .wd-input-text{margin:0;font-size:var(--ui-font-size-note);overflow-wrap:anywhere}
[data-workflow-designer] .wd-input-options{display:grid;gap:2px;box-sizing:border-box;max-height:min(16vh,132px);overflow-y:auto;min-height:0;padding-block:2px}
[data-workflow-designer] .wd-input-option{display:flex;align-items:center;gap:6px}
[data-workflow-designer] .wd-input-free,[data-workflow-designer] .wd-input-note{width:100%;box-sizing:border-box;font:inherit;font-size:var(--ui-font-size-note);padding:4px 8px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] .wd-composer{box-sizing:border-box;display:grid;gap:6px;padding:8px 10px;border:1px solid var(--ui-color-border-strong);border-radius:12px;background:var(--ui-color-surface);transition:border-color .15s ease,box-shadow .15s ease}
[data-workflow-designer] .wd-composer:focus-within{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft)}
[data-workflow-designer] .wd-composer textarea{width:100%;box-sizing:border-box;font:inherit;font-size:var(--ui-font-size-note);padding:2px 2px;border:0;border-radius:0;background:transparent;color:var(--ui-color-text);resize:vertical;min-height:52px;outline:none}
[data-workflow-designer] .wd-composer-tools{display:flex;align-items:center;gap:8px}
[data-workflow-designer] .wd-send{width:34px;height:34px;padding:0;border-radius:999px;font-size:16px;line-height:1}
[data-workflow-designer] .wd-graph-panel{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto;gap:var(--ui-space-1);padding:var(--ui-space-2);border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);min-width:0;height:100%}
[data-workflow-designer] [data-orch-graph]{min-width:0;min-height:0;height:100%}
[data-workflow-designer] .wd-graph-panel .wd-canvas{height:100%}
[data-workflow-designer] .wd-zoom{box-sizing:border-box;display:inline-flex;align-items:center;height:32px;gap:2px;padding:2px;border:1px solid var(--ui-color-divider);border-radius:9px;background:var(--ui-color-surface-sunken);overflow:hidden}
[data-workflow-designer] .wd-zoom button{display:inline-flex;align-items:center;justify-content:center;height:26px;font:inherit;font-size:12.5px;font-weight:500;padding:0 9px;border:0;border-radius:6px;background:transparent;color:var(--ui-color-text-secondary);cursor:pointer;transition:background-color .14s ease,color .14s ease}
[data-workflow-designer] .wd-zoom button:hover{background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] .wd-zoom span{font-family:var(--ui-font-family-mono);font-size:12px;font-weight:550;color:var(--ui-color-muted);min-width:44px;text-align:center}
[data-workflow-designer] .wd-statusbar{display:flex;align-items:center;gap:var(--ui-space-1);flex-wrap:wrap;font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}
[data-workflow-designer] .wd-field-hint{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
[data-workflow-designer] .wd-select{font:inherit;font-size:var(--ui-font-size-note);padding:3px 6px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text)}
[data-workflow-designer] .wd-radio-row{display:flex;gap:var(--ui-space-1);flex-wrap:wrap;align-items:center}`


export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  const isEntry = context.contributionId === 'workflow-entry'
  const styleElement = document.createElement('style')
  styleElement.textContent = style
  const root = document.createElement('section')
  root.dataset.workflowDesigner = isEntry ? 'entry' : 'page'
  container.append(styleElement, root)

  const call = async <T>(body: Record<string, unknown>): Promise<T> => {
    const action = String(body.action)
    return context.observation.observeBrowserOperation('workflow.designer.request', { action }, async operation => {
      const { response, value } = await context.observation.tracedJson<{ result?: T; error?: string }>('workflow.designer.http', `/api/bundles/${WORKFLOW_DESIGNER_COMPONENT}/call`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]),
      })
      operation.event('workflow.designer.response', { action, status: response.status })
      if (!response.ok) throw withDiagnosticId(new Error(value.error ?? `请求失败 (${response.status})`), response)
      if (value.result === undefined) throw new Error('插件没有返回结果')
      return value.result
    })
  }
  const fail = (error: unknown): string => (failureMessage(error))

  const syncRouteKey = (key: string | null): void => {
    const query = new URLSearchParams()
    if (key) query.set('key', key)
    const search = query.size ? `?${query}` : ''
    history.replaceState(null, '', `#${ROUTE}${search}`)
  }


  const state = {
    overview: null as ScriptsOverview | null,
    overviewBusy: false,
    overviewError: '',
    projectDirectory: '',
    scripts: new Map<string, ScriptView>(),
    dirListing: null as DirectoryListing | null,
    dirError: '',
    dirOnPick: null as ((path: string) => void) | null,
    orch: {
      key: null as string | null,
      script: null as ScriptView | null,
      scriptError: '',
      chat: 'idle' as OrchChatState,
      chatError: '',
      cursor: 0,
      messages: [] as OrchMessage[],
      expandedThoughts: new Set<string>(),
      thoughtSeq: 0,
      streaming: false,
      permissions: [] as ChatPermission[],
      answered: new Set<string>(),
      inputs: [] as ChatInputRequest[],
      answeredInputs: new Set<string>(),
      answerDrafts: new Map<string, InputDraft>(),
      modes: null as ChatModes | null,
      mode: null as string | null,
      zoom: 1,
      graph: null as GraphView | null,
      canvasManifest: null as EngineManifest | null,
      manual: emptyManualLayout() as ManualLayout,
      preview: null as ScriptPreview | null,
      previewBusy: false,
      error: '',
      notice: '',
      nodeId: null as string | null,
      edge: null as { src: string; dst: string } | null,
      backAfterSave: false,
    },
  }


  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  const tag = (text: string, tone?: 'ok' | 'warn' | 'danger'): HTMLElement => {
    const node = element('span', 'wd-tag', text)
    if (tone) node.dataset.tone = tone
    return node
  }


  const entryView = element('section')
  entryView.dataset.view = 'entry'
  const entryToolbar = element('div', 'wd-toolbar')
  const entryRefresh = element('button', ui.button, '刷新')
  entryRefresh.type = 'button'
  entryRefresh.dataset.action = 'entry-refresh'
  const entryEngine = tag('')
  entryEngine.dataset.entryEngine = ''
  const entryBusy = tag('正在刷新…')
  entryBusy.dataset.entryBusy = ''
  entryBusy.hidden = true
  const entryDirectory = tag('')
  entryDirectory.dataset.entryDirectory = ''
  entryDirectory.hidden = true
  const entryPickDirectory = element('button', ui.buttonSecondary, '选择项目目录…')
  entryPickDirectory.type = 'button'
  entryPickDirectory.dataset.action = 'entry-pick-directory'
  const entryNew = element('button', ui.buttonPrimary, '＋ 新建工作流')
  entryNew.type = 'button'
  entryNew.dataset.action = 'entry-new'
  entryToolbar.append(entryRefresh, entryEngine, entryBusy, entryDirectory, element('span', 'wd-spacer'), entryPickDirectory, entryNew)
  const entryError = element('p', 'wd-error')
  entryError.dataset.entryError = ''
  entryError.hidden = true
  const entryHost = element('div', 'wd-entry-list')
  entryHost.dataset.entryList = ''
  entryHost.setAttribute('role', 'list')
  entryHost.setAttribute('aria-label', '可编排的工作流')
  entryView.append(entryToolbar, entryError, entryHost)

  let overviewSeq = 0

  async function loadOverview(force = false) {
    if (state.overview && !force) return
    const seq = ++overviewSeq
    state.overviewBusy = true
    state.overviewError = ''
    renderEntry()
    try {
      const overview = await call<ScriptsOverview>({
        action: 'scripts.overview',
        ...(state.projectDirectory ? { directory: state.projectDirectory } : {}),
      })
      if (context.signal.aborted || seq !== overviewSeq) return
      state.overview = overview
      if (newOverwrite !== null && newOverwrite.target !== newTargetFingerprint(newTargetDirectory())) newDialog.resetConfirmation()
      newDialog.renderScope()
    } catch (error) {
      if (context.signal.aborted || seq !== overviewSeq) return
      state.overviewError = fail(error)
      context.reportError(error)
    } finally {
      if (seq === overviewSeq) {
        state.overviewBusy = false
        if (isEntry) renderEntry()
      }
    }
  }

  function renderEntry() {
    entryError.hidden = state.overviewError === ''
    entryError.textContent = state.overviewError
    const overview = state.overview
    entryEngine.textContent = overview ? (overview.engine.available ? '引擎可用' : '引擎不可用') : ''
    entryEngine.dataset.tone = overview?.engine.available ? 'ok' : 'warn'
    entryEngine.title = overview?.engine.available ? '' : overview?.engine.reason ?? ''
    entryEngine.hidden = !overview
    entryBusy.hidden = !(state.overviewBusy && overview !== null)
    entryDirectory.hidden = state.projectDirectory === ''
    if (state.projectDirectory) {
      entryDirectory.textContent = `当前项目目录：${middleEllipsis(state.projectDirectory, 48)}`
      entryDirectory.title = state.projectDirectory
    }
    entryHost.replaceChildren()
    if (!overview) {
      if (state.overviewError === '') entryHost.append(element('p', 'wd-empty', '正在读取工作流…'))
      return
    }
    const entries = overview.entries
    if (!entries.length) {
      entryHost.append(element('p', 'wd-empty', '还没有可编排的工作流：新建一个，或选择项目目录列出项目脚本。'))
      return
    }
    const sections: HTMLElement[] = []
    for (const group of ENTRY_GROUPS) {
      const items = entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.source === group.id)
      if (!items.length) continue
      const section = element('section', 'wd-entry-group')
      section.dataset.entryGroup = group.id
      const header = element('header')
      const heading = element('h3', undefined, group.label)
      if (group.id === 'builtin') {
        heading.append(element('small', 'wd-entry-note', ' · 以它为起点新建后可编辑'))
      }
      header.append(heading)
      header.append(element('span', 'wd-entry-count', String(items.length)))
      section.append(header)
      for (const { entry, index } of items) section.append(buildEntryRow(entry, index))
      sections.push(section)
    }
    entryHost.style.gridTemplateColumns = `repeat(${Math.max(sections.length, 1)}, minmax(0, 1fr))`
    entryHost.append(...sections)
  }

  function buildEntryRow(entry: ScriptEntry, index: number): HTMLElement {
    const row = element('div', 'wd-entry-item')
    row.dataset.entryKey = entry.key
    row.setAttribute('role', 'listitem')
    const main = element('button', 'wd-entry-main')
    main.type = 'button'
    main.dataset.action = 'entry-open'
    main.dataset.entryIndex = String(index)
    const title = element('span', 'wd-entry-title', entry.title)
    title.title = entry.title
    const badges = element('span', 'wd-entry-badges')
    const identity = tag(entry.workflowId)
    identity.title = entry.workflowId
    badges.append(identity)
    const meta = element('span', 'wd-entry-meta')
    if (entry.path) meta.append(element('small', undefined, entry.path))
    if (entry.unsavedChanges) meta.append(tag('未保存', 'warn'))
    if (entry.targetMissing) meta.append(tag('目标脚本不存在', 'danger'))
    if (entry.copyProblem) {
      const badge = tag('副本异常', 'danger')
      badge.title = entry.copyProblem
      meta.append(badge)
    }
    main.append(title, badges, meta)
    row.append(main)
    if (entry.source !== 'builtin') {
      const del = element('button', 'wd-entry-delete')
      del.type = 'button'
      del.textContent = '删除'
      del.title = `彻底删除「${entry.title}」`
      del.dataset.action = 'entry-delete'
      del.dataset.entryKey = entry.key
      row.append(del)
    }
    return row
  }

  function openDeleteDialog(entry: ScriptEntry): void {
    pendingDelete = entry
    deleteDialog.message.textContent = `彻底删除「${entry.title}」（${entry.path ?? '无保存路径'}）及其工作副本与插件对编排会话的引用，不可恢复（引擎侧的会话记录不归本插件管理）。`
    deleteDialog.unsaved.hidden = !entry.unsavedChanges
    deleteDialog.error.hidden = true
    showDialog(deleteDialog.overlay)
  }

  async function confirmDelete(): Promise<void> {
    const entry = pendingDelete
    if (!entry) return
    hideDialog(deleteDialog.overlay)
    try {
      await call({
        action: 'script.delete', key: entry.key,
        ...(entry.entered === false && entry.path !== undefined ? { discovered: { scriptPath: entry.path, source: entry.source } } : {}),
      })
      pendingDelete = null
      await loadOverview(true)
    } catch (error) {
      if (context.signal.aborted) return
      showDialog(deleteDialog.overlay)
      deleteDialog.error.hidden = false
      deleteDialog.error.textContent = fail(error)
      context.reportError(error)
    }
  }

  async function entryOpen(entry: ScriptEntry): Promise<void> {
    if (entry.source === 'builtin') {
      openNewDialog({ seedPath: entry.path!, seedTitle: entry.title, seedId: entry.workflowId })
      return
    }
    try {
      const entered = await call<ScriptEntry>({ action: 'scripts.enter', scriptPath: entry.path, workflowId: entry.workflowId, title: entry.title, source: entry.source })
      if (context.signal.aborted) return
      enterOrchestratorRoute(entered.key)
    } catch (error) {
      if (context.signal.aborted) return
      state.overviewError = fail(error)
      renderEntry()
      context.reportError(error)
    }
  }


  function dialogCard(name: string, title: string): { overlay: HTMLElement; card: HTMLElement } {
    const overlay = element('div', ui.dialog)
    overlay.dataset.dialog = name
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.setAttribute('aria-label', title)
    overlay.hidden = true
    const card = element('div', `${ui.dialogCard} wd-dialog-card`)
    card.tabIndex = -1
    const header = element('header')
    header.append(element('h3', undefined, title))
    card.append(header)
    overlay.append(card)
    return { overlay, card }
  }

  function dialogActions(card: HTMLElement, buttons: HTMLElement[]): void {
    const actions = element('div', ui.actions)
    actions.append(...buttons)
    card.append(actions)
  }

  function resetDialogScroll(overlay: HTMLElement): void {
    const card = overlay.querySelector<HTMLElement>('.wd-dialog-card')
    if (card) card.scrollTop = 0
  }

  const dialogOpeners = new Map<HTMLElement, HTMLElement | null>()
  const dialogInertBefore = new Map<HTMLElement, boolean>()

  function restoreDialogIsolation(): void {
    for (const [element, inert] of dialogInertBefore) element.inert = inert
    dialogInertBefore.clear()
  }

  function syncDialogIsolation(): void {
    restoreDialogIsolation()
    const top = topDialog()
    if (!top) return
    for (const child of root.children) {
      if (!(child instanceof HTMLElement) || child === top) continue
      dialogInertBefore.set(child, child.inert)
      child.inert = true
    }
  }

  function canReceiveFocus(element: HTMLElement | null): element is HTMLElement {
    return Boolean(element?.isConnected && (element.tabIndex >= 0 || element.hasAttribute('tabindex'))
      && !element.matches(':disabled') && !element.closest('[hidden], [inert]') && element.getClientRects().length)
  }

  function dialogFocusables(overlay: HTMLElement): HTMLElement[] {
    return Array.from(overlay.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]'))
      .filter(element => element.tabIndex >= 0 && canReceiveFocus(element))
  }

  function focusDialog(overlay: HTMLElement, preferred: HTMLElement | null = null): void {
    const target = preferred && overlay.contains(preferred) && canReceiveFocus(preferred)
      ? preferred : dialogFocusables(overlay)[0] ?? overlay.querySelector<HTMLElement>('.wd-dialog-card')
    target?.focus({ preventScroll: true })
  }

  function focusVisibleView(): void {
    const view = [entryView, orchestratorView].find(view => !view.hidden)
    if (!view) return
    const target = dialogFocusables(view)[0] ?? view
    if (target === view) view.tabIndex = -1
    target.focus({ preventScroll: true })
  }

  function showDialog(overlay: HTMLElement): void {
    if (overlay.hidden) {
      const focused = document.activeElement
      dialogOpeners.set(overlay, focused instanceof HTMLElement ? focused : null)
    }
    root.append(overlay)
    overlay.hidden = false
    syncDialogIsolation()
    resetDialogScroll(overlay)
    focusDialog(overlay)
  }

  function hideDialog(overlay: HTMLElement): void {
    if (overlay.hidden) return
    const wasTop = topDialog() === overlay
    const opener = dialogOpeners.get(overlay) ?? null
    for (const [dialog, target] of dialogOpeners) {
      if (dialog !== overlay && target && overlay.contains(target)) dialogOpeners.set(dialog, opener)
    }
    dialogOpeners.delete(overlay)
    overlay.hidden = true
    syncDialogIsolation()
    if (!wasTop || context.signal.aborted) return
    const top = topDialog()
    if (top) focusDialog(top, opener)
    else if (canReceiveFocus(opener)) opener.focus({ preventScroll: true })
    else focusVisibleView()
  }

  function textButton(label: string, action: string, cls: string = ui.button): HTMLButtonElement {
    const button = element('button', cls, label)
    button.type = 'button'
    button.dataset.action = action
    return button
  }

  function field(label: string, control: HTMLElement): HTMLElement {
    const wrapper = element('div', ui.field)
    wrapper.append(element('span', undefined, label), control)
    return wrapper
  }


  let newSeed: { path: string; title: string } | null = null
  let newOverwrite: { message: string; target: string } | null = null
  let newLocalValidation = false
  let newScope: 'global' | 'project' = 'global'
  let pendingDelete: ScriptEntry | null = null

  const newDialog = (() => {
    const { overlay, card } = dialogCard('new-workflow', '新建工作流')
    const seedNote = element('p', 'wd-note')
    seedNote.dataset.newSeed = ''
    seedNote.hidden = true
    const titleInput = element('input')
    titleInput.autocomplete = 'off'
    titleInput.placeholder = '例如：接口设计评审'
    titleInput.dataset.newTitle = ''
    const idInput = element('input')
    idInput.autocomplete = 'off'
    idInput.placeholder = 'requirement_review'
    idInput.dataset.newId = ''
    const scopeRow = element('div', 'wd-path-row')
    scopeRow.dataset.newScopeRow = ''
    const globalScope = textButton('全局', 'new-scope-global')
    const projectScope = textButton('项目级', 'new-scope-project')
    globalScope.type = projectScope.type = 'button'
    scopeRow.append(globalScope, projectScope)
    const globalNote = element('p', 'wd-note')
    globalNote.dataset.newGlobalNote = ''
    const pathInput = element('input', 'wd-path-input')
    pathInput.autocomplete = 'off'
    pathInput.placeholder = '例如：/Users/you/project'
    pathInput.dataset.newPath = ''
    const pick = textButton('选择目录…', 'new-path-pick')
    pick.dataset.newPathPick = ''
    const pathRow = element('div', 'wd-path-row')
    pathRow.append(pathInput, pick)
    const confirmNote = element('p', 'wd-note')
    confirmNote.dataset.newConfirm = ''
    confirmNote.hidden = true
    const error = element('p', 'wd-error')
    error.dataset.newError = ''
    error.hidden = true
    card.append(
      seedNote,
      field('工作流名称（列表与标题里的显示名）', titleInput),
      field('脚本文件名（保存为 <文件名>.py）', idInput),
      field('保存位置（创建后不可改）', scopeRow),
      globalNote,
      field('目标项目路径（文件将保存在该项目的 .chrys/workflows 下）', pathRow),
      confirmNote,
      error,
    )
    const submit = textButton('创建', 'new-submit', ui.buttonPrimary)
    submit.dataset.newSubmit = ''
    dialogActions(card, [textButton('取消', 'dialog-close'), submit])
    const resetConfirmation = () => {
      if (newOverwrite !== null) {
        newOverwrite = null
        confirmNote.hidden = true
        submit.textContent = '创建'
      }
      if (newLocalValidation) {
        const problem = validateNewWorkflow(titleInput.value.trim(), idInput.value.trim(), newTargetDirectory())
        newLocalValidation = problem !== null
        error.hidden = problem === null
        error.textContent = problem ?? ''
      }
    }
    for (const input of [titleInput, idInput, pathInput]) input.addEventListener('input', resetConfirmation)
    const renderScope = () => {
      globalScope.setAttribute('aria-pressed', String(newScope === 'global'))
      projectScope.setAttribute('aria-pressed', String(newScope === 'project'))
      globalNote.hidden = newScope !== 'global'
      pathRow.parentElement!.hidden = newScope !== 'project'
      if (newScope === 'global') {
        const directory = state.overview?.globalWorkflowsDirectory ?? ''
        globalNote.textContent = directory ? `保存到 ${middleEllipsis(directory, 64)}` : ''
        globalNote.title = directory
        globalNote.hidden = !directory
      }
    }
    globalScope.addEventListener('click', () => { if (newScope !== 'global') { newScope = 'global'; resetConfirmation(); renderScope() } })
    projectScope.addEventListener('click', () => { if (newScope !== 'project') { newScope = 'project'; resetConfirmation(); renderScope() } })
    return { overlay, seedNote, titleInput, idInput, pathInput, pathRow, confirmNote, submit, error, resetConfirmation, renderScope }
  })()

  const newTargetDirectory = (): string =>
    newScope === 'global'
      ? state.overview?.globalWorkflowsDirectory ?? ''
      : composeProjectDirectory(newDialog.pathInput.value.trim().replace(/[\\/]+$/, ''))

  const newTargetFingerprint = (directory: string): string =>
    `${newScope}|${directory}/${newDialog.idInput.value.trim()}.py|${newDialog.titleInput.value.trim()}`

  const deleteDialog = (() => {
    const { overlay, card } = dialogCard('delete-workflow', '删除工作流')
    const message = element('p', 'wd-note')
    message.dataset.deleteMessage = ''
    const unsaved = element('p', 'wd-error')
    unsaved.dataset.deleteUnsaved = ''
    unsaved.textContent = '该工作流有未保存的编排改动，删除后无法找回。'
    unsaved.hidden = true
    const error = element('p', 'wd-error')
    error.dataset.deleteError = ''
    error.hidden = true
    card.append(message, unsaved, error)
    const confirm = textButton('删除', 'delete-confirm', ui.buttonPrimary)
    confirm.dataset.deleteConfirm = ''
    dialogActions(card, [textButton('取消', 'delete-cancel'), confirm])
    return { overlay, message, unsaved, error }
  })()

  function openNewDialog(seed?: { seedPath: string; seedTitle: string; seedId: string }) {
    newSeed = seed ? { path: seed.seedPath, title: seed.seedTitle } : null
    newOverwrite = null
    newDialog.seedNote.hidden = !seed
    if (seed) newDialog.seedNote.textContent = `以内置示例「${seed.seedTitle}」为起点：选定保存位置后创建你自己的工作流，创建后即可编排。`
    newDialog.titleInput.value = seed?.seedTitle ?? ''
    newDialog.idInput.value = ''
    newDialog.pathInput.value = state.projectDirectory ?? ''
    newScope = state.projectDirectory ? 'project' : 'global'
    newDialog.renderScope()
    newDialog.confirmNote.hidden = true
    newDialog.submit.textContent = '创建'
    newLocalValidation = false
    newDialog.error.hidden = true
    showDialog(newDialog.overlay)
    newDialog.titleInput.focus()
  }

  function validateNewWorkflow(title: string, workflowId: string, directory: string): string | null {
    if (!title) return '工作流名称不能为空。'
    if (title.length > MAX_TITLE_CHARS) return `工作流名称不能超过 ${MAX_TITLE_CHARS} 个字符。`
    if (!workflowId) return '脚本文件名不能为空：保存为 <文件名>.py。'
    if (!SCRIPT_ID_PATTERN.test(workflowId)) return '脚本文件名必须小写字母开头，后接小写字母、数字或下划线，最多 64 字符（例如 requirement_review）。'
    if (!directory) return newScope === 'global'
      ? '全局保存目录还没就绪：正在读取引擎配置，稍候再试。'
      : '目标项目路径不能为空：创建即彻底确定保存路径（D79），创建后不可改。'
    return null
  }

  async function submitNewDialog() {
    const title = newDialog.titleInput.value.trim()
    const workflowId = newDialog.idInput.value.trim()
    const directory = newTargetDirectory()
    const problem = validateNewWorkflow(title, workflowId, directory)
    newLocalValidation = problem !== null
    if (problem) {
      newDialog.error.hidden = false
      newDialog.error.textContent = problem
      return
    }
    newDialog.error.hidden = true
    const target = newTargetFingerprint(directory)
    const overwriteConfirmed = newOverwrite !== null && newOverwrite.target === target
    try {
      const result = await call<ScriptCreateResult>({
        action: 'script.create', title, workflowId,
        scriptPath: `${directory}/${workflowId}.py`,
        ...(newSeed ? { sourcePath: newSeed.path } : {}),
        ...(overwriteConfirmed ? { confirmOverwrite: true } : {}),
      })
      if (context.signal.aborted) return
      if (!result.created) {
        if (target !== newTargetFingerprint(newTargetDirectory())) return
        newOverwrite = { message: result.needsConfirmation.message, target }
        newDialog.confirmNote.hidden = false
        newDialog.confirmNote.textContent = `${newOverwrite.message} 确认请再点一次「覆盖创建」。`
        newDialog.submit.textContent = '覆盖创建'
        return
      }
      hideDialog(newDialog.overlay)
      enterOrchestratorRoute(result.entry.key)
    } catch (error) {
      if (context.signal.aborted) return
      newDialog.error.hidden = false
      newDialog.error.textContent = fail(error)
      context.reportError(error)
    }
  }


  const directoryDialog = (() => {
    const { overlay, card } = dialogCard('directory', '选择目录')
    const breadcrumb = element('div', 'wd-breadcrumb')
    breadcrumb.dataset.directoryBreadcrumb = ''
    const up = textButton('↑ 上一级', 'directory-up', `${ui.button} wd-crumb-up`)
    up.dataset.directoryUp = ''
    breadcrumb.append(up)
    const manual = element('input', 'wd-path-input')
    manual.autocomplete = 'off'
    manual.placeholder = '输入绝对路径后前往'
    manual.dataset.directoryInput = ''
    const goRow = element('div', 'wd-go-row')
    goRow.append(manual, textButton('前往', 'directory-go'))
    const truncated = element('p', 'wd-note')
    truncated.dataset.directoryTruncated = ''
    truncated.hidden = true
    const box = element('div', 'wd-directory-box')
    box.dataset.directoryBox = ''
    const list = element('div', 'wd-directory-list')
    list.dataset.directoryList = ''
    box.append(list)
    const error = element('p', 'wd-error')
    error.dataset.directoryError = ''
    error.hidden = true
    card.append(breadcrumb, goRow, truncated, box, error)
    const confirm = textButton('选择此目录', 'directory-confirm', ui.buttonPrimary)
    confirm.dataset.directoryConfirm = ''
    dialogActions(card, [textButton('取消', 'directory-cancel'), confirm])
    return { overlay, breadcrumb, up, manual, truncated, list, error, confirm }
  })()

  function openDirectoryPicker(initialPath: string, onPick: (path: string) => void) {
    if (context.pathPicker) {
      void context.pathPicker.pick({
        mode: 'directory',
        title: '选择项目目录',
        initialPath: initialPath || undefined,
      }).then(result => {
        if (!context.signal.aborted && !result.cancelled && result.path) onPick(result.path)
      }, error => {
        if (!context.signal.aborted) context.reportError(error)
      })
      return
    }
    state.dirOnPick = onPick
    state.dirListing = null
    state.dirError = ''
    directoryDialog.manual.value = initialPath
    renderDirectoryDialog()
    root.append(directoryDialog.overlay)
    showDialog(directoryDialog.overlay)
    void loadDirectory(initialPath && isAbsolutePath(initialPath) ? initialPath : undefined)
  }

  async function loadDirectory(path?: string) {
    state.dirError = ''
    try {
      state.dirListing = await call<DirectoryListing>(path ? { action: 'directory.list', path } : { action: 'directory.list' })
      directoryDialog.manual.value = state.dirListing.path
    } catch (error) {
      if (context.signal.aborted) return
      state.dirListing = null
      state.dirError = fail(error)
      context.reportError(error)
    }
    renderDirectoryDialog()
  }

  function breadcrumbSegments(path: string): Array<{ label: string; path: string }> {
    const separator = path.includes('\\') ? '\\' : '/'
    const absolute = path.startsWith('/')
    const parts = path.split(separator).filter(part => part !== '')
    const segments: Array<{ label: string; path: string }> = []
    let accumulated = ''
    if (absolute) {
      accumulated = '/'
      segments.push({ label: '/', path: '/' })
    }
    parts.forEach((part, index) => {
      if (absolute) accumulated = accumulated === '/' ? `/${part}` : `${accumulated}/${part}`
      else accumulated = index === 0 ? part : `${accumulated}${separator}${part}`
      segments.push({ label: part, path: accumulated })
    })
    return segments
  }

  function renderDirectoryDialog() {
    const listing = state.dirListing
    directoryDialog.error.hidden = state.dirError === ''
    directoryDialog.error.textContent = state.dirError
    directoryDialog.breadcrumb.dataset.directoryPath = listing?.path ?? ''
    for (const child of Array.from(directoryDialog.breadcrumb.children)) {
      if (child !== directoryDialog.up) child.remove()
    }
    directoryDialog.list.replaceChildren()
    directoryDialog.truncated.hidden = true
    directoryDialog.confirm.disabled = !listing
    directoryDialog.up.disabled = !listing?.parent
    if (!listing) return
    const segments = breadcrumbSegments(listing.path)
    segments.forEach((segment, index) => {
      if (index > 0) directoryDialog.breadcrumb.append(element('span', 'wd-crumb-sep', '›'))
      const current = index === segments.length - 1
      const button = element('button', undefined, segment.label)
      button.type = 'button'
      if (current) button.setAttribute('aria-current', 'true')
      button.dataset.action = 'directory-enter'
      button.dataset.path = segment.path
      directoryDialog.breadcrumb.append(button)
    })
    if (listing.truncated) {
      directoryDialog.truncated.hidden = false
      directoryDialog.truncated.textContent = '子目录过多，列表已被截断（只显示前 500 个）。'
    }
    if (!listing.directories.length) directoryDialog.list.append(element('p', 'wd-empty', '这个目录下没有子目录。'))
    for (const entry of listing.directories) {
      const button = element('button', 'wd-directory-item', entry.name)
      button.type = 'button'
      button.dataset.directoryEntry = entry.name
      button.dataset.action = 'directory-enter'
      button.dataset.path = entry.path
      directoryDialog.list.append(button)
    }
  }


  const orchestratorView = element('section')
  orchestratorView.dataset.view = 'orchestrator'
  orchestratorView.hidden = true

  let saveFeedback: { key: string; kind: 'pending' | 'saved'; text: string; details: string } | null = null
  const orchBar = element('div', 'wd-detail-bar wd-orch-bar')
  orchBar.dataset.orchBar = ''
  const orchBack = textButton('← 返回', 'orch-back')
  const orchTitle = element('span', 'wd-title')
  orchTitle.dataset.orchTitle = ''
  const orchWorkflow = tag('')
  orchWorkflow.dataset.orchWorkflowId = ''
  const orchPath = tag('')
  orchPath.dataset.orchPath = ''
  const orchDirty = tag('未保存', 'warn')
  orchDirty.dataset.orchDirty = ''
  orchDirty.hidden = true
  const zoomGroup = element('div', 'wd-zoom')
  zoomGroup.setAttribute('role', 'group')
  zoomGroup.setAttribute('aria-label', '缩放')
  const zoomLabel = element('span', undefined, '100%')
  zoomLabel.dataset.orchZoom = ''
  zoomGroup.append(
    textButton('−', 'orch-zoom-out'), zoomLabel, textButton('＋', 'orch-zoom-in'), textButton('适应', 'orch-zoom-fit'),
    textButton('重置布局', 'orch-reset-layout'),
  )
  const orchSave = textButton('保存定义', 'orch-save', ui.buttonPrimary)
  orchSave.dataset.orchSave = ''
  const orchIdentity = element('div', 'wd-orch-identity')
  orchIdentity.append(orchBack, orchTitle, orchWorkflow)
  const orchTools = element('div', 'wd-orch-tools')
  orchTools.append(orchPath, element('span', 'wd-spacer'), orchDirty, zoomGroup, orchSave)
  const orchSaveFeedback = element('p', 'wd-note wd-save-feedback')
  orchSaveFeedback.dataset.orchSaveNotice = ''
  orchSaveFeedback.setAttribute('role', 'status')
  orchSaveFeedback.setAttribute('aria-live', 'polite')
  orchSaveFeedback.hidden = true
  orchBar.append(orchIdentity, orchTools, orchSaveFeedback)

  const orchError = element('p', 'wd-error')
  orchError.dataset.orchError = ''
  orchError.hidden = true

  const sessionPanel = element('section', 'wd-session')
  const sessionHead = element('div', 'wd-session-head')
  sessionHead.append(element('h3', undefined, 'iCode 会话'))
  const sessionState = tag('')
  sessionState.dataset.orchState = ''
  const sessionModeLabel = element('span', 'wd-field-hint')
  sessionModeLabel.dataset.orchModeLabel = ''
  const sessionMode = element('select', 'wd-select')
  sessionMode.setAttribute('aria-label', '审批模式')
  sessionMode.dataset.orchMode = ''
  sessionMode.hidden = true
  sessionModeLabel.hidden = true
  sessionHead.append(sessionState, element('span', 'wd-spacer'), sessionModeLabel, sessionMode)

  const messagesHost = element('div', 'wd-messages')
  messagesHost.dataset.orchMessages = ''
  messagesHost.setAttribute('role', 'log')
  messagesHost.setAttribute('aria-label', '会话消息')

  const cardsHost = element('div', 'wd-cards')
  cardsHost.dataset.orchCards = ''
  cardsHost.setAttribute('role', 'region')
  cardsHost.setAttribute('aria-label', '待处理的请求')
  let cardsSignature = ''

  const composer = element('div', 'wd-composer')
  const sessionNotice = element('p', 'wd-note')
  sessionNotice.dataset.orchSessionNotice = ''
  sessionNotice.hidden = true
  const composerInput = element('textarea')
  composerInput.dataset.orchInput = ''
  composerInput.placeholder = '描述要怎么改这个工作流…'
  composerInput.rows = 3
  composerInput.setAttribute('aria-label', '给 Agent 的消息')
  const composerTools = element('div', 'wd-composer-tools')
  const sendButton = element('button', `${ui.buttonPrimary} wd-send`, '↑')
  sendButton.type = 'button'
  sendButton.dataset.action = 'orch-send'
  sendButton.dataset.orchSend = ''
  sendButton.setAttribute('aria-label', '发送')
  const retryChat = textButton('重试恢复', 'orch-retry', ui.buttonSecondary)
  retryChat.dataset.orchRetry = ''
  retryChat.hidden = true
  composerTools.append(element('span', 'wd-field-hint', 'Ctrl/⌘+Enter 发送'), element('span', 'wd-spacer'), retryChat, sendButton)
  composer.append(sessionNotice, composerInput, composerTools)
  sessionPanel.append(sessionHead, messagesHost, cardsHost, composer)

  const graphPanel = element('section', 'wd-graph-panel')
  const graphHead = element('div', 'wd-session-head')
  const topologyTag = tag('')
  topologyTag.dataset.orchTopology = ''
  const graphHelp = element('span', 'wd-info-tip', 'ⓘ')
  graphHelp.tabIndex = 0
  graphHelp.setAttribute('role', 'img')
  graphHelp.setAttribute('aria-label', '编辑说明')
  graphHelp.dataset.orchGraphHelp = ''
  graphHelp.dataset.tip = '点击画布中的节点或连线可在弹窗中调整配置；改动先写入工作副本，点击「保存定义」写回脚本。'
  graphHelp.title = graphHelp.dataset.tip
  graphHead.append(
    element('h3', undefined, '工作流图'),
    graphHelp,
    element('span', 'wd-spacer'),
    topologyTag,
  )
  const graphCanvasHost = element('div')
  graphCanvasHost.dataset.orchGraph = ''
  const graphStatus = element('div', 'wd-statusbar')
  graphStatus.dataset.orchStatus = ''
  graphPanel.append(graphHead, graphCanvasHost, graphStatus)

  const orchGrid = element('div', 'wd-orchestrator')
  orchGrid.append(sessionPanel, graphPanel)
  orchestratorView.append(orchBar, orchError, orchGrid)

  function scrollContainer(): HTMLElement | null {
    let node: HTMLElement | null = root.parentElement
    while (node) {
      const overflowY = getComputedStyle(node).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll') return node
      node = node.parentElement
    }
    return null
  }

  function fillViewport(): void {
    if (isEntry) return
    const top = orchestratorView.getBoundingClientRect().top
    const scroller = scrollContainer()
    let available = window.innerHeight - top
    if (scroller) {
      const style = getComputedStyle(scroller)
      const paddingTop = Number.parseFloat(style.paddingTop) || 0
      const paddingBottom = Number.parseFloat(style.paddingBottom) || 0
      const offset = top - (scroller.getBoundingClientRect().top + paddingTop) + scroller.scrollTop
      available = scroller.clientHeight - paddingTop - paddingBottom - offset
    }
    root.style.setProperty('--wd-fill', `${Math.max(MIN_VIEW_HEIGHT, Math.round(available))}px`)
  }

  function render() {
    const priorFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const priorView = priorFocus?.closest<HTMLElement>('[data-view]')
    entryView.hidden = !isEntry
    orchestratorView.hidden = isEntry
    if (isEntry) renderEntry()
    else renderOrchestrator()
    fillViewport()
    if (!topDialog() && priorView?.hidden) focusVisibleView()
  }

  function enterOrchestratorRoute(key: string): void {
    location.hash = `#${ROUTE}?key=${key}`
  }

  function openOrchestrator(key: string) {
    stopChatPoll()
    stopPreviewTimers()
    state.orch.key = key
    state.orch.script = state.scripts.get(key) ?? null
    state.orch.scriptError = ''
    state.orch.chat = 'preparing'
    state.orch.chatError = ''
    state.orch.cursor = 0
    state.orch.messages = []
    state.orch.expandedThoughts = new Set()
    state.orch.thoughtSeq = 0
    state.orch.streaming = false
    state.orch.permissions = []
    state.orch.answered = new Set()
    state.orch.inputs = []
    state.orch.answeredInputs = new Set()
    state.orch.answerDrafts = new Map()
    state.orch.modes = null
    state.orch.mode = null
    state.orch.zoom = 1
    state.orch.graph = null
    state.orch.manual = emptyManualLayout()
    state.orch.preview = null
    state.orch.previewBusy = false
    state.orch.error = ''
    state.orch.notice = ''
    noticeFromSession = false
    state.orch.nodeId = null
    state.orch.edge = null
    state.orch.backAfterSave = false
    composerInput.value = ''
    syncRouteKey(key)
    render()
    void loadOrchestratorScript(key)
    void refreshPreview(key)

    void prepareChat(key)
  }

  async function loadOrchestratorScript(key: string) {
    try {
      const view = await call<ScriptView>({ action: 'script.read', key })
      if (state.orch.key !== key) return
      state.orch.script = view
      state.orch.scriptError = ''
      state.scripts.set(key, view)
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.scriptError = fail(error)
      context.reportError(error)
    }
    if (!isEntry) renderOrchestrator()
  }


  const PREVIEW_DEBOUNCE_MS = 500
  let previewTimer: ReturnType<typeof setTimeout> | null = null

  function stopPreviewTimers(): void {
    if (previewTimer !== null) {
      clearTimeout(previewTimer)
      previewTimer = null
    }
  }

  function previewTagOf(preview: ScriptPreview | null, busy: boolean): { text: string; tone?: 'ok' | 'warn'; title: string } {
    if (busy && !preview) return { text: '正在读取引擎拓扑…', title: '' }
    if (preview?.origin === 'engine-sdk') {
      const where = [
        preview.interpreter ? `解释器：${preview.interpreter.path}（${preview.interpreter.source}）` : '',
        preview.sdkDigest ? `SDK：${preview.sdkDigest.slice(0, 8)}` : '',
        preview.cached ? '命中缓存' : '',
      ].filter(Boolean).join(' · ')
      return { text: busy ? '引擎拓扑 · 刷新中…' : '引擎拓扑', tone: 'ok', title: where }
    }
    if (preview?.origin === 'static') {
      return {
        text: '按脚本解析显示',
        tone: 'warn',
        title: preview.failure ? `未能读取引擎拓扑：${preview.failure.message}` : '未能读取引擎拓扑',
      }
    }
    return { text: busy ? '正在读取引擎拓扑…' : '', title: '' }
  }

  let previewSeq = 0

  async function refreshPreview(key: string): Promise<void> {
    const seq = ++previewSeq
    state.orch.previewBusy = true
    if (!isEntry) renderOrchestrator()
    try {
      const preview = await call<ScriptPreview>({ action: 'script.preview', key })
      if (state.orch.key !== key || seq !== previewSeq) return
      state.orch.preview = preview
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key || seq !== previewSeq) return
      state.orch.error = `读取引擎拓扑失败：${fail(error)}`
      context.reportError(error)
    } finally {
      if (seq === previewSeq) {
        state.orch.previewBusy = false
        if (!isEntry && state.orch.key === key) renderOrchestrator()
      }
    }
  }

  function requestScriptRefresh(key: string): void {
    if (previewTimer !== null) clearTimeout(previewTimer)
    previewTimer = setTimeout(() => {
      previewTimer = null
      void (async () => {
        if (state.orch.key !== key) return
        await refreshOrchestratorScript()
        if (state.orch.key !== key) return
        await refreshPreview(key)
      })()
    }, PREVIEW_DEBOUNCE_MS)
  }

  async function prepareChat(key: string) {
    state.orch.chat = 'preparing'
    state.orch.chatError = ''
    guidanceChecked = false
    if (!isEntry) renderOrchestrator()
    try {
      const preparation = await call<ChatPreparation>({ action: 'session.prepare', key })
      if (state.orch.key !== key) return
      applyPreparation(key, preparation)
      if (!isEntry) renderOrchestrator()
      startChatPoll(key)
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      stopChatPoll()
      state.orch.chat = 'error'
      state.orch.chatError = fail(error)
      if (!isEntry) renderOrchestrator()
    }
  }


  const CHAT_INTERVAL_MS = 700

  let chatPoller: VisibilityAwarePoller | undefined
  let scriptMayHaveChanged = false
  let guidanceChecked = false
  let noticeFromSession = false

  function stopChatPoll(): void {
    chatPoller?.stop()
    chatPoller = undefined
  }

  function startChatPoll(key: string): void {
    stopChatPoll()
    const tick = async () => {
      try {
        const read = await call<ChatRead>({ action: 'session.read', key, cursor: state.orch.cursor })
        if (state.orch.key !== key) return
        await applyChatRead(key, read)
      } catch (error) {
        if (context.signal.aborted || state.orch.key !== key) return
        stopChatPoll()
        state.orch.chat = 'error'
        state.orch.chatError = fail(error)
        if (!isEntry) renderOrchestrator()
      }
    }
    chatPoller = createVisibilityAwarePoller({
      intervalMs: CHAT_INTERVAL_MS,
      immediate: true,
      refreshOnFocus: true,
      signal: context.signal,
      tick,
    })
  }

  function applyPreparation(key: string, preparation: ChatPreparation): void {
    if (state.orch.key !== key) return
    if (preparation.state === 'preparing') {
      if (!state.orch.streaming) state.orch.chat = 'preparing'
      return
    }
    if (preparation.state === 'failed') {
      state.orch.chat = 'error'
      state.orch.chatError = preparation.problem
      return
    }
    const session = preparation.session
    if (session.modes) {
      state.orch.modes = session.modes
      state.orch.mode = session.modes.current
    }
    if (session.notice !== undefined && session.notice !== '') {
      state.orch.notice = session.notice
      noticeFromSession = true
    } else if (noticeFromSession) {
      state.orch.notice = ''
      noticeFromSession = false
    }
    if (!state.orch.streaming) state.orch.chat = 'idle'
  }

  async function applyChatRead(key: string, read: ChatRead): Promise<void> {
    const wasStreaming = state.orch.streaming
    let turnEnded = false
    for (const event of read.events) turnEnded = appendChatEvent(event) || turnEnded
    state.orch.cursor = read.cursor
    if (read.modes) {
      state.orch.modes = read.modes
      state.orch.mode = read.modes.current
    }
    state.orch.streaming = read.streaming
    applyPreparation(key, read.preparation)
    if (read.error && state.orch.chat !== 'error') {
      state.orch.chat = 'error'
      state.orch.chatError = read.error
    }

    const previous = state.orch.permissions
    const current = read.permissions
    const currentKeys = new Set(current.map(item => item.requestKey))
    for (const item of previous) {
      if (currentKeys.has(item.requestKey) || state.orch.answered.has(item.requestKey)) continue
      state.orch.messages.push({
        kind: 'notice', level: 'warning',
        text: `有一条审批请求未经作答就消失了（${item.toolCall.title ?? item.toolCall.toolCallId}）：所属回合已收场（用户停止、引擎超时或会话关闭），该请求不再等待答复。`,
      })
    }
    state.orch.permissions = current

    const previousInputs = state.orch.inputs
    const currentInputs = read.inputs
    const currentInputKeys = new Set(currentInputs.map(item => item.requestKey))
    for (const item of previousInputs) {
      if (currentInputKeys.has(item.requestKey) || state.orch.answeredInputs.has(item.requestKey)) continue
      state.orch.messages.push({
        kind: 'notice', level: 'warning',
        text: `有一条提问未经作答就消失了（${item.callerName ?? 'Agent'}）：引擎已按「用户未响应」处理。`,
      })
    }
    state.orch.inputs = currentInputs
    for (const keyOfDraft of [...state.orch.answerDrafts.keys()]) {
      if (!currentInputKeys.has(keyOfDraft)) state.orch.answerDrafts.delete(keyOfDraft)
    }

    if (!isEntry && state.orch.key === key) renderOrchestrator()

    if (wasStreaming && !read.streaming && turnEnded) {
      await refreshOrchestratorScript()
      await refreshPreview(key)
    } else if (scriptMayHaveChanged) {
      requestScriptRefresh(key)
    }
    scriptMayHaveChanged = false
  }

  function appendChatEvent(event: ChatEvent): boolean {
    const messages = state.orch.messages
    const last = messages[messages.length - 1]
    switch (event.kind) {
      case 'message': {
        const continues = last?.kind === 'text' && last.role === event.role &&
          (event.messageId === undefined
            ? last.messageIds.length === 0
            : last.messageIds[last.messageIds.length - 1] === event.messageId)
        if (continues && last?.kind === 'text') last.text += event.text
        else messages.push({ kind: 'text', role: event.role, text: event.text, messageIds: event.messageId === undefined ? [] : [event.messageId] })
        return false
      }
      case 'retracted': {
        const dropped = new Set(event.messageIds)
        const kept = messages.filter(message => message.kind !== 'text' || !message.messageIds.some(id => dropped.has(id)))
        if (kept.length !== messages.length) {
          state.orch.messages = kept
          state.orch.messages.push({ kind: 'info', text: '引擎撤回了它先前发出、但决定不保留的正文。' })
        }
        return false
      }
      case 'turnStarted':
        if (event.isRetry) messages.push({ kind: 'divider' })
        return false
      case 'retry': {
        const count = event.attempt === undefined ? '' : `（第 ${event.attempt}${event.maxAttempts === undefined ? '' : `/${event.maxAttempts}`} 次）`
        const scope = event.scope ? `·${RETRY_SCOPE_LABEL[event.scope] ?? event.scope}` : ''
        const reason = event.message ? `：${event.message}` : ''
        const delay = event.delaySeconds === undefined || event.delaySeconds <= 0 ? '' : `，${event.delaySeconds}s 后继续`
        messages.push({ kind: 'info', text: `引擎重试${count}${scope}${reason}${delay}` })
        return false
      }
      case 'thought': {
        const continues = event.messageId === undefined
          ? Boolean(last && last.kind === 'thought' && last.channel !== 'reasoning_summary')
          : Boolean(last && last.kind === 'thought' && last.messageId === event.messageId && last.channel === event.channel)
        if (continues && last?.kind === 'thought') last.text += event.text
        else {
          state.orch.thoughtSeq += 1
          messages.push({
            kind: 'thought', text: event.text,
            key: `${event.messageId ?? 'legacy'}-${state.orch.thoughtSeq}`,
            ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
            ...(event.channel ? { channel: event.channel } : {}),
          })
        }
        return false
      }
      case 'tool': {
        const existing = messages.find(message => message.kind === 'tool' && message.toolCallId === event.toolCallId)
        if (existing && existing.kind === 'tool') {
          if (event.title) existing.title = event.title
          if (event.status) existing.status = event.status
          if (event.toolKind) existing.toolKind = event.toolKind
        } else {
          messages.push({
            kind: 'tool', toolCallId: event.toolCallId,
            title: event.title ?? event.toolCallId, status: event.status ?? 'pending',
            ...(event.toolKind ? { toolKind: event.toolKind } : {}),
          })
        }
        if (event.toolKind === 'edit' || event.toolKind === 'delete' || event.toolKind === 'move') scriptMayHaveChanged = true
        return false
      }
      case 'plan':
        if (event.entries.length === 0) return false
        messages.push({ kind: 'info', text: `计划：${event.entries.map(entry => entry.content).join('；')}` })
        return false
      case 'mode':
        state.orch.mode = event.modeId
        messages.push({ kind: 'info', text: `审批模式切换为 ${event.modeId}` })
        return false
      case 'info':
        messages.push({ kind: 'info', text: event.title })
        return false
      case 'usage': {
        const text = [event.used !== undefined ? `已用 ${event.used}` : '', event.size !== undefined ? `上限 ${event.size}` : ''].filter(Boolean).join(' · ')
        if (text) messages.push({ kind: 'info', text: `上下文用量：${text}` })
        return false
      }
      case 'runtime': {
        if (!guidanceChecked) {
          guidanceChecked = true
          const names = event.memoryFiles.map(name => name.split(/[\\/]/).pop() ?? name)
          if (!names.some(name => name.toLowerCase() === 'agents.md')) {
            messages.push({
              kind: 'notice', level: 'warning',
              text: '本次会话没有读到插件的编写规则（AGENTS.md）：Agent 可能不知道本插件的脚本规则。可以换一个 Agent 档案后重进编排页，或先把规则贴给它。',
            })
          }
        }
        return false
      }
      case 'notice':
        messages.push({ kind: 'notice', level: event.level, text: event.message })
        return false
      case 'restored':
        messages.push({ kind: 'divider' })
        return false
      case 'turn': {
        const turn = event.turnNumber === undefined ? '' : `（第 ${event.turnNumber} 回合）`
        if (event.error) messages.push({ kind: 'notice', level: 'error', text: `本轮结束${turn}（${event.stopReason}）：${event.error}` })
        else if (event.stopReason === 'cancelled') messages.push({ kind: 'info', text: `已停止本轮${turn}` })
        return true
      }
      case 'exit':
        messages.push({ kind: 'notice', level: 'error', text: `会话进程已退出（code ${String(event.code)}）` })
        return true
    }
  }


  function graphSignature(view: ScriptView | null): string {
    const manifest = view?.manifest
    if (!manifest) return 'none'
    return [manifest.title, manifest.nodes.map(node => `${node.id}:${node.kind}`).join(','), manifest.edges.map(edge => edge.id).join(',')].join('|')
  }

  const chatSendable = (): boolean => !state.orch.streaming && state.orch.chat === 'idle'

  function renderOrchestrator() {
    const script = state.orch.script
    orchError.hidden = true
    orchError.textContent = ''
    orchTitle.textContent = script?.title ?? ''
    orchTitle.title = script?.title ?? ''
    orchWorkflow.textContent = script?.workflowId ?? ''
    orchWorkflow.title = script?.workflowId ?? ''
    orchPath.textContent = script?.scriptPath ? middleEllipsis(script.scriptPath, 56) : '无保存路径（旧版草稿条目，只能读）'
    orchPath.title = [script?.scriptPath, script?.sessionScriptPath ? `工作副本：${script.sessionScriptPath}` : undefined].filter(value => value !== undefined).join('\n')
    orchDirty.hidden = !script?.unsavedChanges
    const saveBlocked = saveBlockedReason(script) ?? (state.orch.streaming ? '编排会话正在执行回合：请等回合结束后再保存' : null)
    orchSave.disabled = saveBlocked !== null
    orchSave.title = saveBlocked ?? ''
    const feedback = saveFeedback?.key === state.orch.key && !state.orch.error && !state.orch.scriptError ? saveFeedback : null
    orchSaveFeedback.hidden = !feedback || feedback.kind === 'saved' && !!script?.unsavedChanges
    orchSaveFeedback.textContent = feedback?.text ?? ''
    orchSaveFeedback.title = feedback?.details ?? ''
    orchSaveFeedback.dataset.state = feedback?.kind ?? ''


    if (state.orch.scriptError) {
      orchError.hidden = false
      orchError.textContent = state.orch.scriptError
    }
    if (state.orch.error) {
      orchError.hidden = false
      orchError.textContent = state.orch.error
    }

    sessionState.textContent = ORCH_STATE_LABEL[state.orch.chat]
    sessionState.dataset.tone = state.orch.chat === 'error' ? 'danger' : state.orch.chat === 'idle' ? 'ok' : 'warn'
    const modes = state.orch.modes
    sessionMode.hidden = modes === null
    sessionModeLabel.hidden = modes === null
    sessionModeLabel.textContent = '审批模式'
    if (modes) {
      const current = state.orch.mode ?? modes.current
      const options = modes.available.map(mode => ({ id: mode.id, label: mode.name || mode.id }))
      const signature = options.map(option => `${option.id}:${option.label}`).join('|')
      if (sessionMode.dataset.options !== signature) {
        sessionMode.replaceChildren(...options.map(option => {
          const node = element('option', undefined, option.label)
          node.value = option.id
          return node
        }))
        sessionMode.dataset.options = signature
      }
      sessionMode.value = current
    }

    renderMessages()
    renderCards()
    renderComposer()
    renderGraphArea()
    renderStatus()
    fillViewport()
  }

  const THOUGHT_PREVIEW_CHARS = 120
  const thoughtPreview = (text: string): string => {
    const firstLine = text.split('\n').find(line => line.trim()) ?? ''
    const flat = firstLine.replace(/\s+/g, ' ').trim()
    return flat.length > THOUGHT_PREVIEW_CHARS ? `${flat.slice(0, THOUGHT_PREVIEW_CHARS)}…` : flat
  }

  function messagesSignature(): string {
    const body = state.orch.messages.map(message => {
      switch (message.kind) {
        case 'text': return `t${message.role}:${message.text.length}`
        case 'thought': return `h${message.channel ?? ''}:${message.text.length}`
        case 'tool': return `c${message.toolKind ?? ''}:${message.status}:${message.title}`
        case 'info': return `i${message.text}`
        case 'notice': return `n${message.level}:${message.text}`
        default: return 'd'
      }
    }).join('|')
    return `${state.orch.messages.length}:${body}:${state.orch.streaming}:${[...state.orch.expandedThoughts].sort().join(',')}`
  }
  let renderedMessagesSignature = ''

  function renderMessages() {
    const signature = messagesSignature()
    if (signature === renderedMessagesSignature) return
    renderedMessagesSignature = signature
    const pinnedToBottom = messagesHost.scrollHeight - messagesHost.scrollTop - messagesHost.clientHeight < 32
    const scrollById = new Map<string, number | 'bottom'>()
    for (const node of messagesHost.querySelectorAll<HTMLElement>('[data-thought-body]')) {
      const key = node.closest<HTMLElement>('[data-thought]')?.dataset.thought
      if (!key) continue
      scrollById.set(key, node.scrollHeight - node.scrollTop - node.clientHeight < 16 ? 'bottom' : node.scrollTop)
    }
    const mdScrollById = new Map<string, { top: number; left: number; head: string }>()
    messagesHost.querySelectorAll<HTMLElement>('[data-msg-body]').forEach((body, bodyIndex) => {
      body.querySelectorAll<HTMLElement>('.wd-md-pre').forEach((pre, blockIndex) => {
        if (pre.scrollTop !== 0 || pre.scrollLeft !== 0) {
          mdScrollById.set(`${bodyIndex}:${blockIndex}`, { top: pre.scrollTop, left: pre.scrollLeft, head: pre.textContent.slice(0, 40) })
        }
      })
    })
    const activeKey = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-thought]')?.dataset.thought ?? null
    const streaming = state.orch.streaming
    const messages = state.orch.messages
    const lastMessage = messages[messages.length - 1]
    const pendingScroll: Array<{ node: HTMLElement; saved: number | 'bottom' | undefined; live: boolean }> = []
    const pendingMdScroll: Array<{ node: HTMLElement; top: number; left: number }> = []
    let textBodySeq = 0
    messagesHost.replaceChildren()
    for (const message of messages) {
      if (message.kind === 'divider') {
        const divider = element('div', 'wd-divider')
        divider.dataset.orchDivider = ''
        messagesHost.append(divider)
        continue
      }
      const row = element('div', 'wd-msg')
      if (message.kind === 'text') {
        row.dataset.role = message.role
        const label = element('span', 'wd-msg-role', message.role === 'user' ? '你' : 'Agent')
        label.dataset.msgRole = message.role
        row.append(label)
        const body = element('div', 'wd-msg-body')
        body.dataset.msgBody = ''
        body.append(renderMarkdown(message.text))
        row.append(body)
        body.querySelectorAll<HTMLElement>('.wd-md-pre').forEach((pre, blockIndex) => {
          const saved = mdScrollById.get(`${textBodySeq}:${blockIndex}`)
          if (saved && pre.textContent.startsWith(saved.head)) pendingMdScroll.push({ node: pre, top: saved.top, left: saved.left })
        })
        textBodySeq += 1
      } else if (message.kind === 'thought') {
        row.dataset.role = 'thought'
        row.dataset.thought = message.key
        const expanded = state.orch.expandedThoughts.has(message.key)
        const live = streaming && message === lastMessage
        row.dataset.live = String(live)
        row.dataset.open = String(expanded)
        const head = element('button', 'wd-thought-head')
        head.type = 'button'
        head.dataset.action = 'orch-thought-toggle'
        head.dataset.thought = message.key
        head.setAttribute('aria-expanded', String(expanded))
        head.setAttribute('aria-label', `${message.channel === 'reasoning_summary' ? '思考摘要' : '思考'}（${message.text.length} 字符）`)
        head.append(element('span', 'wd-thought-arrow', expanded ? '▾' : '▸'))
        head.append(element('span', 'wd-thought-label', message.channel === 'reasoning_summary' ? '思考摘要' : '思考'))
        if (!expanded) {
          const tail = element('span', 'wd-thought-tail')
          tail.append(element('span', undefined, live ? message.text : thoughtPreview(message.text)))
          head.append(tail)
        }
        row.append(head)
        if (expanded) {
          const body = element('div', 'wd-msg-body')
          body.dataset.thoughtBody = ''
          body.textContent = message.text
          row.append(body)
          pendingScroll.push({ node: body, saved: scrollById.get(message.key), live })
        }
      } else if (message.kind === 'tool') {
        row.dataset.role = 'tool'
        const mark = message.status === 'completed' ? '✓' : message.status === 'failed' ? '✗' : '·'
        row.append(element('span', undefined, `${mark} ${message.title}${message.toolKind ? `（${message.toolKind}）` : ''}`))
      } else if (message.kind === 'info') {
        row.dataset.role = 'info'
        row.append(element('span', undefined, message.text))
      } else {
        row.dataset.role = 'notice'
        row.dataset.level = message.level
        row.append(element('span', undefined, message.text))
      }
      messagesHost.append(row)
    }
    for (const { node, saved, live } of pendingScroll) {
      if (saved === 'bottom' || (saved === undefined && live)) node.scrollTop = node.scrollHeight
      else if (saved !== undefined) node.scrollTop = saved
    }
    for (const { node, top, left } of pendingMdScroll) {
      node.scrollTop = top
      node.scrollLeft = left
    }
    if (activeKey) {
      for (const node of messagesHost.querySelectorAll<HTMLElement>('.wd-thought-head')) {
        if (node.dataset.thought === activeKey) {
          node.focus()
          break
        }
      }
    }

    if (pinnedToBottom) messagesHost.scrollTop = messagesHost.scrollHeight
  }

  function draftFor(requestKey: string, questions: ChatQuestion[]): InputDraft {
    let draft = state.orch.answerDrafts.get(requestKey)
    if (!draft) {
      draft = { picks: questions.map(() => []), free: questions.map(() => ''), notes: questions.map(() => '') }
      state.orch.answerDrafts.set(requestKey, draft)
    }
    return draft
  }

  function answersFor(requestKey: string, questions: ChatQuestion[]): ChatAnswer[] {
    const draft = draftFor(requestKey, questions)
    return questions.map((question, index) => {
      const picks = draft.picks[index] ?? []
      const free = (draft.free[index] ?? '').trim()
      const values = question.options.length > 0 ? picks : (free ? [free] : [])
      const note = picks.length > 0 ? (draft.notes[index] ?? '').trim() : ''
      return { values, ...(note ? { note } : {}) }
    })
  }

  function buildApprovalCard(permission: ChatPermission): HTMLElement {
    const card = element('div', 'wd-card')
    card.dataset.kind = 'approval'
    card.dataset.orchApproval = permission.requestKey
    card.append(element('strong', undefined, `需要你批准：${permission.toolCall.title ?? '工具调用'}`))
    if (permission.toolCall.toolKind) card.append(element('span', 'wd-field-hint', `类型：${permission.toolCall.toolKind}`))
    if (permission.toolCall.rawInput !== undefined) {
      const raw = JSON.stringify(permission.toolCall.rawInput, null, 2)
      card.append(element('code', undefined, raw.length > 1200 ? `${raw.slice(0, 1200)}…（已截断）` : raw))
    }
    const actions = element('div', 'wd-card-actions')
    const allow = textButton('允许一次', 'orch-allow', ui.buttonPrimary)
    allow.dataset.orchRequest = permission.requestKey
    allow.dataset.orchApproveTitle = permission.toolCall.title ?? '工具调用'
    const reject = textButton('拒绝一次', 'orch-reject')
    reject.dataset.orchRequest = permission.requestKey
    reject.dataset.orchApproveTitle = permission.toolCall.title ?? '工具调用'
    actions.append(allow, reject)
    card.append(actions)
    card.append(element('span', 'wd-field-hint', '引擎默认不设作答上限（approval.timeout_seconds=0）；这条请求会一直等到你作答，或本轮被取消。'))
    return card
  }

  function buildInputCard(input: ChatInputRequest): HTMLElement {
    const draft = draftFor(input.requestKey, input.questions)
    const card = element('div', 'wd-card')
    card.dataset.kind = 'input'
    card.dataset.orchInputCard = input.requestKey
    card.append(element('strong', undefined, input.callerName ? `Agent 提问（来自 ${input.callerName}）` : 'Agent 提问'))
    input.questions.forEach((question, index) => {
      const box = element('div', 'wd-input-question')
      if (question.header) box.append(element('span', 'wd-input-header', question.header))
      box.append(element('p', 'wd-input-text', question.question))
      if (question.options.length > 0) {
        const options = element('div', 'wd-input-options')
        for (const option of question.options) {
          const label = element('label', 'wd-input-option')
          const control = element('input')
          control.type = question.multiSelect ? 'checkbox' : 'radio'
          control.name = `orch-input-${input.requestKey}-${index}`
          control.dataset.orchInputPick = ''
          control.dataset.orchInputQ = String(index)
          control.value = option.label
          control.checked = draft.picks[index]?.includes(option.label) ?? false
          label.append(control, element('span', undefined, option.label))
          if (option.description) label.append(element('span', 'wd-field-hint', option.description))
          options.append(label)
        }
        box.append(options)
        const note = element('input', 'wd-input-note')
        note.type = 'text'
        note.dataset.orchInputNote = ''
        note.dataset.orchInputQ = String(index)
        note.value = draft.notes[index] ?? ''
        note.placeholder = '备注（可选，仅在选择选项时可用）'
        box.append(note)
      } else {
        const free = element('input', 'wd-input-free')
        free.type = 'text'
        free.dataset.orchInputFree = ''
        free.dataset.orchInputQ = String(index)
        free.value = draft.free[index] ?? ''
        free.placeholder = '请作答'
        box.append(free)
      }
      card.append(box)
    })
    const actions = element('div', 'wd-card-actions')
    const submit = textButton('提交回答', 'orch-input-submit', ui.buttonPrimary)
    submit.dataset.orchInputRequest = input.requestKey
    const cancel = textButton('无法回答', 'orch-input-cancel')
    cancel.dataset.orchInputRequest = input.requestKey
    actions.append(submit, cancel)
    card.append(actions)
    card.append(element('span', 'wd-field-hint', '引擎会一直等到你作答；点「无法回答」则按「用户未响应」回复。'))
    return card
  }

  function cardsKey(): string {
    return [
      ...state.orch.permissions.map(item => `a:${item.requestKey}`),
      ...state.orch.inputs.map(item => `i:${item.requestKey}`),
    ].join('|')
  }

  function renderCards() {
    const signature = cardsKey()
    if (signature === cardsSignature) return
    cardsSignature = signature
    cardsHost.replaceChildren(
      ...state.orch.permissions.map(buildApprovalCard),
      ...state.orch.inputs.map(buildInputCard),
    )
  }

  function renderComposer() {
    const preparing = state.orch.chat === 'preparing'
    const failed = state.orch.chat === 'error'
    composerInput.disabled = preparing || failed
    if (preparing) composerInput.placeholder = '正在准备会话…'
    else if (failed) composerInput.placeholder = '会话准备失败：先重试恢复'
    else composerInput.placeholder = '描述要怎么改这个工作流…'
    retryChat.hidden = !failed
    const streaming = state.orch.streaming
    sendButton.textContent = streaming ? '■' : '↑'
    sendButton.setAttribute('aria-label', streaming ? '停止本轮' : '发送')
    sendButton.disabled = streaming ? false : !chatSendable() || composerInput.value.trim() === ''
    sendButton.title = streaming ? '停止本轮' : chatSendable() ? '' : '先完成会话准备再发送'

    const notes: string[] = []
    if (failed && state.orch.chatError) notes.push(`会话出错：${state.orch.chatError}`)
    if (state.orch.notice) notes.push(state.orch.notice)
    const unsupported = state.orch.script && state.orch.script.metaState !== 'valid'
      ? '处理节点的实现与自定义判断条件不在弹窗的可调整范围里：请通过会话修改。'
      : ''
    if (unsupported) notes.push(unsupported)
    sessionNotice.hidden = notes.length === 0
    sessionNotice.textContent = notes.join(' ')
  }

  function canvasSource(script: ScriptView | null): { manifest: EngineManifest | null; origin: PreviewOrigin | null } {
    const preview = state.orch.preview
    if (preview?.manifest) return { manifest: preview.manifest, origin: preview.origin }
    if (script?.manifest) return { manifest: script.manifest, origin: 'static' }
    return { manifest: null, origin: null }
  }

  function nodeFacts(node: EngineManifestNode): string {
    if (node.kind === 'agent') return node.agent ? `${node.agent.profile} · ${node.agent.model ?? '默认模型'}` : '未设置档案'
    if (node.kind === 'python') return node.callable ? node.callable.name : '未还原动作'
    if (node.kind === 'join') return node.callable ? node.callable.name : '默认汇合'
    return node.loop ? `≤${node.loop.max_iterations} 轮` : '循环'
  }

  function renderGraphArea() {
    const script = state.orch.script
    const preview = state.orch.preview
    const source = canvasSource(script)
    state.orch.canvasManifest = source.manifest ?? null
    const signature = [state.orch.key ?? 'none', source.origin ?? 'none', graphSignature(script), preview?.digest ?? ''].join('|')
    if (graphCanvasHost.dataset.signature !== signature) {
      graphCanvasHost.replaceChildren()
      if (source.manifest) {
        const graph = renderGraph({
          manifest: source.manifest, nodeAction: 'graph-node', edgeAction: 'graph-edge', facts: nodeFacts,
          draggable: true, manual: state.orch.manual,
          onManualChange: next => { state.orch.manual = next },
        })
        state.orch.graph = graph
        graphCanvasHost.append(graph.element)
      } else {
        state.orch.graph = null
        const reason = !script ? '正在读取脚本…'
          : script.state === 'unparsed' ? `这个脚本无法解析，暂时画不出工作流图：${script.diagnostics.slice(0, 3).map(item => `第 ${item.line} 行：${item.message}`).join('；') || '没有诊断信息'}`
            : preview?.failure ? `读不到引擎拓扑（${preview.failure.message}），脚本也没解析出可显示的图。`
              : '脚本读不出来。'
        graphCanvasHost.append(element('p', 'wd-card-issue', reason))
      }
      graphCanvasHost.dataset.signature = signature
    }
    const label = previewTagOf(preview, state.orch.previewBusy)
    topologyTag.hidden = label.text === ''
    topologyTag.textContent = label.text
    topologyTag.title = label.title
    if (label.tone) topologyTag.dataset.tone = label.tone
    else delete topologyTag.dataset.tone
    state.orch.graph?.setZoom(state.orch.zoom)
    zoomLabel.textContent = `${Math.round(state.orch.zoom * 100)}%`
  }

  function renderStatus() {
    graphStatus.replaceChildren()
    const script = state.orch.script
    if (script) {
      graphStatus.append(tag(script.scriptPath === undefined ? '草稿' : `作用域：${script.scriptScope === 'project' ? '项目' : '全局'}`))
      const canvasManifest = state.orch.graph ? state.orch.canvasManifest : null
      if (canvasManifest) graphStatus.append(tag(`节点 ${canvasManifest.nodes.length} · 边 ${canvasManifest.edges.length}`))
      if (script.errors.length) graphStatus.append(tag(`校验错误：${script.errors.map(error => error.message).join('；')}`, 'danger'))
      if (script.warnings.length) graphStatus.append(tag(`引擎警告：${script.warnings.map(warning => warning.message).join('；')}`, 'warn'))
      const editable = script.regions.length > 0
      if (!editable) graphStatus.append(tag(popupUnavailableNote(script), 'warn'))
    }
    const preview = state.orch.preview
    if (preview?.origin === 'static' && preview.failure) {
      graphStatus.append(tag(`按脚本解析显示 · 未能读取引擎拓扑：${preview.failure.message}`, 'warn'))
    }
    if (preview?.reconcileState === 'compared' && preview.reconcile.length > 0) {
      graphStatus.append(tag(`插件解析与引擎拓扑有 ${preview.reconcile.length} 处不一致（这份脚本超出可编辑范围）：${preview.reconcile.slice(0, 2).join('；')}`, 'warn'))
    }
    if (preview?.reconcileState === 'no-static-model') {
      graphStatus.append(tag('图来自引擎：这份脚本不是插件生成的，没有可对照的旧图'))
    }
  }


  async function submitChat() {
    const text = composerInput.value.trim()
    if (!text || !chatSendable()) return
    const key = state.orch.key
    if (!key) return
    const submitted = composerInput.value
    const previous = { streaming: state.orch.streaming, chat: state.orch.chat }
    composerInput.value = ''
    state.orch.streaming = true
    state.orch.chat = 'editing'
    state.orch.error = ''
    renderOrchestrator()
    try {
      await call<{ accepted: true }>({ action: 'session.send', key, text })
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      if (state.orch.chat === 'editing') {
        state.orch.streaming = previous.streaming
        state.orch.chat = previous.chat
      }
      if (composerInput.value === '') composerInput.value = submitted
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
    }
  }

  async function stopChat() {
    const key = state.orch.key
    if (!key) return
    try {
      await call<{ stopped: boolean }>({ action: 'session.stop', key })
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
    }
  }

  async function answerPermission(requestKey: string, decision: 'allow' | 'reject', title: string) {
    const key = state.orch.key
    if (!key) return
    try {
      const result = await call<{ answered: boolean }>({ action: 'session.answer', key, requestKey, decision })
      if (state.orch.key !== key) return
      state.orch.answered.add(requestKey)
      state.orch.messages.push({
        kind: 'info',
        text: result.answered
          ? `${decision === 'allow' ? '已允许一次' : '已拒绝一次'}：${title}`
          : `这条审批请求已经不在等待答复：${title}`,
      })
      renderOrchestrator()
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
    }
  }

  async function submitInput(requestKey: string) {
    const input = state.orch.inputs.find(item => item.requestKey === requestKey)
    if (!input) return
    await answerInput(requestKey, answersFor(requestKey, input.questions))
  }

  async function answerInput(requestKey: string, answers: ChatAnswer[] | null) {
    const key = state.orch.key
    if (!key) return
    try {
      const result = await call<{ answered: boolean }>({ action: 'session.answerInput', key, requestKey, answers })
      if (state.orch.key !== key) return
      state.orch.answeredInputs.add(requestKey)
      state.orch.answerDrafts.delete(requestKey)
      state.orch.messages.push({
        kind: 'info',
        text: !result.answered ? '这条提问已经不在等待答复。' : answers === null ? '已按「用户未响应」回复 Agent。' : '已回复 Agent 的提问。',
      })
      state.orch.inputs = state.orch.inputs.filter(item => item.requestKey !== requestKey)
      cardsSignature = cardsKey()
      cardsHost.querySelector(`[data-orch-input-card="${requestKey}"]`)?.remove()
      renderOrchestrator()
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
    }
  }

  async function changeChatMode(modeId: string) {
    const key = state.orch.key
    if (!key) return
    try {
      const result = await call<{ modes?: ChatModes }>({ action: 'session.mode', key, modeId })
      if (state.orch.key !== key) return
      if (result.modes) state.orch.modes = result.modes
      state.orch.mode = modeId
      renderOrchestrator()
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
    }
  }

  async function refreshOrchestratorScript(): Promise<void> {
    const key = state.orch.key
    if (!key) return
    try {
      const view = await call<ScriptView>({ action: 'script.refresh', key })
      if (state.orch.key !== key) return
      state.orch.script = view
      state.scripts.set(key, view)
      if (!isEntry) renderOrchestrator()
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return
      state.orch.error = fail(error)
      if (!isEntry) renderOrchestrator()
    }
  }

  async function applyEdit(edit: ScriptEdit, dialogError?: HTMLElement): Promise<boolean> {
    const key = state.orch.key
    if (!key) return false
    const blocked = editBlockedReason(state.orch.script, edit)
    if (blocked) {
      if (dialogError) {
        dialogError.hidden = false
        dialogError.textContent = blocked
      }
      return false
    }
    try {
      const view = await call<ScriptView>({ action: 'script.edit', key, edit })
      if (state.orch.key !== key) return false
      state.orch.script = view
      state.scripts.set(key, view)
      state.orch.error = ''
      if (!isEntry) renderOrchestrator()
      void refreshPreview(key)
      return true
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return false
      if (dialogError) {
        dialogError.hidden = false
        dialogError.textContent = fail(error)
      } else {
        state.orch.error = fail(error)
        renderOrchestrator()
      }
      context.reportError(error)
      return false
    }
  }

  function editBlockedReason(script: ScriptView | null, edit: ScriptEdit): string | null {
    if (!script) return '脚本还没读出来：稍后再试'
    if (script.state !== 'parsed') return '这份脚本无法解析：它用到了插件还不支持的写法，节点配置请通过会话修改'
    if (script.regions.length === 0) return `这份脚本不是插件生成的，${popupUnavailableNote(script)}`
    if (edit.kind === 'predicate') {
      if (script.metaState !== 'valid') return '脚本被外部改过，现在读不到可靠的判断条件：改动请通过会话'
      if (!script.regions.includes('helpers')) return '这份脚本的判断条件不在插件生成的可调整范围里：改动请通过会话'
      return null
    }
    if (!script.regions.includes('wiring')) return '这份脚本的节点与连线不在插件生成的可调整范围里：改动请通过会话'
    return null
  }

  function saveBlockedReason(script: ScriptView | null): string | null {
    if (!script) return '脚本还没读出来：稍后再试'
    if (script.state !== 'parsed') return '这份脚本无法解析：它用到了插件还不支持的写法，改动请通过会话'
    if (script.errors.length) return `定义有校验错误：${script.errors.map(error => error.message).join('；')}`
    return null
  }

  function popupUnavailableNote(script: ScriptView | null): string {
    const note = '弹窗不可调整：改用会话修改'
    return saveBlockedReason(script) === null ? `${note}，或「保存定义」写回` : note
  }

  async function saveDefinition(input: { confirmOverwrite?: boolean }): Promise<boolean> {
    const key = state.orch.key
    if (!key) return false
    if (state.orch.streaming) {
      state.orch.error = '编排会话正在执行回合：请等回合结束后再保存。'
      saveFeedback = null
      state.orch.backAfterSave = false
      renderOrchestrator()
      return false
    }
    state.orch.error = ''
    saveFeedback = { key, kind: 'pending', text: '正在保存定义…', details: '' }
    renderOrchestrator()
    try {
      const result = await call<ScriptSaveResult>({
        action: 'script.save', key,
        ...(input.confirmOverwrite !== undefined ? { confirmOverwrite: input.confirmOverwrite } : {}),
      })
      if (state.orch.key !== key) return false
      state.orch.script = result.view
      state.scripts.set(result.view.key, result.view)
      if (!result.saved) {
        saveFeedback = null
        const confirmOverwrite = result.needsConfirmation?.message ?? '目标脚本需要确认后才能覆盖'
        overwriteDialog.message.textContent = confirmOverwrite
        showDialog(overwriteDialog.overlay)
        renderOrchestrator()
        return false
      }
      if (typeof result.path !== 'string' || !result.path.trim()) throw new Error('保存回执缺少目标路径')
      const suffix = `${result.replaced && input.confirmOverwrite ? '（覆盖了原有脚本）' : ''}${result.notices?.length ? `；${result.notices.join('；')}` : ''}`
      saveFeedback = { key, kind: 'saved', text: `已保存到 ${result.path.split(/[\\/]/).at(-1)}${suffix}`, details: `已保存到 ${result.path}${suffix}` }
      hideDialog(overwriteDialog.overlay)
      if (state.orch.backAfterSave) {
        state.orch.backAfterSave = false
        void goBackFromOrchestrator()
        return true
      }
      if (!isEntry) renderOrchestrator()
      return true
    } catch (error) {
      if (context.signal.aborted || state.orch.key !== key) return false
      state.orch.backAfterSave = false
      saveFeedback = null
      state.orch.error = fail(error)
      renderOrchestrator()
      context.reportError(error)
      return false
    }
  }

  async function requestSave(): Promise<void> {
    const key = state.orch.key
    if (!key) return
    const blocked = saveBlockedReason(state.orch.script)
    if (blocked) {
      state.orch.error = blocked
      renderOrchestrator()
      return
    }
    await saveDefinition({})
  }

  async function saveThenGoBack(): Promise<void> {
    const key = state.orch.key
    if (!key) return
    const blocked = saveBlockedReason(state.orch.script)
    if (blocked) {
      state.orch.error = blocked
      renderOrchestrator()
      return
    }
    state.orch.backAfterSave = true
    await saveDefinition({})
  }

  let goingBack = false
  async function goBackFromOrchestrator(): Promise<void> {
    if (goingBack) return
    goingBack = true
    stopChatPoll()
    stopPreviewTimers()
    const key = state.orch.key
    state.orch.key = null
    state.orch.script = null
    state.orch.graph = null
    state.orch.preview = null
    if (key) {
      try {
        await call({ action: 'session.release', key })
      } catch (error) {
        if (!context.signal.aborted) context.reportError(error)
      }
    }
    if (context.signal.aborted) return
    location.hash = AGENT_WORKFLOW_HASH
  }

  function requestBack(): void {
    if (state.orch.script?.unsavedChanges) {
      showDialog(backDialog.overlay)
      renderOrchestrator()
      return
    }
    void goBackFromOrchestrator()
  }

  function setOrchZoom(zoom: number): void {
    state.orch.zoom = Math.max(0.4, Math.min(1.5, zoom))
    renderOrchestrator()
  }


  function textInput(value: string, placeholder?: string): HTMLInputElement {
    const input = element('input', 'wd-input')
    input.autocomplete = 'off'
    input.value = value
    if (placeholder) input.placeholder = placeholder
    return input
  }

  function numberInput(value: number | null, step = '1'): HTMLInputElement {
    const input = element('input', 'wd-input')
    input.type = 'number'
    input.step = step
    input.value = value === null ? '' : String(value)
    return input
  }

  function textAreaInput(value: string): HTMLTextAreaElement {
    const area = element('textarea', 'wd-input')
    area.value = value
    area.rows = 3
    return area
  }

  function selectInput(options: Array<{ value: string; label: string }>, current: string): HTMLSelectElement {
    const select = element('select', 'wd-select')
    for (const option of options) {
      const node = element('option', undefined, option.label)
      node.value = option.value
      select.append(node)
    }
    select.value = current
    return select
  }

  function readInteger(input: HTMLInputElement, label: string, fallback: number | null, min: number): { ok: true; value: number } | { ok: false; message: string } {
    const raw = input.value.trim()
    if (raw === '') {
      if (fallback === null) return { ok: false, message: `${label}不能为空` }
      return { ok: true, value: fallback }
    }
    const value = Number(raw)
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) return { ok: false, message: `${label}必须是 ≥ ${min} 的整数` }
    return { ok: true, value }
  }

  function readNumber(input: HTMLInputElement, label: string, fallback: number, min: number): { ok: true; value: number } | { ok: false; message: string } {
    const raw = input.value.trim()
    if (raw === '') return { ok: true, value: fallback }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < min) return { ok: false, message: `${label}必须是 ≥ ${min} 的数字` }
    return { ok: true, value }
  }

  function readTimeout(input: HTMLInputElement): { ok: true; value: number | null } | { ok: false; message: string } {
    const raw = input.value.trim()
    if (raw === '') return { ok: true, value: null }
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) return { ok: false, message: '超时必须是正数秒；留空表示不设截止' }
    return { ok: true, value }
  }

  function predicateEditor(initial: ExpressiblePredicateForm): { element: HTMLElement; read: () => { ok: true; form: ExpressiblePredicateForm } | { ok: false; message: string } } {
    const wrapper = element('div', 'wd-field-row')
    const kindSelect = selectInput([{ value: 'always', label: '恒真／恒假' }, { value: 'compare', label: '一次比较' }], initial.kind)
    const alwaysSelect = selectInput([{ value: 'true', label: '恒真' }, { value: 'false', label: '恒假' }], initial.kind === 'always' && !initial.value ? 'false' : 'true')
    const compare = element('div', 'wd-field-row')
    const sourceSelect = selectInput([{ value: 'data', label: '节点输出' }, { value: 'text', label: '文本内容' }], initial.kind === 'compare' ? initial.source : 'text')
    const pathInput = textInput(initial.kind === 'compare' ? initial.path.join(', ') : '', '字段路径，逗号分隔；留空表示节点输出本身')
    const operatorSelect = selectInput([{ value: '==', label: '==' }, { value: '!=', label: '!=' }, { value: '>', label: '>' }, { value: '<', label: '<' }], initial.kind === 'compare' ? initial.operator : '==')
    const literalKind = selectInput([
      { value: 'string', label: '字符串' }, { value: 'number', label: '数字' },
      { value: 'boolean', label: '布尔' }, { value: 'null', label: 'None' },
    ], initial.kind === 'compare' ? initial.literal.kind : 'string')
    const literalValue = textInput(initial.kind === 'compare' && initial.literal.kind !== 'null' ? String(initial.literal.value) : '', '比较值')
    const alwaysField = field('结果', alwaysSelect)
    compare.append(field('取值对象', sourceSelect), field('字段路径（可空）', pathInput), field('运算符', operatorSelect), field('比较值类型', literalKind), field('比较值', literalValue))
    const sync = () => {
      const kind = kindSelect.value
      alwaysField.hidden = kind !== 'always'
      compare.hidden = kind !== 'compare'
      literalValue.disabled = literalKind.value === 'null'
      literalValue.placeholder = literalKind.value === 'boolean' ? 'true / false' : literalKind.value === 'number' ? '例如 3' : '比较值'
    }
    kindSelect.addEventListener('change', sync)
    literalKind.addEventListener('change', sync)
    wrapper.append(field('判断方式', kindSelect), alwaysField, compare)
    sync()
    return {
      element: wrapper,
      read() {
        if (kindSelect.value === 'always') return { ok: true, form: { kind: 'always', value: alwaysSelect.value === 'true' } }
        const path = pathInput.value.split(',').map(step => step.trim()).filter(step => step !== '')
        const source = sourceSelect.value === 'data' ? 'data' : 'text'
        const operator = operatorSelect.value as '==' | '!=' | '>' | '<'
        switch (literalKind.value) {
          case 'null':
            return { ok: true, form: { kind: 'compare', source, path, operator, literal: { kind: 'null' } } }
          case 'number': {
            const value = Number(literalValue.value.trim())
            if (!Number.isFinite(value)) return { ok: false, message: '比较值必须是数字' }
            return { ok: true, form: { kind: 'compare', source, path, operator, literal: { kind: 'number', value } } }
          }
          case 'boolean':
            return { ok: true, form: { kind: 'compare', source, path, operator, literal: { kind: 'boolean', value: literalValue.value.trim() === 'true' } } }
          default:
            return { ok: true, form: { kind: 'compare', source, path, operator, literal: { kind: 'string', value: literalValue.value } } }
        }
      },
    }
  }

  function readonlyField(label: string, value: string, hint?: string): HTMLElement {
    const wrapper = field(label, element('span', 'wd-note', value))
    if (hint) wrapper.append(element('span', 'wd-field-hint', hint))
    return wrapper
  }

  const nodeEditDialog = (() => {
    const { overlay, card } = dialogCard('node-edit', '配置节点')
    const body = element('div')
    body.dataset.nodeEditBody = ''
    const error = element('p', 'wd-error')
    error.dataset.nodeEditError = ''
    error.hidden = true
    card.append(body, error)
    const apply = textButton('应用', 'node-edit-apply', ui.buttonPrimary)
    apply.dataset.nodeEditApply = ''
    dialogActions(card, [textButton('取消', 'dialog-close'), apply])
    return { overlay, body, error, apply }
  })()

  let nodeEditCollect: (() => { edits: ScriptEdit[] } | { message: string }) | null = null
  let nodeLocalValidation = false
  const nodeEditGuard = createLatestGuard()
  let nodeEditToken = 0

  function openNodeEditDialog(nodeId: string) {
    nodeEditToken = nodeEditGuard.next()
    const script = state.orch.script
    const node = canvasSource(script).manifest?.nodes.find(item => item.id === nodeId)
    state.orch.nodeId = nodeId
    nodeEditDialog.error.hidden = true
    nodeEditDialog.body.replaceChildren()
    nodeEditCollect = null
    nodeLocalValidation = false
    nodeEditDialog.apply.disabled = true
    showDialog(nodeEditDialog.overlay)
    if (!node || !script) {
      nodeEditDialog.body.append(element('p', 'wd-empty', '这个节点不在当前图里：脚本可能刚被会话改过，重新打开再试。'))
      return
    }
    if (!script.manifest) {
      nodeEditDialog.body.append(element('p', 'wd-empty', '这份脚本超出插件的可解析范围：节点配置请通过会话修改。'))
      return
    }
    nodeEditDialog.body.append(element('p', 'wd-note', `${node.id} · ${KIND_LABEL[node.kind]}`))

    if (node.kind === 'agent') {
      const profile = textInput(node.agent?.profile ?? '', '例如 QA')
      const model = textInput(node.agent?.model ?? '', '留空 = 用档案默认模型')
      const suffix = textAreaInput(node.agent?.instructions_suffix ?? '')
      const timeout = numberInput(node.timeout)
      const attempts = numberInput(node.retry.max_attempts)
      const backoff = numberInput(node.retry.backoff, '0.1')
      nodeEditDialog.body.append(
        field('档案', profile),
        field('模型（可空）', model),
        field('追加指令', suffix),
        field('超时（秒，留空 = 不设截止）', timeout),
        field('重试次数（至少 1）', attempts),
        field('重试间隔（秒，≥ 0）', backoff),
      )
      nodeEditCollect = () => {
        const problem = editBlockedReason(script, { kind: 'agent', nodeId, profile: '', model: null, instructionsSuffix: null, timeoutSeconds: null, retry: { maxAttempts: 1, backoff: 0 } })
        if (problem) return { message: problem }
        const parsedTimeout = readTimeout(timeout)
        if (!parsedTimeout.ok) return { message: parsedTimeout.message }
        const parsedAttempts = readInteger(attempts, '重试次数', null, 1)
        if (!parsedAttempts.ok) return { message: parsedAttempts.message }
        const parsedBackoff = readNumber(backoff, '重试退避', 0, 0)
        if (!parsedBackoff.ok) return { message: parsedBackoff.message }
        if (!profile.value.trim()) return { message: '档案（profile）不能为空：agent 节点必须有可解析的档案' }
        return {
          edits: [{
            kind: 'agent', nodeId,
            profile: profile.value.trim(),
            model: model.value.trim() ? model.value.trim() : null,
            instructionsSuffix: suffix.value.trim() ? suffix.value : null,
            timeoutSeconds: parsedTimeout.value,
            retry: { maxAttempts: parsedAttempts.value, backoff: parsedBackoff.value },
          }],
        }
      }
    } else if (node.kind === 'python') {
      const timeout = numberInput(node.timeout)
      const attempts = numberInput(node.retry.max_attempts)
      const backoff = numberInput(node.retry.backoff, '0.1')
      nodeEditDialog.body.append(
        readonlyField('做什么', node.callable?.name ?? '未还原动作', '处理节点的行为由脚本里的函数体决定，只能在会话里修改'),
        field('超时（秒，留空 = 不设截止）', timeout),
        field('重试次数（至少 1）', attempts),
        field('重试间隔（秒，≥ 0）', backoff),
      )
      nodeEditCollect = () => {
        const problem = editBlockedReason(script, { kind: 'python', nodeId, timeoutSeconds: null, retry: { maxAttempts: 1, backoff: 0 } })
        if (problem) return { message: problem }
        const parsedTimeout = readTimeout(timeout)
        if (!parsedTimeout.ok) return { message: parsedTimeout.message }
        const parsedAttempts = readInteger(attempts, '重试次数', null, 1)
        if (!parsedAttempts.ok) return { message: parsedAttempts.message }
        const parsedBackoff = readNumber(backoff, '重试退避', 0, 0)
        if (!parsedBackoff.ok) return { message: parsedBackoff.message }
        return { edits: [{ kind: 'python', nodeId, timeoutSeconds: parsedTimeout.value, retry: { maxAttempts: parsedAttempts.value, backoff: parsedBackoff.value } }] }
      }
    } else if (node.kind === 'loop') {
      const loop = node.loop
      const iterations = numberInput(loop?.max_iterations ?? 1)
      const onExhausted = selectInput([{ value: 'continue', label: '继续往下走' }, { value: 'fail', label: '判为失败' }], loop?.on_exhausted ?? 'continue')
      const untilName = loop?.until ?? ''
      const untilForm = untilName ? script.predicates[untilName] : undefined
      nodeEditDialog.body.append(
        field('最大轮数（至少 1）', iterations),
        field('轮数用尽时', onExhausted),
        readonlyField('循环体', (loop?.body ?? []).join(' → ') || '（空）', '循环体由脚本决定，只能在会话里修改'),
      )
      const editor = untilForm ? predicateEditor(untilForm) : null
      if (editor) {
        nodeEditDialog.body.append(element('p', 'wd-note', `循环结束条件 ${untilName}`), editor.element)
      } else {
        nodeEditDialog.body.append(readonlyField('循环结束条件', untilName || '（未还原）', '现在读不到可调整的条件：改动请通过会话'))
      }
      nodeEditCollect = () => {
        const parsedIterations = readInteger(iterations, '最大轮数', null, 1)
        if (!parsedIterations.ok) return { message: parsedIterations.message }
        const edits: ScriptEdit[] = [{ kind: 'loop', nodeId, maxIterations: parsedIterations.value, onExhausted: onExhausted.value === 'fail' ? 'fail' : 'continue' }]
        if (editor) {
          const read = editor.read()
          if (!read.ok) return { message: read.message }
          const problem = editBlockedReason(script, { kind: 'predicate', name: untilName, form: read.form })
          if (problem) return { message: problem }
          edits.push({ kind: 'predicate', name: untilName, form: read.form })
        }
        const loopProblem = editBlockedReason(script, edits[0]!)
        if (loopProblem) return { message: loopProblem }
        return { edits }
      }
    } else {
      const combineName = node.callable?.name ?? ''
      const combineForm = combineName ? script.predicates[combineName] : undefined
      const sources = (script.manifest?.edges ?? []).filter(edge => edge.dst === node.id).map(edge => edge.src)
      nodeEditDialog.body.append(readonlyField('来源节点', sources.join('、') || '（无）', '汇合节点的来源由入边决定，只能在会话里修改'))
      const editor = combineForm ? predicateEditor(combineForm) : null
      if (editor) nodeEditDialog.body.append(element('p', 'wd-note', `结果合并方式 ${combineName}`), editor.element)
      else if (combineName) nodeEditDialog.body.append(readonlyField('结果合并方式', combineName, '现在读不到可调整的合并方式：改动请通过会话'))
      else nodeEditDialog.body.append(readonlyField('结果合并方式', '（默认：按顺序拼接文本）', '这个汇合节点没有自定义合并方式'))
      nodeEditCollect = () => {
        if (!editor) return { message: '这个汇合节点的合并方式不可调整：改动请通过会话' }
        const read = editor.read()
        if (!read.ok) return { message: read.message }
        const problem = editBlockedReason(script, { kind: 'predicate', name: combineName, form: read.form })
        if (problem) return { message: problem }
        return { edits: [{ kind: 'predicate', name: combineName, form: read.form }] }
      }
    }

    const blocked = nodeEditCollect ? (() => {
      const result = nodeEditCollect!()
      return 'message' in result ? result.message : null
    })() : '这个节点没有可编辑的项'
    nodeEditDialog.apply.disabled = blocked !== null
    nodeEditDialog.apply.title = blocked ?? ''
    if (blocked) nodeEditDialog.body.append(element('p', 'wd-card-reason', blocked))
  }

  async function submitNodeEdit() {
    if (!nodeEditCollect) return
    const token = nodeEditToken
    const result = nodeEditCollect()
    nodeLocalValidation = 'message' in result
    if ('message' in result) {
      nodeEditDialog.error.hidden = false
      nodeEditDialog.error.textContent = result.message
      return
    }
    nodeEditDialog.error.hidden = true
    for (const edit of result.edits) {
      const ok = await applyEdit(edit, nodeEditDialog.error)
      if (!ok) return
    }
    if (nodeEditGuard.isCurrent(token)) hideDialog(nodeEditDialog.overlay)
  }

  const edgeEditDialog = (() => {
    const { overlay, card } = dialogCard('edge-edit', '配置连线')
    const body = element('div')
    body.dataset.edgeEditBody = ''
    const error = element('p', 'wd-error')
    error.dataset.edgeEditError = ''
    error.hidden = true
    card.append(body, error)
    const apply = textButton('应用', 'edge-edit-apply', ui.buttonPrimary)
    apply.dataset.edgeEditApply = ''
    dialogActions(card, [textButton('取消', 'dialog-close'), apply])
    return { overlay, body, error, apply }
  })()

  let edgeEditCollect: (() => { edits: ScriptEdit[] } | { message: string }) | null = null
  const edgeEditGuard = createLatestGuard()
  let edgeEditToken = 0

  function openEdgeEditDialog(src: string, dst: string) {
    edgeEditToken = edgeEditGuard.next()
    const script = state.orch.script
    const edge = canvasSource(script).manifest?.edges.find(item => item.src === src && item.dst === dst)
    state.orch.edge = { src, dst }
    edgeEditDialog.error.hidden = true
    edgeEditDialog.body.replaceChildren()
    edgeEditCollect = null
    edgeEditDialog.apply.disabled = true
    showDialog(edgeEditDialog.overlay)
    if (!edge || !script) {
      edgeEditDialog.body.append(element('p', 'wd-empty', '这条连线不在当前图里：脚本可能刚被会话改过，重新打开再试。'))
      return
    }
    if (!script.manifest) {
      edgeEditDialog.body.append(element('p', 'wd-empty', '这份脚本超出插件的可解析范围：改动只能在会话里做。'))
      return
    }
    edgeEditDialog.body.append(element('p', 'wd-note', `${edge.src} → ${edge.dst}`))
    const form = edge.switch ? (edge.switch.default ? '默认分支' : `分支（第 ${(edge.switch.position ?? 0) + 1} 个）`) : edge.conditional ? '条件边' : '普通边'
    edgeEditDialog.body.append(readonlyField('形态', form, '边的形态与走向由脚本决定：增删边、换分支只能在会话里做'))
    const predicateName = edge.predicate ?? ''
    const predicateForm = predicateName ? script.predicates[predicateName] : undefined
    if (!predicateName) {
      edgeEditDialog.body.append(element('p', 'wd-note', '普通边没有判断条件；条件边与分支的判断条件才能调整。'))
      edgeEditCollect = () => ({ message: '普通边没有可编辑的项' })
    } else {
      const editor = predicateForm ? predicateEditor(predicateForm) : null
      if (editor) edgeEditDialog.body.append(element('p', 'wd-note', `判断条件 ${predicateName}（按名字改，所有引用它的地方一起变）`), editor.element)
      else edgeEditDialog.body.append(readonlyField('判断条件', predicateName, '现在读不到可调整的条件：改动请通过会话'))
      edgeEditCollect = () => {
        if (!editor) return { message: `判断条件 ${predicateName} 不可调整：改动请通过会话` }
        const read = editor.read()
        if (!read.ok) return { message: read.message }
        const problem = editBlockedReason(script, { kind: 'predicate', name: predicateName, form: read.form })
        if (problem) return { message: problem }
        return { edits: [{ kind: 'predicate', name: predicateName, form: read.form }] }
      }
    }
    const blocked = edgeEditCollect ? (() => {
      const result = edgeEditCollect!()
      return 'message' in result ? result.message : null
    })() : '这条连线没有可编辑的项'
    edgeEditDialog.apply.disabled = blocked !== null
    edgeEditDialog.apply.title = blocked ?? ''
    if (blocked) edgeEditDialog.body.append(element('p', 'wd-card-reason', blocked))
  }

  async function submitEdgeEdit() {
    if (!edgeEditCollect) return
    const token = edgeEditToken
    const result = edgeEditCollect()
    if ('message' in result) {
      edgeEditDialog.error.hidden = false
      edgeEditDialog.error.textContent = result.message
      return
    }
    edgeEditDialog.error.hidden = true
    for (const edit of result.edits) {
      const ok = await applyEdit(edit, edgeEditDialog.error)
      if (!ok) return
    }
    if (edgeEditGuard.isCurrent(token)) hideDialog(edgeEditDialog.overlay)
  }

  const overwriteDialog = (() => {
    const { overlay, card } = dialogCard('overwrite', '目标脚本被改过')
    const message = element('p', 'wd-note')
    message.dataset.overwriteMessage = ''
    card.append(message)
    const confirm = textButton('继续保存', 'overwrite-submit', ui.buttonPrimary)
    confirm.dataset.overwriteSubmit = ''
    dialogActions(card, [textButton('取消', 'dialog-close'), confirm])
    return { overlay, message }
  })()

  const backDialog = (() => {
    const { overlay, card } = dialogCard('back-confirm', '还有未保存的改动')
    card.append(element('p', 'wd-note', '工作副本里有还没写到目标脚本的改动。返回后这些改动留在工作副本里，不会写出去；下次进入编排页仍然在这里。'))
    const discard = textButton('不保存返回', 'back-discard')
    discard.dataset.backDiscard = ''
    const saveAndBack = textButton('保存并返回', 'back-save-and-back', ui.buttonPrimary)
    saveAndBack.dataset.backSave = ''
    dialogActions(card, [textButton('取消', 'dialog-close'), discard, saveAndBack])
    return { overlay, saveAndBack }
  })()


  function closeDialog(overlay: HTMLElement) {
    hideDialog(overlay)
    if (overlay === overwriteDialog.overlay) state.orch.backAfterSave = false
    if (overlay === directoryDialog.overlay) state.dirOnPick = null
    if (overlay === nodeEditDialog.overlay) nodeEditGuard.invalidate()
    if (overlay === edgeEditDialog.overlay) edgeEditGuard.invalidate()
  }

  function topDialog(): HTMLElement | null {
    const visible = [...root.querySelectorAll<HTMLElement>('[data-dialog]')].filter(overlay => !overlay.hidden)
    return visible.length ? visible[visible.length - 1]! : null
  }

  function closeAllDialogs() {
    for (const overlay of root.querySelectorAll<HTMLElement>('[data-dialog]')) closeDialog(overlay)
    state.dirOnPick = null
  }

  function handleAction(action: string, target: HTMLElement) {
    switch (action) {
      case 'entry-new': openNewDialog(); return
      case 'entry-refresh': void loadOverview(true); return
      case 'entry-pick-directory':
        openDirectoryPicker(state.projectDirectory, path => {
          state.projectDirectory = path
          void loadOverview(true)
        })
        return
      case 'entry-open': {
        const index = Number(target.dataset.entryIndex)
        const entry = state.overview?.entries[index]
        if (entry) void entryOpen(entry)
        return
      }
      case 'dialog-close': closeAllDialogs(); return
      case 'orch-back': requestBack(); return
      case 'orch-save': void requestSave(); return
      case 'orch-zoom-out': setOrchZoom(state.orch.zoom - 0.1); return
      case 'orch-zoom-in': setOrchZoom(state.orch.zoom + 0.1); return
      case 'orch-zoom-fit': setOrchZoom(state.orch.graph?.fitZoom() ?? 1); return
      case 'orch-reset-layout': state.orch.graph?.resetLayout(); return
      case 'orch-send':
        if (state.orch.streaming) void stopChat()
        else void submitChat()
        return
      case 'orch-retry': {
        const key = state.orch.key
        if (key) void prepareChat(key)
        return
      }
      case 'orch-thought-toggle': {
        const key = target.dataset.thought
        if (!key) return
        if (state.orch.expandedThoughts.has(key)) state.orch.expandedThoughts.delete(key)
        else state.orch.expandedThoughts.add(key)
        renderMessages()
        return
      }
      case 'orch-allow':
      case 'orch-reject': {
        const requestKey = target.dataset.orchRequest
        if (!requestKey) return
        void answerPermission(requestKey, action === 'orch-allow' ? 'allow' : 'reject', target.dataset.orchApproveTitle ?? '工具调用')
        return
      }
      case 'orch-input-submit': {
        const requestKey = target.dataset.orchInputRequest
        if (requestKey) void submitInput(requestKey)
        return
      }
      case 'orch-input-cancel': {
        const requestKey = target.dataset.orchInputRequest
        if (requestKey) void answerInput(requestKey, null)
        return
      }
      case 'graph-node':
        if (target.dataset.node) openNodeEditDialog(target.dataset.node)
        return
      case 'graph-edge': {
        const src = target.dataset.edgeSrc
        const dst = target.dataset.edgeDst
        if (src && dst) openEdgeEditDialog(src, dst)
        return
      }
      case 'node-edit-apply': void submitNodeEdit(); return
      case 'edge-edit-apply': void submitEdgeEdit(); return
      case 'overwrite-submit':
        hideDialog(overwriteDialog.overlay)
        void saveDefinition({ confirmOverwrite: true })
        return
      case 'new-path-pick': {
        openDirectoryPicker(newDialog.pathInput.value.trim(), path => {
          newDialog.pathInput.value = path
          newDialog.resetConfirmation()
        })
        return
      }
      case 'entry-delete': {
        const entry = state.overview?.entries.find(candidate => candidate.key === target.dataset.entryKey)
        if (entry) openDeleteDialog(entry)
        return
      }
      case 'delete-confirm': void confirmDelete(); return
      case 'delete-cancel':
        pendingDelete = null
        hideDialog(deleteDialog.overlay)
        return
      case 'back-discard':
        hideDialog(backDialog.overlay)
        void goBackFromOrchestrator()
        return
      case 'back-save-and-back':
        hideDialog(backDialog.overlay)
        void saveThenGoBack()
        return
      case 'new-submit': void submitNewDialog(); return
      case 'directory-go': {
        const value = directoryDialog.manual.value.trim()
        if (value) void loadDirectory(value)
        return
      }
      case 'directory-up':
        if (state.dirListing?.parent) void loadDirectory(state.dirListing.parent)
        return
      case 'directory-enter':
        if (target.dataset.path) void loadDirectory(target.dataset.path)
        return
      case 'directory-cancel':
        closeDialog(directoryDialog.overlay)
        return
      case 'directory-confirm': {
        const listing = state.dirListing
        const onPick = state.dirOnPick
        closeDialog(directoryDialog.overlay)
        if (listing && onPick) onPick(listing.path)
        return
      }
      default: return
    }
  }

  root.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]')
    if (target) handleAction(target.dataset.action ?? '', target)
  }, { signal: context.signal })

  root.addEventListener('input', event => {
    const target = event.target as HTMLElement
    if (nodeLocalValidation && target.closest('[data-node-edit-body]') && nodeEditCollect) {
      const result = nodeEditCollect()
      nodeLocalValidation = 'message' in result
      nodeEditDialog.error.hidden = !nodeLocalValidation
      nodeEditDialog.error.textContent = 'message' in result ? result.message : ''
    }
    if (target.matches('[data-orch-input-free]') || target.matches('[data-orch-input-note]')) {
      const requestKey = target.closest<HTMLElement>('[data-orch-input-card]')?.dataset.orchInputCard
      const index = Number((target as HTMLInputElement).dataset.orchInputQ)
      const input = state.orch.inputs.find(item => item.requestKey === requestKey)
      if (!requestKey || !input || Number.isNaN(index)) return
      const draft = draftFor(requestKey, input.questions)
      if (target.matches('[data-orch-input-free]')) draft.free[index] = (target as HTMLInputElement).value
      else draft.notes[index] = (target as HTMLInputElement).value
      return
    }
    if (target.matches('[data-orch-input]')) {
      if (!isEntry) renderComposer()
    }
  }, { signal: context.signal })

  root.addEventListener('change', event => {
    const target = event.target as HTMLElement
    if (target.matches('[data-orch-input-pick]')) {
      const requestKey = target.closest<HTMLElement>('[data-orch-input-card]')?.dataset.orchInputCard
      const index = Number((target as HTMLInputElement).dataset.orchInputQ)
      const input = state.orch.inputs.find(item => item.requestKey === requestKey)
      const question = input?.questions[index]
      if (!requestKey || !input || !question || Number.isNaN(index)) return
      const draft = draftFor(requestKey, input.questions)
      const value = (target as HTMLInputElement).value
      if (question.multiSelect) {
        const picked = new Set(draft.picks[index] ?? [])
        if ((target as HTMLInputElement).checked) picked.add(value)
        else picked.delete(value)
        draft.picks[index] = [...picked]
      } else {
        draft.picks[index] = (target as HTMLInputElement).checked ? [value] : []
      }
      return
    }
    if (target.matches('[data-orch-mode]')) {
      void changeChatMode((target as HTMLSelectElement).value)
    }
  }, { signal: context.signal })

  root.addEventListener('keydown', event => {
    const target = event.target as HTMLElement
    if (!target.matches('[data-orch-input]')) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void submitChat()
    }
  }, { signal: context.signal })

  window.addEventListener('keydown', event => {
    const top = topDialog()
    if (!top) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeDialog(top)
    } else if (event.key === 'Tab') {
      const candidates = dialogFocusables(top)
      const first = candidates[0], last = candidates.at(-1)
      const focused = document.activeElement
      if (!first || !candidates.includes(focused as HTMLElement) || focused === (event.shiftKey ? first : last)) {
        event.preventDefault()
        event.stopPropagation()
        focusDialog(top, (event.shiftKey ? last : first) ?? null)
      }
    }
  }, { capture: true, signal: context.signal })
  window.addEventListener('focusin', event => {
    const top = topDialog()
    if (top && event.target instanceof Node && !top.contains(event.target)) focusDialog(top)
  }, { capture: true, signal: context.signal })


  root.append(
    ...(isEntry
      ? [entryView, newDialog.overlay, directoryDialog.overlay]
      : [orchestratorView, directoryDialog.overlay, nodeEditDialog.overlay, edgeEditDialog.overlay, overwriteDialog.overlay, backDialog.overlay]),
  )
  render()

  if (isEntry) {
    void loadOverview()
  } else {
    const initialKey = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('key')
    if (initialKey && SCRIPT_KEY_PATTERN.test(initialKey)) {
      openOrchestrator(initialKey)
    } else {
      location.hash = AGENT_WORKFLOW_HASH
    }
  }

  context.signal.addEventListener('abort', restoreDialogIsolation, { once: true })
  context.signal.addEventListener('abort', stopChatPoll)
  context.signal.addEventListener('abort', stopPreviewTimers)
  window.addEventListener('resize', fillViewport, { signal: context.signal })
  const fillObserver = new ResizeObserver(fillViewport)
  const fillTarget = scrollContainer()
  if (fillTarget) fillObserver.observe(fillTarget)

  return () => {
    nodeEditGuard.invalidate()
    edgeEditGuard.invalidate()
    stopChatPoll()
    stopPreviewTimers()
    fillObserver.disconnect()
    restoreDialogIsolation()
    dialogOpeners.clear()
    root.remove()
    styleElement.remove()
  }
}
