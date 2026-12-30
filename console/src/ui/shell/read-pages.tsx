// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { AgentInventoryPage } from '../pages/agents/page.js'
import { ProblemCenter } from '../pages/diagnostics/center.js'
import { DiagnosisEntry } from '../pages/diagnostics/entry.js'
import { ControlSurface } from './surface.js'

interface ReadPageHost {
  readonly active: boolean
  readonly currentUserId?: string
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: () => void): () => void
  openProblems(): void
  openTrace(traceId: string): void
  openLogs?(scope: { traceId?: string; componentId?: string }): void
}

declare global {
  interface Window {
    __controlDiagnosticsPage?: ReadPageHost
    __controlAgentsPage?: ReadPageHost
  }
}

function ReadPage({ host, children }: { host: ReadPageHost; children: ReactNode }) {
  const userId = useSyncExternalStore(host.subscribe, () => host.currentUserId)
  return userId ? <ControlSurface key={userId}>{children}</ControlSurface> : null
}

export function mountProductionDiagnosticsPage(root: HTMLElement, host: ReadPageHost) {
  const entry = document.getElementById('control-diagnosis-entry')
  createRoot(root).render(<ReadPage host={host}><Diagnostics host={host} entry={entry} /></ReadPage>)
}

function Diagnostics({ host, entry }: { host: ReadPageHost; entry: HTMLElement | null }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active)
  const [target, setTarget] = useState({ id: '', revision: 0 })
  useEffect(() => {
    if (!active) setTarget(previous => previous.id ? { id: '', revision: 0 } : previous)
  }, [active])
  const open = (id: string) => {
    if (id.length === 32) return host.openTrace(id)
    flushSync(() => setTarget(previous => ({ id, revision: previous.revision + 1 })))
    host.openProblems()
  }
  return <>
    {entry && createPortal(<DiagnosisEntry onOpen={open} />, entry)}
    {active && <ProblemCenter key={target.revision} initialRequestId={target.id} session={host} onOpenTrace={host.openTrace} onOpenLogs={host.openLogs} />}
  </>
}

function Agents({ host }: { host: ReadPageHost }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active)
  return active ? <AgentInventoryPage session={host} onOpenTrace={host.openTrace} onOpenLogs={host.openLogs} /> : null
}

export function mountProductionAgentsPage(root: HTMLElement, host: ReadPageHost) {
  createRoot(root).render(<ReadPage host={host}>
    <Agents host={host} />
  </ReadPage>)
}
