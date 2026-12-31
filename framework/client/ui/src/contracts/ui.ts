// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiPaletteId } from './theme-palettes.js'
export { prefersReducedMotion } from './theme-palettes.js'
import type { BrowserObservation } from './browser-observation.js'
import type { UiNotifications } from './notifications.js'
import type { UiPathPicker } from './path-picker.js'
import type { UiNavigationLocation, UiStateAccess } from './ui-state.js'
export const UI_API_VERSION = '2' as const
export const UI_OBSERVATION_API_VERSION = '3' as const
export const UI_NOTIFICATION_API_VERSION = '4' as const
export const UI_NAVIGATION_API_VERSION = '5' as const
export const UI_REGION_API_VERSION = '6' as const
export const UI_STRUCTURE_API_VERSION = '7' as const
export const UI_STATE_API_VERSION = '8' as const
export const UI_DISCOVERY_API_VERSION = '9' as const
export const UI_BUNDLE_UPLOAD_API_VERSION = '10' as const
export const UI_FILE_PREVIEW_API_VERSION = '11' as const
export const UI_FILE_SET_PREVIEW_API_VERSION = '12' as const
export const UI_REGION_PROBE_API_VERSION = '13' as const
export const UI_PATH_PICKER_API_VERSION = '14' as const
export const supportsUiPathPicker = (version: unknown) => version === UI_PATH_PICKER_API_VERSION
export const supportsUiRegionProbe = (version: unknown) => version === UI_REGION_PROBE_API_VERSION || supportsUiPathPicker(version)
export const supportsUiFileSetPreview = (version: unknown) => version === UI_FILE_SET_PREVIEW_API_VERSION || supportsUiRegionProbe(version)
export const supportsUiFilePreview = (version: unknown) => version === UI_FILE_PREVIEW_API_VERSION || supportsUiFileSetPreview(version)
export const supportsUiState = (version: unknown) => version === UI_STATE_API_VERSION || version === UI_DISCOVERY_API_VERSION || version === UI_BUNDLE_UPLOAD_API_VERSION || supportsUiFilePreview(version)
export const supportsUiStructure = (version: unknown) => version === UI_STRUCTURE_API_VERSION || supportsUiState(version)
export const supportsUiRegions = (version: unknown) => version === UI_REGION_API_VERSION || supportsUiStructure(version)
export const declaresUiContributions = (version: unknown) => version === UI_NAVIGATION_API_VERSION || supportsUiRegions(version)
export const SUPPORTED_UI_API_VERSIONS = [UI_API_VERSION, UI_OBSERVATION_API_VERSION, UI_NOTIFICATION_API_VERSION, UI_NAVIGATION_API_VERSION, UI_REGION_API_VERSION, UI_STRUCTURE_API_VERSION, UI_STATE_API_VERSION, UI_DISCOVERY_API_VERSION, UI_BUNDLE_UPLOAD_API_VERSION, UI_FILE_PREVIEW_API_VERSION, UI_FILE_SET_PREVIEW_API_VERSION, UI_REGION_PROBE_API_VERSION, UI_PATH_PICKER_API_VERSION] as const
export type UiApiVersion = typeof SUPPORTED_UI_API_VERSIONS[number]
export function isSupportedUiApi(value: unknown): value is UiApiVersion {
  return SUPPORTED_UI_API_VERSIONS.some(version => version === value)
}

