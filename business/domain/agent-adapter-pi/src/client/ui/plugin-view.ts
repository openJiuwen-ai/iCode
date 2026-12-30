// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '@icode-teams/plugin-sdk/ui'
import type { PiConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

export interface PiPluginViewState { selected: string; query: string }
interface ExtensionEntry { id: string; name: string; path: string; configured: boolean; discovered: boolean }

export function mountPiPlugins(container: HTMLElement, options: { configuration: PiConfigurationSummary; readOnlyReason: string; signal: AbortSignal; state: PiPluginViewState }) {
  const doc = container.ownerDocument, { configuration, signal, state } = options
  const extensions = new Map<string, ExtensionEntry>()
  for (const [paths, source] of [[configuration.configuredExtensions, 'configured'], [configuration.extensionFiles, 'discovered']] as const) {
    for (const path of paths) {
      let entry = extensions.get(path)
      if (!entry) {
        entry = { id: `extension:${path}`, name: path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path, path, configured: false, discovered: false }
        extensions.set(path, entry)
      }
      entry[source] = true
    }
  }
  const entries = [...extensions.values()]
  const pathHint = (entry: ExtensionEntry) => {
    const parts = entry.path.replace(/\\/g, '/').split('/').filter(Boolean)
    const peers = entries.filter(item => item.name === entry.name && item.id !== entry.id)
    for (let length = 2; length <= parts.length; length++) {
      const suffix = parts.slice(-length).join('/')
      if (peers.every(item => item.path.replace(/\\/g, '/').split('/').filter(Boolean).slice(-length).join('/') !== suffix)) return suffix
    }
    return entry.path
  }
  if (!['settings', 'theme'].includes(state.selected) && !entries.some(entry => entry.id === state.selected)) state.selected = 'settings'
  container.replaceChildren(); container.dataset.piPlugins = ''; container.dataset.wide = ''
  const style = doc.createElement('style')
  style.textContent = `
    [data-pi-plugins]{display:grid;grid-template-columns:minmax(180px,30%) minmax(0,1fr);gap:var(--ui-space-3);min-width:0;min-height:0}
    [data-pi-plugin-picker]{min-width:0;border-right:1px solid var(--ui-color-divider);padding-right:var(--ui-space-2)}
    [data-pi-plugin-picker]>summary{display:none;cursor:pointer;overflow-wrap:anywhere;font-size:var(--ui-font-size-note);padding:var(--ui-space-1) 0}
    [data-pi-plugin-sidebar]{display:flex;flex-direction:column;gap:var(--ui-space-2);min-width:0}
    [data-pi-plugin-extensions]{max-height:clamp(180px,40dvh,360px);overflow:auto;overscroll-behavior:contain}
    [data-pi-plugin-search]{width:100%;min-width:0;box-sizing:border-box;font:inherit;color:var(--ui-color-text);background:var(--ui-color-surface);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-1) var(--ui-space-2)}
    [data-pi-plugin-group]{display:grid;gap:calc(var(--ui-space-1) / 2);min-width:0}
    [data-pi-plugin-group]>p{margin:0;padding:0 var(--ui-space-2);font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
    [data-pi-plugin-list]{display:grid;gap:2px;align-content:start;min-width:0}
    [data-pi-plugin-sidebar] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;gap:calc(var(--ui-space-1) / 2);text-align:left;white-space:normal;overflow-wrap:anywhere;border:1px solid transparent;border-left:3px solid transparent;border-radius:0;background:transparent;padding:var(--ui-space-1) var(--ui-space-2)}
    [data-pi-plugin-sidebar] button:hover{background:var(--ui-color-surface-sunken)}
    [data-pi-plugin-sidebar] button[aria-current=true]{background:var(--ui-color-primary-faint);border-left-color:var(--ui-color-primary);color:var(--ui-color-text)}
    [data-pi-plugin-sidebar] small{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
    [data-pi-plugin-path-hint]{font-family:var(--ui-font-family);font-weight:400;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    [data-pi-plugin-detail]{display:flex;flex-direction:column;gap:var(--ui-space-2);align-self:start;min-width:0}
    [data-pi-plugin-detail]>header{display:flex;align-items:center;flex-wrap:wrap;gap:var(--ui-space-1)}
    [data-pi-plugin-detail] h4,[data-pi-plugin-detail] h5{margin:0;font-size:var(--ui-font-size-body);font-weight:600;overflow-wrap:anywhere}
    [data-pi-plugin-detail] [data-read-only]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}
    [data-pi-plugin-detail] [data-pi-plugin-facts]{display:grid;grid-template-columns:80px minmax(0,1fr);gap:calc(var(--ui-space-1) / 2) var(--ui-space-2);margin:0;padding:0;background:transparent}
    [data-pi-plugin-detail] dd,[data-pi-plugin-paths]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;overflow-wrap:anywhere;min-width:0}
    [data-pi-plugin-declarations]{display:flex;flex-direction:column;gap:var(--ui-space-1)}
    [data-pi-plugin-paths]{display:grid;gap:calc(var(--ui-space-1) / 2);list-style:none;margin:0;padding:0}
    [data-pi-plugin-detail] p{margin:0}
    @media(max-width:760px){[data-pi-plugins]{grid-template-columns:minmax(0,1fr)}[data-pi-plugin-picker]{border-right:0;border-bottom:1px solid var(--ui-color-divider);padding-right:0;padding-bottom:var(--ui-space-1)}[data-pi-plugin-picker]>summary{display:list-item;list-style-position:inside}[data-pi-plugin-sidebar]{padding-top:var(--ui-space-2)}}
  `
  const sidebar = doc.createElement('aside'); sidebar.dataset.piPluginSidebar = ''; sidebar.setAttribute('aria-label', 'Plugin 资源列表')
  const picker = doc.createElement('details'), pickerSummary = doc.createElement('summary'); picker.dataset.piPluginPicker = ''; picker.append(pickerSummary, sidebar)
  const narrow = doc.defaultView!.matchMedia('(max-width:760px)')
  const resize = () => { picker.open = !narrow.matches }
  narrow.addEventListener('change', resize, { signal }); resize()
  const search = doc.createElement('input'); search.type = 'search'; search.dataset.piPluginSearch = ''; search.placeholder = '搜索扩展'; search.setAttribute('aria-label', '搜索扩展'); search.value = state.query
  const settings = doc.createElement('div'); settings.dataset.piPluginGroup = ''
  const settingsHeading = doc.createElement('p'); settingsHeading.textContent = '设置'
  const settingsList = doc.createElement('div'); settingsList.dataset.piPluginList = ''
  settings.append(settingsHeading, settingsList)
  const group = doc.createElement('div'); group.dataset.piPluginGroup = ''
  const groupHeading = doc.createElement('p'), list = doc.createElement('div'); list.dataset.piPluginList = ''; list.dataset.piPluginExtensions = ''
  group.append(groupHeading, list); sidebar.append(search, settings, group)
  const detail = doc.createElement('section'); detail.dataset.piPluginDetail = ''; detail.setAttribute('aria-label', '所选 Plugin 资源详情'); detail.setAttribute('aria-live', 'polite')
  container.append(style, picker, detail)
  const sourceLabel = (entry: ExtensionEntry) => [entry.configured ? '配置声明' : '', entry.discovered ? '目录扫描' : ''].filter(Boolean).join(' · ')
  const button = (id: string, name: string, source?: string) => {
    const control = doc.createElement('button'); control.type = 'button'; control.className = ui.button; control.dataset.piPluginId = id; control.setAttribute('aria-current', String(id === state.selected))
    const label = doc.createElement('span'); label.textContent = name; control.append(label)
    if (source) { const note = doc.createElement('small'); note.textContent = source; control.append(note) }
    return control
  }
  const drawDetail = () => {
    detail.replaceChildren()
    const entry = entries.find(item => item.id === state.selected)
    const header = doc.createElement('header'), title = doc.createElement('h4'), readOnly = doc.createElement('span')
    title.textContent = state.selected === 'settings' ? '扩展配置' : state.selected === 'theme' ? '主题' : entry!.name
    pickerSummary.textContent = title.textContent + (entry ? ' · ' + pathHint(entry) : '') + ' · 切换扩展'
    readOnly.dataset.readOnly = ''; readOnly.textContent = options.readOnlyReason; header.append(title, readOnly); detail.append(header)
    const rows: Array<[string, string]> = state.selected === 'settings'
      ? [['配置目录', configuration.configRoot], ['设置文件', configuration.settingsPath], ['文件状态', configuration.settingsPresent ? '已存在' : '未创建']]
      : state.selected === 'theme' ? [['主题名称', configuration.theme ?? '原生配置未指定'], ['配置来源', configuration.settingsPath]]
      : [['来源', sourceLabel(entry!)], [entry!.discovered ? '文件位置' : '配置值', entry!.path], ...(entry!.configured ? [['配置来源', configuration.settingsPath] as [string, string]] : [])]
    const facts = doc.createElement('dl'); facts.dataset.piPluginFacts = ''
    for (const [label, value] of rows) { const term = doc.createElement('dt'), description = doc.createElement('dd'); term.textContent = label; description.textContent = value; facts.append(term, description) }
    detail.append(facts)
    if (state.selected === 'settings') {
      const declarations = doc.createElement('section'); declarations.dataset.piPluginDeclarations = ''
      const heading = doc.createElement('h5'); heading.textContent = '配置中的扩展'; declarations.append(heading)
      const paths = [...extensions.values()].filter(item => item.configured)
      if (paths.length) {
        const values = doc.createElement('ul'); values.dataset.piPluginPaths = ''
        for (const item of paths) { const value = doc.createElement('li'); value.textContent = item.path; values.append(value) }
        declarations.append(values)
      } else { const empty = doc.createElement('p'); empty.className = ui.note; empty.textContent = '未配置显式扩展'; declarations.append(empty) }
      detail.append(declarations)
    }
  }
  const draw = () => {
    const query = state.query.trim().toLocaleLowerCase()
    const visible = entries.filter(entry => `${entry.name} ${entry.path}`.toLocaleLowerCase().includes(query))
    if (!['settings', 'theme'].includes(state.selected) && !visible.some(entry => entry.id === state.selected)) state.selected = 'settings'
    settingsList.replaceChildren(button('settings', '扩展配置'), button('theme', '主题'))
    groupHeading.textContent = `扩展 · ${visible.length}`
    list.replaceChildren(...visible.map(entry => {
      const control = button(entry.id, entry.name, sourceLabel(entry)), hint = doc.createElement('small')
      hint.dataset.piPluginPathHint = ''; hint.textContent = pathHint(entry); control.title = entry.path
      control.setAttribute('aria-label', `${entry.name} · ${entry.path}`); control.append(hint); return control
    }))
    if (!visible.length) { const empty = doc.createElement('p'); empty.className = ui.note; empty.textContent = entries.length ? '没有匹配的扩展' : '暂无扩展'; list.append(empty) }
    drawDetail()
  }
  sidebar.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const control = event.target.closest<HTMLButtonElement>('button[data-pi-plugin-id]')
    if (control) {
      state.selected = control.dataset.piPluginId!
      sidebar.querySelectorAll<HTMLButtonElement>('button[data-pi-plugin-id]').forEach(button => button.setAttribute('aria-current', String(button.dataset.piPluginId === state.selected)))
      drawDetail()
      if (narrow.matches) { picker.open = false; pickerSummary.focus() }
    }
  }, { signal })
  search.addEventListener('input', () => { state.query = search.value; draw() }, { signal }); draw()
}
