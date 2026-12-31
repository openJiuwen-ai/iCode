// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SlotContribution } from '../../../../framework/client/ui/src/contracts/slot-contribution.js'
import type { Context } from '@deepseek-ai/cordis'

import { UI_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION
export const uiApi = UI_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'sample-tools-page', slot: 'page', hostPage: 'agent', region: 'additional', title: '工具管理' },
  { id: 'sample-tools-settings', slot: 'settings', title: '工具管理设置' },
]

export default function sampleToolManagementUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}

export function mount(container: HTMLElement, context: import('../../../../framework/client/ui/src/contracts/ui.js').UiMountContext) {
  const form = document.createElement('form')
  const label = document.createElement('label'); label.textContent = '工具名称'
  const input = document.createElement('input'); input.required = true; label.append(input)
  const button = document.createElement('button'); button.textContent = '管理工具'
  const status = document.createElement('p'); status.setAttribute('role', 'status')
  input.addEventListener('input', () => context.setDirty(true), { signal: context.signal })
  form.addEventListener('submit', event => {
    event.preventDefault()
    input.disabled = true; button.disabled = true
    void (async () => {
      try {
        const response = await fetch('/api/bundles/sample-tool-management/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: input.value }), signal: context.signal })
        const body = await response.json()
        context.signal.throwIfAborted()
        if (!response.ok) throw new Error(body.error ?? `请求失败 (${response.status})`)
        status.textContent = `已管理：${input.value}`; context.setDirty(false)
      } catch (error) { context.reportError(error) }
      finally { input.disabled = false; button.disabled = false }
    })()
  }, { signal: context.signal })
  form.append(label, button, status); container.append(form)
  return () => form.remove()
}
