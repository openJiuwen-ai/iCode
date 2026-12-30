// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import { documentPalette } from '../appearance.js'
import { teamsTheme } from '../theme.js'
import { failureMessage, type BrowserObservation } from '../contracts/browser-observation.js'
import { supportsUiFileSetPreview, type ObservedUiMountContext, type FileSetPreviewRequest, type PreviewRequest, type UiFilePreview } from '../contracts/ui.js'
import { downloadFile, snapshot, snapshotFileSet } from './content.js'
import { isPreviewWindow, previewWindowKey, receivePreview } from './window.js'
import { ContextMenuHost } from '../components/context-menu.js'
import { FileSetViewer, Viewer } from './viewer.js'

const invalidation = 'teams-file-preview-invalidate'
let active: (() => void) | undefined

function show(input: { request: PreviewRequest } | { files: FileSetPreviewRequest }, observation: BrowserObservation, owner: AbortSignal, standalone = false, run = false) {
  owner.throwIfAborted()
  active?.()
  const life = new AbortController()
  const { signal } = life
  const opener = document.activeElement
  const dialog = document.createElement('dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', '文件预览')
  dialog.className = 'file-preview-dialog'
  const root = createRoot(dialog)
  const channel = new BroadcastChannel(invalidation)
  const closed = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  const dispose = (closeWindow: boolean) => {
    if (signal.aborted) return
    active = undefined
    life.abort()
    owner.removeEventListener('abort', close)
    channel.close()
    dialog.close()
    dialog.remove()
    queueMicrotask(() => root.unmount())
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    if (standalone && closeWindow) window.close()
  }
  const close = () => dispose(true)
  active = close
  owner.addEventListener('abort', close, { once: true })
  channel.onmessage = close
  window.addEventListener('pagehide', () => dispose(false), { signal })
  window.addEventListener('hashchange', close, { signal })
  window.addEventListener('popstate', close, { signal })
  document.body.append(dialog)
  dialog.showModal()
  root.render(<ConfigProvider button={{ autoInsertSpace: false }} theme={teamsTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', documentPalette())}
    getPopupContainer={() => dialog}>
    {standalone && <ContextMenuHost />}
    {'files' in input
      ? <FileSetViewer request={input.files} signal={signal} dialog={dialog} close={close} />
      : <Viewer request={input.request} observation={observation} dialog={dialog} close={close} signal={signal} standalone={standalone} run={run} />}
  </ConfigProvider>)
  return { close, closed }
}

export function createFilePreview(context: ObservedUiMountContext, uiApi?: string): UiFilePreview {
  return {
    open: request => show({ request: snapshot(request) }, context.observation, context.signal),
    ...(supportsUiFileSetPreview(uiApi) && {
      openFiles: (request: FileSetPreviewRequest) => show({ files: snapshotFileSet(request) }, context.observation, context.signal),
    }),
    download: (item, identity) => downloadFile(context.observation, structuredClone(item), identity, context.signal),
  }
}

export function startPreviewWindow(observation: BrowserObservation) {
  if (!isPreviewWindow()) {
    window.addEventListener('teams-account-state-changed', () => {
      active?.()
      const channel = new BroadcastChannel(invalidation)
      channel.postMessage('close')
      channel.close()
    })
    return false
  }
  const container = document.getElementById('root')!
  const key = previewWindowKey()
  if (!key) {
    container.textContent = '预览已失效，请从文件入口重新打开'
    return true
  }
  container.textContent = '正在打开文件…'
  void receivePreview(key).then(({ request, run }) => {
    container.textContent = ''
    show({ request: snapshot(request) }, observation, new AbortController().signal, true, run)
  }).catch(error => { container.textContent = failureMessage(error) })
  return true
}
