// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { ui, type ObservedUiMountContext } from '../../../../../framework/client/ui/src/contracts/ui.js'
import type { AgentCategory, AgentConfigurationController, AgentUiAdapterContext, AgentUiStartup } from './contract.js'
import { routeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-routing'
import type { ConfigurationPort } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export interface SummarySection { title: string; rows: Array<{ label: string; value: string }> }
export function mountNativeSummary(container: HTMLElement, context: ObservedUiMountContext, options: { target: string; categories: AgentCategory[]; supportedCategories?: AgentCategory[]; port?: Pick<ConfigurationPort,'categories'|'nativeOnly'|'unavailableReason'>; onCategoryChange?(category: AgentCategory): void; renderCategory?(container: HTMLElement, category: AgentCategory, cwd?: string): boolean; read?: () => Promise<Partial<Record<AgentCategory, SummarySection[]>>>; readCategory?: (category: AgentCategory, cwd?: string, fresh?: boolean) => Promise<Partial<Record<AgentCategory, SummarySection[]>>> }): AgentConfigurationController {
  if (!options.read && !options.readCategory) throw new Error('原生配置读取接口未提供')
  const abort = new AbortController(); context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  let category: AgentCategory = 'agent', loaded = false, busy = false, readError: string | undefined, data: Partial<Record<AgentCategory, SummarySection[]>> = {}
  const categoryLoaded = new Set<AgentCategory>(), categoryBusy = new Set<AgentCategory>(), categoryErrors = new Map<AgentCategory,string>()
  const readTimes=new Map<AgentCategory,string>();let cwd:string|undefined,epoch=0,forceFresh=false
  container.className = ui.section; container.dataset.nativeSummary = ''
  const nav = document.createElement('nav'), body = document.createElement('section'), reload = document.createElement('button'), header = document.createElement('header'), targetNote = document.createElement('p')
  const errorPanel = document.createElement('div'), errorMessage = document.createElement('p'), retry = document.createElement('button'), stale = document.createElement('p')
  errorPanel.dataset.summaryError = ''; errorMessage.setAttribute('role', 'alert'); retry.type = 'button'; retry.className = ui.button; retry.textContent = '重试读取'; errorPanel.append(errorMessage, retry)
  stale.dataset.summaryStale = ''; stale.className = ui.note; stale.setAttribute('role', 'status'); stale.textContent = '上次读取'
  nav.className = ui.actions; reload.className = ui.button; reload.textContent = '读取配置'; reload.type = 'button'
  header.className = ui.actions; targetNote.className = ui.note; targetNote.textContent = options.target; header.append(targetNote, reload)
  const style = document.createElement('style')
  style.textContent = '[data-native-summary]{display:flex;flex-direction:column;gap:var(--ui-space-1);height:100%;min-height:0}'
  style.textContent += '[data-native-summary]>header{align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:0;margin:0}'
  style.textContent += '[data-native-summary]>header p{flex:1;min-width:0;margin:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;color:var(--ui-color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
  style.textContent += '[data-native-summary]>nav{border-bottom:1px solid var(--ui-color-divider);padding:0;gap:2px}'
  style.textContent += '[data-native-summary]>nav button{border:1px solid transparent;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:var(--ui-space-1) var(--ui-space-2)}'
  style.textContent += '[data-native-summary]>nav button:hover{color:var(--ui-color-text)}'
  style.textContent += '[data-native-summary]>nav button[aria-pressed=true]{color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary);font-weight:600}'
  style.textContent += '[data-native-summary]>section{flex:1;min-height:0;overflow:auto;display:grid;align-content:start;gap:var(--ui-space-2)}'
  style.textContent += '[data-native-summary]>section>section{border:1px solid var(--ui-color-border)}'
  style.textContent += '[data-native-summary] dl{display:grid;grid-template-columns:minmax(120px,max-content) minmax(0,1fr);gap:calc(var(--ui-space-1) / 2) var(--ui-space-2);margin:calc(var(--ui-space-1) / 2) 0;padding:0;background:transparent}'
  style.textContent += '[data-native-summary] dt{font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary)}'
  style.textContent += '[data-native-summary] dd{margin:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-text);min-width:0;overflow-wrap:anywhere}'
  style.textContent += '[data-native-summary] [data-summary-error]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap;background:var(--ui-color-danger-soft);color:var(--ui-color-danger);padding:var(--ui-space-2);border-radius:var(--ui-radius)}[data-native-summary] [data-summary-error] p{flex:1;min-width:0;overflow-wrap:anywhere;margin:0}[data-native-summary] [data-summary-stale]{margin:0;color:var(--ui-color-warning)}[data-native-summary] [hidden]{display:none!important}'
  container.append(style, header, nav, errorPanel, stale, body)
  const supported = options.port ? (item: AgentCategory) => routeConfiguration(options.port!, item).kind !== 'empty' : undefined
  const draw = () => {
    nav.replaceChildren(...(['agent','model','skill','mcp','hook','plugin'] as AgentCategory[]).map(item => {
      const button = document.createElement('button'); button.type = 'button'; button.className = ui.button; button.textContent = item === 'mcp' ? 'MCP' : item[0].toUpperCase()+item.slice(1); button.disabled = (supported ? !supported(item) : !(options.supportedCategories ?? options.categories).includes(item)) || (!options.readCategory && busy); button.setAttribute('aria-pressed',String(item===category)); button.addEventListener('click',()=>{if(options.onCategoryChange)options.onCategoryChange(item);else{category=item;draw()}},{signal:abort.signal}); return button
    }))
    body.replaceChildren()
    const reading = options.readCategory ? categoryBusy.has(category) : busy
    const error = options.readCategory ? categoryErrors.get(category) : readError
    const hasData = options.readCategory ? categoryLoaded.has(category) : loaded
    reload.disabled = retry.disabled = reading
    reload.textContent = reading ? '读取中…' : '读取配置'
    errorPanel.hidden = !error; errorMessage.textContent = error ?? ''; stale.hidden = !hasData
    stale.textContent=(error||reading?'上次结果 · ':'读取时间 · ')+(readTimes.get(category)??'')
    if (hasData && options.renderCategory?.(body, category, cwd)) return
    for (const section of data[category] ?? []) {
      const card = document.createElement('section'); card.className = ui.section; const title = document.createElement('h3'); title.textContent = section.title; card.append(title)
      const list = document.createElement('dl')
      for (const row of section.rows) { const label=document.createElement('dt'), value=document.createElement('dd');label.textContent=row.label;value.textContent=row.value;value.style.overflowWrap='anywhere';list.append(label,value) }
      card.append(list);body.append(card)
    }
    if (!body.childElementCount && !error) {const text=document.createElement('p');text.className=ui.note;text.textContent=reading?'正在读取当前类别的原生配置…':hasData?'当前类别没有原生配置条目。':'读取当前用户的原生配置。';body.append(text)}
  }
  const load = async (fresh=false) => {
    fresh ||= forceFresh;forceFresh=false
    const owner = category
    const generation=epoch,directory=cwd
    if (abort.signal.aborted || (options.readCategory ? categoryBusy.has(owner) || !options.categories.includes(owner) : busy)) return
    if (options.readCategory) categoryBusy.add(owner); else busy=true
    draw()
    try {
      const result=options.readCategory?await options.readCategory(owner,directory,fresh):await options.read!()
      if(abort.signal.aborted||generation!==epoch)return
      readTimes.set(owner,new Date().toISOString())
      if(options.readCategory){if(!Array.isArray(result[owner]))throw new Error('原生分类配置未返回');data[owner]=result[owner];categoryLoaded.add(owner);categoryErrors.delete(owner)}else{data=result;loaded=true;readError=undefined}
    } catch(error) {
      if(!abort.signal.aborted&&generation===epoch){const message=`读取失败：${failureMessage(error)}`;if(options.readCategory)categoryErrors.set(owner,message);else readError=message}
    } finally {if(generation===epoch){busy=false;categoryBusy.delete(owner);if(!abort.signal.aborted)draw()}}
  }
  reload.addEventListener('click',()=>void load(true),{signal:abort.signal});retry.addEventListener('click',()=>void load(true),{signal:abort.signal});draw()
  return {invalidate(){++epoch;forceFresh=true;data={};loaded=false;busy=false;readError=undefined;categoryLoaded.clear();categoryBusy.clear();categoryErrors.clear();readTimes.clear();draw()},setWorkingDirectory(value){if(cwd===value)return;cwd=value;++epoch;data={};loaded=false;busy=false;readError=undefined;categoryLoaded.clear();categoryBusy.clear();categoryErrors.clear();readTimes.clear();draw()},activate(){if(options.readCategory?!categoryLoaded.has(category):!loaded)void load()},selectCategory(value){category=value;draw();if(options.readCategory?!categoryLoaded.has(category):!loaded)void load()},hasDrafts:()=>false,isBusy:()=>options.readCategory?false:busy,getTargetLabel:()=>options.target,dispose(){abort.abort();container.replaceChildren()}}
}
export async function nativeStartup(context: AgentUiAdapterContext, adapterId: string, instanceId: string | undefined, launchLabel: string): Promise<AgentUiStartup> {
  const response = await context.terminal<{ context: {cwd:string;terminals:Array<{id:string;name:string}>;selectedTerminal?:string;mode:string;hostname:string;user:string} }>({ action:'terminal.list' })
  const value = response.context
  return {cwd:value.cwd,terminals:value.terminals,selectedTerminal:value.selectedTerminal,launchLabel,hint:`在选定终端中运行 ${launchLabel.replace(/^启动\s*/,'')}。`,chooseDirectory:cwd=>context.terminal({action:'terminal.choose-directory',cwd:cwd??value.cwd}),selectTerminal:async terminal=>{await context.terminal({action:'terminal.select',terminal})},launch:input=>context.terminal({action:'terminal.launch',adapterId,...(instanceId?{instanceId}:{}),...input})}
}
