// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const da: Record<string, string> = {
  metaStrip: 'da-meta-strip',
  metaChip: 'da-meta-chip',
  statGrid: 'da-stat-grid',
  statCard: 'da-stat-card',
  statValue: 'da-stat-value',
  statLabel: 'da-stat-label',
  detailSplit: 'da-detail-split',
  detailAside: 'da-detail-aside',
  detailViewer: 'da-detail-viewer',
  detailBody: 'da-detail-body',
  objSwitch: 'da-obj-switch',
  entryList: 'da-entry-list',
  entryItem: 'da-entry-item',
  entryItemOff: 'da-entry-item-off',
  entryNo: 'da-entry-no',
  entryKind: 'da-entry-kind',
  entryPreview: 'da-entry-preview',
  subHead: 'da-sub-head',
  subItem: 'da-sub-item',
  viewerBar: 'da-viewer-bar',
  hitNav: 'da-hit-nav',
  msgFlow: 'da-msg-flow',
  msgRow: 'da-msg-row',
  msgRowFocus: 'da-msg-row-focus',
  msgDot: 'da-msg-dot',
  msgKindRow: 'da-msg-kind-row',
  msgTime: 'da-msg-time',
  msgRest: 'da-msg-rest',
  msgRestBody: 'da-msg-rest-body',
  bodyToggle: 'da-body-toggle',
  toolBlock: 'da-tool-block',
  toolBlockHead: 'da-tool-block-head',
  scrubber: 'da-scrubber',
  scrubDot: 'da-scrub-dot',
  scrubDotOn: 'da-scrub-dot-on',
  markFocus: 'da-mark-focus',
  block: 'da-block',
  overviewHead: 'da-overview-head',
  overviewTitle: 'da-overview-title',
  collapse: 'da-collapse',
  metaGrid: 'da-meta-grid',
  metaCaption: 'da-meta-caption',
  metaRow: 'da-meta-row',
  metaName: 'da-meta-name',
  metaValue: 'da-meta-value',
  copy: 'da-copy',
  detailHead: 'da-detail-head',
  detailTitle: 'da-detail-title',
  detailOps: 'da-detail-ops',
  detailFilters: 'da-detail-filters',
  msgTitle: 'da-msg-title',
  toTop: 'da-to-top',
  syncAlert: 'da-sync-alert',
  pager: 'da-pager',
  pageJump: 'da-page-jump',
  filterInput: 'da-filter-input',
  back: 'da-back',
  statDot: 'da-stat-dot',
  chipTonePrimary: 'da-chip-tone-primary',
  chipToneInfo: 'da-chip-tone-info',
  searchGroup: 'da-search-group',
  statsPanel: 'da-stats-panel',
  statsWindows: 'da-stats-windows',
  statsDims: 'da-stats-dims',
  statsDim: 'da-stats-dim',
  statsDimHead: 'da-stats-dim-head',
  statsRow: 'da-stats-row',
  statsUserTable: 'da-stats-user-table',
}

