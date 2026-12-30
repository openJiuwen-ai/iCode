// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { ui } from '../../../../../framework/client/ui/src/contracts/ui.js'

export interface HookViewEntry { id: string; name: string; event: string; action: string; matcher?: string; source: string; state: string; trust?: string; details?: Record<string, unknown>; readOnly?: boolean }
export function mountHookEntries(container: HTMLElement, options: { entries: HookViewEntry[]; signal: AbortSignal; selected?: string; note: string; events?: string[]; select?(id: string): void; edit?: { add(): void; fields(container: HTMLElement, id: string): void; remove(id: string): void; error(message: string): void } }) {
  const doc = container.ownerDocument
  container.replaceChildren(); container.dataset.hookEntries = ''; container.dataset.wide = ''
  const style = doc.createElement('style'); style.textContent = '[data-hook-entries]{display:grid;gap:var(--ui-space-2)}[data-hook-tools]{display:flex;gap:var(--ui-space-2);flex-wrap:wrap;align-items:center}[data-hook-tools] input{flex:1 1 200px;min-width:0}[data-hook-tools] input,[data-hook-tools] select{color:var(--ui-color-text);box-sizing:border-box;background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:8px var(--ui-space-2)}[data-hook-tools] input:focus,[data-hook-tools] select:focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}[data-hook-layout]{display:grid;grid-template-columns:minmax(200px,30%) minmax(0,1fr);gap:var(--ui-space-3);min-height:0}[data-hook-list]{display:grid;gap:2px;align-content:start;min-width:0;border-right:1px solid var(--ui-color-divider);padding-right:var(--ui-space-2)}[data-hook-list] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;gap:calc(var(--ui-space-1) / 2);text-align:left;white-space:normal;overflow-wrap:anywhere;border:1px solid transparent;border-left:3px solid transparent;border-radius:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2)}[data-hook-list] button:hover{background:var(--ui-color-surface-sunken)}[data-hook-list] [aria-current=true]{background:var(--ui-color-primary-faint);border-left-color:var(--ui-color-primary);color:var(--ui-color-text)}[data-hook-list] small{color:var(--ui-color-muted);font-size:var(--ui-font-size-caption)}[data-hook-list] .hook-action-preview{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}[data-hook-detail]{display:grid;gap:var(--ui-space-1);min-width:0;align-content:start;padding-right:var(--ui-space-1)}[data-hook-detail] h4{margin:0 0 var(--ui-space-1);font-size:var(--ui-font-size-body);font-weight:600;overflow-wrap:anywhere}[data-hook-detail] p{margin:0;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);overflow-wrap:anywhere}[data-hook-detail] pre{margin:var(--ui-space-1) 0 0;padding:var(--ui-space-2);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);overflow:auto}[data-hook-detail] textarea{min-height:120px!important;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-note);background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);box-sizing:border-box;width:100%}[data-hook-detail] label{min-width:0}[data-hook-detail] .ui-field input,[data-hook-detail] .ui-field select{background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:8px var(--ui-space-2);box-sizing:border-box}@media(max-width:760px){[data-hook-layout]{grid-template-columns:minmax(0,1fr)}[data-hook-list]{border-right:0;border-bottom:1px solid var(--ui-color-divider);padding-right:0;padding-bottom:var(--ui-space-2);max-height:220px;overflow:auto}}'
  const tools = doc.createElement('div'); tools.dataset.hookTools = ''
  const search = doc.createElement('input'); search.placeholder = '搜索 Hook'; search.setAttribute('aria-label', '搜索 Hook')
  const filter = doc.createElement('select'); filter.setAttribute('aria-label', '筛选 Hook 事件')
  for (const event of ['', ...new Set(options.entries.map(item => item.event))]) { const opt = doc.createElement('option'); opt.value = event; opt.textContent = event || '全部事件'; filter.append(opt) }
  tools.append(search, filter)
  const button = (label: string, action: () => void) => { const control = doc.createElement('button'); control.type = 'button'; control.className = ui.button; control.textContent = label; control.addEventListener('click', action, { signal: options.signal }); return control }
  if (options.edit) tools.append(button('＋ 添加 Hook', () => attempt(() => options.edit!.add())))
  const note = doc.createElement('p'); note.className = ui.note; note.textContent = options.note
  const layout = doc.createElement('div'); layout.dataset.hookLayout = ''
  const list = doc.createElement('div'); list.dataset.hookList = ''; const detail = doc.createElement('section'); detail.dataset.hookDetail = ''
  layout.append(list, detail); container.append(style, tools, note, layout)
  let selected = options.selected ?? options.entries[0]?.id
  const attempt = (action: () => void) => { try { action() } catch (error) { options.edit?.error(failureMessage(error)) } }
  const drawDetail = () => {
    detail.replaceChildren(); const entry = options.entries.find(item => item.id === selected)
    if (!entry) { detail.textContent = options.entries.length ? '选择一条 Hook 查看详情' : '此范围没有可展示的 Hook'; return }
    const title = doc.createElement('h4'); title.textContent = entry.name; detail.append(title)
    if(!options.edit||entry.readOnly){const badge=doc.createElement('span');badge.dataset.readOnly='';badge.className=ui.note;badge.textContent='只读';const header=doc.createElement('header');header.style.display='flex';header.style.alignItems='center';header.style.gap='var(--ui-space-1)';header.append(title,badge);detail.append(header)}
    for (const [label, value] of [['触发事件', entry.event], ['执行动作', entry.action], ['匹配条件', entry.matcher ?? '未设置'], ['来源', entry.source], ['状态', entry.state], ...(entry.trust ? [['信任', entry.trust]] : [])]) { const p = doc.createElement('p'); p.textContent = `${label}：${value}`; detail.append(p) }
    if (!options.edit || entry.readOnly) { if (entry.details) { const pre = doc.createElement('pre'); pre.textContent = JSON.stringify(entry.details, null, 2); pre.style.whiteSpace = 'pre-wrap'; detail.append(pre) }; return }
    options.edit.fields(detail, entry.id)
    const remove = button('删除此条', () => { remove.hidden = true; const confirm = button('确认删除此条 Hook', () => options.edit!.remove(entry.id)); detail.append(confirm) }); detail.append(remove)
  }
  const draw = () => {
    const entries = options.entries.filter(item => (!filter.value || item.event === filter.value) && `${item.name} ${item.event} ${item.action} ${item.source}`.toLocaleLowerCase().includes(search.value.toLocaleLowerCase()))
    list.replaceChildren(...entries.map(entry => {
      const control = button(entry.name, () => { selected = entry.id; options.select?.(entry.id); draw() })
      control.setAttribute('aria-current', String(selected === entry.id))
      const event = doc.createElement('small')
      event.textContent = `${entry.event} · ${entry.state}`
      const action = doc.createElement('small')
      action.className = 'hook-action-preview'
      action.textContent = entry.action.replace(/\s+/g, ' ').trim()
      action.title = entry.action
      control.append(event, action)
      return control
    }))
    if (!entries.length) list.textContent = options.entries.length ? '没有匹配的 Hook' : '暂无 Hook'
    drawDetail()
  }
  search.addEventListener('input', draw, { signal: options.signal }); filter.addEventListener('change', draw, { signal: options.signal }); draw()
}
