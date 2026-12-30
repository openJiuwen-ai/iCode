// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { UiStartupContext } from '../../../../client/ui/src/contracts/ui.js'
import type { SlotContribution } from '../../../../client/ui/src/contracts/slot-contribution.js'

declare const FIXTURE_VERSION: string
export const version = FIXTURE_VERSION
export const uiApi = '3'
const contribution: SlotContribution = { id: 'platform-startup', slot: 'startup', title: 'Platform test startup' }

export default function platformFixtureUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return config.register(contribution)
}

export function mount(container: HTMLElement, context: UiStartupContext) {
  const status = document.createElement('p')
  status.textContent = 'Checking platform fixture'
  container.append(status)
  void context.observation.tracedJson<{ result: { fixture: string; version: string } }>('platform.fixture.startup',
    '/api/bundles/test-platform-startup/call', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'fixture-status' }), signal: context.signal,
    }).then(({ response, value }) => {
      if (!response.ok || value.result?.fixture !== 'test-platform-startup' || value.result.version !== version) {
        throw new Error('Installed platform fixture did not answer its startup probe')
      }
      context.continue()
    }).catch(error => context.reportError(error))
  return () => status.remove()
}