const detailCss = `.da-detail-split{display:grid;grid-template-columns:clamp(150px,20%,220px) minmax(0,1fr);gap:var(--ui-space-1);align-items:start}
@media(max-width:1100px){.da-detail-split{grid-template-columns:minmax(0,1fr)}}
.da-detail-aside{display:grid;gap:6px;min-width:0;position:sticky;top:0;max-height:80vh;overflow:auto}
.da-detail-viewer{position:relative;display:grid;gap:var(--ui-space-2);min-width:0}
.da-meta-strip{display:flex;gap:var(--ui-space-1);flex-wrap:wrap;align-items:center}
.da-meta-chip{display:inline-flex;gap:6px;align-items:baseline;padding:4px 10px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface)}
.da-meta-chip>span:first-child{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
.da-meta-chip>span:last-child{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-note);font-variant-numeric:tabular-nums}
.da-stat-grid{display:grid;grid-template-columns:repeat(8,1fr);gap:var(--ui-space-1)}
.da-stat-grid[hidden]{display:none}
.da-stat-grid>.ui-note{grid-column:1/-1;margin:0}
@media(max-width:900px){.da-stat-grid{grid-template-columns:repeat(4,1fr)}}
.da-stat-card{display:grid;gap:2px;padding:10px 12px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface)}
.da-stat-value{font-size:var(--ui-font-size-h3);font-weight:700;font-family:var(--ui-font-family-mono)}
.da-stat-label{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
.da-obj-switch{display:flex;gap:6px;flex-wrap:wrap}
.da-entry-list{display:grid;gap:2px}
.da-entry-item,.da-sub-item{display:flex;gap:6px;align-items:baseline;width:100%;text-align:left;padding:4px 6px;border:1px solid transparent;border-radius:var(--ui-radius);background:none;font:inherit;font-size:var(--ui-font-size-note);cursor:pointer;color:var(--ui-color-text);min-width:0}
.da-entry-item:hover,.da-sub-item:hover{background:var(--ui-color-fill)}
.da-entry-item[aria-current="true"],.da-sub-item[aria-current="true"]{border-color:var(--ui-color-primary);background:var(--ui-color-primary-faint)}
.da-entry-item-off{opacity:.45}
.da-entry-no{flex:none;min-width:2em;text-align:right;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);color:var(--ui-color-faint)}
.da-entry-kind{flex:none;font-size:var(--ui-font-size-caption);font-weight:700}
.da-entry-preview{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ui-color-muted)}
.da-sub-head{margin-top:var(--ui-space-1);font-size:var(--ui-font-size-caption);font-weight:700;color:var(--ui-color-muted)}
.da-viewer-bar{display:flex;gap:var(--ui-space-1);align-items:center;flex-wrap:wrap;min-width:0}
.da-hit-nav{display:inline-flex;gap:4px;align-items:center;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
.da-hit-nav>button{font:inherit;padding:1px 6px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text);cursor:pointer}
.da-hit-nav>button:hover{border-color:var(--ui-color-ring)}
.da-msg-flow{position:relative;width:90%;margin-inline:auto;display:grid;gap:var(--ui-space-1);padding-left:14px}
.da-msg-flow::before{content:'';position:absolute;left:7px;top:8px;bottom:8px;width:2px;border-radius:1px;background:linear-gradient(to bottom,var(--ui-color-primary-soft),var(--ui-color-divider) 55%,transparent)}
.da-msg-row{position:relative;display:grid;grid-template-columns:18px minmax(0,1fr);gap:var(--ui-space-1);padding:6px 0;min-width:0;border-radius:var(--ui-radius)}
.da-msg-dot{width:12px;height:12px;border-radius:999px;border:2px solid var(--ui-color-surface);background:var(--ui-color-fill);margin-top:4px;box-shadow:var(--ui-shadow-card, var(--ui-shadow-block))}
.da-msg-dot.ui-node-input{background:var(--ui-color-primary)}
.da-msg-dot.ui-node-thinking{background:var(--ui-color-warning)}
.da-msg-dot.ui-node-output{background:var(--ui-color-success)}
.da-msg-dot.ui-node-tool{background:var(--ui-color-info, var(--ui-color-primary))}
.da-msg-dot.ui-node-unknown{background:var(--ui-color-faint)}
.da-msg-row-focus{background:var(--ui-color-primary-faint);outline:1px solid var(--ui-color-ring);animation:ui-pulse-ring .9s cubic-bezier(.16,1,.3,1) 1}
@keyframes ui-pulse-ring{0%{box-shadow:0 0 0 0 var(--ui-color-ring)}70%{box-shadow:0 0 0 8px transparent}100%{box-shadow:0 0 0 0 transparent}}
@media(prefers-reduced-motion:reduce){.da-msg-row-focus{animation:none}.da-msg-rest{transition:none}}
.da-msg-kind-row{display:flex;gap:var(--ui-space-1);align-items:baseline;flex-wrap:wrap;min-width:0}
.da-msg-time{margin-left:auto;flex:none;font-size:var(--ui-font-size-caption);color:var(--ui-color-faint);font-family:var(--ui-font-family-mono);font-variant-numeric:tabular-nums}
.da-msg-rest{display:grid;grid-template-rows:0fr;transition:grid-template-rows .25s cubic-bezier(.16,1,.3,1)}
.da-msg-rest.is-open{grid-template-rows:1fr}
.da-msg-rest>div{overflow:hidden;min-height:0}
.da-body-toggle{background:none;border:0;padding:2px 0;font:inherit;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);cursor:pointer;text-align:left}
.da-body-toggle:hover{color:var(--ui-color-text)}
.da-tool-block{border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken);overflow:hidden;min-width:0}
.da-tool-block>section+section{border-top:1px solid var(--ui-color-divider)}
.da-tool-block>section>:not(.da-tool-block-head){padding:0 10px 8px}
.da-tool-block-head{padding:4px 10px;font-size:var(--ui-font-size-caption);font-weight:700;color:var(--ui-color-muted);text-transform:uppercase;letter-spacing:.04em}
.da-scrubber{display:none;position:absolute;right:0;top:8px;bottom:8px;width:14px}
@media(min-width:1280px){.da-scrubber{display:block}}
.da-scrubber::before{content:'';position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--ui-color-divider)}
.da-scrub-dot{position:absolute;left:50%;transform:translate(-50%,-50%);width:7px;height:7px;border-radius:999px;border:0;background:var(--ui-color-faint);opacity:.5;cursor:pointer;padding:0}
.da-scrub-dot:hover{opacity:.9}
.da-scrub-dot-on{background:var(--ui-color-primary);opacity:1;box-shadow:0 0 0 2px var(--ui-color-primary-soft)}
.da-mark-focus{box-shadow:0 0 0 1px var(--ui-color-warning)}
.da-block{display:grid;gap:var(--ui-space-2);padding:16px 20px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);min-width:0}
.da-detail-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:2px 0 4px}
.da-detail-top>strong{font-size:16px;font-weight:650;letter-spacing:-.01em}
.da-detail-top>.ui-note{margin-left:auto}
.da-overview-head{display:flex;gap:var(--ui-space-1);align-items:center;justify-content:space-between}
.da-overview-title{font-weight:700;font-size:var(--ui-font-size-h3)}
.da-collapse{flex:none;background:none;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:2px 10px;font:inherit;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);cursor:pointer}
.da-collapse:hover{color:var(--ui-color-text);border-color:var(--ui-color-ring)}
.da-meta-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px;min-width:0}
.da-meta-grid[hidden]{display:none}
@media(max-width:900px){.da-meta-grid{grid-template-columns:1fr}}
.da-meta-caption{grid-column:1/-1;font-size:var(--ui-font-size-caption);font-weight:700;color:var(--ui-color-muted)}
.da-meta-row{display:flex;gap:6px;align-items:baseline;min-width:0}
.da-meta-name{flex:none;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
.da-meta-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--ui-font-size-note)}
.da-copy{flex:none;border:0;background:none;font:inherit;font-size:var(--ui-font-size-caption);color:var(--ui-color-primary);cursor:pointer;padding:0 2px}
.da-detail-head{display:flex;gap:var(--ui-space-1);align-items:center;justify-content:space-between;flex-wrap:wrap}
.da-detail-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--ui-font-size-h3)}
.da-detail-ops,.da-detail-exports[open]{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.da-detail-exports summary{cursor:pointer}
.da-overview-head~.da-meta-strip{gap:var(--ui-space-3)}
.da-overview-head~.da-meta-strip .da-meta-chip{padding:0;border:0;background:transparent}
.da-overview-head~.da-stat-grid{gap:0;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface)}
.da-overview-head~.da-stat-grid>.da-stat-card{border:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2)}
.da-detail-filters{display:flex;min-width:0}
.da-msg-title{min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis}
.da-back{flex:none;width:32px;height:32px;padding:0;border-radius:999px;font-size:var(--ui-font-size-h3);line-height:1;display:inline-flex;align-items:center;justify-content:center}
.da-meta-chip.da-chip-tone-primary{background:var(--ui-color-primary-soft);border-color:transparent}
.da-meta-chip.da-chip-tone-primary>span:last-child{color:var(--ui-color-primary-deep)}
.da-meta-chip.da-chip-tone-info{background:var(--ui-color-info-soft, var(--ui-color-primary-soft));border-color:transparent}
.da-meta-chip.da-chip-tone-info>span:last-child{color:var(--ui-color-info, var(--ui-color-primary-deep))}
.da-overview-head~.da-stat-grid .da-stat-label{display:flex;align-items:center;gap:4px}
.da-stat-dot{flex:none;width:8px;height:8px;border-radius:999px;background:var(--ui-color-faint)}
.da-stat-dot.ui-node-input{background:var(--ui-color-primary)}
.da-stat-dot.ui-node-thinking{background:var(--ui-color-warning)}
.da-stat-dot.ui-node-output{background:var(--ui-color-success)}
.da-stat-dot.ui-node-tool{background:var(--ui-color-info, var(--ui-color-primary))}
.da-stat-dot.ui-node-unknown{background:var(--ui-color-faint)}
.da-to-top{position:fixed;right:20px;bottom:20px;z-index:40;padding:8px 14px;border:1px solid var(--ui-color-border);border-radius:999px;background:var(--ui-color-surface);color:var(--ui-color-text);font:inherit;font-size:var(--ui-font-size-caption);cursor:pointer;box-shadow:var(--ui-shadow-card, var(--ui-shadow-block))}
.da-to-top:hover{border-color:var(--ui-color-ring);color:var(--ui-color-primary)}
.da-detail-body{overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable}
.da-msg-flow .ui-msg-body{overflow-wrap:anywhere;max-height:280px;overflow-y:auto}
.da-msg-rest-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow-y:auto}
.da-detail .da-viewer-bar{gap:var(--ui-space-2);flex:1}
.da-detail .da-search-group{margin-left:auto;display:flex;gap:var(--ui-space-1);align-items:center;min-width:0}
.da-detail .ui-chip,.da-detail .da-hit-nav>button{height:30px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center}
.da-detail .ui-search-input{height:30px;box-sizing:border-box;line-height:1;border-radius:999px}
.da-detail-continue{height:30px;min-height:30px;padding:0 12px;font-size:12.5px;border-radius:8px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center}
.da-detail-continue[hidden]{display:none}
.da-detail .da-hit-nav>button{border-radius:999px}`

