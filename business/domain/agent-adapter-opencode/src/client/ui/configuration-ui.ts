// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { mountConfigurationSaveFeedback } from '@icode-teams/plugin-sdk/ui/agent'
import { checkConfigurationSave } from '@icode-teams/plugin-sdk/ui/agent'
import { mountHookEntries } from '@icode-teams/plugin-sdk/ui/agent'
import { pathTooltip } from '@icode-teams/plugin-sdk/ui/agent'
import { createFeedback } from '@icode-teams/plugin-sdk/ui/agent'
import { applyEdits, modify } from 'jsonc-parser'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type { AgentCategory, AgentUiAdapterContext, AgentConfigurationController, AgentDraftCounts } from '@icode-teams/plugin-sdk/ui/agent'
import { savedConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { parseOpenCodeConfiguration, validateOpenCodeConfiguration, type OpenCodeCategory, type OpenCodeConfiguration } from '../configuration-contract.js'
export function mountOpenCodeConfiguration(container: HTMLElement, context: AgentUiAdapterContext, nativeMount: (panel: HTMLElement, dirty: (value: boolean) => void, select: (category: AgentCategory) => void) => AgentConfigurationController): AgentConfigurationController {
  const abort = new AbortController(); context.signal.addEventListener('abort', () => abort.abort(), {once: true})
  const doc = container.ownerDocument
  container.dataset.openCodeConfiguration = ''; container.className = ui.section
  const tabs = doc.createElement('nav'); tabs.className = ui.actions; tabs.setAttribute('aria-label', '配置类型')
  const nativePanel = doc.createElement('div'), panel = doc.createElement('div'); nativePanel.style.minHeight = '0'; nativePanel.style.flex = '1'
  panel.innerHTML = `<header class="${ui.actions}"><p data-root class="${ui.note}"></p><button data-reload type="button" class="${ui.button}">读取配置</button></header><p data-description class="${ui.note}"></p><div data-workspace><aside data-resources></aside><section data-editor><header data-editor-heading><h4 data-title></h4><span data-read-only hidden></span></header><p data-source class="${ui.note}"></p><div data-fields></div><details open><summary>原生配置文件</summary><label class="${ui.field}">配置内容<textarea data-content rows="18" aria-label="OpenCode 原生配置文件内容" spellcheck="false"></textarea></label><p data-validation class="${ui.note}" role="status"></p></details><div data-editor-actions class="${ui.actions}"><button data-save type="button" class="${ui.buttonPrimary}">保存到当前 Agent</button><button data-discard type="button" class="${ui.button}">放弃修改</button></div></section></div><p data-feedback class="${ui.note}" role="status"></p>`
  const style = doc.createElement('style'); style.textContent = `[data-open-code-configuration]{height:100%;min-height:0;display:flex;flex-direction:column;gap:0}[data-open-code-configuration] [hidden]{display:none!important}[data-open-code-configuration] [data-agent-categories]{display:none!important}[data-open-code-configuration]>div{min-height:0;overflow:auto;flex:1}[data-open-code-configuration]>div:last-of-type{display:flex;flex-direction:column;gap:var(--ui-space-1)}[data-open-code-configuration]>nav{border-bottom:1px solid var(--ui-color-divider);padding:var(--ui-space-2) 0;gap:2px}[data-open-code-configuration]>nav button{border:1px solid transparent;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:var(--ui-space-1) var(--ui-space-2)}[data-open-code-configuration]>nav button:hover{color:var(--ui-color-text)}[data-open-code-configuration]>nav button[aria-pressed=true]{color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary);background:transparent;font-weight:600}[data-open-code-configuration] header{display:flex;justify-content:space-between;align-items:center;gap:var(--ui-space-2);padding:0;margin:0}[data-open-code-configuration] header [data-root]{flex:1;min-width:0;margin:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;color:var(--ui-color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}[data-open-code-configuration] [data-workspace]{display:grid;grid-template-columns:240px minmax(0,1fr);gap:var(--ui-space-3);flex:1;min-height:0;overflow:hidden}[data-open-code-configuration] [data-editor]{min-width:0;overflow:auto;padding-right:var(--ui-space-1)}[data-open-code-configuration] [data-editor-actions]{position:sticky;bottom:0;padding:var(--ui-space-2) 0;background:var(--ui-color-surface);border-top:1px solid var(--ui-color-divider);justify-content:flex-end}[data-open-code-configuration] [data-resources]{border-right:1px solid var(--ui-color-divider);padding-right:var(--ui-space-2);display:flex;flex-direction:column;gap:2px;overflow:auto}[data-open-code-configuration] [data-resources] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;text-align:left;gap:calc(var(--ui-space-1) / 2);white-space:normal;overflow-wrap:anywhere;border:1px solid transparent;border-left:3px solid transparent;border-radius:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2)}[data-open-code-configuration] [data-resources] button:hover{background:var(--ui-color-surface-sunken)}[data-open-code-configuration] [data-resources] button[aria-pressed=true]{border-left-color:var(--ui-color-primary);background:var(--ui-color-primary-faint);color:var(--ui-color-text)}[data-open-code-configuration] [data-resources] small{display:block;color:var(--ui-color-muted)}[data-open-code-configuration] p{overflow-wrap:anywhere;margin:var(--ui-space-1) 0}[data-open-code-configuration] [data-title]{font-size:var(--ui-font-size-h3);font-weight:700;color:var(--ui-color-text);overflow-wrap:anywhere}[data-open-code-configuration] [data-source]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-muted);min-width:0;margin:calc(var(--ui-space-1) / 2) 0;overflow-wrap:anywhere;white-space:normal}[data-open-code-configuration] [data-fields]{display:flex;flex-wrap:wrap;gap:var(--ui-space-2)}[data-open-code-configuration] [data-fields] label{flex:1;min-width:180px}[data-open-code-configuration] .ui-field input,[data-open-code-configuration] .ui-field select{background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:9px var(--ui-space-2);box-sizing:border-box;width:100%}[data-open-code-configuration] .ui-field input:focus,[data-open-code-configuration] .ui-field select:focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}[data-open-code-configuration] input,[data-open-code-configuration] select,[data-open-code-configuration] textarea{box-sizing:border-box;width:100%}[data-open-code-configuration] [data-content]{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-note);line-height:1.6;height:clamp(250px,35vh,420px);min-height:250px;resize:vertical;white-space:pre;tab-size:2;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);background:var(--ui-color-surface);color:var(--ui-color-text)}[data-open-code-configuration] details{background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius);padding:var(--ui-space-2);margin-top:var(--ui-space-2)}[data-open-code-configuration] summary{cursor:pointer;font-size:var(--ui-font-size-note);font-weight:600;color:var(--ui-color-text-secondary)}@media(max-width:760px){[data-open-code-configuration] [data-workspace]{grid-template-columns:minmax(0,1fr)}}@media(max-width:520px){[data-open-code-configuration] [data-workspace]{display:flex;flex-direction:column;overflow:auto;flex-shrink:0}[data-open-code-configuration] [data-resources]{max-height:180px;overflow:auto;border-right:0;border-bottom:1px solid var(--ui-color-divider)}}`
  style.textContent += '[data-open-code-configuration] [data-editor-heading]{justify-content:flex-start;flex-wrap:wrap}[data-open-code-configuration] [data-editor-heading] h4{margin:0}[data-open-code-configuration] [data-read-only]{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);background:var(--ui-color-surface-sunken);padding:2px var(--ui-space-1);border-radius:var(--ui-radius)}[data-open-code-configuration] [data-validation]:empty{display:none}'
  container.append(tabs, nativePanel, panel, style)
  style.textContent += '[data-open-code-configuration] [data-draft-badge]{display:inline-flex;justify-self:start;padding:0 calc(var(--ui-space-1) / 2);border-radius:var(--ui-radius);background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:var(--ui-font-size-caption);font-weight:600}'
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector)!
  const text = get<HTMLTextAreaElement>('[data-content]')
  let category: AgentCategory = 'agent', current: AgentFileDocument | undefined, inventory: OpenCodeConfiguration | undefined, busy = false, nativeDirty = false
  let currentBinding:string|undefined
  const drafts = new Map<string, {document: AgentFileDocument; content: string; category: OpenCodeCategory; binding: string}>()
  const draftCounts = (): AgentDraftCounts => {
    const counts: AgentDraftCounts = {}
    for (const {category:owner} of drafts.values()) counts[owner]=(counts[owner]??0)+1
    return counts
  }
  function paintDrafts() {
    for (const control of panel.querySelectorAll<HTMLElement>('[data-draft-file]')) {
      const pending=drafts.has(control.dataset.draftFile!)
      let badge=control.querySelector<HTMLElement>('[data-draft-badge]')
      if(!badge){badge=doc.createElement('span');badge.dataset.draftBadge='';badge.textContent='草稿';control.append(badge)}
      badge.hidden=!pending;badge.textContent=pending?'草稿':'';control.dataset.draftCount=String(Number(pending))
    }
  }
  const dirty = () => {paintDrafts();context.setDirty(nativeDirty || drafts.size > 0)}
  const feedback = createFeedback(message => {get('[data-feedback]').dataset.details='';get('[data-feedback]').textContent = message}, abort.signal)
  const saveFeedback = mountConfigurationSaveFeedback(get('[data-editor-actions]'),abort.signal)
  pathTooltip(get('[data-feedback]'),()=>get('[data-feedback]').dataset.details??'',abort.signal)
  const button = (label: string, action: () => void) => { const control = doc.createElement('button'); control.type = 'button'; control.className = ui.button; control.textContent = label; control.addEventListener('click', action, {signal: abort.signal}); return control }
  const native = nativeMount(nativePanel, value => {nativeDirty = value; dirty()}, item => selectCategory(item))
  const controls = () => {
    text.readOnly = current?.readOnly === true
    saveFeedback.setEditable(!current?.readOnly); get('[data-editor-actions]').hidden = current?.readOnly === true
    for (const root of [panel,tabs]) for (const control of root.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>('input,button,textarea,select')) {
      const locked=current?.readOnly===true&&!!control.closest('[data-fields],[data-editor-actions]')
      if(control instanceof HTMLInputElement||control instanceof HTMLTextAreaElement)control.readOnly=!!current?.readOnly
      control.disabled=busy||locked&&!(control instanceof HTMLInputElement||control instanceof HTMLTextAreaElement)
    }
  }
  const pending = (value: boolean) => {busy = value; controls()}
  const run = async (operation: () => Promise<void>, saving=false) => {if (busy || native.isBusy() || abort.signal.aborted) return; pending(true);if(saving){saveFeedback.clear();feedback('')} try {await operation()} catch (error) {if (!abort.signal.aborted){if(saving)saveFeedback.failure(error);else feedback(`操作未完成：${failureMessage(error)}。未保存草稿已保留。`)}} finally {if (!abort.signal.aborted) pending(false)}}
  const mark = () => {if (current && !current.readOnly) {saveFeedback.edited();if (text.value === current.content) drafts.delete(current.key); else drafts.set(current.key, {document: current, content: text.value, category:category as OpenCodeCategory, binding:currentBinding!})} dirty()}
  const validate = () => {if (current?.readOnly) {get('[data-validation]').textContent = ''; return} try {if (current) validateOpenCodeConfiguration(current, text.value); get('[data-validation]').textContent = '原生格式及关键字段检查通过；保存会校验文件版本。'} catch (error) {get('[data-validation]').textContent = failureMessage(error)}}
  const patch = (path: Array<string | number>, value: unknown) => {if (!current || current.readOnly) return; try {validateOpenCodeConfiguration(current, text.value); text.value = applyEdits(text.value, modify(text.value, path, value, {formattingOptions: {insertSpaces: true, tabSize: 2}})); mark(); validate()} catch (error) {feedback(failureMessage(error))}}
  const field = (label: string, value: string, changed: (value: string) => void, choices?: Array<[string, string]>) => {const wrapper = doc.createElement('label'); wrapper.className = ui.field; wrapper.textContent = label; const input = choices ? doc.createElement('select') : doc.createElement('input'); if (choices) for (const [value, label] of choices) {const option = doc.createElement('option'); option.value = value; option.textContent = label; input.append(option)} input.value = value; input.setAttribute('aria-label', label); input.addEventListener('change', () => changed(input.value), {signal: abort.signal}); wrapper.append(input); get('[data-fields]').append(wrapper); return input}
  const fields = () => {
    get('[data-fields]').replaceChildren(); if (!current || current.format === 'markdown') return
    try {
      const data = parseOpenCodeConfiguration(text.value), v1 = current.dialect === 'opencode-v1'
      if (category === 'model') {
        const defaultModel = field('用户默认模型', typeof data.model === 'string' ? data.model : '', value => patch(['model'], value || undefined))
        const choices = doc.createElement('datalist'); choices.id = 'opencode-user-models'; defaultModel.setAttribute('list', choices.id); get('[data-fields]').append(choices)
        if (v1) field('小任务模型', typeof data.small_model === 'string' ? data.small_model : '', value => patch(['small_model'], value || undefined))
        const providerKey = v1 ? 'provider' : 'providers', providers = object(data[providerKey]) ? data[providerKey] : {}
        for (const [name, value] of Object.entries(providers)) if (object(value)) {
          if (object(value.models)) for (const id of Object.keys(value.models)) {const option = doc.createElement('option'); option.value = `${name}/${id}`; choices.append(option)}
          field(`${name} · 名称`, typeof value.name === 'string' ? value.name : '', input => patch([providerKey, name, 'name'], input || undefined))
          if (!v1 && object(value.api)) {const api = value.api; field(`${name} · API URL`, typeof api.url === 'string' ? api.url : '', input => patch([providerKey,name,'api','url'], input || undefined))}
          if (v1) {const options = object(value.options) ? value.options : {}; field(`${name} · Base URL`, typeof options.baseURL === 'string' ? options.baseURL : '', input => patch([providerKey,name,'options','baseURL'], input || undefined))}
        }
        const providerInput = doc.createElement('input'); providerInput.placeholder = '新 Provider ID'; providerInput.setAttribute('aria-label','新 Provider ID'); const providerField=doc.createElement('label');providerField.className=ui.field;providerField.textContent='新 Provider ID';providerField.append(providerInput);get('[data-fields]').append(providerField, button('添加 Provider', () => {const name = providerInput.value.trim(); if (!name || Object.hasOwn(providers,name) || ['__proto__','constructor','prototype'].includes(name)) {feedback('请使用尚未存在的 Provider ID'); return} patch([providerKey,name], {name,models:{}}); fields()}))
      } else if (category === 'mcp') {
        const mcp = object(data.mcp) ? data.mcp : {}, servers = v1 ? mcp : object(mcp.servers) ? mcp.servers : {}, prefix = v1 ? ['mcp'] : ['mcp','servers']
        for (const [name, value] of Object.entries(servers)) if (object(value)) {
          const flag = v1 ? 'enabled' : 'disabled', enabled = v1 ? value.enabled !== false : value.disabled !== true
          field(`${name} · 状态`, enabled ? 'true' : 'false', input => patch([...prefix,name,flag], v1 ? input === 'true' : input !== 'true'), [['true','配置启用'],['false','配置停用']])
          if (value.type === 'remote') field(`${name} · URL`, typeof value.url === 'string' ? value.url : '', input => patch([...prefix,name,'url'], input))
          if (value.type === 'local') field(`${name} · Command（JSON 数组）`, JSON.stringify(value.command), input => {try {const command: unknown = JSON.parse(input); if (!Array.isArray(command) || command.some(item => typeof item !== 'string')) throw new Error('command 必须是字符串数组'); patch([...prefix,name,'command'], command)} catch (error) {feedback(failureMessage(error))}})
        }
        const input = doc.createElement('input'); input.placeholder = '新 Server 名称'; input.setAttribute('aria-label','新 MCP Server 名称'); const add = button('添加 Server', () => {const name = input.value.trim(); if (!name || Object.hasOwn(servers,name) || ['__proto__','constructor','prototype'].includes(name)) {feedback('请使用尚未存在的 Server 名称'); return} patch([...prefix,name], {type:'local',command:['请填写服务器命令'],[v1?'enabled':'disabled']:v1?false:true}); fields()}); const serverField=doc.createElement('label');serverField.className=ui.field;serverField.textContent='新 Server 名称';serverField.append(input);get('[data-fields]').append(serverField,add)
      } else if (category === 'skill') {
        const configured = v1 && object(data.skills) ? [...(Array.isArray(data.skills.paths) ? data.skills.paths : []), ...(Array.isArray(data.skills.urls) ? data.skills.urls : [])] : Array.isArray(data.skills) ? data.skills : []
        field('发现路径 / URL（逗号分隔）', configured.join(', '), value => {const entries = value.split(',').map(value => value.trim()).filter(Boolean); if (v1) {patch(['skills','paths'], entries.filter(value => !/^https?:\/\//.test(value))); patch(['skills','urls'], entries.filter(value => /^https?:\/\//.test(value)))} else patch(['skills'],entries)})
      } else if (category === 'plugin' && !current.readOnly) {
        const key = v1 ? 'plugin' : 'plugins', plugins = Array.isArray(data[key]) ? data[key] : []
        const input = doc.createElement('input'); input.placeholder = 'npm 包名或本地插件路径'; input.setAttribute('aria-label','新 Plugin 包名或路径'); const pluginField=doc.createElement('label');pluginField.className=ui.field;pluginField.textContent='新 Plugin 包名或路径';pluginField.append(input);get('[data-fields]').append(pluginField, button('添加 Plugin 声明', () => {if (!input.value.trim()) return; patch([key], [...plugins, input.value.trim()]); fields()}))
      }
    } catch (error) {get('[data-fields]').textContent = `请先修正原生文件：${failureMessage(error)}`} finally {controls()}
  }
  const open = async (key: string) => {
    saveFeedback.clear()
    if (!inventory) throw new Error('请先读取配置')
    const draft = drafts.get(key), result = draft ? {document: draft.document} : await context.call<{document: AgentFileDocument}>({action:'configuration.read', category, binding:inventory.binding, key})
    current = result.document; currentBinding=draft?.binding??inventory.binding; text.value = draft?.content ?? current.content
    saveFeedback.bind(JSON.stringify([currentBinding,category,current.key]))
    get('[data-editor]').hidden = false; get('[data-title]').textContent = current.label
    get('[data-read-only]').hidden=!current.readOnly;get('[data-read-only]').textContent=current.readOnlyReason??'只读'
    get('[data-source]').textContent = `${current.path}${current.newFile ? ' · 保存时创建' : ''} · 当前系统用户；项目配置可覆盖。原生文件可能含敏感字段。`
    fields(); validate(); feedback(draft ? '已恢复未保存草稿。' : '读取实际本地文件。类别之外的配置保持原样。', draft ? undefined : 'transient')
  }
  const describe: Record<Exclude<AgentCategory,'agent'>, string> = {model:'管理用户默认模型和 Provider 原生定义。角色可单独绑定模型；未指定时由 OpenCode 原生运行时选择。', skill:'显示用户发现源中的实际本地 Skill 文件及路径。搜索路径和 URL 不是已启用清单；角色权限和项目配置决定实际可用性。', mcp:'管理原生 MCP Server 声明与配置启用状态。此页不启动服务器、不表示连接已验证。', plugin:'管理原生包 / 本地路径声明及选项；列出用户配置目录中的自动发现插件。此页不执行插件、不表示加载成功。', hook:'OpenCode 没有独立 Hook 配置文件。事件回调由原生 Plugin 实现，请在 Plugin 中管理其来源与选项。'}
  const hookStyle = doc.createElement('style'); hookStyle.textContent = '[data-hook-tab=true] [data-resources]{grid-column:1/-1;min-width:0}[data-hook-tab=true] [data-hook-panel]{margin-top:var(--ui-space-2)}'; panel.append(hookStyle)
  const draw = () => {
    tabs.replaceChildren(...(['agent','model','skill','mcp','hook','plugin'] as AgentCategory[]).map(item => {const tab = button(item === 'mcp' ? 'MCP' : item[0].toUpperCase()+item.slice(1), () => selectCategory(item)); tab.setAttribute('aria-pressed', String(category === item)); return tab}))
    nativePanel.hidden = category !== 'agent'; panel.hidden = category === 'agent'
    if (category === 'agent') return
    panel.dataset.hookTab = String(category === 'hook')
    get('[data-description]').textContent = describe[category]; get('[data-editor]').hidden = true
    const sidebar = get('[data-resources]'); sidebar.replaceChildren(); current = undefined
    if (category === 'hook') {
      if(!inventory?.hooks){sidebar.textContent='静态线索尚未读取';return}
      sidebar.append(button('管理 Plugin', () => selectCategory('plugin')))
      const entries = doc.createElement('section'); entries.dataset.hookPanel = ''; sidebar.append(entries)
      mountHookEntries(entries, { entries: inventory?.hooks ?? [], signal: abort.signal, note: '静态字面量回调线索 · 未执行插件；包声明、动态注册、项目插件和导入文件未枚举，不代表实际加载清单。' })
      return
    }
    if (!inventory) return
    get('[data-root]').textContent = `${inventory.root} · ${inventory.version}`
    for (const file of inventory.files.filter(item => item.category === category && !inventory!.resources[category as OpenCodeCategory].some(resource => resource.path === item.path && item.path.endsWith('.md')))) {const item=button(file.label, () => void run(() => open(file.key)));item.dataset.draftFile=file.key;item.setAttribute('aria-label',file.label);sidebar.append(item)}
    for (const resource of inventory.resources[category]) {
      const item = resource.key ? button(resource.name, () => void run(() => open(resource.key!))) : doc.createElement('p'); if (!resource.key) item.textContent = resource.name
      if(resource.key){item.dataset.draftFile=resource.key;item.setAttribute('aria-label',resource.name)}
      const note = doc.createElement('small'); note.textContent = `${resource.description}\n${resource.path ?? ''}\n${resource.scope}`; item.append(note); sidebar.append(item)
    }
    paintDrafts()
    if (!inventory.resources[category].length) {const empty = doc.createElement('p'); empty.className = ui.note; empty.textContent = '此用户范围未发现原生资源声明。可编辑配置文件添加。'; sidebar.append(empty)}
  }
  const load = async (fresh=true) => {if(category==='agent')return;if (fresh&&drafts.size) throw new Error('请先保存或放弃各文件草稿'); inventory = (await context.call<{configuration:OpenCodeConfiguration}>({action:'configuration.list',category})).configuration; draw(); if (category !== 'hook') {const first = inventory.files.find(item => item.category === category); if (first) await open(first.key)}}
  const selectCategory = (item: AgentCategory) => {if (busy || native.isBusy()) return; if(category!==item)saveFeedback.clear();category = item; draw(); if (item === 'agent') {native.selectCategory('agent'); native.activate()} else void run(async () => {if (!inventory||inventory.category&&inventory.category!==item&&!(item==='hook'&&inventory.category==='plugin')) await load(false); else if (item !== 'hook') {const first = inventory.files.find(file => file.category === item); if (first) await open(first.key)}})}
  get('[data-reload]').addEventListener('click', () => void run(()=>load()), {signal:abort.signal})
  text.addEventListener('input', () => {if (current?.readOnly) {text.value = current.content; return} mark(); validate(); fields()}, {signal:abort.signal})
  get('[data-save]').addEventListener('click', () => void run(async () => {
    if (!current || !inventory) throw new Error('请先选择配置文件')
    if(await saveFeedback.checkPending(JSON.stringify([currentBinding,category,current.key])))return
    if (current.readOnly) throw new Error('当前 OpenCode 配置为只读，不能保存')
    validateOpenCodeConfiguration(current,text.value)
    const original=current,owner=category,binding=currentBinding,submitted=text.value
    await saveFeedback.save({key:JSON.stringify([binding,owner,original.key]),content:()=>text.value,
      isCurrent:()=>category===owner&&currentBinding===binding&&current?.key===original.key,check:id=>checkConfigurationSave(context.call,id),
      write:async()=>{const result=await context.call<{saved:boolean;document:AgentFileDocument}>({action:'configuration.save',category:owner,binding,key:original.key,content:submitted,expectedRevision:original.revision});if(!result.saved||!result.document)throw new Error('保存未取得回读结果');return result.document},
      read:async()=>{const result=await context.call<{document:AgentFileDocument}>({action:'configuration.read',category:owner,binding,key:original.key});if(result.document.key!==original.key||result.document.path!==original.path||result.document.readOnly)throw new Error('配置来源已变化');return result.document},
      accept:(saved,_checked,operationId)=>{
        const later=text.value!==submitted?text.value:undefined
        drafts.delete(original.key);current=saved;text.value=later??current.content
        current.change??=savedConfiguration({tool:'opencode',instance:'opencode',scope:'user'},owner,current.revision,operationId)
        if(later!==undefined)mark();dirty();fields();validate()
        saveFeedback.success(JSON.stringify([current.key,current.revision]),{pendingEdits:later!==undefined,notice:later!==undefined?'上次提交已保存，当前还有未保存的修改。':undefined})
        container.dispatchEvent(new CustomEvent('configuration-resource-saved',{detail:{category:owner,nativeId:current.key}}));context.changed()
      },
      rebase:disk=>{const draft=text.value;current=disk;text.value=draft;mark();fields();validate()},
    })
  }, true), {signal:abort.signal})
  get('[data-discard]').addEventListener('click', () => {if (!current || busy) return; saveFeedback.forget();drafts.delete(current.key); text.value = current.content; dirty(); fields(); validate(); feedback('已放弃此文件草稿；本地文件未修改。', 'transient')}, {signal:abort.signal})
  draw()
  return {
    draftCounts,
    resourceDefinition(){if(category!=='plugin'||!current||drafts.size)throw new Error('请选择并保存用户 Plugin 配置');const key=current.dialect==='opencode-v1'?'plugin':'plugins',data=parseOpenCodeConfiguration(current.content),values=data[key];if(!Array.isArray(values)||!values.length)throw new Error('此配置没有 Agent 插件声明');return {nativeId:current.key,definition:{category:'plugin',name:current.label,toolType:'opencode',payload:{kind:'native',format:current.format,content:JSON.stringify({[key]:values},null,2)}}}},
    applyResource(definition){if(category!=='plugin'||!current||drafts.size||definition.category!=='plugin'||definition.toolType!=='opencode'||definition.payload.kind!=='native'||definition.payload.format!==current.format)throw new Error('请选择匹配的 OpenCode Plugin 配置');if(current.readOnly)throw new Error('当前 OpenCode 配置为只读，不能应用资源');const key=current.dialect==='opencode-v1'?'plugin':'plugins',template=parseOpenCodeConfiguration(definition.payload.content),values=template[key],existing=parseOpenCodeConfiguration(current.content)[key];if(Object.keys(template).some(name=>name!==key)||!Array.isArray(values)||values.some(value=>typeof value!=='string')||existing!==undefined&&!Array.isArray(existing))throw new Error('Agent 插件模板只能包含当前方言的包声明');text.value=applyEdits(current.content,modify(current.content,[key],[...new Set([...(existing??[]) as string[],...values])],{formattingOptions:{insertSpaces:true,tabSize:2}}));validateOpenCodeConfiguration(current,text.value);mark();fields();validate();feedback('已生成 Plugin 应用草稿；保留目标的其他设置，保存后由原生运行时读取。')},
    activate() {queueMicrotask(() => {if (abort.signal.aborted) return; if (category === 'agent') native.activate(); else if (!inventory) void run(()=>load(false))})}, selectCategory, hasDrafts:()=>native.hasDrafts() || drafts.size > 0, isBusy:()=>busy || native.isBusy(), getTargetLabel:()=>native.hasDrafts() ? native.getTargetLabel() : inventory ? '当前系统用户 · OpenCode' : undefined, dispose() {abort.abort(); native.dispose(); container.replaceChildren()}}
}
