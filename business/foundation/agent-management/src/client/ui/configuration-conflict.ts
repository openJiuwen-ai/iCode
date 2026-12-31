// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mountUiOverlay, ui, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { isRevisionConflict, type ConfigurationDocument, type ConfigurationPort, type ManagedCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { isConfigurationSaveRejectedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { configurationSaveErrorHint } from './configuration-save-feedback.js'

export const isSaveConflict = (error: unknown) => isRevisionConflict(error) || isConfigurationSaveRejectedError(error) && error.conflict

export interface ConflictDraft {
  revision?: string | null
  edits: Map<string, string>
  previous: Map<string, string>
}

export function compareConfiguration(container: HTMLElement, options: {
  signal: AbortSignal
  port: ConfigurationPort
  directory?: string
  category: ManagedCategory
  original: ConfigurationDocument
  draft: string
  review: ConflictDraft
  save(disk: ConfigurationDocument, content: string): Promise<void>
}) {
  const { signal, port, category, original, draft, review } = options
  if (signal.aborted || !port.conflictFields) return
  const fields = port.conflictFields.bind(port)
  const opener = container.ownerDocument.activeElement
  const doc = container.ownerDocument
  const dialog = doc.createElement('dialog')
  dialog.className = ui.dialog
  dialog.dataset.configurationConflict = ''
  dialog.setAttribute('aria-label', '配置文件已在别处修改')
  const style = doc.createElement('style')
  style.textContent = `
  [data-configuration-conflict]{border:0;padding:0;margin:0;width:100vw;height:100dvh;max-width:none;max-height:none;color:var(--ui-color-text);font:var(--ui-font-size-body)/1.5 var(--ui-font-family)}
  [data-configuration-conflict] [hidden]{display:none!important}
  [data-configuration-conflict] .ui-dialog-card{display:flex;flex-direction:column;gap:var(--ui-space-3);width:min(740px,calc(100vw - 24px));max-width:none;max-height:calc(100dvh - 32px);overflow:hidden}
  [data-configuration-conflict] :is(h3,p){margin:0;overflow-wrap:anywhere}
  [data-configuration-conflict] main{min-height:0;overflow:auto}
  [data-configuration-conflict] article{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--ui-space-3);padding:var(--ui-space-3) 0;border-bottom:1px solid var(--ui-color-border)}
  [data-configuration-conflict] [data-guide]{padding:var(--ui-space-3);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken)}
  [data-configuration-conflict] [data-line]{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--ui-space-1);min-height:32px}
  [data-configuration-conflict] [data-sources]>div+div{margin-top:var(--ui-space-2)}
  [data-configuration-conflict] [data-line] strong{font-weight:500}
  [data-configuration-conflict] [data-line] small{margin-inline-start:var(--ui-space-2)}
  [data-configuration-conflict] textarea{display:block;width:100%;box-sizing:border-box;min-height:38px;resize:vertical;font:inherit;color:inherit;border-radius:var(--ui-radius);border:1px solid var(--ui-color-border);background:var(--ui-color-surface);padding:var(--ui-space-2);margin-top:var(--ui-space-1)}
  [data-configuration-conflict] textarea:read-only{background:var(--ui-color-surface-sunken)}
  [data-configuration-conflict] footer{flex-wrap:wrap}
  [data-configuration-conflict] [data-status]{flex:1;min-width:min(145px,100%)}
  @media(max-width:580px){[data-configuration-conflict] article{grid-template-columns:minmax(0,1fr)}[data-configuration-conflict] [data-status]{flex-basis:100%}}
  `
  dialog.innerHTML = `<section class="${ui.dialogCard}">
    <header class="${ui.dialogHead}"><h3>配置文件已在别处修改</h3><button type="button" class="${ui.button}" aria-label="关闭并保留草稿" data-close>×</button></header>
    <p class="${ui.note}" data-file></p>
    <main><p data-guide></p><div data-rows></div></main>
    <footer class="${ui.dialogFoot}"><p class="${ui.note}" role="status" data-status></p>
      <button type="button" class="${ui.button}" data-copy hidden>复制草稿</button>
      <button type="button" class="${ui.button}" data-later>稍后处理</button>
      <button type="button" class="${ui.buttonPrimary}" data-confirm>确认并保存</button>
    </footer>
  </section>`
  dialog.prepend(style)
  const get = (name: string) => dialog.querySelector<HTMLElement>('[data-' + name + ']')!
  const confirm = get('confirm') as HTMLButtonElement, rows = get('rows'), guide = get('guide'), status = get('status')
  get('file').textContent = original.path?.split(/[\\/]/).pop() + ' · 本次未保存，草稿已保留'
  return new Promise<void>(resolve => {
    let busy = false, disk: ConfigurationDocument | undefined
    const dispose = mountUiOverlay(dialog, signal, () => {
      dialog.close(); resolve()
      if (!signal.aborted && opener instanceof HTMLElement) requestAnimationFrame(() => opener.focus())
    })
    const later = () => { if (!busy || !disk) dispose() }
    get('close').onclick = get('later').onclick = later
    dialog.oncancel = event => { event.preventDefault(); later() }
    dialog.onkeydown = event => { if (event.key === 'Escape') event.stopPropagation() }
    get('copy').onclick = async () => {
      try { await writeClipboardText(draft, doc.defaultView!.navigator); status.textContent = '草稿已复制。' }
      catch { status.textContent = '复制失败，请返回编辑器手动复制。' }
    }
    const refresh = () => {
      if (!disk) return
      confirm.disabled = !review.edits.size
      status.textContent = review.edits.size ? '将保存 ' + review.edits.size + ' 项修改' : '填入或编辑后即可保存'
    }
    const readProblem = (message: string) => {
      guide.textContent = message
      get('copy').hidden = false
    }
    const show = (latest: ConfigurationDocument) => {
      if (latest.resource.id !== original.resource.id || latest.path !== original.path || latest.resource.source !== original.resource.source
        || latest.resource.scope !== original.resource.scope || latest.readOnly || latest.contentReadOnly || !latest.revision)
        return readProblem('配置位置或权限已变化。请复制草稿后重新检查配置来源。')
      const before = fields(category, original, original.content), mine = fields(category, original, draft), current = fields(category, latest, latest.content)
      if (!mine.length || !current.length || mine.some(f => !current.some(v => f.id === v.id)))
        return readProblem('草稿或文件包含无法在此核对的设置。请复制草稿，在原文件中核对。')
      const changed = review.revision && review.revision !== latest.revision
      if (changed) {
        for (const [key, value] of review.edits) review.previous.set(key, value)
        review.edits.clear()
      }
      review.revision = latest.revision
      guide.textContent = (changed ? '文件又有更新，已保留上次核对的修改。' : '') + '「准备保存」已载入最新文件。点「填入」带入草稿内容，也可以直接修改「准备保存」中的文字。'
      for (const field of mine) {
        const id = field.id, old = before.find(f => f.id === id)?.value, value = current.find(f => f.id === id)!.value
        const local = review.previous.get(id) ?? field.value
        if (old === value && old === local && old === field.value && !review.edits.has(id)) continue
        const row = doc.createElement('article')
        const sources = doc.createElement('div')
        sources.dataset.sources = ''
        row.append(sources)
        const column = (name: string, action: string, content: string, readonly: boolean) => {
          const cell = doc.createElement('div'), line = doc.createElement('div'), label = doc.createElement('strong')
          const button = doc.createElement('button'), input = doc.createElement('textarea')
          line.dataset.line = ''
          label.textContent = field.label + ' · ' + name
          if (readonly ? old !== content : old !== value) {
            const note = doc.createElement('small')
            note.className = ui.note
            note.textContent = readonly ? '我改过' : '外部已修改'
            label.append(note)
          }
          button.type = 'button'; button.className = ui.button; button.textContent = action
          button.setAttribute('aria-label', action + field.label)
          input.setAttribute('aria-label', name + '的' + field.label)
          input.rows = Math.min(6, Math.max(1, Math.ceil(content.length / 28), content.split('\n').length))
          input.readOnly = readonly; input.value = content
          line.append(label, button); cell.append(line, input)
          const parent = readonly ? sources : row
          parent.append(cell)
          return { button, input }
        }
        const choices = [column(review.previous.has(id) ? '上次核对' : '我的草稿', '填入', local, true)]
        if (field.value !== local && field.value !== old) {
          const draft = column('我的草稿', '填入', field.value, true)
          draft.button.setAttribute('aria-label', '填入我的草稿的' + field.label)
          choices.push(draft)
        }
        const right = column('准备保存', '还原', review.edits.get(id) ?? value, false)
        const sync = () => {
          const next = right.input.value
          if (next === value) review.edits.delete(id)
          else review.edits.set(id, next)
          right.button.hidden = next === value
          for (const { button, input } of choices) {
            button.disabled = next === input.value
            button.textContent = button.disabled ? '已填入' : '填入'
          }
          refresh()
        }
        const set = (next: string) => { right.input.value = next; sync() }
        for (const { button, input } of choices) button.onclick = () => set(input.value)
        right.button.onclick = () => set(value)
        right.input.oninput = sync
        sync()
        rows.append(row)
      }
      if (!rows.childElementCount) return readProblem('最新文件与草稿的可对比内容相同。请返回并放弃修改，读取最新文件。')
      disk = latest
    }
    const run = async () => {
      if (busy || signal.aborted) return
      busy = true
      const saving = disk
      confirm.textContent = saving ? '正在保存…' : '正在读取…'
      if (!saving) guide.textContent = '正在读取最新文件…'
      dialog.querySelector('section')!.inert = !!saving
      confirm.disabled = true
      status.textContent = ''
      try {
        if (!saving) {
          rows.replaceChildren()
          const latest = await port.read(category, original.resource, options.directory)
          if (!signal.aborted && dialog.open) show(latest)
        } else {
          let content = saving.content
          for (const [key, value] of review.edits) content = port.patch(category, saving, content, key, value)
          if (signal.aborted) return
          await options.save(saving, content)
          dispose()
        }
      } catch (error) {
        if (signal.aborted) return
        if (!saving) {
          readProblem('无法读取最新文件。请检查文件是否存在、格式和读取权限，再重新读取。')
        } else if (isSaveConflict(error)) {
          disk = undefined
          guide.textContent = '文件又有更新，核对内容已保留。请重新对比。'
          rows.replaceChildren()
        } else {
          status.textContent = configurationSaveErrorHint(error)
          confirm.disabled = false
          confirm.textContent = '重试保存'
        }
      } finally {
        busy = false
        dialog.querySelector('section')!.inert = false
        if (!disk) { confirm.disabled = false; confirm.textContent = saving ? '重新对比' : '重新读取' }
        else if (!saving) { confirm.textContent = '确认并保存'; get('copy').hidden = true; refresh() }
      }
    }
    confirm.onclick = () => void run()
    dialog.showModal()
    void run()
  })
}