export const ui = {
  form: 'ui-form',
  field: 'ui-field',
  actions: 'ui-actions',
  note: 'ui-note',
  empty: 'ui-empty',
  section: 'ui-section',
  button: 'ui-button',
  buttonPrimary: 'ui-button-primary',
  buttonSecondary: 'ui-button-secondary',
  buttonDanger: 'ui-button-danger',
  list: 'ui-list',
  stack: 'ui-stack',
  table: 'ui-table',
  dialog: 'ui-dialog',
  dialogCard: 'ui-dialog-card',
  nodeInput: 'ui-node-input',
  nodeThinking: 'ui-node-thinking',
  nodeOutput: 'ui-node-output',
  nodeTool: 'ui-node-tool',
  nodeUnknown: 'ui-node-unknown',
  msgKind: 'ui-msg-kind',
  kindInput: 'ui-kind-input',
  kindThinking: 'ui-kind-thinking',
  kindOutput: 'ui-kind-output',
  kindTool: 'ui-kind-tool',
  kindUnknown: 'ui-kind-unknown',
  msgTitle: 'ui-msg-title',
  msgPreview: 'ui-msg-preview',
  msgBody: 'ui-msg-body',
  msgBodyMono: 'ui-msg-body-mono',
  chip: 'ui-chip',
  chipOnPrimary: 'ui-chip-on-primary',
  chipOnWarning: 'ui-chip-on-warning',
  chipOnSuccess: 'ui-chip-on-success',
  chipOnInfo: 'ui-chip-on-info',
  chipOnNeutral: 'ui-chip-on-neutral',
  searchInput: 'ui-search-input',
  mark: 'ui-mark',
  turnHead: 'ui-turn-head',
  msgCopy: 'ui-msg-copy',
  dialogWide: 'ui-dialog-wide',
  dialogHead: 'ui-dialog-head',
  dialogFoot: 'ui-dialog-foot',
  panelHead: 'ui-panel-head',
  toolbarEnd: 'ui-toolbar-end',
  sessionHead: 'ui-session-head',
  status: 'ui-status',
  statusSynced: 'ui-status-synced',
  statusSyncing: 'ui-status-syncing',
  statusUnreported: 'ui-status-unreported',
  statusUnknown: 'ui-status-unknown',
  split: 'ui-split',
  splitMain: 'ui-split-main',
  splitSide: 'ui-split-side',
  verdict: 'ui-verdict',
  verdictCaused: 'ui-verdict-caused',
  verdictPartial: 'ui-verdict-partial',
  verdictNone: 'ui-verdict-none',
  verdictUndetermined: 'ui-verdict-undetermined',
  tag: 'ui-tag',
  tagEvidence: 'ui-tag-evidence',
  tagLocal: 'ui-tag-local',
  tagMuted: 'ui-tag-muted',
  lineList: 'ui-line-list',
  lineRow: 'ui-line-row',
  lineGutter: 'ui-line-gutter',
  lineBody: 'ui-line-body',
  iconTile: 'ui-icon-tile',
  monoTile: 'ui-mono-tile',
  pill: 'ui-pill',
  filterChip: 'ui-filter-chip',
  segmented: 'ui-seg',
  tableCard: 'ui-table-card',
  overflowBtn: 'ui-overflow-btn',
  switchToggle: 'ui-switch',
  countBadge: 'ui-count-badge',
} as const

export function actionWarning(doc: Document, text: string): HTMLElement {
  const box = doc.createElement('div')
  box.setAttribute('role', 'note')
  box.style.cssText = 'display:flex;align-items:flex-start;gap:var(--ui-space-1);padding:var(--ui-space-2);background:var(--ui-color-warning-soft);border-radius:var(--ui-radius);color:var(--ui-color-text);font-weight:500;line-height:1.6;white-space:pre-line;overflow-wrap:anywhere'
  const icon = doc.createElement('span')
  icon.setAttribute('aria-hidden', 'true')
  icon.style.color = 'var(--ui-color-warning)'
  icon.textContent = '⚠'
  box.append(icon, text)
  return box
}

export interface ConfirmActionOptions {
  signal?: AbortSignal
  title: string
  message: string
  detail?: string
  expandableDetail?: string
  warning?: string
  confirmText?: string
  cancelText?: string
  focusCancel?: boolean
  autoCopy?: boolean
  danger?: boolean
}

export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  if (typeof document === 'undefined' || options.signal?.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const overlay = document.createElement('dialog')
    overlay.className = ui.dialog
    if (options.autoCopy === false) overlay.dataset.noCopy = ''
    Object.assign(overlay.style, { border: '0', padding: '0', margin: '0', width: '100vw', height: '100dvh', maxWidth: 'none', maxHeight: 'none', color: 'var(--ui-color-text)' })
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    const card = document.createElement('div')
    card.className = ui.dialogCard
    const title = document.createElement('h3')
    title.textContent = options.title
    const message = document.createElement('p')
    if (options.detail !== undefined) {
      message.textContent = options.message
      const detail = document.createElement('small')
      detail.textContent = options.detail
      message.append(document.createElement('br'), detail)
    } else {
      message.textContent = options.message
    }
    const actions = document.createElement('div')
    actions.className = ui.actions
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = ui.button
    cancel.textContent = options.cancelText ?? '取消'
    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = options.danger ? ui.buttonDanger : ui.buttonPrimary
    confirm.textContent = options.confirmText ?? '确认'
    actions.append(cancel, confirm)
    card.append(title, message)
    if (options.warning) {
      card.append(actionWarning(document, options.warning))
    }
    if (options.expandableDetail) {
      const details = document.createElement('details')
      const summary = document.createElement('summary')
      summary.textContent = '查看详情'
      const text = document.createElement('p')
      text.className = ui.note
      text.style.whiteSpace = 'pre-line'
      text.style.overflowWrap = 'anywhere'
      text.textContent = options.expandableDetail
      details.append(summary, text)
      card.append(details)
    }
    if (options.warning || options.expandableDetail) {
      card.style.maxHeight = '85dvh'
      card.style.overflowY = 'auto'
    }
    card.append(actions)
    overlay.append(card)
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      overlay.close()
      overlay.remove()
      options.signal?.removeEventListener('abort', aborted)
      if (opener?.isConnected && !options.signal?.aborted) opener.focus()
      resolve(value)
    }
    const aborted = () => done(false)
    overlay.addEventListener('cancel', event => { event.preventDefault(); event.stopPropagation(); done(false) })
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })
    cancel.onclick = () => done(false)
    confirm.onclick = () => done(true)
    options.signal?.addEventListener('abort', aborted, { once: true })
    document.body.append(overlay)
    overlay.showModal()
    if (options.focusCancel || options.warning) cancel.focus()
    else confirm.focus()
  })
}

