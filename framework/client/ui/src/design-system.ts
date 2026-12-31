// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { defaultUiPalette, uiPaletteDeclarations, uiPaletteOverrideCss } from './contracts/theme-palettes.js'

export const designSystemCss = `
.framework-attentions{display:grid;gap:var(--ui-space-inner);padding:var(--ui-space-inner) var(--ui-block-padding-x)}.framework-attentions:empty{display:none}

:root{
${uiPaletteDeclarations(defaultUiPalette, 'light')}
--ui-font-family-workspace:var(--ui-font-family);--ui-font-size-workspace:14px;--ui-font-size-workspace-table:13px;
--ui-font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;--ui-font-family-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;
--ui-font-size-h1:clamp(2rem,6vw,4rem);--ui-font-size-h2:1.25rem;--ui-font-size-h3:1rem;--ui-font-size-body:14px;--ui-font-size-note:13px;--ui-font-size-caption:12px;--ui-font-size-eyebrow:11px;--ui-font-size-navigation:13px;--ui-font-size-project-toolbar:13px;
--ui-remote-slate:var(--ui-color-remote-slate);--ui-remote-slate-soft:var(--ui-color-remote-slate-soft);--ui-remote-indigo:var(--ui-color-remote-indigo);--ui-remote-indigo-soft:var(--ui-color-remote-indigo-soft);--ui-remote-teal:var(--ui-color-remote-teal);--ui-remote-teal-soft:var(--ui-color-remote-teal-soft);--ui-remote-amber:var(--ui-color-remote-amber);--ui-remote-amber-soft:var(--ui-color-remote-amber-soft);--ui-remote-rose:var(--ui-color-remote-rose);--ui-remote-rose-soft:var(--ui-color-remote-rose-soft);--ui-remote-emerald:var(--ui-color-remote-emerald);--ui-remote-emerald-soft:var(--ui-color-remote-emerald-soft);
--ui-space-1:8px;--ui-space-2:12px;--ui-space-3:16px;
--ui-space-block:16px;--ui-space-inner:12px;
--ui-block-padding-y:24px;--ui-block-padding-x:24px;--ui-card-padding:18px;
--ui-border-block:1px solid var(--ui-color-border-block);
--ui-radius:9px;--ui-radius-card:12px;--ui-radius-block:16px;
}
:root[data-theme='dark']{${uiPaletteDeclarations(defaultUiPalette, 'dark')}
--ui-font-family-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;
}
${uiPaletteOverrideCss()}
:root.theme-switching,:root.theme-switching *,:root.theme-switching *::before,:root.theme-switching *::after{transition:none!important}
.ui-form{display:grid;gap:var(--ui-space-2)}.ui-field{display:grid;gap:5px;font-size:var(--ui-font-size-note);font-weight:500;color:var(--ui-color-text-secondary)}.ui-field input,.ui-field select,.ui-field textarea{font:inherit;color:var(--ui-color-text);background:var(--ui-color-surface);min-height:32px;padding:5px 11px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);transition:border-color .15s ease}.ui-field input:not([readonly]):not(:disabled):hover,.ui-field select:not(:disabled):hover,.ui-field textarea:not([readonly]):not(:disabled):hover{border-color:var(--ui-color-ring)}.ui-field input[readonly],.ui-field textarea[readonly],.ui-field input:disabled,.ui-field select:disabled,.ui-field textarea:disabled{color:var(--ui-color-text-disabled);-webkit-text-fill-color:var(--ui-color-text-disabled);background:var(--ui-color-control-disabled);border-color:var(--ui-color-border);cursor:not-allowed}.ui-actions{display:flex;gap:var(--ui-space-1);align-items:center;flex-wrap:wrap}.ui-note,.ui-empty{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);line-height:1.55}.ui-note.error{color:var(--ui-color-danger)}.ui-section{padding:var(--ui-space-3);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
.ui-split{display:grid;grid-template-columns:minmax(0,2fr) minmax(240px,1fr);gap:var(--ui-space-block)}.ui-split-main,.ui-split-side{display:grid;align-content:start;gap:var(--ui-space-block);min-width:0}.ui-split-side{border-left:1px solid var(--ui-color-divider);padding-left:var(--ui-space-block)}@media(max-width:760px){.ui-split{grid-template-columns:minmax(0,1fr)}.ui-split-side{border-left:0;border-top:1px solid var(--ui-color-divider);padding-left:0;padding-top:var(--ui-space-block)}}
.ui-button,.ui-button-primary,.ui-button-secondary,.ui-button-danger{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-size:var(--ui-font-size-note);font-weight:500;min-height:32px;padding:4px 14px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text);cursor:pointer;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease}.ui-button:hover{border-color:var(--ui-color-ring);background:var(--ui-color-fill)}.ui-button-primary{background:var(--ui-color-primary);border-color:var(--ui-color-primary);color:var(--ui-color-surface)}.ui-button-primary:hover{background:var(--ui-color-primary-hover);border-color:var(--ui-color-primary-hover)}.ui-button-secondary{background:var(--ui-color-primary-soft);border-color:transparent;color:var(--ui-color-primary-deep)}.ui-button-secondary:hover{background:var(--ui-color-primary-faint)}.ui-button-danger{background:var(--ui-color-surface);border-color:var(--ui-color-border-strong);color:var(--ui-color-danger)}.ui-button-danger:hover{background:var(--ui-color-danger-soft);border-color:var(--ui-color-danger)}.ui-button:disabled,.ui-button-primary:disabled,.ui-button-secondary:disabled,.ui-button-danger:disabled{cursor:not-allowed;background:var(--ui-color-control-disabled);border-color:var(--ui-color-border);color:var(--ui-color-text-disabled);opacity:1}.ant-btn-primary:disabled,.ant-btn-primary.ant-btn-disabled,.ant-btn-default:disabled,.ant-btn-default.ant-btn-disabled{background:var(--ui-color-control-disabled);border-color:var(--ui-color-border);color:var(--ui-color-text-disabled);opacity:1;box-shadow:none}:root[data-theme='dark'] .ant-btn-primary:not(:disabled):not(.ant-btn-disabled):not(.ant-btn-background-ghost):not(.ant-btn-variant-outlined):not(.ant-btn-variant-text):not(.ant-btn-variant-link){color:var(--ui-color-surface)}.ui-list{display:grid;gap:var(--ui-space-inner)}.ui-stack{display:grid;gap:var(--ui-space-inner);justify-items:start}.ui-stack>.ui-list,.ui-stack>.ui-section,.ui-stack>.ui-table{justify-self:stretch}.ui-stack>p{margin:0}.ui-table{width:100%;border-collapse:collapse;font-size:var(--ui-font-size-note);font-variant-numeric:tabular-nums}.ui-table th{text-align:left;font-size:var(--ui-font-size-caption);font-weight:600;color:var(--ui-color-muted);background:var(--ui-color-table-header);padding:9px 14px;border-bottom:1px solid var(--ui-color-border);white-space:nowrap}.ui-table td{padding:11px 14px;border-bottom:1px solid var(--ui-color-divider)}.ui-table tbody tr{cursor:pointer}.ui-table tbody tr:hover{background:var(--ui-color-primary-faint)}
.ui-stack dl,.ui-section dl,.ui-form dl,.settings-content dl:not(.team-facts){display:grid;grid-template-columns:minmax(132px,max-content) minmax(0,1fr);gap:8px 16px;margin:8px 0;padding:12px 14px;background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius);font-size:var(--ui-font-size-note);align-items:baseline;justify-self:stretch}.ui-stack dt,.ui-section dt,.ui-form dt,.settings-content dl:not(.team-facts) dt{color:var(--ui-color-muted);font-weight:500}.ui-stack dd,.ui-section dd,.ui-form dd,.settings-content dl:not(.team-facts) dd{margin:0;color:var(--ui-color-text);font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);min-width:0;overflow-wrap:anywhere}
.ui-stack details>summary,.ui-section details>summary,.ui-form details>summary,.plugin-market details>summary,.settings-layout nav details>summary{list-style:none;display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;font-weight:500;color:var(--ui-color-text-secondary)}.ui-stack details>summary::-webkit-details-marker,.ui-section details>summary::-webkit-details-marker,.ui-form details>summary::-webkit-details-marker,.plugin-market details>summary::-webkit-details-marker,.settings-layout nav details>summary::-webkit-details-marker{display:none}.ui-stack details>summary::before,.ui-section details>summary::before,.ui-form details>summary::before,.plugin-market details>summary::before,.settings-layout nav details>summary::before{content:'›';display:inline-flex;align-items:center;justify-content:center;flex:none;inline-size:var(--ui-space-3);block-size:var(--ui-space-3);font-size:15px;line-height:1;color:var(--ui-color-muted);transition:transform .16s ease}.ui-stack details[open]>summary::before,.ui-section details[open]>summary::before,.ui-form details[open]>summary::before,.plugin-market details[open]>summary::before,.settings-layout nav details[open]>summary::before{transform:rotate(90deg)}
.ui-stack>.ui-split,.ui-stack>.ui-panel-head,.ui-stack>details{justify-self:stretch}
[hidden]{display:none!important}
.ui-node-input{background:var(--ui-color-primary);box-shadow:var(--ui-shadow-glow-primary)}
.ui-node-thinking{background:var(--ui-color-warning);box-shadow:var(--ui-shadow-glow-warning)}
.ui-node-output{background:var(--ui-color-success);box-shadow:var(--ui-shadow-glow-success)}
.ui-node-tool{background:var(--ui-color-info);box-shadow:var(--ui-shadow-glow-info)}
.ui-node-unknown{background:var(--ui-color-faint)}
.ui-msg-kind{flex:none;font-size:var(--ui-font-size-caption);font-weight:700;padding:1px 7px;border-radius:var(--ui-radius);white-space:nowrap;background:var(--ui-color-fill);color:var(--ui-color-muted)}
.ui-kind-input{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.ui-kind-thinking{background:var(--ui-color-warning-soft);color:var(--ui-color-warning)}
.ui-kind-output{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.ui-kind-tool{background:var(--ui-color-info-soft);color:var(--ui-color-info)}
.ui-kind-unknown{background:var(--ui-color-fill);color:var(--ui-color-muted)}
.ui-msg-title{font-weight:700;font-size:var(--ui-font-size-note);color:var(--ui-color-text);white-space:nowrap}
.ui-msg-preview{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ui-color-muted);font-size:var(--ui-font-size-note)}
.ui-msg-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--ui-font-size-note);line-height:1.55;color:var(--ui-color-text);max-height:280px;overflow-y:auto}
.ui-msg-body-mono{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption)}
.ui-search-input{font:inherit;font-size:var(--ui-font-size-note);padding:6px 10px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text);min-width:180px}
.ui-mark{background:var(--ui-color-warning-soft);border-radius:2px}
.ui-turn-head{padding-top:10px;margin-top:2px;border-top:1px solid var(--ui-color-divider);font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-muted)}
.ui-turn-head:first-child{padding-top:0;border-top:0;margin-top:0}
.ui-msg-copy{flex:none;font:inherit;font-size:var(--ui-font-size-caption);padding:2px 8px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-muted);cursor:pointer}
.ui-chip{font:inherit;font-size:var(--ui-font-size-caption);font-weight:700;padding:3px 10px;border:1px solid var(--ui-color-border);border-radius:999px;background:var(--ui-color-surface);color:var(--ui-color-muted);cursor:pointer}
.ui-chip-on-primary{background:var(--ui-color-primary-soft);border-color:transparent;color:var(--ui-color-primary-deep)}
.ui-chip-on-warning{background:var(--ui-color-warning-soft);border-color:transparent;color:var(--ui-color-warning)}
.ui-chip-on-success{background:var(--ui-color-success-soft);border-color:transparent;color:var(--ui-color-success)}
.ui-chip-on-info{background:var(--ui-color-info-soft);border-color:transparent;color:var(--ui-color-info)}
.ui-chip-on-neutral{background:var(--ui-color-fill);border-color:transparent;color:var(--ui-color-text-secondary)}
.ui-dialog{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:var(--ui-color-workspace-overlay);z-index:1000}.ui-dialog-card{display:grid;gap:var(--ui-space-inner);width:min(420px,calc(100% - 2 * var(--ui-block-padding-x)));min-width:0;padding:var(--ui-block-padding-y) var(--ui-block-padding-x);background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-block);box-shadow:var(--ui-shadow-block)}.ui-dialog-card h3{margin:0}.ui-dialog-card p{margin:0;color:var(--ui-color-text-secondary);min-width:0;overflow-wrap:anywhere}.ui-dialog-card .ui-actions{justify-content:flex-end;min-width:0}
.ui-dialog-wide{width:min(760px,calc(100% - 2 * var(--ui-block-padding-x)));max-height:calc(100% - 2 * var(--ui-block-padding-y));overflow:auto;align-content:start}
.ui-dialog-head{display:flex;gap:var(--ui-space-2);align-items:center;justify-content:space-between}
.ui-dialog-foot{display:flex;gap:var(--ui-space-1);justify-content:flex-end;flex-wrap:wrap}
.ui-panel-head{display:flex;gap:var(--ui-space-2);align-items:center;justify-content:space-between;flex-wrap:wrap}
.ui-toolbar-end{display:flex;gap:var(--ui-space-1);align-items:center;justify-content:flex-end;flex-wrap:wrap;width:100%}
.ui-session-head{display:flex;gap:var(--ui-space-2);align-items:flex-start;justify-content:space-between}.ui-session-head p{margin:0;min-width:0;overflow-wrap:anywhere;font-weight:600;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ui-status{flex:none;font-size:var(--ui-font-size-caption);font-weight:700;padding:2px 9px;border-radius:999px;white-space:nowrap;background:var(--ui-color-fill);color:var(--ui-color-muted)}
.ui-status-synced{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.ui-status-syncing{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.ui-status-unreported{background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}
.ui-status-unknown{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
.ui-verdict{flex:none;font-size:var(--ui-font-size-caption);font-weight:700;padding:2px 9px;border-radius:999px;white-space:nowrap;background:var(--ui-color-fill);color:var(--ui-color-muted)}
.ui-verdict-caused{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.ui-verdict-partial{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.ui-verdict-none{background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}
.ui-verdict-undetermined{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
.ui-tag{flex:none;font-size:var(--ui-font-size-caption);font-weight:700;padding:1px 7px;border-radius:var(--ui-radius);white-space:nowrap;background:var(--ui-color-fill);color:var(--ui-color-muted)}
.ui-tag-evidence{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.ui-tag-local{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.ui-tag-muted{background:var(--ui-color-fill);color:var(--ui-color-faint)}
.ui-line-list{display:grid;gap:0;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);line-height:1.5;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);overflow:auto;max-height:420px}
.ui-line-row{display:flex;align-items:baseline;gap:var(--ui-space-1);min-width:max-content;padding:1px var(--ui-space-1)}
.ui-line-gutter{flex:none;width:5em;text-align:right;color:var(--ui-color-faint);user-select:none}
.ui-line-body{flex:none;white-space:pre;color:var(--ui-color-text)}
.ui-svg-icon{display:inline-block;flex:none;vertical-align:middle}
.ui-icon-tile{display:inline-grid;place-items:center;flex:none;border-radius:8px;color:var(--ui-tile-tone,var(--ui-color-primary));background:color-mix(in srgb,var(--ui-tile-tone,var(--ui-color-primary)) 12%,transparent);border:1px solid color-mix(in srgb,var(--ui-tile-tone,var(--ui-color-primary)) 22%,transparent)}
.ui-mono-tile{display:inline-grid;place-items:center;flex:none;border-radius:7px;font-weight:700;letter-spacing:-.02em;color:var(--ui-color-avatar-text);background:var(--ui-tile-tone,var(--ui-color-primary));user-select:none}
.ui-pill{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:550;white-space:nowrap;background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}
.ui-pill[data-dot="true"]::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.ui-pill[data-tone="ok"]{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.ui-pill[data-tone="warn"]{background:var(--ui-color-warning-soft);color:var(--ui-color-warning)}
.ui-pill[data-tone="err"]{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
.ui-pill[data-tone="info"]{background:var(--ui-color-info-soft);color:var(--ui-color-info)}
.ui-pill[data-tone="acc"]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.ui-count-badge{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;padding:0 7px;border-radius:999px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);color:var(--ui-color-muted);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.ui-filter-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 11px;border-radius:8px;border:1px solid var(--ui-color-border-strong);background:var(--ui-color-surface);color:var(--ui-color-text);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap;transition:border-color .15s ease,background-color .15s ease}
.ui-filter-chip:hover{border-color:var(--ui-color-ring);background:var(--ui-color-fill)}
.ui-filter-chip[data-dashed="true"]{border-style:dashed;color:var(--ui-color-text-secondary)}
.ui-filter-chip .ui-chip-k{color:var(--ui-color-muted)}
.ui-seg{display:inline-flex;align-items:center;padding:3px;border-radius:9px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);gap:2px}
.ui-seg>button{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:26px;padding:0 11px;border:0;border-radius:6px;background:transparent;color:var(--ui-color-muted);font:inherit;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .15s ease,color .15s ease,box-shadow .15s ease}
.ui-seg>button:hover{color:var(--ui-color-text)}
.ui-seg>button[aria-pressed="true"],.ui-seg>button[aria-selected="true"]{background:var(--ui-color-surface);color:var(--ui-color-text);font-weight:600;box-shadow:var(--ui-shadow-block)}
.ui-table-card{background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden}
.ui-overflow-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--ui-color-muted);cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease}
.ui-overflow-btn:hover{background:var(--ui-color-fill);color:var(--ui-color-text);border-color:var(--ui-color-border)}
.ui-overflow-btn[data-bordered="true"]{border-color:var(--ui-color-border-strong);background:var(--ui-color-surface);width:32px;height:32px}
.ui-switch{position:relative;display:inline-flex;align-items:center;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--ui-color-border-strong);cursor:pointer;transition:background-color .16s ease;flex:none}
.ui-switch::after{content:'';width:16px;height:16px;border-radius:50%;background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);transition:transform .16s ease}
.ui-switch[aria-checked="true"]{background:var(--ui-color-primary)}
.ui-switch[aria-checked="true"]::after{transform:translateX(16px)}
.ui-switch:disabled{opacity:.5;cursor:not-allowed}
`
