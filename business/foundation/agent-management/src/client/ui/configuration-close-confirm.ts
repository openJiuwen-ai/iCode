// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '@icode-teams/plugin-sdk/ui'

export type ConfigurationCloseChoice = 'edit' | 'keep' | 'discard'
let confirmationSequence = 0

export function confirmConfigurationClose(container: HTMLElement, signal: AbortSignal): Promise<ConfigurationCloseChoice> {
  if (signal.aborted) return Promise.resolve('edit')
  const doc = container.ownerDocument, dialog = doc.createElement('dialog'), cleanup = new AbortController()
  dialog.dataset.configDraftDialog = ''; dialog.className = ui.dialogCard
  const identity = 'configuration-draft-confirm-' + ++confirmationSequence
  dialog.setAttribute('aria-labelledby', identity + '-title')
  dialog.setAttribute('aria-describedby', identity + '-message')
  dialog.innerHTML = '<h3 id="configuration-draft-confirm-title">有未保存的草稿</h3><p id="configuration-draft-confirm-message">如何处理当前配置窗口中的所有未保存修改？</p><div class="ui-actions"><button type="button" data-choice="discard">放弃所有修改并关闭</button><button type="button" data-choice="keep">保留草稿并关闭</button><button type="button" data-choice="edit">继续编辑</button></div>'
  const style = doc.createElement('style')
  style.textContent = '[data-config-draft-dialog]{width:min(600px,calc(100vw - 32px));max-width:calc(100vw - 32px)}[data-config-draft-dialog]>.ui-actions{justify-content:flex-end;gap:var(--ui-space-2)}[data-config-draft-dialog] h3{font-size:var(--ui-font-size-h3)}'
  dialog.append(style)
  dialog.querySelector('h3')!.id = identity + '-title'; dialog.querySelector('p')!.id = identity + '-message'
  for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-choice]')) button.className = button.dataset.choice === 'edit' ? ui.buttonPrimary : button.dataset.choice === 'discard' ? ui.buttonDanger : ui.button
  return new Promise(resolve => {
    let settled = false
    const finish = (choice: ConfigurationCloseChoice) => {
      if (settled) return
      settled = true; cleanup.abort()
      if (dialog.open) dialog.close()
      dialog.remove(); resolve(choice)
    }
    dialog.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-choice]')
      if (button) finish(button.dataset.choice as ConfigurationCloseChoice)
    }, { signal: cleanup.signal })
    dialog.addEventListener('cancel', event => { event.preventDefault(); event.stopPropagation(); finish('edit') }, { signal: cleanup.signal })
    dialog.addEventListener('close', () => finish('edit'), { signal: cleanup.signal })
    signal.addEventListener('abort', () => finish('edit'), { once: true, signal: cleanup.signal })
    container.append(dialog); dialog.showModal(); dialog.querySelector<HTMLButtonElement>('[data-choice=edit]')!.focus()
  })
}
