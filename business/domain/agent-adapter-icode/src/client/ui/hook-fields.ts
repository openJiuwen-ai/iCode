// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import { icodeHookEvents, type HookRecord } from '@icode-teams/internal-agent-domain/icode-hooks'

export function mountChrysHookFields(container: HTMLElement, options: { hook: HookRecord; signal: AbortSignal; write(id: string, value: HookRecord): void; error(message: string): void }) {
  const doc = container.ownerDocument
  const attempt = (action: () => void) => { try { action() } catch (error) { options.error(failureMessage(error)) } }
  const button = (text: string, action: () => void) => { const control = doc.createElement('button'); control.type = 'button'; control.className = ui.button; control.textContent = text; control.addEventListener('click', action, { signal: options.signal }); return control }
  const edit = options, hook = options.hook
    const field = (label: string, value: string, change: (value: string) => void, choices?: string[]) => {
      const wrap = doc.createElement('label'); wrap.className = ui.field; const input = choices ? doc.createElement('select') : doc.createElement('input')
      if (input instanceof HTMLSelectElement) for (const item of choices!) { const opt = doc.createElement('option'); opt.value = item; opt.textContent = item; input.append(opt) }
      input.value = value; input.setAttribute('aria-label', label); wrap.append(doc.createTextNode(label), input); container.append(wrap)
      input.addEventListener('change', () => attempt(() => change(input.value)), { signal: options.signal })
    }
    field('Hook 标识', hook.id, value => edit.write(hook.id, { ...hook, id: value }))
    field('触发事件', hook.event, value => edit.write(hook.id, { ...hook, event: value }), icodeHookEvents)
    field('配置启用', String(hook.enabled !== false), value => edit.write(hook.id, { ...hook, enabled: value === 'true' }), ['true', 'false'])
    field('执行类型', String(hook.run.type), value => edit.write(hook.id, { ...hook, run: { ...hook.run, type: value, ...(value === 'script' && !hook.run.path ? { path: 'hook.py' } : value === 'command' && !hook.run.argv ? { argv: ['echo', 'hello'] } : value === 'shell' && !hook.run.shell ? { shell: 'echo hello' } : {}) } }), ['command', 'script', 'shell'])
    const actionKey = hook.run.type === 'command' ? 'argv' : hook.run.type === 'script' ? 'path' : 'shell'
    field(hook.run.type === 'command' ? '命令参数（JSON 数组）' : hook.run.type === 'script' ? '脚本路径' : 'Shell 命令', actionKey === 'argv' ? JSON.stringify(hook.run.argv) : String(hook.run[actionKey]), value => edit.write(hook.id, { ...hook, run: { ...hook.run, [actionKey]: actionKey === 'argv' ? JSON.parse(value) : value } }))
    const execution = hook.execution as Record<string, unknown> | undefined
    field('执行模式', String(execution?.mode ?? 'fire_and_forget'), value => edit.write(hook.id, { ...hook, execution: { ...execution, mode: value } }), ['blocking', 'async', 'fire_and_forget'])
    field('超时（秒）', execution?.timeout_seconds === undefined ? '' : String(execution.timeout_seconds), value => { const timeout = Number(value); if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('超时必须大于 0'); edit.write(hook.id, { ...hook, execution: { ...execution, timeout_seconds: timeout } }) })

    const advanced = doc.createElement('details'), summary = doc.createElement('summary'), raw = doc.createElement('textarea'); summary.textContent = '此条原生字段 · 动作、匹配与执行策略'; raw.value = JSON.stringify(hook, null, 2); raw.setAttribute('aria-label', 'Hook 原生字段')
    advanced.append(summary, raw, button('应用此条修改', () => attempt(() => edit.write(hook.id, JSON.parse(raw.value) as HookRecord)))); container.append(advanced)
}