export function mountUiOverlay(overlay: HTMLElement, signal: AbortSignal, onClose?: () => void): () => void {
  const hostBody = (overlay.ownerDocument ?? (typeof document !== 'undefined' ? document : null))?.body
  if (!hostBody || signal.aborted) {
    overlay.remove()
    if (signal.aborted) onClose?.()
    return () => {}
  }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    overlay.remove()
    onClose?.()
  }
  signal.addEventListener('abort', close, { once: true })
  hostBody.append(overlay)
  return close
}

export function triggerUiDownload(href: string, fileName: string, doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): void {
  const body = doc?.body
  if (!doc || !body) return
  const link = doc.createElement('a')
  link.href = href
  link.download = fileName
  link.style.display = 'none'
  body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
  }
}

export interface UiStartupContext extends ObservedUiMountContext {
  continue(): void
}

export interface UiPageContext {
  route?: UiNavigationLocation
  teamId?: string
  projectId?: string
  objectId?: string
  tab?: string
  device: 'local'
  remoteEndpoint?: { id: string; name: string }
  preview: boolean
}
export interface UiRegionRequest {
  target: string
  context: UiPageContext
  input?: unknown
  onIntent?(intent: unknown): void
}
export interface UiRegionMount {
  (): void
  update?(request: UiRegionRequest): void
}
export interface UiRegionInputs {
  read(): Readonly<{ context: UiPageContext; input?: unknown }>
  subscribe(listener: () => void): () => void
}
export interface UiRegionPresence {
  read(): boolean
  subscribe(listener: () => void): () => void
}
export interface UiRegionTab {
  key: string
  title: string
  bundleId?: string
  contributionId?: string
  order?: number
  mount(container: HTMLElement): UiRegionMount
}
export interface UiRegions {
  mount(container: HTMLElement, request: UiRegionRequest): UiRegionMount
  has?(target: string): boolean
  observe?(target: string): UiRegionPresence
  subscribe?(listener: () => void): () => void
  tabs?(target: string): {
    read(): readonly UiRegionTab[]
    subscribe(listener: () => void): () => void
  }
}
export interface UiAppearance { mode(): 'light' | 'dark'; palette?(): UiPaletteId; subscribe(listener: () => void): () => void }
export interface UiGlobalPanel {
  readonly container: HTMLElement
  setOpen(open: boolean): void
  onClose(listener: () => void): () => void
  suspend(): () => void
}
export interface PreviewVersion {
  key: string
  name: string
  label: string
  badges?: readonly string[]
  componentId: string
  reference: Record<string, unknown>
  expected?: { sizeBytes: number; sha256: string; contentType: string }
}
export interface PreviewRequest {
  requestIdentity: import('../../../../shared/plugin-contracts/calls.js').ClientRequestIdentity
  groups: readonly { key: string; initialKey: string; versions: readonly PreviewVersion[] }[]
  initialGroupKey: string
}
export interface FileSetPreviewRequest {
  name: string
  layout: 'directory' | 'document'
  prefix?: string
  files: readonly { path: string; read(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> }[]
}
export interface UiFilePreview {
  openFiles?(request: FileSetPreviewRequest): { close(): void; closed: Promise<void> }
  open(request: PreviewRequest): { close(): void; closed: Promise<void> }
  download(item: PreviewVersion, identity: PreviewRequest['requestIdentity']): Promise<void>
}
export interface UiMountContext extends UiPageContext {
  filePreview?: UiFilePreview
  pathPicker?: UiPathPicker
  inputs?: UiRegionInputs
  globalPanel?: UiGlobalPanel
  state?: UiStateAccess
  navigation?: { go(hash: string, options?: { replace?: boolean }): Promise<boolean>; current(): UiNavigationLocation | undefined; subscribe(listener: () => void): () => void }
  appearance?: UiAppearance
  regions?: UiRegions
  regionInput?: unknown
  emitIntent?(intent: unknown): void
  observation?: BrowserObservation
  notifications?: UiNotifications
  contributionId: string
  signal: AbortSignal
  setDirty(dirty: boolean): void
  reportError(error: unknown): void
}
export interface ObservedUiMountContext extends UiMountContext { observation: BrowserObservation }
export interface NotifiedUiMountContext extends ObservedUiMountContext { notifications: UiNotifications }
export type UiMount = (container: HTMLElement, context: ObservedUiMountContext) => void | (() => void)

export function trackUiDrafts(container: HTMLElement, context: UiMountContext, selector: string) {
  const changed = new Map<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, string>()
  const value = (field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type) ? String(field.checked) : field.value
  const report = () => context.setDirty(changed.size > 0)
  const input = (event: Event) => {
    const field = event.target
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) || !field.matches(selector)) return
    changed.set(field, value(field)); report()
  }
  container.addEventListener('input', input, { signal: context.signal })
  container.addEventListener('change', input, { signal: context.signal })
  return {
    capture(scope: HTMLElement = container) {
      const saved = [...changed].filter(([field]) => scope.contains(field))
      return () => { for (const [field, text] of saved) if (changed.get(field) === text) changed.delete(field); report() }
    },
    discard(scope: HTMLElement = container) { for (const field of changed.keys()) if (scope.contains(field)) changed.delete(field); report() },
  }
}

