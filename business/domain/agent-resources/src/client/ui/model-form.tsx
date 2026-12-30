// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Alert, Button, Form, Input, Select } from 'antd'
import { ResourceDialogTheme } from './resource-dialog-theme.js'
import { mountUiOverlay, ui } from '@icode-teams/plugin-sdk/ui'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { modelDefaults, modelProviders, validateModel } from '@icode-teams/internal-agent-domain/chrys-model'

export type ModelFields = {
  name: string; provider: string; modelId: string; baseUrl: string; apiKey: string; description: string
  api_style?: string | null; thinking_block_binding?: string | null
  max_context_tokens?: number | null; max_output_tokens?: number | null
  http_connect_timeout?: number | null; http_read_timeout?: number | null; http_max_retries?: number | null
  vision?: boolean; stream?: boolean; stream_requires_finish_reason?: boolean; auto_interleaved_thinking?: boolean
}
type Failure = { message: string; unconfirmed: boolean }
type Options = {
  title: string
  submitText: string
  initial?: Partial<ModelFields>
  existingProfile?: Record<string, unknown>
  signal: AbortSignal
  onSubmit(model: ModelFields): Promise<void>
  failure(error: unknown): Failure
}
const fieldErrors: Partial<Record<'name' | 'provider' | 'modelId' | 'baseUrl' | 'apiKey', string[]>> = {
  name: ['请填写名称'],
  provider: ['Model Provider is not supported by this iCode adapter'],
  modelId: ['请填写有效模型 ID（可打印 ASCII）'],
  baseUrl: ['服务地址必须是 HTTP 或 HTTPS URL'],
  apiKey: ['API 密钥只能包含可打印 ASCII；支持 {{ENV_VAR}}'],
}
const modelIdError = '请填写有效的模型 ID（仅可打印 ASCII）'
const knownModelKeys = new Set([
  'id', 'name', 'provider', 'model_id', 'base_url', 'api_key',
  'api_style', 'thinking_block_binding', 'max_context_tokens', 'max_output_tokens',
  'http_connect_timeout', 'http_read_timeout', 'http_max_retries',
  'vision', 'stream', 'stream_requires_finish_reason', 'auto_interleaved_thinking',
  'metadata', 'verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options',
])
const hasModelValue = (record: Record<string, unknown>, key: string): boolean => Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== ''
const apiStyleChoices: Array<[string, string]> = [['chat_completions', 'Chat Completions'], ['responses', 'Responses']]
const thinkingChoices: Array<[string, string]> = [['auto', '自动'], ['drop_block', '丢弃失配块'], ['error', '报错'], ['off', '关闭']]
const numberAdvancedFields: ReadonlyArray<{ key: 'max_context_tokens' | 'max_output_tokens' | 'http_connect_timeout' | 'http_read_timeout' | 'http_max_retries'; label: string; step: string; min: string }> = [
  { key: 'max_context_tokens', label: '最大上下文词元', step: '1', min: '100' },
  { key: 'max_output_tokens', label: '最大输出词元', step: '1', min: '1' },
  { key: 'http_connect_timeout', label: '连接超时（秒）', step: 'any', min: '0.1' },
  { key: 'http_read_timeout', label: '读取超时（秒）', step: 'any', min: '0.1' },
  { key: 'http_max_retries', label: '最大重试次数', step: '1', min: '0' },
]
const booleanAdvancedFields: ReadonlyArray<{ key: 'stream' | 'vision' | 'stream_requires_finish_reason' | 'auto_interleaved_thinking'; label: string }> = [
  { key: 'stream', label: '流式输出' },
  { key: 'vision', label: '视觉输入' },
  { key: 'stream_requires_finish_reason', label: '检查流式结束原因' },
  { key: 'auto_interleaved_thinking', label: '自动交错思考' },
]

