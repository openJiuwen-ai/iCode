// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mountUiOverlay, ui } from '@icode-teams/plugin-sdk/ui'
import { configurationErrorMessage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'

let removalDialogSequence = 0

export function confirmConfigurationRemoval(container: HTMLElement, options: {
  signal: AbortSignal
  title: string
  message: string
  detail?: string
  confirmText: string
  pendingText: string
  remove(): Promise<void>
}): Promise<boolean> {
  if (options.signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const doc = container.ownerDocument, overlay = doc.createElement('dialog')
    overlay.className = ui.dialog; overlay.dataset.configurationRemoveDialog = ''
    overlay.setAttribute('role', 'alertdialog'); overlay.setAttribute('aria-modal', 'true')
    const style = doc.createElement('style')
    style.textContent = '[data-configuration-remove-dialog]{border:0;padding:0;margin:0;width:100vw;height:100dvh;max-width:none;max-height:none;color:var(--ui-color-text)}[data-configuration-remove-dialog] [hidden]{display:none!important}[data-configuration-remove-dialog] .ui-dialog-card{max-height:calc(100dvh - 2 * var(--ui-space-3));overflow:auto}[data-configuration-remove-dialog] h3{min-width:0;overflow-wrap:anywhere}[data-configuration-remove-dialog] [data-remove-close]{flex:none}[data-configuration-remove-dialog] [data-remove-error]{color:var(--ui-color-danger)}'
    const card = doc.createElement('section'); card.className = ui.dialogCard
    const head = doc.createElement('header'); head.className = ui.dialogHead
    const title = doc.createElement('h3'); title.textContent = options.title
    title.id = 'configuration-remove-' + ++removalDialogSequence; overlay.setAttribute('aria-labelledby', title.id)
    const message = doc.createElement('p'); message.textContent = options.message
    message.id = title.id + '-message'; overlay.setAttribute('aria-describedby', message.id)
    if (options.detail) { const detail = doc.createElement('small'); detail.textContent = options.detail; message.append(doc.createElement('br'), detail) }
    const error = doc.createElement('p'); error.dataset.removeError = ''; error.setAttribute('role', 'alert'); error.hidden = true
    const actions = doc.createElement('footer'); actions.className = ui.dialogFoot
    const button = (label: string, className: string = ui.button) => { const node = doc.createElement('button'); node.type = 'button'; node.className = className; node.textContent = label; return node }
    const cancel = button('取消'), confirm = button(options.confirmText, ui.buttonDanger), close = button('×')
    close.dataset.removeClose = ''; close.setAttribute('aria-label', '关闭确认弹窗')
    head.append(title, close); actions.append(cancel, confirm); card.append(head, message, error, actions); overlay.append(style, card)
    const opener = doc.activeElement instanceof HTMLElement ? doc.activeElement : undefined
    let pending = false, failed = false, accepted = false, settled = false
    const dispose = mountUiOverlay(overlay, options.signal, () => {
      settled = true
      if (overlay.open) overlay.close()
      if (!pending) resolve(accepted)
      requestAnimationFrame(() => { if (!accepted && !options.signal.aborted && opener?.isConnected && !opener.closest('[hidden]')) opener.focus() })
    })
    const dismiss = () => { if (!pending) dispose() }
    cancel.addEventListener('click', dismiss); close.addEventListener('click', dismiss)
    overlay.addEventListener('cancel', event => { event.preventDefault(); event.stopPropagation(); dismiss() })
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })
    confirm.addEventListener('click', async () => {
      if (pending || failed || settled) return
      pending = true; cancel.disabled = true; close.disabled = true; confirm.disabled = true; confirm.textContent = options.pendingText
      overlay.setAttribute('aria-busy', 'true')
      try {
        await options.remove()
        if (settled) return
        accepted = true; dispose()
      } catch (cause) {
        if (settled) return
        failed = true; error.textContent = `操作未完成：${configurationErrorMessage(cause)}。请关闭弹窗，重新读取配置后核对。`; error.hidden = false
        cancel.textContent = '关闭'; confirm.textContent = options.confirmText
      } finally {
        pending = false
        if (settled) resolve(accepted)
        if (!settled) { overlay.removeAttribute('aria-busy'); cancel.disabled = false; close.disabled = false; cancel.focus() }
      }
    })
    if (!settled) { overlay.showModal(); cancel.focus() }
  })
}
