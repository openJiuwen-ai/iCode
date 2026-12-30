// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ContextMenuHost } from '../../../framework/client/ui/src/components/context-menu.js'
import { createRoot } from 'react-dom/client'
import type { BrowserObservation } from '../../../framework/client/ui/src/contracts/browser-observation.js'
import { createBrowserObservation } from '../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { mountProductionBusinessPage } from './production-business-page.js'
import { mountProductionClientsPage } from './production-clients-page.js'
import { mountProductionDependenciesPage } from './production-dependencies-page.js'
import { mountProductionAgentsPage, mountProductionDiagnosticsPage } from './shell/read-pages.js'
import { mountProductionServerPage } from './production-server-page.js'
import { mountProductionVersionsPage } from './production-versions-page.js'
import { ControlApp } from './shell/app.js'
import { createBrowserNavigationController, createBrowserSessionController, createBrowserThemeController } from './shell/browser.js'

declare global {
  interface Window {
    __controlObservation?: BrowserObservation
    __controlObservationReady?: Promise<BrowserObservation>
    __resolveControlObservation?: (observation: BrowserObservation) => void
    __controlObservationAuth?: (token: string) => void
    __controlAuthToken?: string
  }
}

const auth = { token: window.__controlAuthToken ?? '' }
const observation = createBrowserObservation({
  serviceName: 'control-ui',
  componentId: 'control-ui',
  nodeId: 'control-ui',
  headers: (): Record<string, string> => auth.token ? { authorization: `Bearer ${auth.token}` } : {},
})
window.__controlObservation = observation
window.__controlObservationAuth = token => { auth.token = token }
window.__resolveControlObservation?.(observation)

export function mountControlUi(root: HTMLElement) {
  const session = createBrowserSessionController(observation)
  const syncAuth = () => {
    const state = session.snapshot()
    auth.token = state.status === 'authenticated' ? state.session.accessToken : ''
  }
  session.subscribe(syncAuth)
  session.restore()
  syncAuth()
  const navigation = createBrowserNavigationController()
  const theme = createBrowserThemeController()
  theme.initialize()
  createRoot(root).render(<ControlApp session={session} navigation={navigation} theme={theme} />)
}

const root = document.getElementById('control-ui-root')
if (root) mountControlUi(root)
else {
  const menuRoot = document.createElement('div')
  document.body.append(menuRoot)
  createRoot(menuRoot).render(<ContextMenuHost />)
}

function hostOrFail<T>(host: T | undefined, message: string): T {
  if (host) return host
  const error = document.getElementById('login-error')
  if (error) error.textContent = '控制台脚本未加载完成。请刷新页面；若持续失败，请检查页面资源是否完整。'
  throw new Error(message)
}

const agentsRoot = document.getElementById('control-agents-root')
if (agentsRoot) mountProductionAgentsPage(agentsRoot, hostOrFail(window.__controlAgentsPage, 'Control agents page host is missing'))

const diagnosticsRoot = document.getElementById('control-diagnostics-root')
if (diagnosticsRoot) {
  mountProductionDiagnosticsPage(diagnosticsRoot, hostOrFail(window.__controlDiagnosticsPage, 'Control diagnostics page host is missing'))
}

const serverRoot = document.getElementById('control-server-root')
if (serverRoot) {
  mountProductionServerPage(serverRoot, hostOrFail(window.__controlServerPage, 'Control server page host is missing'))
}

const clientsRoot = document.getElementById('control-clients-root')
if (clientsRoot) {
  mountProductionClientsPage(clientsRoot, hostOrFail(window.__controlClientsPage, 'Control clients page host is missing'))
}

const businessRoot = document.getElementById('control-business-root')
if (businessRoot) {
  mountProductionBusinessPage(businessRoot, hostOrFail(window.__controlBusinessPage, 'Control business page host is missing'))
}

const dependenciesRoot = document.getElementById('control-dependencies-root')
if (dependenciesRoot) {
  mountProductionDependenciesPage(dependenciesRoot, hostOrFail(window.__controlDependenciesPage, 'Control dependencies page host is missing'))
}

const versionsRoot = document.getElementById('control-versions-root')
if (versionsRoot) {
  mountProductionVersionsPage(versionsRoot, hostOrFail(window.__controlVersionsPage, 'Control versions page host is missing'))
}