function ModelForm({ options, finish }: { options: Options; finish(saved: boolean): void }) {
  const [form] = Form.useForm<ModelFields>()
  const submitting = useRef(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<Failure>()
  const [advOpen, setAdvOpen] = useState(false)
  const existing = options.existingProfile ?? {}
  const effective: Record<string, unknown> = { ...modelDefaults, ...existing }
  const extraKeys = Object.keys(existing).filter(key => !knownModelKeys.has(key) && hasModelValue(existing, key))
  const resolvedProvider = (options.initial?.provider ?? '').trim() || String(modelDefaults.provider)
  const providerOptions: Array<{ value: string; label: string }> = modelProviders.map(([value, label]) => ({ value, label }))
  if (!providerOptions.some(item => item.value === resolvedProvider)) providerOptions.push({ value: resolvedProvider, label: resolvedProvider })
  const [selectedProvider, setSelectedProvider] = useState(resolvedProvider)
  const dirtyAdvanced = useRef(new Set<string>())
  const [selectAdv, setSelectAdv] = useState<Record<string, string>>({
    api_style: typeof effective.api_style === 'string' && effective.api_style ? effective.api_style : String(modelDefaults.api_style ?? ''),
    thinking_block_binding: typeof effective.thinking_block_binding === 'string' && effective.thinking_block_binding ? effective.thinking_block_binding : String(modelDefaults.thinking_block_binding ?? ''),
  })
  const [numberAdv, setNumberAdv] = useState<Record<string, string>>(() => Object.fromEntries(numberAdvancedFields.map(({ key }) => [
    key,
    typeof effective[key] === 'number' ? String(effective[key]) : String(modelDefaults[key] ?? ''),
  ])))
  const [boolAdv, setBoolAdv] = useState<Record<string, boolean>>(() => Object.fromEntries(booleanAdvancedFields.map(({ key }) => [
    key,
    effective[key] === true,
  ])))

  const focusError = (names: Array<keyof ModelFields>) => {
    form.focusField(names[0])
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const name of names) document.getElementById(`resource-model_${name}`)
      ?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(3px)' }, { transform: 'translateX(0)' }], { duration: 180 })
  }
  const save = async (values: ModelFields) => {
    if (submitting.current || failure?.unconfirmed || options.signal.aborted) return
    const model: ModelFields = {
      ...values,
      name: values.name.trim(),
      modelId: values.modelId.trim(),
      baseUrl: values.baseUrl.trim(),
      description: values.description.trim(),
    }
    if (dirtyAdvanced.current.size) {
      const preview: Record<string, unknown> = {
        ...existing,
        id: typeof existing.id === 'string' && existing.id ? existing.id : 'preview',
        name: model.name || 'preview',
        provider: model.provider || 'openai',
        model_id: model.modelId || 'preview',
        base_url: model.baseUrl ?? '',
        api_key: model.apiKey ?? '',
      }
      for (const key of dirtyAdvanced.current) {
        const had = hasModelValue(existing, key)
        if (key in boolAdv) {
          const checked = boolAdv[key]!
          ;(model as Record<string, unknown>)[key] = checked
          preview[key] = checked
        } else if (key in selectAdv) {
          const val = (selectAdv[key] ?? '').trim()
          if (val) { (model as Record<string, unknown>)[key] = val; preview[key] = val }
          else if (had) { (model as Record<string, unknown>)[key] = null; delete preview[key] }
        } else if (key in numberAdv) {
          const raw = (numberAdv[key] ?? '').trim()
          if (!raw) {
            if (had) { (model as Record<string, unknown>)[key] = null; delete preview[key] }
          } else {
            const num = Number(raw)
            if (!Number.isFinite(num)) { setFailure({ message: '请填写有效的数值参数', unconfirmed: false }); return }
            ;(model as Record<string, unknown>)[key] = num
            preview[key] = num
          }
        }
      }
      try { validateModel(preview) } catch (error) {
        setFailure({ message: failureMessage(error), unconfirmed: false })
        return
      }
    }
    submitting.current = true; setSaving(true); setFailure(undefined)
    try { await options.onSubmit(model) }
    catch (error) {
      if (options.signal.aborted) return
      const problem = options.failure(error)
      const field = !problem.unconfirmed && (Object.keys(fieldErrors) as Array<keyof typeof fieldErrors>).find(key => fieldErrors[key]!.includes(problem.message))
      if (field) {
        form.setFields([{ name: field, errors: [field === 'provider' ? '请选择有效的服务商' : field === 'modelId' ? modelIdError : problem.message] }])
        requestAnimationFrame(() => { if (!options.signal.aborted) focusError([field]) })
      } else setFailure(problem)
      return
    } finally {
      submitting.current = false
      if (!options.signal.aborted) setSaving(false)
    }
    if (!options.signal.aborted) finish(true)
  }
  const disabled = saving || failure?.unconfirmed === true
  const selectOptionsFor = (choices: Array<[string, string]>, current: string) =>
    current && !choices.some(([v]) => v === current) ? [...choices, [current, current] as [string, string]] : choices
  return <Form form={form} name="resource-model" className="resource-model-form" layout="vertical" noValidate
    initialValues={{ name: '', modelId: '', baseUrl: '', apiKey: '', description: '', ...options.initial, provider: resolvedProvider }}
    disabled={disabled} onFinish={save}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || submitting.current) return
      if (event.target instanceof Element && event.target.closest('[role="combobox"][aria-expanded="true"]')) return
      event.stopPropagation()
      finish(false)
    }}
    onFinishFailed={({ errorFields }) => focusError(errorFields.map(field => field.name[0] as keyof ModelFields))}>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="name" label="名称" rules={[{ required: true, whitespace: true, message: '请填写名称' }]}>
      <Input aria-label="名称" autoFocus autoComplete="off" />
    </Form.Item>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="provider" label="服务商" rules={[{ required: true, message: '请选择有效的服务商' }]}>
      <Select aria-label="服务商" options={providerOptions} getPopupContainer={node => node.parentElement!} onChange={value => setSelectedProvider(value)} />
    </Form.Item>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="modelId" label="模型 ID" required rules={[{ validator: (_, value: string) => value?.trim() && /^[\x20-\x7e]+$/.test(value.trim()) && value.trim() !== '<Model Not Configured>' ? Promise.resolve() : Promise.reject(new Error(modelIdError)) }]}>
      <Input aria-label="模型 ID" autoComplete="off" />
    </Form.Item>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="baseUrl" label="服务地址（可选）" rules={[{ validator: (_, value: string) => !value?.trim() || URL.canParse(value.trim()) && ['http:', 'https:'].includes(new URL(value.trim()).protocol) ? Promise.resolve() : Promise.reject(new Error('服务地址必须是 HTTP 或 HTTPS URL')) }]}>
      <Input aria-label="服务地址" autoComplete="off" />
    </Form.Item>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="apiKey" label="API 密钥（可选）" rules={[{ pattern: /^[\x20-\x7e]*$/, message: 'API 密钥只能包含可打印 ASCII；支持 {{ENV_VAR}}' }]}>
      <Input.Password aria-label="API 密钥" autoComplete="off" />
    </Form.Item>
    <Form.Item style={{ marginBottom: 'var(--ui-space-inner)' }} name="description" label="描述（可选）"><Input aria-label="描述" /></Form.Item>
    <div className="arc-model-params arc-model-params-edit">
      <div className="arc-param-bar">
        <button type="button" className="arc-param-toggle" aria-expanded={advOpen} disabled={disabled} onClick={() => setAdvOpen(open => !open)}>
          {advOpen ? '收起其余模型参数 ▴' : '其余模型参数 ▾'}
        </button>
      </div>
      <div className="arc-param-panel" hidden={!advOpen}>
        <div className="arc-model-adv-grid">
          <label className={ui.field}>API 样式
            <select aria-label="API 样式" disabled={disabled} value={selectAdv.api_style}
              title={['anthropic', 'glm-openai', 'mock'].includes(selectedProvider) ? 'API 样式仅适用于 OpenAI、DeepSeek' : ''}
              onChange={event => { dirtyAdvanced.current.add('api_style'); setSelectAdv(prev => ({ ...prev, api_style: event.target.value })); setFailure(undefined) }}>
              {selectOptionsFor(apiStyleChoices, selectAdv.api_style ?? '').map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className={ui.field}>思考块处理
            <select aria-label="思考块处理" disabled={disabled} value={selectAdv.thinking_block_binding}
              onChange={event => { dirtyAdvanced.current.add('thinking_block_binding'); setSelectAdv(prev => ({ ...prev, thinking_block_binding: event.target.value })); setFailure(undefined) }}>
              {selectOptionsFor(thinkingChoices, selectAdv.thinking_block_binding ?? '').map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {numberAdvancedFields.map(({ key, label, step, min }) => (
            <label key={key} className={ui.field}>{label}
              <input type="number" step={step} min={min} autoComplete="off" aria-label={label} disabled={disabled}
                placeholder={`默认 ${modelDefaults[key]}`} value={numberAdv[key] ?? ''}
                onChange={event => { dirtyAdvanced.current.add(key); setNumberAdv(prev => ({ ...prev, [key]: event.target.value })); setFailure(undefined) }} />
            </label>
          ))}
        </div>
        <div className="arc-model-switch-grid">
          {booleanAdvancedFields.map(({ key, label }) => (
            <label key={key} className="arc-model-switch">
              <span>{label}</span>
              <input type="checkbox" aria-label={label} disabled={disabled} checked={boolAdv[key] === true}
                onChange={event => { dirtyAdvanced.current.add(key); setBoolAdv(prev => ({ ...prev, [key]: event.target.checked })); setFailure(undefined) }} />
            </label>
          ))}
        </div>
        {extraKeys.length > 0 && <p className="arc-param-footnote arc-param-warn">{`另含未验证字段：${extraKeys.join('、')}（暂不支持发布，保存时原样保留）`}</p>}
        <p className="arc-param-footnote">{options.existingProfile ? '未修改的参数与本机配置在保存时原样保留；数值留空保存可恢复默认值。' : '未修改项将沿用 iCode 默认值；修改后的参数随发布共享。'}</p>
      </div>
    </div>
    {failure && <Alert type={failure.unconfirmed ? 'warning' : 'error'} title={failure.message} role="alert" />}
    <div className={ui.actions} style={{ marginTop: 'var(--ui-space-inner)' }}>
      <Button disabled={saving} onClick={() => finish(false)}>{failure?.unconfirmed ? '关闭' : '取消'}</Button>
      <Button type="primary" htmlType="submit" aria-label={options.submitText} loading={saving} disabled={failure?.unconfirmed}>{options.submitText}</Button>
    </div>
  </Form>
}

export function showModelForm(options: Options): Promise<boolean> {
  if (options.signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overlay = document.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', options.title)
    const card = document.createElement('div'); card.className = ui.dialogCard
    const heading = document.createElement('h3'); heading.textContent = options.title
    const host = document.createElement('div'); card.append(heading, host); overlay.append(card)
    const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    overlay.dataset.noCopy = ''
    const unmount = mountUiOverlay(overlay, options.signal)
    let finished = false
    const finish = (saved: boolean) => {
      if (finished) return
      finished = true; options.signal.removeEventListener('abort', abort); root.unmount(); unmount(); resolve(saved)
      requestAnimationFrame(() => { if (!options.signal.aborted && trigger?.isConnected) trigger.focus() })
    }
    const abort = () => finish(false)
    options.signal.addEventListener('abort', abort, { once: true })
    root.render(<ResourceDialogTheme host={host}><ModelForm options={options} finish={finish} /></ResourceDialogTheme>)
  })
}
