// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { confirmAction, ui } from '../../../../../framework/client/ui/src/contracts/ui.js'
import { manualEntry, probeMessage, showRemoteDiagnostics } from './remote-diagnostics.js'
import type { AgentUiAdapterContext } from './contract.js'

export interface AttachmentState { removed: string[]; legacyRemoved: boolean; attached: string[] }
export const isAttached = (state: AttachmentState, id: string) => !state.removed.includes(id) && (!state.legacyRemoved || state.attached.includes(id))
export const readAttachments = (context: AgentUiAdapterContext) => context.call<AttachmentState>({ action: 'attachment.list' })

export async function confirmAttachment(container: HTMLElement, options: Parameters<typeof confirmAction>[0], active: () => boolean) {
  const dialog = container.closest('dialog'), wasOpen = dialog?.open
  if (wasOpen) { dialog!.setAttribute('data-confirming', ''); dialog!.close() }
  try { return await confirmAction(options) }
  finally {
    if (wasOpen) {
      dialog!.removeAttribute('data-confirming')
      if (active() && container.isConnected && !container.closest('[hidden]') && !dialog!.open) dialog!.showModal()
    }
  }
}

export function mountRemoval(container: HTMLElement, context: AgentUiAdapterContext, id: string, name: string) {
  let disposed = false, busy = false
  const doc = container.ownerDocument
  const block = doc.createElement('section'), button = doc.createElement('button'), note = doc.createElement('p')
  button.type = 'button'; button.className = ui.buttonDanger; button.textContent = '从 Teams 移除'
  block.dataset.removalCard = ''
  const removalMessage = '仅从 Teams 移除；保留原生安装、配置、会话和正在运行的进程。可通过“添加 Agent”重新接入。'
  note.textContent = removalMessage
  const style = doc.createElement('style')
  style.textContent = 'section[data-removal-card]{display:flex;justify-content:space-between;align-items:center;gap:var(--ui-space-3);background:var(--ui-color-danger-soft);border:1px solid var(--ui-color-danger);border-radius:var(--ui-radius);padding:var(--ui-space-2) var(--ui-space-3)}'
  style.textContent += 'section[data-removal-card]>p{font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.6;margin:0!important;min-width:0;overflow-wrap:anywhere}'
  style.textContent += 'section[data-removal-card]>button{flex:none;white-space:nowrap}'
  style.textContent += 'section[data-removal-card]>button:hover{filter:brightness(.95)}'
  style.textContent += '@media(max-width:560px){section[data-removal-card]{flex-direction:column;align-items:stretch}}'
  block.append(style, note, button)
  button.addEventListener('click', () => void (async () => {
    if (busy || disposed) return
    busy = true; button.disabled = true
    try {
      if (!await confirmAttachment(container, { title: `从 Teams 移除 ${name}`, message: removalMessage, confirmText: '从 Teams 移除', danger: true }, () => !disposed) || disposed) return
      await context.call({ action: 'attachment.remove', id })
      if (!disposed) { container.closest('dialog')?.close(); context.changed() }
    } catch (error) { if (!disposed) note.textContent = failureMessage(error) }
    finally { busy = false; if (!disposed) button.disabled = false }
  })())
  container.append(block)
  return () => { disposed = true; block.remove() }
}

export interface AttachmentChoiceOptions {
  hint?: string
  note?: string
  reattachOnly?: boolean
  lookup?: { description: string; label?: string }
}

