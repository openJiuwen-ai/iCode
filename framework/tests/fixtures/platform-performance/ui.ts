// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiStartupContext } from '../../../client/ui/src/contracts/ui.js'
export const version = '1.0.0'
export const uiApi = '5'
export default function apply(_ctx: unknown, config: { register: (value: unknown) => () => void }) {
  const releaseStartup = config.register({ id: 'performance-startup', slot: 'startup', title: 'Mechanism startup' })
  const releasePage = config.register({ id: 'performance-page', slot: 'page', title: 'Performance probe' })
  return () => { releasePage(); releaseStartup() }
}
export function mount(container: HTMLElement, context: UiStartupContext) {
  if (context.contributionId === 'performance-startup') {
    queueMicrotask(() => { if (!context.signal.aborted) context.continue() })
    return () => undefined
  }
  const button = document.createElement('button'); button.textContent = 'Probe'; button.dataset.performanceProbe = 'ready'
  let sequence = 0
  const click = async () => {
    const value = await context.observation.tracedJson<{ result: { sequence: number } }>('performance.probe.click', '/api/bundles/performance-client/call', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'echo', sequence: ++sequence }), signal: context.signal,
    })
    if (!value.response.ok || value.value.result.sequence !== sequence) throw new Error('probe response mismatch')
    button.dataset.sequence = String(sequence)
  }
  const listener = () => { void click().catch(error => { button.dataset.error = String(error) }) }
  button.addEventListener('click', listener); container.append(button)
  return () => { button.removeEventListener('click', listener); button.remove() }
}
