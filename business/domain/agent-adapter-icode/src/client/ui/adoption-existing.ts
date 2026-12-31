// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui, uiIconSvg, trackUiDrafts, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AttachmentState } from '@icode-teams/internal-agent-adapter-ui'
import type { AgentUiAdapterContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import type { ChrysRuntimeStatus } from '../../shared/chrys.js'

export type IcodeInstallation = NonNullable<ChrysRuntimeStatus['discovery']>['installations'][number]

export function isIcodeInstanceAttached(state: AttachmentState, entry: string, totalDiscovered: number, legacySelected?: string, missingSelected?: boolean): boolean {
  if (state.removed.includes(entry)) return false
  if (state.attached.includes(entry)) return true
  if (state.legacyRemoved) return false
  if (totalDiscovered <= 1 && !missingSelected) return true
  return legacySelected !== undefined && entry === legacySelected
}

export function mountExistingInstallations(container: HTMLElement, context: AgentUiAdapterContext, child: ObservedUiMountContext, changed: () => void) {
  const abort = new AbortController()
  child.signal.addEventListener('abort', () => abort.abort(), { once: true })
  container.innerHTML = '<section data-existing-list><h3>本机安装</h3><div data-existing-choices></div></section><p data-existing-empty></p><details data-existing-path><summary>通过程序路径接入</summary><form data-adoption-path-form><label>iCode 程序路径<input name="entry" required aria-label="iCode 程序路径" placeholder="输入 icode 程序的完整路径"></label><button type="submit">检查路径</button><p data-path-result role="status" aria-live="polite"></p></form></details>'
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!
  const form = get<HTMLFormElement>('form'), input = get<HTMLInputElement>('input[name=entry]'), inspectButton = get<HTMLButtonElement>('button[type=submit]')
  form.className = ui.form; get('label').className = ui.field; inspectButton.className = ui.button
  let browseButton: HTMLButtonElement | undefined
  let picking = false
  if (context.pathPicker) {
    const picker = context.pathPicker
    const row = container.ownerDocument.createElement('span')
    row.dataset.entryInput = ''
    row.className = 'ui-path-input-group'
    browseButton = container.ownerDocument.createElement('button')
    browseButton.type = 'button'
    browseButton.className = `${ui.button} ui-path-browse-btn`
    browseButton.innerHTML = uiIconSvg('folder-open', 15)
    browseButton.setAttribute('aria-label', '选择 iCode 程序路径')
    browseButton.title = '选择 iCode 程序路径'
    input.replaceWith(row)
    row.append(input, browseButton)
    browseButton.addEventListener('click', () => void (async () => {
      if (disabled || inspecting || picking || !active()) return
      picking = true
      sync()
      try {
        const picked = await picker.pick({
          mode: 'file',
          title: '选择 iCode 程序',
          initialPath: input.value.trim() || undefined,
        })
        if (!active() || picked.cancelled || !picked.path) return
        input.value = picked.path
        input.dispatchEvent(new Event('input', { bubbles: true }))
        void inspect()
      } catch (error) {
        if (active()) showInspection('选择路径失败：' + failureMessage(error))
      } finally {
        picking = false
        if (active()) sync()
      }
    })(), { signal: abort.signal })
  }
  const drafts = trackUiDrafts(container, child, 'input[name=entry]')
  let installations: IcodeInstallation[] = [], attachment: AttachmentState | undefined, legacySelected: string | undefined, missingSelected = false
  let selected: IcodeInstallation | undefined, custom: IcodeInstallation | undefined
  let disabled = true, inspecting = false, generation = 0, firstUpdate = true
  let listRevision = ''
  const showInspection = (text: string) => { get('[data-path-result]').textContent = text }
  const active = () => !abort.signal.aborted
  const sync = () => {
    inspectButton.disabled = disabled || inspecting
    if (browseButton) browseButton.disabled = disabled || inspecting || picking
    input.disabled = disabled
    for (const radio of container.querySelectorAll<HTMLInputElement>('input[type=radio]')) radio.disabled = disabled || radio.dataset.available !== 'true'
  }
  const inspect = async () => {
    if (disabled || inspecting) return
    const entry = input.value.trim(), owner = ++generation
    custom = undefined; selected = undefined; inspecting = true; sync(); changed()
    showInspection('正在检查程序、版本与路径…')
    try {
      await context.refreshEnvironment?.()
      if (!active() || owner !== generation) return
      const { installation } = await context.call<{ installation: IcodeInstallation }>({ action: 'inspect', entry })
      if (!active() || owner !== generation || input.value.trim() !== entry) return
      if (installation.error) throw new Error(installation.error)
      if (!installation.entry) throw new Error('未取得已检查的程序路径')
      custom = installation
      if (attachment && installations.some(item => item.entry === installation.entry) && isIcodeInstanceAttached(attachment, installation.entry, installations.length, legacySelected, missingSelected)) showInspection('此 iCode 已接入 Teams')
      else { selected = installation; showInspection('检查通过 · iCode ' + (installation.version ?? '版本未知')) }
    } catch (error) {
      if (active() && owner === generation) showInspection('检查失败：' + (failureMessage(error)))
    } finally {
      if (active() && owner === generation) { inspecting = false; sync(); changed() }
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void inspect() }, { signal: abort.signal })
  input.addEventListener('input', () => {
    generation++; inspecting = false; custom = undefined; selected = undefined; showInspection(''); sync()
    for (const radio of container.querySelectorAll<HTMLInputElement>('input[type=radio]')) radio.checked = false
    changed()
  }, { signal: abort.signal })
  return {
    target: () => selected,
    isInspecting: () => inspecting,
    saved: () => drafts.capture(form)(),
    update(runtime: ChrysRuntimeStatus, attachments: AttachmentState, blocked: boolean) {
      attachment = attachments; disabled = blocked
      installations = runtime.discovery?.installations ?? []
      legacySelected = runtime.discovery?.selected
      missingSelected = Boolean(runtime.discovery?.missingSelected)
      if (selected && (installations.some(item => item.entry === selected!.entry) && isIcodeInstanceAttached(attachment, selected.entry, installations.length, legacySelected, missingSelected) || selected !== custom && !installations.some(item => item.entry === selected!.entry))) selected = undefined
      if (firstUpdate) { selected = installations.find(item => !item.error && !isIcodeInstanceAttached(attachments, item.entry, installations.length, legacySelected, missingSelected)); firstUpdate = false }
      const list = get('[data-existing-choices]')
      get('[data-existing-list]').hidden = !installations.length
      get('[data-existing-empty]').hidden = Boolean(installations.length) || runtime.discovery?.state === 'failed'
      get('[data-existing-empty]').textContent = runtime.discovery?.missingSelected ? '原安装已不在本机：' + runtime.discovery.selected : '未发现本机安装'
      get<HTMLDetailsElement>('[data-existing-path]').hidden = runtime.discovery?.state === 'failed'
      const revision = JSON.stringify([installations, attachments, legacySelected, missingSelected])
      if (revision === listRevision) {
        for (const radio of list.querySelectorAll<HTMLInputElement>('input')) radio.checked = radio.value === selected?.entry
        sync(); return
      }
      listRevision = revision; list.replaceChildren()
      for (const item of installations) {
        const attached = isIcodeInstanceAttached(attachments, item.entry, installations.length, legacySelected, missingSelected), label = document.createElement('label'), radio = document.createElement('input')
        label.dataset.existingChoice = ''; radio.type = 'radio'; radio.name = 'icode-installation'; radio.value = item.entry
        radio.dataset.available = String(!attached && !item.error); radio.checked = selected?.entry === item.entry
        radio.setAttribute('aria-label', 'iCode · ' + item.entry)
        const content = document.createElement('span'), title = document.createElement('span'), path = document.createElement('span'), badge = document.createElement('span')
        content.dataset.choiceContent = ''; path.dataset.choicePath = ''; badge.dataset.choiceState = attached ? 'attached' : 'available'
        title.textContent = 'iCode ' + (item.version ?? '版本未知'); path.textContent = item.entry
        badge.textContent = item.error ?? (attached ? '已接入' : '可接入')
        content.append(title, path); label.append(radio, content, badge); list.append(label)
        radio.addEventListener('change', () => { selected = item; changed() }, { signal: abort.signal })
      }
      sync()
    },
    dispose() { abort.abort(); child.setDirty(false); container.replaceChildren() },
  }
}