export function mountAttachmentChoices(container: HTMLElement, context: AgentUiAdapterContext, candidates: (options: { refreshEnvironment: boolean }) => Promise<Array<{ id: string; label: string }>>, changed: () => void, options: AttachmentChoiceOptions) {
  let disposed = false, busy = false
  const doc = container.ownerDocument
  const style = doc.createElement('style')
  style.textContent = `section[data-attachment-card]{background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius-card);padding:var(--ui-space-2) var(--ui-space-3);display:grid;grid-template-columns:minmax(0,1fr);gap:var(--ui-space-1);min-width:0}
section[data-attachment-card] [data-attachment-title]{margin:0!important;font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-muted)}
[data-attachment-row]{display:flex;align-items:center;gap:var(--ui-space-2);width:100%;box-sizing:border-box;padding:var(--ui-space-1) 0;margin:0;background:transparent;border:0;border-bottom:1px solid var(--ui-color-divider);border-radius:0;text-align:left;font:inherit;color:var(--ui-color-text);cursor:pointer;min-width:0}
[data-attachment-row]:last-child{border-bottom:0}
[data-attachment-row]:hover{color:var(--ui-color-primary)}
[data-attachment-row]:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:2px}
[data-attachment-row]:disabled{cursor:default;opacity:1;color:var(--ui-color-text)}
[data-attachment-badge]{flex:none;font-size:var(--ui-font-size-eyebrow);font-weight:700;padding:1px 6px;border-radius:var(--ui-radius);background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap}
[data-attachment-row][data-attached=true] [data-attachment-badge]{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
[data-attachment-name]{flex:none;font-weight:600;font-size:var(--ui-font-size-note);white-space:nowrap}
[data-attachment-path]{flex:1;min-width:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
section[data-attachment-lookup]{background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius);padding:var(--ui-space-3);display:grid;gap:var(--ui-space-2);min-width:0}
[data-attachment-lookup] [data-attachment-lookup-title]{margin:0!important;font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-text)}
[data-attachment-lookup-row]{display:flex;align-items:center;gap:var(--ui-space-2);flex-wrap:wrap;min-width:0;margin:0}
[data-attachment-lookup-row] [data-attachment-lookup-text]{margin:0!important;flex:1 1 260px;min-width:0;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.6;overflow-wrap:anywhere}
[data-attachment-lookup-row]>button{flex:none;white-space:nowrap}
[data-attachment-empty]{background:var(--ui-color-info-soft);border:1px solid var(--ui-color-info);border-radius:var(--ui-radius);padding:var(--ui-space-2) var(--ui-space-3);display:grid;gap:2px}
[data-attachment-empty] [data-attachment-empty-title]{margin:0!important;font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-text)}
[data-attachment-empty] [data-attachment-empty-text]{margin:0!important;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.6;overflow-wrap:anywhere}
[data-attachment-note]{margin:0!important;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.6;overflow-wrap:anywhere}
[data-attachment-note]:empty{display:none}`
  const refresh = doc.createElement('button')
  refresh.type = 'button'
  let lookup: HTMLElement | undefined
  const lookupOption = options.reattachOnly ? undefined : options.lookup
  if (lookupOption) {
    refresh.textContent = lookupOption.label ?? '查找本机安装'
    refresh.className = ui.buttonPrimary
    lookup = doc.createElement('section'); lookup.dataset.attachmentLookup = ''
    const row = doc.createElement('div'); row.dataset.attachmentLookupRow = ''
    if (!context.refreshEnvironment) {
      const title = doc.createElement('p'); title.dataset.attachmentLookupTitle = ''; title.textContent = '查找本机安装'
      lookup.append(title)
    }
    const text = doc.createElement('p'); text.dataset.attachmentLookupText = ''
    text.textContent = context.refreshEnvironment ? '查找远端安装' : lookupOption.description
    row.append(text, refresh)
    lookup.append(row)
  }
  const card = doc.createElement('section'); card.dataset.attachmentCard = ''
  const title = doc.createElement('p'); title.dataset.attachmentTitle = ''; title.textContent = '已接入的 Agent'
  const list = doc.createElement('div'); list.dataset.attachmentChoices = 'true'
  const empty = doc.createElement('div'); empty.dataset.attachmentEmpty = ''; empty.hidden = true
  const emptyTitle = doc.createElement('p'); emptyTitle.dataset.attachmentEmptyTitle = ''; emptyTitle.textContent = '未发现可接入的安装'
  const emptyText = doc.createElement('p'); emptyText.dataset.attachmentEmptyText = ''
  empty.append(emptyTitle, emptyText)
  const note = doc.createElement('p'); note.dataset.attachmentNote = ''
  card.append(title, list)
  container.append(style, ...(lookup ? [lookup, card, empty, note] : [card]))
  const syncVisibility = () => { container.hidden = !lookup && card.hidden && empty.hidden && note.textContent === '' }
  const labelParts = (label: string) => { const [name, ...rest] = label.split(' · '); return { name, path: rest.join(' · ') } }
  const sync = (button: HTMLButtonElement, label: string, attached: boolean) => {
    button.dataset.attached = String(attached)
    button.setAttribute('aria-label', `${attached ? '已接入' : '接入 Teams'} · ${label}`)
    const badge = button.querySelector<HTMLElement>('[data-attachment-badge]')
    if (badge) badge.textContent = attached ? '已接入' : '接入 Teams'
    button.disabled = attached
  }
  const row = (item: { id: string; label: string }, attached: boolean) => {
    const button = doc.createElement('button')
    button.type = 'button'; button.dataset.attachmentRow = ''
    const parts = labelParts(item.label)
    const badge = doc.createElement('span'); badge.dataset.attachmentBadge = ''
    const name = doc.createElement('span'); name.dataset.attachmentName = ''; name.textContent = parts.name
    const path = doc.createElement('span'); path.dataset.attachmentPath = ''; path.textContent = parts.path; path.hidden = parts.path === ''
    button.append(badge, name, path)
    sync(button, item.label, attached)
    return button
  }
  const diagnostic = doc.createElement('section')
  diagnostic.hidden = true
  if (lookup && context.refreshEnvironment) container.append(diagnostic)
  const showRemote = (failed: boolean) => {
    const info = context.remoteProbe?.()
    if (!lookup || !info || !(failed || info.pinned || info.selected)) return
    diagnostic.hidden = false
    if (failed || info.pinned) {
      showRemoteDiagnostics(diagnostic, info)
      note.textContent = probeMessage(info)
      empty.hidden = true
    }
    if (info.manual && (failed || info.selected)) manualEntry(diagnostic, context,
      entry => confirmAttachment(container, { title: '确认安装入口', message: entry, confirmText: '确认' }, () => !disposed),
      () => { void load(); changed() }, () => !disposed, info.selected)
  }
  const load = async (refreshEnvironment = false) => {
    if (busy || disposed) return
    busy = true; refresh.disabled = true; list.replaceChildren(); empty.hidden = true; note.textContent = ''; note.removeAttribute('role')
    try {
      diagnostic.replaceChildren(); diagnostic.hidden = true
      if (lookup && context.refreshEnvironment && !refreshEnvironment) {
        const previous = context.remoteProbe?.()
        refreshEnvironment = previous?.state === 'failed' && !!previous.issue
      }
      if (refreshEnvironment && lookup) await context.refreshEnvironment?.()
      if (disposed) return
      const [items, state] = await Promise.all([candidates({refreshEnvironment}), readAttachments(context)])
      if (disposed) return
      card.hidden = items.length === 0
      empty.hidden = options.reattachOnly === true || items.length > 0
      emptyText.textContent = `请先通过原生安装渠道安装，再重新查找。${options.hint ?? ''}`
      note.textContent = items.length ? '选择实例重新接入 Teams；不会安装、卸载或启动会话和终端。' : options.note ?? ''
      syncVisibility()
      for (const item of items) {
        const button = row(item, isAttached(state, item.id))
        button.addEventListener('click', () => void (async () => {
          if (busy || disposed) return
          busy = true; button.disabled = true; refresh.disabled = true
          try {
            if (!await confirmAttachment(container, { title: '接入 Teams', message: `将 ${item.label} 接入 Teams。保留现有原生安装与配置，不启动会话或终端。`, confirmText: '接入 Teams' }, () => !disposed) || disposed) return
            await context.call({ action: 'attachment.add', id: item.id })
            if (!disposed) { sync(button, item.label, true); changed() }
          } catch (error) { if (!disposed) note.textContent = failureMessage(error) }
          finally { busy = false; if (!disposed) { refresh.disabled = false; button.disabled = button.dataset.attached === 'true' } }
        })())
        list.append(button)
      }
      showRemote(!items.length)
      if (refreshEnvironment && !context.lookupCompleted) changed()
    } catch (error) { if (!disposed) { if (lookup) card.hidden = true; empty.hidden = true; note.setAttribute('role', 'alert'); note.textContent = failureMessage(error); if (context.remoteProbe?.()?.issue) showRemote(true) } }
    finally { busy = false; if (!disposed) refresh.disabled = false; syncVisibility() }
  }
  const refreshChoices = () => void load()
  const findInstallation = () => void load(true)
  refresh.title = context.refreshEnvironment ? '重新读取远端用户环境并检查安装' : 'Windows 会重新读取当前后台账户的用户和系统环境变量'
  refresh.addEventListener('click', findInstallation)
  list.addEventListener('attachment-refresh', refreshChoices)
  void load()
  return () => { disposed = true; list.removeEventListener('attachment-refresh', refreshChoices); diagnostic.remove(); style.remove(); lookup?.remove(); card.remove(); empty.remove(); note.remove() }
}
