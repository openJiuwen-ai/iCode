// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type { AgentCategory, AgentConfigurationController, AgentUiAdapterContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { mountHookEntries } from '@icode-teams/internal-agent-adapter-ui'
import type { ClaudeCodeCategory, ClaudeCodeConfiguration, ClaudeCodeConfigurationDocument } from '../configuration-contract.js'

const nativeCategories: Array<'hook' | 'plugin'> = ['hook', 'plugin']

export function mountClaudeCodeConfiguration(
  container: HTMLElement,
  context: AgentUiAdapterContext,
): AgentConfigurationController {
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  const doc = container.ownerDocument
  container.dataset.claudeCodeConfiguration = ''
  container.className = ui.section

  const tabs = doc.createElement('nav')
  tabs.dataset.localTabs = ''
  tabs.className = ui.actions
  tabs.setAttribute('aria-label', '配置类型')

  const panel = doc.createElement('div')
  panel.dataset.claudeCodePanel = ''
  panel.innerHTML = `<header class="${ui.actions}"><p data-root class="${ui.note}"></p><button data-reload type="button" class="${ui.button}">读取配置</button></header><div data-workspace><aside data-resources></aside><section data-editor hidden><header data-editor-heading><h4 data-title></h4><span data-read-only>只读</span></header><p data-source class="${ui.note}"></p><label class="${ui.field}"><span data-format></span><textarea data-content rows="18" aria-label="Claude Code 原生配置文件内容" spellcheck="false" readonly></textarea></label></section></div><p data-feedback class="${ui.note}" role="status"></p>`

  const style = doc.createElement('style')
  style.textContent = `[data-claude-code-configuration]{height:100%;min-height:0;display:flex;flex-direction:column;gap:0}[data-claude-code-configuration] [hidden]{display:none!important}[data-claude-code-configuration]>nav{border-bottom:1px solid var(--ui-color-divider);padding:var(--ui-space-2) 0;gap:2px}[data-claude-code-configuration]>nav button{border:1px solid transparent;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:var(--ui-space-1) var(--ui-space-2)}[data-claude-code-configuration]>nav button:hover{color:var(--ui-color-text)}[data-claude-code-configuration]>nav button[aria-pressed=true]{color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary);background:transparent;font-weight:600}[data-claude-code-configuration] [data-claude-code-panel]{flex:1;min-height:0;display:flex;flex-direction:column;gap:var(--ui-space-1);overflow:auto}[data-claude-code-configuration] header{display:flex;justify-content:space-between;align-items:center;gap:var(--ui-space-2);padding:0;margin:0}[data-claude-code-configuration] header [data-root]{flex:1;min-width:0;margin:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;color:var(--ui-color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}[data-claude-code-configuration] [data-workspace]{display:grid;grid-template-columns:240px minmax(0,1fr);gap:var(--ui-space-3);flex:1;min-height:0;overflow:hidden}[data-claude-code-configuration] [data-hook-tab=true] [data-resources]{grid-column:1/-1;border-right:0;padding-right:0;min-width:0}[data-claude-code-configuration] [data-resources]{border-right:1px solid var(--ui-color-divider);padding-right:var(--ui-space-2);display:flex;flex-direction:column;gap:2px;overflow:auto}[data-claude-code-configuration] [data-resources] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;width:100%;min-width:0;box-sizing:border-box;text-align:left;gap:calc(var(--ui-space-1) / 2);white-space:normal;overflow-wrap:anywhere;border:1px solid transparent;border-left:3px solid transparent;border-radius:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2)}[data-claude-code-configuration] [data-resources] button:hover{background:var(--ui-color-surface-sunken)}[data-claude-code-configuration] [data-resources] button[aria-pressed=true]{border-left-color:var(--ui-color-primary);background:var(--ui-color-primary-faint);color:var(--ui-color-text)}[data-claude-code-configuration] [data-resources] small{display:block;color:var(--ui-color-muted)}[data-claude-code-configuration] [data-editor]{min-width:0;overflow:auto;padding-right:var(--ui-space-1);display:flex;flex-direction:column;gap:var(--ui-space-1)}[data-claude-code-configuration] [data-editor-heading]{justify-content:flex-start;flex-wrap:wrap}[data-claude-code-configuration] [data-editor-heading] h4{margin:0;font-size:var(--ui-font-size-h3);font-weight:700;color:var(--ui-color-text);overflow-wrap:anywhere}[data-claude-code-configuration] [data-read-only]{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);background:var(--ui-color-surface-sunken);padding:2px var(--ui-space-1);border-radius:var(--ui-radius)}[data-claude-code-configuration] [data-source]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);color:var(--ui-color-muted);margin:0;overflow-wrap:anywhere}[data-claude-code-configuration] [data-content]{width:100%;box-sizing:border-box;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-note);line-height:1.6;min-height:260px;resize:vertical;white-space:pre;tab-size:2;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);background:var(--ui-color-surface);color:var(--ui-color-text)}[data-claude-code-configuration] [data-feedback]{margin:0}[data-claude-code-configuration] [data-feedback]:empty{display:none}@media(max-width:760px){[data-claude-code-configuration] [data-workspace]{grid-template-columns:minmax(0,1fr)}[data-claude-code-configuration] [data-resources]{max-height:200px;border-right:0;border-bottom:1px solid var(--ui-color-divider);padding-right:0;padding-bottom:var(--ui-space-2)}}`

  container.append(tabs, panel, style)

  const get = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector)!
  const text = get<HTMLTextAreaElement>('[data-content]')

  let category: ClaudeCodeCategory = 'hook'
  let inventory: ClaudeCodeConfiguration | undefined
  let selectedKey: string | undefined
  let busy = false

  const feedback = (message: string) => { get('[data-feedback]').textContent = message }

  const button = (label: string, action: () => void) => {
    const control = doc.createElement('button')
    control.type = 'button'
    control.className = ui.button
    control.textContent = label
    control.addEventListener('click', action, { signal: abort.signal })
    return control
  }

  const updateControls = () => {
    const reload = get<HTMLButtonElement>('[data-reload]')
    reload.disabled = busy
    reload.textContent = busy ? '读取中…' : '读取配置'
    for (const control of tabs.querySelectorAll<HTMLButtonElement>('button')) control.disabled = busy
  }

  const run = async (operation: () => Promise<void>) => {
    if (busy || abort.signal.aborted) return
    busy = true
    updateControls()
    try {
      await operation()
    } catch (error) {
      if (!abort.signal.aborted) feedback(`读取失败：${failureMessage(error)}`)
    } finally {
      if (!abort.signal.aborted) {
        busy = false
        updateControls()
      }
    }
  }

  const openDocument = async (key: string) => {
    if (!inventory) return
    const { document: file } = await context.call<{ document: ClaudeCodeConfigurationDocument }>({
      action: 'configuration.read',
      category,
      binding: inventory.binding,
      key,
    })
    if (abort.signal.aborted) return
    selectedKey = file.key
    for (const item of get('[data-resources]').querySelectorAll<HTMLButtonElement>('button[data-file-key]')) {
      item.setAttribute('aria-pressed', String(item.dataset.fileKey === selectedKey))
    }
    get('[data-editor]').hidden = false
    get('[data-title]').textContent = file.label
    get('[data-read-only]').textContent = file.readOnlyReason ?? '只读'
    get('[data-source]').textContent = file.path
    get('[data-format]').textContent = file.format.toUpperCase()
    text.value = file.content
    feedback('')
  }

  const draw = () => {
    tabs.replaceChildren(...nativeCategories.map(item => {
      const label = item[0]!.toUpperCase() + item.slice(1)
      const tab = button(label, () => selectCategory(item))
      tab.setAttribute('aria-pressed', String(category === item))
      return tab
    }))
    panel.dataset.hookTab = String(category === 'hook')
    get('[data-editor]').hidden = true
    const sidebar = get('[data-resources]')
    sidebar.replaceChildren()
    selectedKey = undefined

    if (!inventory) {
      get('[data-root]').textContent = '当前系统用户 · Claude Code'
      return
    }
    get('[data-root]').textContent = `${inventory.root} · ${inventory.version}`

    if (category === 'hook') {
      const host = doc.createElement('section')
      host.dataset.hookPanel = ''
      sidebar.append(host)
      mountHookEntries(host, {
        entries: inventory.hooks.map(item => ({ ...item, readOnly: true })),
        signal: abort.signal,
        note: '静态扫描 settings.json 中的 hooks 配置，未执行脚本。',
      })
      return
    }

    const resources = inventory.resources[category] ?? []
    for (const resource of resources) {
      const item = resource.key
        ? button(resource.name, () => void run(() => openDocument(resource.key!)))
        : doc.createElement('p')
      if (!resource.key) item.textContent = resource.name
      else {
        item.dataset.fileKey = resource.key
        item.setAttribute('aria-label', resource.name)
      }
      const note = doc.createElement('small')
      note.textContent = `${resource.description}\n${resource.scope}`
      item.append(note)
      sidebar.append(item)
    }

    const files = inventory.files.filter(file => file.category === category && !resources.some(resource => resource.key === file.key))
    for (const file of files) {
      const item = button(file.label, () => void run(() => openDocument(file.key)))
      item.dataset.fileKey = file.key
      item.setAttribute('aria-label', file.label)
      const note = doc.createElement('small')
      note.textContent = file.path
      item.append(note)
      sidebar.append(item)
    }

    if (!sidebar.childElementCount) {
      const empty = doc.createElement('p')
      empty.className = ui.note
      empty.textContent = '当前类别未发现声明条目。'
      sidebar.append(empty)
    }
  }

  const load = async () => {
    const reply = await context.call<{ configuration: ClaudeCodeConfiguration }>({
      action: 'configuration.list',
      category,
    })
    if (abort.signal.aborted) return
    inventory = reply.configuration
    draw()
    if (category !== 'hook') {
      const firstKey = inventory.resources[category]?.find(item => item.key)?.key
        ?? inventory.files.find(file => file.category === category)?.key
      if (firstKey) await openDocument(firstKey)
    }
  }

  const selectCategory = (item: AgentCategory) => {
    if (busy) return
    category = item as ClaudeCodeCategory
    draw()
    void run(async () => {
      if (!inventory || (inventory.category && inventory.category !== category)) {
        await load()
      } else if (category !== 'hook') {
        const firstKey = inventory.resources[category]?.find(resource => resource.key)?.key
          ?? inventory.files.find(file => file.category === category)?.key
        if (firstKey) await openDocument(firstKey)
      }
    })
  }

  get('[data-reload]').addEventListener('click', () => void run(load), { signal: abort.signal })
  draw()

  return {
    activate(fresh = false) {
      queueMicrotask(() => {
        if (abort.signal.aborted) return
        if (fresh || !inventory) void run(load)
      })
    },
    invalidate() {
      inventory = undefined
      selectedKey = undefined
    },
    selectCategory,
    hasDrafts: () => false,
    draftCounts: () => ({}),
    isBusy: () => busy,
    getTargetLabel: () => (inventory ? '当前系统用户 · Claude Code' : undefined),
    dispose() {
      abort.abort()
      container.replaceChildren()
    },
  }
}