export interface VisibilityDocumentLike {
  readonly hidden?: boolean
  readonly visibilityState?: string
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
  readonly defaultView?: {
    addEventListener?(type: string, listener: () => void): void
    removeEventListener?(type: string, listener: () => void): void
  } | null
}

export function isDocumentHidden(
  doc: Pick<VisibilityDocumentLike, 'hidden' | 'visibilityState'> | null | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  return doc?.visibilityState === 'hidden' || doc?.hidden === true
}

export interface VisibilityAwarePollOptions {
  intervalMs: number | (() => number)
  tick: () => void | Promise<void>
  signal?: AbortSignal
  document?: VisibilityDocumentLike | null
  refreshOnFocus?: boolean
  resumeDebounceMs?: number
  immediate?: boolean
}

export interface VisibilityAwarePoller {
  stop(): void
  reschedule(): void
  isHidden(): boolean
}

export function createVisibilityAwarePoller(options: VisibilityAwarePollOptions): VisibilityAwarePoller {
  const doc = options.document !== undefined ? options.document : (typeof document !== 'undefined' ? document : undefined)
  const resumeDebounceMs = options.resumeDebounceMs ?? 500
  let stopped = Boolean(options.signal?.aborted)
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight = false
  let lastResumeAt = -Infinity

  const hidden = () => isDocumentHidden(doc)
  const nextDelay = () => Math.max(0, typeof options.intervalMs === 'function' ? options.intervalMs() : options.intervalMs)

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const schedule = () => {
    if (stopped || hidden() || inFlight) return
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      void runTick()
    }, nextDelay())
  }

  const runTick = async () => {
    if (stopped || hidden() || inFlight) return
    clearTimer()
    inFlight = true
    try {
      await options.tick()
    } finally {
      inFlight = false
      if (!stopped && !hidden()) schedule()
    }
  }

  const wake = () => {
    if (stopped) return
    if (hidden()) {
      clearTimer()
      return
    }
    const now = Date.now()
    if (now - lastResumeAt < resumeDebounceMs) {
      if (timer === undefined && !inFlight) schedule()
      return
    }
    lastResumeAt = now
    void runTick()
  }

  const onVisibilityChange = () => wake()
  const onFocus = () => wake()
  const onAbort = () => stop()

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimer()
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
    if (options.refreshOnFocus) doc?.defaultView?.removeEventListener?.('focus', onFocus)
    options.signal?.removeEventListener('abort', onAbort)
  }

  if (!stopped) {
    doc?.addEventListener?.('visibilitychange', onVisibilityChange)
    if (options.refreshOnFocus) doc?.defaultView?.addEventListener?.('focus', onFocus)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (!hidden()) {
      if (options.immediate) void runTick()
      else schedule()
    }
  }

  return {
    stop,
    reschedule() {
      if (stopped || hidden() || inFlight) return
      schedule()
    },
    isHidden: hidden,
  }
}
