// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ControlSurface } from './shell/surface.js'
import { ServerPage } from './pages/server/page.js'
import type { ServerLocation, ServerNavigate } from './pages/server/navigation.js'

export interface LegacyServerPageHost {
  readonly active: boolean
  readonly location: ServerLocation
  readonly currentUserId?: string
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: () => void): () => void
  navigate: ServerNavigate
}

declare global {
  interface Window {
    __controlServerPage?: LegacyServerPageHost
  }
}

function LegacyServerPage({ host }: { host: LegacyServerPageHost }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active, () => host.active)
  const userId = useSyncExternalStore(host.subscribe, () => host.currentUserId)
  const location = useSyncExternalStore(host.subscribe, () => host.location, () => host.location)
  return active ? <ControlSurface><ServerPage key={userId} session={host} location={location} onNavigate={host.navigate} /></ControlSurface> : null
}

export function mountProductionServerPage(root: HTMLElement, host: LegacyServerPageHost) {
  createRoot(root).render(<LegacyServerPage host={host} />)
}
