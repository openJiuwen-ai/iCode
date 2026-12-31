// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import { Button, Drawer } from 'antd'
import { CloseOutlined } from '@ant-design/icons'
import { contributionInstance, type OwnedSlot } from '../extension-runtime.js'
import type { UiGlobalPanel } from '../contracts/ui.js'
import { compareContributions, visibleContribution, type ClientContext } from '../page-registry.js'
import { ExtensionContribution } from './extension-contribution.js'

function createPanel(container: HTMLElement, setOpen: (open: boolean) => void, onSuspensionChange: (count: number, releasedToZero: boolean) => void) {
  const listeners = new Set<() => void>()
  const suspensions = new Set<symbol>()
  const surface: UiGlobalPanel = { container, setOpen, onClose(listener) { listeners.add(listener); return () => { listeners.delete(listener) } }, suspend() {
    const token = Symbol(); suspensions.add(token); onSuspensionChange(suspensions.size, false)
    return () => { if (suspensions.delete(token)) onSuspensionChange(suspensions.size, suspensions.size === 0) }
  } }
  return { surface, closed() { for (const listener of listeners) listener() } }
}

export function GlobalTools({ slots, panelHost, preview }: { slots: OwnedSlot[]; panelHost: HTMLElement | null; preview: boolean }) {
  const context = useMemo<ClientContext>(() => ({ device: 'local', preview }), [preview])
  const [active, setActive] = useState<string>()
  return <div className="global-tools">{slots.filter(item => item.slot === 'global-tool' && visibleContribution(item, context)).sort(compareContributions).map(item =>
    <GlobalTool key={contributionInstance(item)} item={item} context={context} panelHost={panelHost} open={active === contributionInstance(item)} activate={setActive} />,
  )}</div>
}
function GlobalTool({ item, context, panelHost, open, activate }: { item: OwnedSlot; context: ClientContext; panelHost: HTMLElement | null; open: boolean; activate: Dispatch<SetStateAction<string | undefined>> }) {
  const identity = contributionInstance(item)
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const [suspension, setSuspension] = useState({ count: 0, resuming: false })
  const expanded = useRef(false)
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width:1100px)').matches)
  useEffect(() => { const media = matchMedia('(max-width:1100px)'), changed = () => setNarrow(media.matches); media.addEventListener('change', changed); return () => media.removeEventListener('change', changed) }, [])
  const close = useCallback(() => { activate(current => current === identity ? undefined : current) }, [activate, identity])
  const onSuspensionChange = useCallback((count: number, releasedToZero: boolean) => {
    setSuspension({ count, resuming: releasedToZero })
  }, [])
  const panel = useMemo(() => body ? createPanel(body, value => activate(current => value ? identity : current === identity ? undefined : current), onSuspensionChange) : undefined, [body, activate, identity, onSuspensionChange])
  const suspended = suspension.count
  const presented = open && !(narrow && suspended > 0)
  useEffect(() => {
    if (expanded.current && !open) panel?.closed()
    expanded.current = open
  }, [open, panel])
  return <>
    {panel && <ExtensionContribution entry={{ item, context, workspace: false, showTitle: false }} globalPanel={panel.surface} />}
    {panelHost && createPortal(<>
      {presented && narrow && <div className="global-panel-scrim" aria-hidden="true" onClick={close} />}
      <aside className="global-tool-panel" aria-label={item.title} hidden={!presented}>
        <Drawer title={item.title} open={presented} autoFocus={!suspension.resuming} afterOpenChange={visible => { if (visible || suspended === 0) setSuspension(prev => prev.resuming ? { ...prev, resuming: false } : prev) }} keyboard={presented && suspended === 0} focusable={{ focusTriggerAfterClose: suspended === 0 }} onClose={close} placement="right" mask={false} closable={false} extra={<Button type="text" aria-label={`关闭${item.title}`} icon={<CloseOutlined />} onClick={close} />} getContainer={false} forceRender destroyOnHidden={false} aria-modal={narrow} styles={{ root: { position: 'absolute' }, wrapper: { width: '100%', boxShadow: 'none' }, body: { padding: 0, display: 'flex', minHeight: 0 } }}>
          <div className="global-panel-body" ref={setBody} />
        </Drawer>
      </aside>
    </>, panelHost)}
  </>
}