export const ensureDetailStyles = (host: HTMLElement): void => {
  if (host.querySelector(`#${host.id}-detail-styles`)) return
  const style = host.ownerDocument.createElement('style')
  style.id = `${host.id}-detail-styles`
  style.textContent = detailCss
  host.append(style)
}

const listCss = `.da-sync-alert{flex:none;background:none;border:1px solid var(--ui-color-warning);border-radius:8px;padding:0 10px;height:32px;display:inline-flex;align-items:center;font:inherit;font-size:12.5px;font-weight:550;color:var(--ui-color-warning);cursor:pointer}
.da-sync-alert:hover{background:var(--ui-color-warning-soft)}
.da-btn-ico{display:inline-flex;align-items:center;flex:none;color:var(--ui-color-muted)}
.da-page .ui-section{border-radius:var(--ui-radius-card);background:var(--ui-color-surface);padding:0;border:var(--ui-border-block);box-shadow:var(--ui-shadow-block);overflow:hidden}
.da-page .ui-list{gap:16px}
.da-pager{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:0;padding:10px 16px;border-top:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}
.da-pager>span{margin-right:auto;font-size:12px;color:var(--ui-color-muted);font-variant-numeric:tabular-nums}
.da-pager .ui-button{height:30px;min-height:30px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;font-size:12.5px;border-radius:8px}
.da-page-jump{width:68px;height:30px;box-sizing:border-box;padding:0 8px;font:inherit;font-size:12.5px;line-height:1;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);color:var(--ui-color-text);font-variant-numeric:tabular-nums}
.da-page .da-filter-input{height:32px;box-sizing:border-box;padding:0 10px;font:inherit;font-size:13px;line-height:1;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);color:var(--ui-color-text)}
.da-page .da-filter-input:focus{outline:none;border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft)}
.da-page .ui-form .ui-button,.da-page .ui-form .ui-button-primary{height:30px;min-height:30px;padding:0 12px;font-size:12.5px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;border-radius:8px}
.da-stats-panel{display:grid;gap:var(--ui-space-2);padding:16px 18px;border-bottom:1px solid var(--ui-color-divider);border-radius:0;background:var(--ui-color-surface-sunken)}
.da-stats-panel[hidden]{display:none}
.da-stats-windows{display:flex;gap:6px;flex-wrap:wrap}
.da-stats-panel .ui-chip{height:28px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center}
.da-stats-panel .da-stat-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
@media(max-width:900px){.da-stats-panel .da-stat-grid{grid-template-columns:repeat(2,1fr)}}
.da-stats-panel .da-stat-card{display:grid;gap:4px;padding:14px 16px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
.da-stats-panel .da-stat-value{font-size:24px;font-weight:650;letter-spacing:-.02em;font-family:var(--ui-font-family-mono);font-variant-numeric:tabular-nums}
.da-stats-panel .da-stat-label{font-size:12px;color:var(--ui-color-muted)}
.da-stats-dims{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--ui-space-2)}
@media(max-width:900px){.da-stats-dims{grid-template-columns:1fr}}
.da-stats-dim{display:grid;gap:2px;align-content:start}
.da-stats-dim-head{font-size:var(--ui-font-size-caption);font-weight:700;color:var(--ui-color-muted)}
.da-stats-row{font-size:var(--ui-font-size-note);color:var(--ui-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.da-stats-user-table{font-size:var(--ui-font-size-note)}
.da-list-root{display:flex;flex-direction:column;gap:12px;min-width:0}
.da-list-root>p:empty{display:none}
.da-summary-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.da-summary-row>p{margin:0;margin-right:auto;font-size:13px;color:var(--ui-color-muted)}
.da-page .ui-section>.da-card-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;padding:14px 18px;border-bottom:1px solid var(--ui-color-divider)}
.da-page .ui-section>.da-card-fresh{display:block;padding:7px 18px;font-size:12px;color:var(--ui-color-muted);border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface-sunken)}
.da-page .ui-section>.da-card-fresh:empty{display:none}
.da-page .ui-section>.da-card-body{padding:0;gap:0}
.da-page .ui-section strong,.da-page .ui-note{overflow-wrap:anywhere}
.da-toolbar-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}
.da-query-wrap{position:relative;flex:0 1 256px;min-width:180px;display:flex;align-items:center}
.da-search-ico{position:absolute;left:10px;display:inline-flex;align-items:center;color:var(--ui-color-muted);pointer-events:none}
.da-page .da-query-input{width:100%;padding-left:30px}
.da-toolbar-spacer{flex:1 1 auto}
.da-toolbar-bar .ui-button,.da-toolbar-bar .ui-button-secondary,.da-toolbar-bar .ui-button-primary{height:32px;min-height:32px;padding:0 11px;font-size:13px;font-weight:550;border-radius:8px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.da-filter-toggle[aria-expanded="true"],.da-filter-toggle[data-active="true"],.da-stats-toggle[aria-expanded="true"]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);border-color:transparent;font-weight:600}
.da-filter-toggle[aria-expanded="true"] .da-btn-ico,.da-filter-toggle[data-active="true"] .da-btn-ico,.da-stats-toggle[aria-expanded="true"] .da-btn-ico{color:inherit}
.da-filter-form{display:flex;flex-direction:column;gap:10px;padding:12px 16px;background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider)}
.da-filter-form[hidden]{display:none}
.da-filter-dimensions,.da-filter-footer,.da-date-range{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.da-filter-dimensions>div{flex:1 1 160px;min-width:140px;max-width:250px}
.da-page .da-filter-dimensions .da-filter-input{width:100%}
.da-filter-footer{padding-top:8px;border-top:1px solid var(--ui-color-divider)}
.da-date-range{margin-right:auto}
.da-date-range label{display:flex;align-items:center;gap:6px;color:var(--ui-color-muted);font-size:12px}
.da-table-wrap{width:100%;overflow-x:auto}
.da-records-table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px;margin:0}
.da-records-table th{background:var(--ui-color-table-header);color:var(--ui-color-muted);font-size:12px;font-weight:550;text-align:left;padding:0 14px;height:36px;border-bottom:1px solid var(--ui-color-divider);white-space:nowrap}
.da-records-table th.da-col-num{text-align:right}
.da-records-table td{padding:0 14px;height:52px;border-bottom:1px solid var(--ui-color-divider);vertical-align:middle;color:var(--ui-color-text);white-space:nowrap}
.da-records-table tbody tr{cursor:pointer;transition:background-color .12s ease}
.da-records-table tbody tr:hover td{background:var(--ui-color-primary-faint)}
.da-records-table tbody tr:last-child td{border-bottom:0}
.da-cell-session{display:grid;gap:2px;min-width:200px;max-width:440px}
.da-cell-title{font-weight:550;color:var(--ui-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.da-cell-title.is-muted{color:var(--ui-color-muted);font-weight:400}
.da-cell-sub-row{display:flex;align-items:center;gap:6px;min-width:0}
.da-cell-continued{font-size:var(--ui-font-size-caption);color:var(--ui-color-text);white-space:nowrap}
.da-cell-sub{font-family:var(--ui-font-family-mono);font-size:11.5px;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.da-cell-agent{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;font-size:11px;font-weight:550;background:var(--ui-color-surface-sunken);color:var(--ui-color-muted);border:1px solid var(--ui-color-divider);flex:none}
.da-cell-pill{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:500;background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap}
.da-cell-user{display:inline-flex;align-items:center;gap:8px;white-space:nowrap}
.da-cell-av{width:22px;height:22px;border-radius:50%;display:inline-grid;place-items:center;font-size:11px;font-weight:650;background:var(--da-av-bg, var(--ui-color-avatar-1));color:var(--ui-color-avatar-text);flex:none}
.da-cell-av::before{content:attr(data-initial)}
.da-cell-tokens{text-align:right;font-family:var(--ui-font-family-mono);font-size:12.5px;font-variant-numeric:tabular-nums;color:var(--ui-color-text-secondary);white-space:nowrap}
.da-cell-tokens.is-empty{color:var(--ui-color-faint)}
.da-cell-time{font-variant-numeric:tabular-nums;color:var(--ui-color-muted);font-size:12.5px;white-space:nowrap}
.da-cell-stage{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:550;background:var(--ui-color-success-soft);color:var(--ui-color-success);white-space:nowrap}
.da-cell-stage::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.da-selection-badge{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:600;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);white-space:nowrap}
.da-selection-badge[hidden]{display:none}
.da-empty-state{display:grid;justify-items:center;text-align:center;gap:8px;padding:48px 24px}
.da-empty-ico{width:46px;height:46px;border-radius:14px;display:grid;place-items:center;background:var(--ui-color-surface);border:1px solid var(--ui-color-border);box-shadow:var(--ui-shadow-card);color:var(--ui-color-primary);margin-bottom:8px;position:relative}
.da-empty-ico::before,.da-empty-ico::after{content:'';position:absolute;inset:-8px;border-radius:18px;border:1px dashed var(--ui-color-border-strong);opacity:.65;pointer-events:none}
.da-empty-ico::after{inset:-17px;border-radius:24px;opacity:.32}
.da-empty-title{margin:0;font-size:14px;font-weight:600;color:var(--ui-color-text)}
.da-date-range .da-filter-input{width:150px}
.da-summary-row[hidden]{display:none}
.da-page .ui-section>.da-card-head[hidden]{display:none}
.da-page .ui-section>.da-card-fresh[hidden],.da-page .ui-section>.da-card-fresh:empty{display:none}
.da-toolbar-meta{font-size:12px;color:var(--ui-color-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px;font-variant-numeric:tabular-nums}
.da-col-session{width:40%;max-width:0}
.da-export-formats:not([hidden]){display:flex;align-items:center;gap:var(--ui-space-1)}
.da-export-formats summary{cursor:pointer}
.da-stats-panel{max-height:42vh;overflow:auto}
.da-detail strong[title]{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.da-cell-model{font-family:var(--ui-font-family-mono);font-size:12.5px;color:var(--ui-color-text-secondary);white-space:nowrap}
.da-cell-model.is-empty{color:var(--ui-color-faint)}
.da-cell-ops{text-align:right;white-space:nowrap}
.da-continue-btn{height:26px;min-height:26px;padding:0 10px;font-size:12px;border-radius:6px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center}
.da-continue-modal-host{display:contents}
.da-cell-stage.is-cloud{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}

.da-personal .da-cell-session{max-width:clamp(220px,36vw,620px)}
.da-personal .da-stats-panel .da-stat-grid{grid-template-columns:repeat(2,1fr)}
.da-personal .da-stats-dims{grid-template-columns:repeat(4,1fr)}
@media(max-width:900px){.da-personal .da-stats-dims{grid-template-columns:repeat(2,1fr)}}
@media(max-width:600px){.da-personal .da-stats-dims{grid-template-columns:1fr}}
@media(max-width:640px){.da-date-range{width:100%}.da-date-range label{flex:1;min-width:0}.da-date-range .da-filter-input{width:100%;min-width:0}}`

export const ensureListStyles = (host: HTMLElement): void => {
  if (host.querySelector(`#${host.id}-list-styles`)) return
  const style = host.ownerDocument.createElement('style')
  style.id = `${host.id}-list-styles`
  style.textContent = listCss
  host.append(style)
}
