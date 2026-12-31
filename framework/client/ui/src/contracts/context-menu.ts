// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type ContextAction = {
  key: string
  label: string
  disabled?: boolean
  danger?: boolean
  iconName?: 'open' | 'link' | 'edit' | 'settings' | 'export' | 'continue' | 'tags'
  title?: string
} & ({ onClick(): void } | { copy: string | (() => string) })

export interface ContextMenuRequest {
  source: Element
  x: number
  y: number
  actions: ContextAction[]
}

export const contextMenuEvent = 'teams-ui-context-menu'

export async function writeClipboardText(text: string, owner: Navigator = navigator) {
  if (!owner.clipboard?.writeText) throw new Error('当前环境不支持复制')
  await owner.clipboard.writeText(text)
}

const nativeTargets = 'input,textarea,select,a[href],img,video,audio,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-no-copy],.ant-input-password,[role="menu"]'
type MenuEvent = Pick<MouseEvent, 'target' | 'currentTarget' | 'defaultPrevented' | 'shiftKey' | 'clientX' | 'clientY' | 'preventDefault'>

export function openContextMenu(event: MenuEvent, actions: ContextAction[]) {
  const { target, currentTarget } = event
  if (event.defaultPrevented || event.shiftKey || !(target instanceof Element)
    || target.closest(nativeTargets) || window.getSelection()?.toString()) return
  const source = currentTarget
  if (!(source instanceof Element) || !source.contains(target)) return
  if (!actions.length) return
  const request = new CustomEvent<ContextMenuRequest>(contextMenuEvent, {
    cancelable: true, detail: { source, actions, x: event.clientX, y: event.clientY },
  })
  if (!document.dispatchEvent(request)) event.preventDefault()
}

export interface TextCopyAction {
  label: string
  copy: string | (() => string)
}
export interface TextCopySource {
  actions: TextCopyAction[]
  preview?: boolean
  block?: boolean
  includeFragments?: boolean
}

export const textCopySource = Symbol.for('teams.ui.text-copy')
export type CopyElement = HTMLElement & { [textCopySource]?: TextCopySource }

export function textCopy(actions: TextCopyAction[], options: Omit<TextCopySource, 'actions'> = {}) {
  return (element: CopyElement | null) => {
    if (element) element[textCopySource] = { actions, ...options }
  }
}

export function bindMarkdownCopy(element: HTMLElement, markdown: string) {
  textCopy([{ label: '复制 Markdown', copy: markdown }], { block: true, includeFragments: true })(element)
}

export function bindViewerCopy(frame: HTMLIFrameElement) {
  frame.dataset.teamsCopyViewer = ''
}
