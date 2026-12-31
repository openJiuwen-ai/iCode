// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import { modelDefaults, modelJsonMap, modelProviders, modelWarnings, parseModel, patchModel } from '@icode-teams/internal-agent-domain/chrys-model'

interface ModelEditorOptions {
  content: () => string
  changed: (content: string) => void
  error: (message: string) => void
  signal: AbortSignal
  profile?: () => Record<string, unknown>
}
export function mountModelFields(container: HTMLElement, options: ModelEditorOptions) {
  const doc = container.ownerDocument
  container.dataset.modelFields = ''
  container.replaceChildren()
  let profile: Record<string, unknown>
  try { profile = { ...modelDefaults, ...(options.profile?.() ?? parseModel(options.content())) }; profile.stream ??= modelDefaults.stream; if (profile.thinking_block_binding === false) profile.thinking_block_binding = 'off' }
  catch { const note = doc.createElement('p'); note.className = ui.note; note.textContent = '原生配置格式无效，请先修复文件。控件不会覆盖当前草稿。'; container.append(note); return }
  const style = doc.createElement('style')
  style.textContent = `[data-model-fields]{display:block!important}[data-model-section]{border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);margin-bottom:var(--ui-space-2)}[data-model-section]>h4{margin-bottom:var(--ui-space-2)}[data-model-common],[data-model-transport]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2) var(--ui-space-3)}[data-model-transport]{grid-template-columns:repeat(3,minmax(0,1fr))}[data-model-fields] .${ui.field.split(' ')[0]},#agent-management [data-model-fields] .${ui.field.split(' ')[0]}{display:grid;grid-template-columns:132px minmax(0,1fr);align-items:center;gap:var(--ui-space-1)}[data-model-fields] input,[data-model-fields] select{min-width:0;width:100%;box-sizing:border-box;height:32px;padding-top:0;padding-bottom:0}[data-model-fields] select{height:auto;min-height:34px;padding-top:6px;padding-bottom:6px;line-height:1.4}[data-model-fields] button{min-height:32px;padding-top:0;padding-bottom:0}[data-model-fields] input[type=checkbox],[data-configuration-editor] [data-model-fields] input[type=checkbox]{appearance:none;width:48px;height:28px;min-height:0;flex-shrink:0;align-self:center;padding:0;border:0;border-radius:999px;background:var(--ui-color-border);position:relative;cursor:pointer}[data-model-fields] input[type=checkbox]::after{content:"";position:absolute;width:24px;height:24px;left:2px;top:2px;border-radius:999px;background:var(--ui-color-surface);box-shadow:inset 0 0 0 1px var(--ui-color-border);transition:transform .12s}[data-model-fields] input[type=checkbox]:checked{background:var(--ui-color-primary)}[data-model-fields] input[type=checkbox]:checked::after{transform:translateX(20px)}[data-model-fields] input[type=checkbox]:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:2px}[data-model-extra]>summary{cursor:pointer;font-weight:600;margin-bottom:var(--ui-space-2)}[data-model-tables]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2);margin-top:var(--ui-space-2)}[data-model-table]{border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2)}[data-model-table]>header{display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--ui-space-2)}[data-model-row]{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr) 78px 30px;gap:var(--ui-space-1);margin-bottom:var(--ui-space-1)}[data-model-row][data-header=true]{grid-template-columns:minmax(0,1fr) minmax(0,1.5fr) 30px}[data-model-key-control]{display:flex;gap:var(--ui-space-1);min-width:0}[data-model-key-control] input{flex:1}[data-model-help]{grid-column:1/-1;color:var(--ui-color-muted);font-size:var(--ui-font-size-note);margin-top:var(--ui-space-1)!important}@media(max-width:1100px){[data-model-common],[data-model-tables]{grid-template-columns:1fr}[data-model-transport]{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:760px){[data-model-transport]{grid-template-columns:1fr}[data-model-fields] .${ui.field.split(' ')[0]}{grid-template-columns:110px minmax(0,1fr)}}`
  container.append(style)
  const change = (field: string, value: unknown) => {
    try { options.changed(patchModel(options.content(), field, value)); profile[field] = value; refreshWarnings() }
    catch (error) { options.error(failureMessage(error)) }
  }
  const section = doc.createElement('section'); section.dataset.modelSection = ''; section.innerHTML = '<h4>常用配置</h4>'
  const common = doc.createElement('div'); common.dataset.modelCommon = ''; section.append(common); container.append(section)
  const control = (parent: HTMLElement, field: string, title: string, kind: 'text' | 'number' | 'checkbox' | 'password' | ReadonlyArray<readonly [string, string]> = 'text') => {
    const label = doc.createElement('label'); label.className = ui.field; label.append(doc.createTextNode(title))
    const input = typeof kind === 'string' ? doc.createElement('input') : doc.createElement('select')
    input.setAttribute('aria-label', title); input.dataset.modelField = field
    if (input instanceof HTMLInputElement) { input.type = kind as string; input.autocomplete = 'off'; if (kind === 'number') input.step = ['http_connect_timeout', 'http_read_timeout'].includes(field) ? 'any' : '1'; if (kind === 'checkbox') input.checked = profile[field] === true }
    else for (const [value, name] of kind as ReadonlyArray<readonly [string, string]>) { const option = doc.createElement('option'); option.value = value; option.textContent = name; input.append(option) }
    input.value = String(profile[field] ?? '')
    const value=profile[field],numeric=kind==='number'
    const invalid=value!==undefined&&(kind==='checkbox'?typeof value!=='boolean':numeric?typeof value!=='number'||!Number.isFinite(value)||(['max_context_tokens','max_output_tokens','http_max_retries'].includes(field)&&!Number.isSafeInteger(value))||Number(value)<(field==='http_max_retries'?0:field==='max_context_tokens'?100:Number.MIN_VALUE):false)
    if(invalid){const note=doc.createElement('span');note.setAttribute('role','alert');note.textContent=title+'的值无效，请在原始配置文件中修复。';if(input instanceof HTMLInputElement){input.type='text';input.value=typeof value==='string'?value:JSON.stringify(value);input.readOnly=true}input.setAttribute('aria-invalid','true');label.append(input,note);parent.append(label);return input}
    input.addEventListener(input instanceof HTMLSelectElement || kind === 'checkbox' ? 'change' : 'input', () => {
      const value = kind === 'checkbox' ? (input as HTMLInputElement).checked : kind === 'number' ? input.value === '' ? '' : Number(input.value) : input.value
      change(field, value)
      if (field === 'provider') { const api = container.querySelector<HTMLSelectElement>('[data-model-field=api_style]'); if (api) api.disabled = ['anthropic', 'glm-openai', 'mock'].includes(String(value)) }
    }, { signal: options.signal })
    if (field === 'api_key') {
      const group = doc.createElement('div'); group.dataset.modelKeyControl = ''; group.append(input)
      const reveal = doc.createElement('button'); reveal.type = 'button'; reveal.className = ui.button; reveal.textContent = '显示'; reveal.setAttribute('aria-label', '显示或隐藏输入的密钥'); reveal.addEventListener('click', () => { const key = input as HTMLInputElement; key.type = key.type === 'password' ? 'text' : 'password'; reveal.textContent = key.type === 'password' ? '显示' : '隐藏' }, { signal: options.signal }); group.append(reveal)
      const env = doc.createElement('button'); env.type = 'button'; env.className = ui.button; env.textContent = '环境变量'; env.addEventListener('click', () => { input.value = '{{ENV_VAR}}'; (input as HTMLInputElement).type = 'text'; reveal.textContent = '隐藏'; change(field, input.value); input.focus(); (input as HTMLInputElement).select() }, { signal: options.signal }); group.append(env); label.append(group)
    } else label.append(input)
    parent.append(label)
    return input
  }
  const withCurrentChoice = (choices: ReadonlyArray<readonly [string, string]>, value: unknown): ReadonlyArray<readonly [string, string]> => {
    const current = typeof value === 'string' ? value.trim() : ''
    if (!current || choices.some(([item]) => item === current)) return choices
    return [...choices, [current, `${current}（原生配置）`]]
  }
  const providerChoices = withCurrentChoice(profile.provider === 'mock' ? [...modelProviders, ['mock', 'Mock（原生配置）']] : modelProviders, profile.provider)
  const apiStyleChoices = withCurrentChoice([['chat_completions', 'Chat Completions'], ['responses', 'Responses']], profile.api_style)
  control(common, 'name', '名称'); control(common, 'provider', '服务商', providerChoices)
  control(common, 'model_id', '模型 ID'); const api = control(common, 'api_style', 'API 样式', apiStyleChoices); api.disabled = ['anthropic', 'glm-openai', 'mock'].includes(String(profile.provider))
  control(common, 'base_url', '服务地址'); control(common, 'api_key', 'API 密钥', 'password')
  control(common, 'max_context_tokens', '最大上下文词元', 'number'); control(common, 'max_output_tokens', '最大输出词元', 'number')
  control(common, 'stream', '流式输出', 'checkbox'); control(common, 'vision', '视觉输入', 'checkbox')
  const help = doc.createElement('p'); help.dataset.modelHelp = ''; help.textContent = 'API 样式仅适用于 OpenAI、DeepSeek。密钥支持 {{ENV_VAR}}；*** 表示保留已存密钥，显示按钮不会取回原密钥。'; common.append(help)
  const extra = doc.createElement('details'); extra.dataset.modelSection = ''; extra.dataset.modelExtra = ''; extra.open = true; extra.innerHTML = '<summary>其他配置</summary>'
  const transport = doc.createElement('div'); transport.dataset.modelTransport = ''; extra.append(transport)
  control(transport, 'stream_requires_finish_reason', '检查流式结束原因', 'checkbox'); control(transport, 'thinking_block_binding', '思考块处理', [['auto', '自动'], ['drop_block', '丢弃失配块'], ['error', '报错'], ['off', '关闭']]); control(transport, 'auto_interleaved_thinking', '自动交错思考', 'checkbox')
  control(transport, 'http_connect_timeout', '连接超时（秒）', 'number'); control(transport, 'http_read_timeout', '读取超时（秒）', 'number'); control(transport, 'http_max_retries', '最大重试次数', 'number'); control(transport, 'verify_ssl', '验证 TLS 证书', 'checkbox'); control(transport, 'bypass_proxy', '绕过代理', 'checkbox')
  const tables = doc.createElement('div'); tables.dataset.modelTables = ''; extra.append(tables); container.append(extra)
  const table = (field: 'http_headers' | 'chat_options', title: string) => {
    const isHeader = field === 'http_headers', box = doc.createElement('section'); box.dataset.modelTable = ''; box.innerHTML = `<header><strong>${title}</strong></header>`; tables.append(box)
    const rows = doc.createElement('div'); box.append(rows)
    const add = doc.createElement('button'); add.type = 'button'; add.className = ui.button; add.textContent = '＋ 添加'; add.setAttribute('aria-label', `添加${title}`); box.querySelector('header')!.append(add)
    type Row = { key: string; value: string; type: string }
    let values: Row[] = []
    try { values = Object.entries(modelJsonMap(profile[field], field)).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value), type: typeof value === 'string' ? 'string' : 'json' })) }
    catch { const note = doc.createElement('p'); note.className = ui.note; note.textContent = `${title} 格式无效，请在原生文件中修复。`; box.append(note); add.disabled = true; return }
    const commit = () => {
      try {
        const object: Record<string, unknown> = Object.create(null), names = new Set<string>()
        for (const row of values) {
          if (!row.key && !row.value) continue
          const key = row.key.trim()
          if (!key || !row.value || names.has(isHeader ? key.toLowerCase() : key)) throw new Error('请填写唯一的参数名称与值')
          names.add(isHeader ? key.toLowerCase() : key)
          object[key] = row.type === 'string' ? row.value : JSON.parse(row.value)
        }
        change(field, Object.keys(object).length ? JSON.stringify(object) : '')
      } catch { change(field, '{ /* 未完成的表格配置，请修复后保存 */'); options.error(`${title} 有空值、重复名称或无效 JSON，请修复后保存`) }
    }
    const render = () => {
      rows.replaceChildren()
      for (const [index, row] of values.entries()) {
        const line = doc.createElement('div'); line.dataset.modelRow = ''; if (isHeader) line.dataset.header = 'true'
        for (const property of ['key', 'value'] as const) { const input = doc.createElement('input'); input.value = row[property]; input.placeholder = property === 'key' ? '名称' : isHeader ? '值' : '字符串或 JSON'; input.setAttribute('aria-label', `${title} ${index + 1} ${property === 'key' ? '名称' : '值'}`); if (property === 'value' && /authorization|key|token|secret|password|cookie/i.test(row.key)) input.type = 'password'; input.addEventListener('input', () => { row[property] = input.value; if (property === 'key') { const valueInput = line.querySelectorAll<HTMLInputElement>('input')[1]; if (valueInput) valueInput.type = /authorization|key|token|secret|password|cookie|credential/i.test(row.key) ? 'password' : 'text' } commit() }, { signal: options.signal }); line.append(input) }
        if (!isHeader) { const type = doc.createElement('select'); type.setAttribute('aria-label', `${title} ${index + 1} 类型`); for (const [value, text] of [['string', '字符串'], ['json', 'JSON']]) { const option = doc.createElement('option'); option.value = value; option.textContent = text; type.append(option) } type.value = row.type; type.addEventListener('change', () => { row.type = type.value; commit() }, { signal: options.signal }); line.append(type) }
        const remove = doc.createElement('button'); remove.type = 'button'; remove.className = ui.button; remove.textContent = '×'; remove.setAttribute('aria-label', `删除${title}第 ${index + 1} 行`); remove.addEventListener('click', () => { values.splice(index, 1); commit(); render() }, { signal: options.signal }); line.append(remove); rows.append(line)
      }
      if (!values.length) { const empty = doc.createElement('p'); empty.className = ui.note; empty.textContent = '未配置'; rows.append(empty) }
    }
    add.addEventListener('click', () => { values.push({ key: '', value: '', type: 'string' }); render(); rows.querySelector<HTMLInputElement>('[data-model-row]:last-child input')?.focus() }, { signal: options.signal }); render()
  }
  table('http_headers', '额外请求头'); table('chat_options', 'Chat 选项')
  const tip = doc.createElement('p'); tip.dataset.modelHelp = ''; tip.textContent = 'Chat 选项支持字符串与 JSON 值（数字、布尔、对象、数组）。受保护字段和保留请求头会在校验时提示；保存后新启动的 iCode 读取配置。'; extra.append(tip)
  const warning = doc.createElement('p'); warning.className = ui.note; warning.setAttribute('role', 'status'); extra.append(warning)
  const refreshWarnings = () => { try { warning.textContent = modelWarnings(parseModel(options.content())).join(' '); warning.hidden = !warning.textContent } catch { warning.hidden = true } }
  refreshWarnings()
}
