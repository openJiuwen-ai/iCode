// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../contracts/browser-observation.js'
import { useBrowserObservation } from '../browser-observation.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import { CloseOutlined } from '@ant-design/icons'
import { ExtensionErrorBoundary } from '../extensions/manager.js'
import { contributionInstance, isCurrentUiContribution, mountContribution, reportUiCleanupFailure, type OwnedSlot } from '../extension-runtime.js'
import type { ResolvedContribution } from '../page-registry.js'
import type { UiGlobalPanel, UiStartupContext } from '../contracts/ui.js'
import { acquireEditor } from '../edit-state.js'

export function ExtensionContribution({ entry, globalPanel }: { entry: ResolvedContribution; globalPanel?: UiGlobalPanel }) {
  const inputs = { ...entry.context }
  delete inputs.route
  if (entry.item.routeLifecycle === 'retained') { delete inputs.tab; delete inputs.objectId }
  const identity = JSON.stringify([contributionInstance(entry.item), inputs])
  return <ExtensionErrorBoundary key={identity}><MountedContribution entry={entry} identity={identity} globalPanel={globalPanel} /></ExtensionErrorBoundary>
}
function MountedContribution({ entry, identity, globalPanel }: { entry: ResolvedContribution; identity: string; globalPanel?: UiGlobalPanel }) {
  const observation = useBrowserObservation()
  const container = useRef<HTMLDivElement>(null)
  const [failure, setFailure] = useState('')
  const [{ item, context, workspace, showTitle }] = useState(entry)
  useEffect(() => {
    const target = container.current!
    const abort = new AbortController()
    const editor = acquireEditor(item.bundleId, identity, () => { target.inert = true; abort.abort() })
    const reportError = (error: unknown) => { if (!abort.signal.aborted) setFailure(failureMessage(error)) }
    let cleanup: void | (() => void)
    try { cleanup = mountContribution(item, target, { ...context, globalPanel, observation, contributionId: item.id, signal: abort.signal, setDirty: editor.setDirty, reportError }) }
    catch (error) { reportError(error); abort.abort(); editor.release(); target.replaceChildren() }
    return () => {
      abort.abort()
      try { cleanup?.() }
      catch (error) { reportUiCleanupFailure(item, error) }
      finally { editor.release(); target.replaceChildren() }
    }
  }, [identity, item, context, observation, globalPanel])
  return <article className={workspace ? 'native-workspace' : undefined} data-contribution={`${item.bundleId}:${item.id}`}>
    {showTitle && <h3>{item.title}</h3>}
    {failure && <p role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>插件界面失败：{failure}<button type="button" className="shell-inline-banner-close" aria-label="关闭提示" onClick={() => setFailure('')}><CloseOutlined aria-hidden /></button></p>}
    <div className={workspace ? 'native-page-mount' : undefined} ref={container} />
  </article>
}

export function StartupContribution({ item, onContinue }: { item: OwnedSlot; onContinue: () => void }) {
  const identity = contributionInstance(item)
  return <ExtensionErrorBoundary key={identity}><MountedStartup item={item} onContinue={onContinue} identity={identity} /></ExtensionErrorBoundary>
}
function MountedStartup({ item, onContinue, identity }: { item: OwnedSlot; onContinue: () => void; identity: string }) {
  const observation = useBrowserObservation()
  const container = useRef<HTMLDivElement>(null)
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  const activeToken = useRef<symbol | undefined>(undefined)
  useEffect(() => {
    const target = container.current
    if (!target) return
    const token = Symbol(identity)
    activeToken.current = token
    let mounted = false
    const abort = new AbortController()
    const reportError = (error: unknown) => { if (!abort.signal.aborted) setFailure(failureMessage(error)) }
    const continueGate = () => { if (activeToken.current === token && mounted && !abort.signal.aborted && isCurrentUiContribution(item)) onContinue() }
    let cleanup: void | (() => void)
    try {
      const context: UiStartupContext = { device: 'local', preview: false, observation, contributionId: item.id, signal: abort.signal, setDirty: () => undefined, reportError, continue: continueGate }
      cleanup = mountContribution(item, target, context)
      mounted = true
    } catch (error) {
      reportError(error)
      abort.abort()
      target.replaceChildren()
    }
    return () => {
      if (activeToken.current === token) activeToken.current = undefined
      abort.abort()
      try { cleanup?.() } catch (error) { reportUiCleanupFailure(item, error) } finally { target.replaceChildren() }
    }
  }, [identity, attempt, item, onContinue, observation])
  const retry = useCallback(() => { setFailure(''); setAttempt(value => value + 1) }, [])
  return <div className="startup-gate" data-contribution={`${item.bundleId}:${item.id}`}>
    {failure && <div className="startup-gate-error" role="alert">
      <h1>前置界面加载失败</h1>
      <p>{failure}</p>
      <Button type="primary" onClick={retry}>重试</Button>
    </div>}
    <div className="startup-gate-mount" ref={container} />
  </div>
}
