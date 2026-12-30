// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservedUiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { mountProjectSessions } from '../../../domain/session-management/src/client/ui/project-sessions.js'
export const personalUiFixtureIdentity = { contractVersion: 1 as const, subject: 'reader', serviceBindingId: `sha256:${'a'.repeat(64)}` }
export function mountPersonalUiFixture() {
  const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style)
  document.body.innerHTML = '<div id="root"></div>'
  const params = new URLSearchParams(location.search)
  const pickerMode = params.get('picker') === '1'
  const unsyncedMode = params.get('unsynced') === '1'
  const blueprintAvailable = params.get('blueprint') !== '0'
  const experienceAvailable = params.get('experience') !== '0'
  const hasRegion = (target: string) => target === 'project.blueprint'
    ? blueprintAvailable
    : target === 'project.experience'
      ? experienceAvailable
      : false
  const regions = {
    mount: () => () => {},
    has: hasRegion,
    observe: (target: string) => ({
      read: () => hasRegion(target),
      subscribe: () => () => {},
    }),
    subscribe: () => () => {},
  }
  const context: ObservedUiMountContext = { device: 'local', preview: false, contributionId: 'project-sessions', signal: new AbortController().signal, observation: browserObservation, regions, setDirty: () => {}, reportError: error => { throw error }, regionInput: { ...(pickerMode ? {} : { projectId: 'project-one' }), sessionId: new URLSearchParams(location.hash.split('?')[1]).get('session') ?? (params.get('task') === '1' ? 'cloud-one' : unsyncedMode ? 'cloud-unsynced' : undefined), ...(params.get('task') === '1' ? { targetScope: { projectId: 'project-one', taskId: 'task-one', nodeId: 'node-one' } } : {}), members: [{ id: 'author', name: '成员 A' }], requestIdentity: personalUiFixtureIdentity }, appearance: { mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', subscribe: listener => { window.addEventListener('theme-changed', listener); return () => window.removeEventListener('theme-changed', listener) } } }
  mountProjectSessions(document.getElementById('root')!, context)
}
