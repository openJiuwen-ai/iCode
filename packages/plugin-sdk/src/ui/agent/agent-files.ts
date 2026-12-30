// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { ui, type ObservedUiMountContext } from '../../../../../framework/client/ui/src/contracts/ui.js'
import type { AgentFileCommand, AgentFileDocument, AgentFileInventory, AgentFileRole, AgentFileTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import type { AgentCategory as Category } from './contract.js'
import { savedConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { mountConfigurationSaveFeedback } from './configuration-save-feedback.js'
import { pathTooltip } from './path-tooltip.js'
import { createFeedback } from './feedback.js'

export interface NativeAgentEditorOptions {
  request<T>(command: AgentFileCommand): Promise<T>
  operation?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationPort['operation']
  checkSave?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationPort['checkSave']
  latestOperation?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationPort['latestOperation']
  validate(document: AgentFileDocument, content: string): void
  settingsLabel: string
  onCategoryChange?(category: Category): void
  mountFields(container: HTMLElement, document: AgentFileDocument, role: AgentFileRole | undefined, draft: { content(): string; changed(content: string): void; error(message: string): void; signal: AbortSignal }): void
  sourceNote?(document: AgentFileDocument, role: AgentFileRole | undefined): string
}

export function mountAgentFiles(container: HTMLElement, context: ObservedUiMountContext, selected: () => AgentFileTarget | undefined, options: NativeAgentEditorOptions) {
  const abort = new AbortController(); context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  container.dataset.nativeAgentEditor = ''; container.dataset.localConfiguration = ''; container.dataset.agentTab = 'true'; container.className = ui.section
  container.innerHTML = `<header class="${ui.actions}"><p data-agent-root class="${ui.note}"></p><button data-agent-reload class="${ui.button}" type="button">读取配置</button></header><nav data-agent-categories data-local-tabs class="${ui.actions}" aria-label="配置类型"></nav><div data-local-workspace><aside data-local-sidebar><div data-agent-settings></div><h4>Agent 角色</h4><div data-agent-roles data-local-resources></div></aside><section data-agent-editor data-local-editor hidden><header data-agent-heading><h4 data-agent-title></h4><span data-read-only hidden></span></header><p data-agent-source data-local-source class="${ui.note}"></p><div data-agent-fields data-local-fields></div><details data-local-advanced open><summary>原生配置文件</summary><nav data-agent-file-tabs data-local-files></nav><p data-agent-validation data-local-validation role="status"></p><label class="${ui.field}">原生配置文件内容<div data-local-code><pre data-agent-highlight data-local-highlight aria-hidden="true"></pre><textarea data-agent-content rows="16" aria-label="原生配置文件内容" spellcheck="false"></textarea></div></label><details><summary>查看修改差异</summary><pre data-agent-diff data-local-diff-content></pre></details></details><div class="${ui.actions}"><button data-agent-save type="button" class="${ui.buttonPrimary}">保存到当前 Agent</button><button data-agent-discard type="button" class="${ui.button}">放弃修改</button></div></section><p data-agent-empty class="${ui.note}">读取配置后选择角色或多智能体设置。</p></div><p data-agent-feedback class="${ui.note}" role="status" aria-live="polite"></p>`
  const style = container.ownerDocument.createElement('style')
  style.textContent = `[data-native-agent-editor]{display:flex;flex-direction:column;min-height:0;height:100%;gap:var(--ui-space-1)}[data-native-agent-editor] [hidden]{display:none!important}[data-native-agent-editor]>header{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:0}[data-native-agent-editor]>header p{flex:1;min-width:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;color:var(--ui-color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}[data-native-agent-editor] p{margin:0;overflow-wrap:anywhere}[data-native-agent-editor] [data-local-tabs],[data-native-agent-editor] [data-local-files]{display:flex;flex-wrap:wrap;gap:2px}[data-native-agent-editor]>nav[data-local-tabs]{border-bottom:1px solid var(--ui-color-divider);padding:0}[data-native-agent-editor]>nav[data-local-tabs] button{border:1px solid transparent;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:var(--ui-space-1) var(--ui-space-2)}[data-native-agent-editor]>nav[data-local-tabs] button:hover{color:var(--ui-color-text)}[data-native-agent-editor]>nav[data-local-tabs] button[aria-pressed=true]{color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary);background:transparent;font-weight:600}[data-native-agent-editor] [data-local-files] button[aria-pressed=true]{border-color:var(--ui-color-primary);background:var(--ui-color-primary-faint);color:var(--ui-color-primary)}[data-native-agent-editor] [data-local-workspace]{display:grid;grid-template-columns:260px minmax(0,1fr);flex:1;min-height:0;gap:var(--ui-space-3);overflow:hidden}[data-native-agent-editor] [data-local-sidebar]{overflow:auto;min-width:0;border-right:1px solid var(--ui-color-border);padding-right:var(--ui-space-2)}[data-native-agent-editor] h4{margin:var(--ui-space-2) 0}[data-native-agent-editor] [data-agent-roles]{display:grid;gap:var(--ui-space-1)}[data-native-agent-editor] [data-agent-roles] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;text-align:left;gap:calc(var(--ui-space-1) / 2);white-space:normal;overflow-wrap:anywhere}[data-native-agent-editor] [data-agent-roles] small{display:block;color:var(--ui-color-muted);font-size:var(--ui-font-size-note);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}[data-native-agent-editor] [data-agent-settings] button{width:100%;justify-content:flex-start;text-align:left}[data-native-agent-editor] [data-local-source]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-muted);min-width:0;margin:calc(var(--ui-space-1) / 2) 0;overflow-wrap:anywhere;white-space:normal}[data-native-agent-editor] [data-local-editor]{min-width:0;overflow:auto;padding-right:var(--ui-space-1)}[data-native-agent-editor] [data-local-fields]{display:flex;flex-wrap:wrap;gap:var(--ui-space-2);margin:var(--ui-space-2) 0}[data-native-agent-editor] [data-local-fields] label{flex:1;min-width:160px}[data-native-agent-editor] [data-local-fields] input,[data-native-agent-editor] [data-local-fields] select{width:100%;box-sizing:border-box}[data-native-agent-editor] summary{cursor:pointer;margin:var(--ui-space-2) 0}[data-native-agent-editor] [data-local-code]{position:relative;height:clamp(280px,42vh,520px);width:100%;overflow:hidden;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken)}[data-native-agent-editor] [data-local-code] pre,[data-native-agent-editor] [data-local-code] textarea{position:absolute;inset:0;box-sizing:border-box;width:100%;height:100%;margin:0;border:0;padding:var(--ui-space-2);font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;tab-size:2;overflow:auto;resize:none}[data-native-agent-editor] [data-local-highlight]{pointer-events:none;color:var(--ui-color-text)}[data-native-agent-editor] [data-local-highlight] span{color:var(--ui-color-primary)}[data-native-agent-editor] [data-agent-content]{background:transparent;color:transparent;caret-color:var(--ui-color-text);-webkit-text-fill-color:transparent}[data-native-agent-editor] [data-agent-content]::selection{background:color-mix(in srgb,var(--ui-color-primary) 28%,transparent)}[data-native-agent-editor] [data-local-validation]{margin:var(--ui-space-2) 0;color:var(--ui-color-muted)}[data-native-agent-editor] [data-local-validation][data-invalid=true]{color:var(--ui-color-danger)}[data-native-agent-editor] [data-local-diff-content]{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}[data-native-agent-editor] [data-local-editor]>div:last-child{position:sticky;bottom:0;padding:var(--ui-space-2) 0;background:var(--ui-color-surface)}@media(max-width:760px){[data-native-agent-editor] [data-local-workspace]{grid-template-columns:180px minmax(0,1fr);gap:var(--ui-space-2)}}@media(max-width:520px){[data-native-agent-editor] [data-local-workspace]{display:flex;flex-direction:column;overflow:auto}[data-native-agent-editor] [data-local-sidebar]{max-height:180px;flex-shrink:0;border-right:0;border-bottom:1px solid var(--ui-color-border)}[data-native-agent-editor] [data-local-editor]{overflow:visible;flex-shrink:0}[data-native-agent-editor] [data-local-code]{height:300px}}`
  style.textContent += '[data-native-agent-editor] [data-agent-heading]{display:flex;align-items:center;flex-wrap:wrap;gap:var(--ui-space-1)}[data-native-agent-editor] [data-read-only]{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);background:var(--ui-color-surface-sunken);padding:2px var(--ui-space-1);border-radius:var(--ui-radius)}[data-native-agent-editor] [data-agent-validation]:empty{display:none}'
  container.append(style)
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!
  const text = get<HTMLTextAreaElement>('[data-agent-content]'), fields = get('[data-agent-fields]'), editor = get('[data-agent-editor]')
  const saveFeedback = mountConfigurationSaveFeedback(get('[data-agent-save]').parentElement!,abort.signal)
  let target: AgentFileTarget | undefined, inventory: AgentFileInventory | undefined, current: AgentFileDocument | undefined, role: AgentFileRole | undefined, busy = false, category: Category = 'agent'
  const drafts = new Map<string, { document: AgentFileDocument; text: string }>()
  const feedback = createFeedback(message => { get('[data-agent-feedback]').dataset.details='';get('[data-agent-feedback]').textContent = message }, abort.signal)
  pathTooltip(get('[data-agent-feedback]'),()=>get('[data-agent-feedback]').dataset.details??'',abort.signal)
  const hasDrafts = () => drafts.size > 0
  const mark = () => { if (current && !current.readOnly) { saveFeedback.edited(); if (text.value === current.content) drafts.delete(current.key); else drafts.set(current.key, { document: current, text: text.value }) } context.setDirty(hasDrafts()) }
  const button = (label: string, action: () => void) => { const element = container.ownerDocument.createElement('button'); element.type = 'button'; element.className = ui.button; element.textContent = label; element.addEventListener('click', action, { signal: abort.signal }); return element }
  const pending = (value: boolean) => { busy = value; for (const element of container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLTextAreaElement>('input,select,button,textarea')) element.disabled = value || element.dataset.nativeFixed === 'true'; saveFeedback.setEditable(!current?.readOnly);text.readOnly=!!current?.readOnly;get<HTMLButtonElement>('[data-agent-save]').hidden=!!current?.readOnly;get<HTMLButtonElement>('[data-agent-discard]').hidden=!!current?.readOnly }
  const request = <T>(command: AgentFileCommand) => options.request<T>(command)
  const run = async (operation: () => Promise<void>, saving=false) => { if (busy || abort.signal.aborted) return; pending(true);if(saving){saveFeedback.clear();feedback('')} try { await operation() } catch (error) { if (!abort.signal.aborted){if(saving)saveFeedback.failure(error);else feedback(`操作未完成：${failureMessage(error)}。当前草稿已保留。`)} } finally { if (!abort.signal.aborted) pending(false) } }
  const drawCategories = () => { get('[data-agent-categories]').replaceChildren(...(['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'] as Category[]).map(item => { const control = button(item === 'mcp' ? 'MCP' : item[0].toUpperCase() + item.slice(1), () => { if (options.onCategoryChange) options.onCategoryChange(item); else selectCategory(item) }); control.setAttribute('aria-pressed', String(item === category)); return control })) }
  const paint = () => {
    const highlight = get('[data-agent-highlight]'); highlight.replaceChildren()
    for (const line of text.value.split('\n')) { const match = line.match(/^(\s*(?:[\w.-]+|"[^"]+")\s*[:=]|\[[^\]]+\])(.*)$/); if (match) { const token = container.ownerDocument.createElement('span'); token.textContent = match[1]; highlight.append(token, container.ownerDocument.createTextNode(match[2] + '\n')) } else highlight.append(container.ownerDocument.createTextNode(line + '\n')) }
    const status = get('[data-agent-validation]')
    try { if (current) options.validate(current, text.value); status.dataset.invalid = 'false'; status.textContent = '' }
    catch (error) { status.dataset.invalid = 'true'; status.textContent = `配置错误：${failureMessage(error)}` }
    const before = current?.content.split('\n') ?? [], after = text.value.split('\n'), diff: string[] = []
    for (let i = 0; i < Math.max(before.length, after.length); i++) if (before[i] !== after[i]) { if (before[i] !== undefined) diff.push(`- ${i + 1}  ${before[i]}`); if (after[i] !== undefined) diff.push(`+ ${i + 1}  ${after[i]}`) }
    get('[data-agent-diff]').textContent = diff.join('\n') || '尚无修改'
  }
  const drawFields = () => {
    fields.replaceChildren(); if (!current) return
    try {
      options.validate(current, text.value)
      options.mountFields(fields, current, role, { content: () => text.value, changed(value) { if (!current || busy || current.readOnly) return; options.validate(current, text.value); text.value = value; mark(); paint() }, error: feedback, signal: abort.signal })
      if (current.readOnly) for (const control of fields.querySelectorAll<HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement|HTMLButtonElement>('input,textarea,select,button')) {
        if (control instanceof HTMLInputElement && control.type !== 'checkbox' || control instanceof HTMLTextAreaElement) control.readOnly = true
        else { control.disabled = true; control.dataset.nativeFixed = 'true' }
      }
    } catch (error) { fields.textContent = `原生配置无效：${failureMessage(error)}。请先修正文件。` }
  }
  const open = async (key: string) => {
    saveFeedback.clear()
    if (!target) throw new Error('请先读取所选本机配置')
    const draft = drafts.get(key), result = draft ? { document: draft.document } : await request<{ document: AgentFileDocument }>({ action: 'agent.files.read', target, key })
    if (!result.document) throw new Error('原生文件响应无效')
    current = result.document; text.value = draft?.text ?? current.content; editor.hidden = false; get('[data-agent-empty]').hidden = true
    saveFeedback.bind(JSON.stringify([target,current.key]))
    get('[data-agent-title]').textContent = role?.name ?? options.settingsLabel
    get('[data-read-only]').hidden=!current.readOnly;get('[data-read-only]').textContent=current.readOnlyReason??'只读'
    get('[data-agent-source]').textContent = `${current.path} · ${current.label}${current.newFile ? ' · 尚不存在，保存将创建原生文件' : ''}${current.forcedMode ? ' · 原生来源固定为主智能体' : ''}${options.sourceNote?.(current, role) ?? ''}`
    get('[data-agent-file-tabs]').replaceChildren(...(role?.files ?? [key]).map(fileKey => { const tab = button(fileKey === key ? current!.label : '切换相关原生文件', () => void run(() => open(fileKey))); tab.setAttribute('aria-pressed', String(fileKey === key)); return tab }))
    drawFields(); paint(); feedback(draft ? '已恢复此文件的未保存草稿。' : '已读取原生配置；文件段之外的配置保留原样。', !draft ? 'transient' : undefined)
  }
  const drawRoles = () => {
    const settings = get('[data-agent-settings]'); settings.replaceChildren(); if (inventory?.settings) settings.append(button(options.settingsLabel, () => { role = undefined; void run(() => open(inventory!.settings!)) }))
    get('[data-agent-roles]').replaceChildren(...(inventory?.roles ?? []).map(item => { const control = button(`${item.name} · ${item.source === 'user-override' ? '内置 · 用户覆盖' : item.builtin ? '内置' : item.source === 'runtime' ? '运行时' : '自定义'}`, () => { role = item; void run(() => open(item.files[0])) }); const note = container.ownerDocument.createElement('small'); note.textContent = `${item.hidden ? '内部角色 · ' : ''}${item.mode === 'subagent' ? '子智能体' : item.mode === 'primary' ? '主智能体' : '主 / 子智能体'}${item.description ? ` · ${item.description}` : ''}`; control.append(note); return control }))
    if (inventory && !inventory.roles.length) get('[data-agent-roles]').textContent = '当前用户未注册原生角色文件。内置角色由工具提供。'
  }
  const selectCategory = (item: Category) => { if (busy) return; if(category!==item)saveFeedback.clear();category = item; drawCategories(); editor.hidden = item !== 'agent' || !current; get('[data-agent-empty]').hidden = !editor.hidden; get('[data-agent-empty]').textContent = item === 'agent' ? '选择角色或多智能体设置。' : '此工具的当前页签尚未接入本地配置编辑。'; get('[data-local-sidebar]').hidden = item !== 'agent' }
  const load = () => run(async () => {
    if (hasDrafts()) throw new Error('请先保存或放弃所有未保存草稿')
    const selectedTarget = selected(); if (!selectedTarget) throw new Error('请选择已接入的本机实例')
    const result = await request<{ inventory: AgentFileInventory }>({ action: 'agent.files.list', target: selectedTarget })
    if (JSON.stringify(selected()) !== JSON.stringify(selectedTarget)) throw new Error('所选实例已变化，请重新读取')
    target = selectedTarget; inventory = result.inventory; current = undefined; role = undefined; editor.hidden = true
    get('[data-agent-root]').textContent = `${inventory.root} · ${inventory.version}`; drawRoles(); drawCategories()
    if (category === 'agent' && inventory.settings) await open(inventory.settings)
    else if (category === 'agent' && inventory.roles[0]) { role = inventory.roles[0]; await open(role.files[0]) }
    else feedback('已读取当前系统用户的原生配置。', 'transient')
  })
  get('[data-agent-reload]').addEventListener('click', () => void load(), { signal: abort.signal })
  text.addEventListener('input', () => { if(current?.readOnly){text.value=current.content;return}mark(); paint(); drawFields() }, { signal: abort.signal })
  text.addEventListener('scroll', () => { const highlight = get('[data-agent-highlight]'); highlight.scrollTop = text.scrollTop; highlight.scrollLeft = text.scrollLeft }, { signal: abort.signal })
  get('[data-agent-save]').addEventListener('click', () => void run(async () => {
    if (!current || !target) throw new Error('请先选择原生配置')
    if(await saveFeedback.checkPending(JSON.stringify([target,current.key])))return
    if(current.readOnly)throw new Error('当前原生配置为只读')
    const owner={...target},original=current,submitted=text.value
    await saveFeedback.save({key:JSON.stringify([owner,original.key]),content:()=>text.value,
      isCurrent:()=>current?.key===original.key&&JSON.stringify(selected())===JSON.stringify(owner),check:options.checkSave,
      write:async()=>{const result=await request<{saved:boolean;document:AgentFileDocument}>({action:'agent.files.save',target:owner,key:original.key,content:submitted,expectedRevision:original.revision});if(!result.saved||!result.document)throw new Error('未取得保存回读结果');return result.document},
      read:async()=>{const result=await request<{document:AgentFileDocument}>({action:'agent.files.read',target:owner,key:original.key});if(result.document.key!==original.key||result.document.path!==original.path||result.document.readOnly)throw new Error('配置来源已变化');return result.document},
      accept:(saved,_checked,operationId)=>{
        const later=text.value!==submitted?text.value:undefined
        drafts.delete(original.key);current=saved;text.value=later??current.content
        current.change??=savedConfiguration({tool:owner.tool,instance:'id' in owner?owner.id:owner.tool,scope:'user'},'agent',current.revision,operationId)
        if(later!==undefined)mark();context.setDirty(hasDrafts());drawFields();paint()
        saveFeedback.success(JSON.stringify([current.key,current.revision]),{pendingEdits:later!==undefined,notice:later!==undefined?'上次提交已保存，当前还有未保存的修改。':undefined})
        container.dispatchEvent(new CustomEvent('configuration-resource-saved',{detail:{category:'agent',nativeId:current.key}}))
      },
      rebase:disk=>{const draft=text.value;current=disk;text.value=draft;mark();drawFields();paint()},
    })
  }, true), {signal:abort.signal})
  get('[data-agent-discard]').addEventListener('click', () => { if (!current || busy) return; saveFeedback.forget();drafts.delete(current.key); text.value = current.content; context.setDirty(hasDrafts()); drawFields(); paint(); feedback('已放弃此文件草稿；本机文件未修改。', 'transient') }, { signal: abort.signal })
  drawCategories()
  return { selectCategory, hasDrafts, isBusy: () => busy, getTarget: () => target, activate(fresh=false) { if ((fresh || JSON.stringify(selected()) !== JSON.stringify(target)) && !busy) { if (hasDrafts()) feedback('请先保存或放弃原实例草稿。'); else void load() } }, dispose() { abort.abort(); container.replaceChildren() } }
}
