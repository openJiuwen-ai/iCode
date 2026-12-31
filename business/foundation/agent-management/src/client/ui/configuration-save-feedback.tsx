// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CheckCircleOutlined, CloseCircleOutlined, ExclamationCircleOutlined } from '@ant-design/icons'
import { Button, ConfigProvider, Input, theme } from 'antd'
import { createPortal, flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { prefersReducedMotion, reactRootIdentifierPrefix, ui, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { isConfigurationSaveBlockedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import type { ConfigurationSaveCheck } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { CONFIGURATION_SAVE_NOT_WRITTEN_REASON, isConfigurationSaveUnconfirmed } from '../../../contracts/configuration-transport.js'

export const configurationSavedHint = '如未看到最新修改，请重新打开会话或重启 Agent。'

type SaveResult = { type: 'success' | 'error' | 'warning'; title: string; description: string; identity?: string }
type SaveDocument = { content: string; revision: string | null }
type SaveAttempt<D extends SaveDocument> = {
  key: string
  content(): string
  isCurrent(): boolean
  write(): Promise<D>
  read(): Promise<D>
  check?: (operationId: string) => Promise<ConfigurationSaveCheck>
  handleError?: (error: unknown) => boolean
  onConflict?(): void
  previousResolved?: (message: string) => void
  accept(document: D, checked: boolean, operationId?: string): void
  rebase(document: D): void
}
type Recovery = {
  previous: boolean
  result: SaveResult
  busy: boolean
  copy(): Promise<void>
  check(): Promise<void>
  compare?: { content: string; draft(): string; adopt(): Promise<void> }
}

const uncertain = (): SaveResult => ({
  type: 'warning',
  title: '暂时无法确认是否保存成功',
  description: '文件可能已经写入，修改内容仍在当前窗口，请先检查保存结果。',
})

export function configurationSaveFailure(error: unknown): string {
  if (isConfigurationSaveUnconfirmed(error)) return failureMessage(error, error.message)
  return `保存失败：${failureMessage(error)}。草稿已保留。`
}

export function configurationSaveErrorHint(error: unknown): string {
  return failureMessage(error, configurationSaveErrorHintText(error))
}

function configurationSaveErrorHintText(error: unknown): string {
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined
  if (cause && typeof cause === 'object' && 'reason' in cause && cause.reason === CONFIGURATION_SAVE_NOT_WRITTEN_REASON) {
    return '已确认本次保存未写入文件，草稿已保留。请重新读取配置后重试。'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('内置模板')) return message.includes('变化') ? '内置模板已变化，请重新读取配置后再保存。' : '内置模板的受保护字段不能修改，请恢复这些字段后保存。'
  if (message.includes('公共资源已变化') || message.includes('我的资源已变化')) return '我的资源已变化，请重新读取资源后保存；修改内容仍在当前窗口。'
  if (['不能直接覆盖', '草稿存在冲突'].some(value => message.includes(value))) return '当前配置与草稿存在冲突，不能直接覆盖；请先对比当前文件。'
  if (/read.only/i.test(message) || message.includes('只读')) return '当前配置为只读，无法保存；修改内容仍在当前窗口。'
  if (/EACCES|EPERM|permission denied/i.test(message) || ['没有权限', '权限不足'].some(value => message.includes(value))) return '没有权限修改此配置，修改内容仍在当前窗口。'
  if (/revision|file changed|configuration changed|changed externally/i.test(message) || message.includes('修订') || (message.includes('变化') && ['配置', '文件'].some(value => message.includes(value)))) return '配置已发生变化，请先核对当前文件；修改内容仍在当前窗口。'
  if (/EBUSY/i.test(message) || ['占用', '维护', '升级中'].some(value => message.includes(value))) return '配置正在被占用或维护，请等待结束后重试。'
  if (/ENOSPC/i.test(message) || (message.includes('磁盘') && message.includes('满'))) return '磁盘空间不足，请释放空间后重试。'
  if (error instanceof SyntaxError) return '配置格式不正确，请修正后再保存。'
  return '修改内容仍在当前窗口，请重试。'
}

function checkErrorHint(error: unknown): string {
  return failureMessage(error, checkErrorHintText(error))
}

function checkErrorHintText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/EACCES|EPERM|permission denied/i.test(message) || message.includes('权限')) return '暂时无法检查保存结果：没有权限读取配置，请检查权限后再试。'
  if (/timeout|timed out|budget/i.test(message) || message.includes('超时')) return '检查保存结果超时，请稍后再次检查；关闭窗口前请先复制草稿。'
  if (/binding changed|previous installation/i.test(message) || message.includes('配置来源') || (message.includes('安装') && message.includes('变化'))) return '安装或配置来源已变化，请先复制草稿，再重新打开对应配置核对。'
  if (message.includes('未找到') && message.includes('操作')) return '本次保存记录暂不可用，请先复制草稿，再重新打开配置核对文件内容。'
  return '暂时无法检查保存结果，请稍后再次检查；关闭窗口前请先复制草稿。'
}

function antdThemeFor(doc: Document) {
  const rootEl = doc.documentElement
  const css = getComputedStyle(rootEl)
  const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
  return {
    algorithm: rootEl.dataset.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: color('primary'),
      colorText: color('text'),
      colorTextSecondary: color('text-secondary'),
      colorBgContainer: color('surface'),
      colorBgElevated: color('elevated') ?? color('surface'),
      colorBorder: color('border'),
      ...(prefersReducedMotion() ? { motion: false } : {}),
    },
  }
}

interface SaveFeedbackViewProps {
  doc: Document
  summarySlot: HTMLElement
  result: SaveResult | undefined
  expanded: boolean
  recovery: Recovery | undefined
  comparing: boolean
  copyNotice: string
  onExpand(): void
  onClose(): void
  onToggleCompare(): void
}

function SaveStatusIcon({ type }: { type: SaveResult['type'] }) {
  const tone = type === 'error' ? 'danger' : type === 'warning' ? 'warning' : 'success'
  const iconStyle = {
    color: `color-mix(in srgb, var(--ui-color-${tone}) 45%, var(--ui-color-text-secondary))`,
    fontSize: 'var(--ui-font-size-h3)',
    flex: 'none',
    marginTop: 1,
  } as const
  if (type === 'success') return <CheckCircleOutlined aria-hidden="true" style={iconStyle} />
  if (type === 'warning') return <ExclamationCircleOutlined aria-hidden="true" style={iconStyle} />
  return <CloseCircleOutlined aria-hidden="true" style={iconStyle} />
}

function ConfigurationSaveFeedbackView({
  doc,
  summarySlot,
  result,
  expanded,
  recovery,
  comparing,
  copyNotice,
  onExpand,
  onClose,
  onToggleCompare,
}: SaveFeedbackViewProps) {
  const summaryText = !result
    ? ''
    : result.title === '上次修改已保存'
      ? '还有未保存的修改'
      : result.type === 'success'
        ? '✓ 已保存'
        : result.type === 'error'
          ? '保存失败 · 草稿已保留'
          : '保存结果尚未确认 · 草稿已保留'

  return (
    <ConfigProvider button={{ autoInsertSpace: false }} theme={antdThemeFor(doc)}>
      {createPortal(
        <button
          type="button"
          data-save-summary=""
          aria-live="polite"
          hidden={!result || expanded}
          onClick={onExpand}
          style={{
            marginRight: 'auto',
            overflowWrap: 'anywhere',
            fontSize: 'var(--ui-font-size-note)',
            border: 0,
            background: 'transparent',
            padding: 0,
            cursor: 'pointer',
            textAlign: 'left',
            color: 'var(--ui-color-text-secondary)',
          }}
        >
          {summaryText}
        </button>,
        summarySlot,
      )}
      {result && expanded ? (
        <div
          data-save-result-banner=""
          role={result.type === 'success' ? 'status' : 'alert'}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 'var(--ui-space-2)',
            minWidth: 0,
            background: 'var(--ui-color-surface-sunken)',
            border: '1px solid var(--ui-color-border)',
            borderRadius: 'var(--ui-radius)',
            padding: 'var(--ui-space-2) var(--ui-space-3)',
            color: 'var(--ui-color-text)',
            fontFamily: 'var(--ui-font-family)',
          }}
        >
          <SaveStatusIcon type={result.type} />
          <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 4 }}>
            <span
              data-save-result-title=""
              style={{
                color: 'var(--ui-color-text)',
                fontSize: 'var(--ui-font-size-body)',
                fontWeight: 600,
                lineHeight: 1.5,
              }}
            >
              {result.title}
            </span>
            <div
              style={{
                color: 'var(--ui-color-text-secondary)',
                fontSize: 'var(--ui-font-size-note)',
                lineHeight: 1.5,
                whiteSpace: 'pre-line',
                overflowWrap: 'anywhere',
                minWidth: 0,
              }}
            >
              <span data-save-result-message="">{result.description}</span>
              {recovery ? (
                <div
                  className={ui.actions}
                  style={{
                    display: 'flex',
                    gap: 'var(--ui-space-2)',
                    marginTop: 'var(--ui-space-2)',
                    flexWrap: 'wrap',
                  }}
                >
                  <Button
                    htmlType="button"
                    size="small"
                    className={ui.button}
                    onClick={() => { void recovery.copy() }}
                  >
                    复制草稿
                  </Button>
                  {recovery.compare ? (
                    <Button
                      htmlType="button"
                      size="small"
                      className={ui.button}
                      disabled={recovery.busy}
                      onClick={onToggleCompare}
                    >
                      对比当前文件
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {copyNotice ? (
                <span
                  role="status"
                  style={{
                    display: 'block',
                    marginTop: 'var(--ui-space-1)',
                    fontSize: 'var(--ui-font-size-note)',
                    color: 'var(--ui-color-text-secondary)',
                  }}
                >
                  {copyNotice}
                </span>
              ) : null}
              {recovery?.compare && comparing ? (
                <div
                  data-save-comparison=""
                  style={{
                    display: 'grid',
                    gap: 'var(--ui-space-2)',
                    marginTop: 'var(--ui-space-2)',
                    minWidth: 0,
                  }}
                >
                  <label className={ui.field}>
                    当前文件
                    <Input.TextArea
                      aria-label="当前文件"
                      readOnly
                      value={recovery.compare.content}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        minHeight: 72,
                        fontFamily: 'var(--ui-font-family-mono)',
                        fontSize: 'var(--ui-font-size-caption)',
                      }}
                    />
                  </label>
                  <label className={ui.field}>
                    当前草稿
                    <Input.TextArea
                      aria-label="当前草稿"
                      readOnly
                      value={recovery.compare.draft()}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        minHeight: 72,
                        fontFamily: 'var(--ui-font-family-mono)',
                        fontSize: 'var(--ui-font-size-caption)',
                      }}
                    />
                  </label>
                  <Button
                    htmlType="button"
                    size="small"
                    className={ui.button}
                    disabled={recovery.busy}
                    onClick={() => { void recovery.compare?.adopt() }}
                  >
                    使用当前文件版本继续编辑
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
          <Button
            htmlType="button"
            type="text"
            size="small"
            aria-label="关闭保存结果提示"
            onClick={onClose}
            style={{
              border: 0,
              background: 'transparent',
              color: 'var(--ui-color-muted)',
              cursor: 'pointer',
              padding: '0 4px',
              height: 'auto',
              minWidth: 'auto',
              fontSize: 'var(--ui-font-size-body)',
              lineHeight: 1,
              flex: 'none',
            }}
          >
            ×
          </Button>
        </div>
      ) : null}
    </ConfigProvider>
  )
}

export function mountConfigurationSaveFeedback(actions: HTMLElement, signal: AbortSignal) {
  const doc = actions.ownerDocument
  const footer = doc.createElement('div')
  const host = doc.createElement('div')
  const summarySlot = doc.createElement('span')
  let reviewLabel: string | undefined
  const saveButton = actions.querySelector<HTMLButtonElement>('[data-save],[data-agent-save]')
  const saveLabel = saveButton?.textContent ?? ''
  footer.dataset.configurationSaveFooter = ''
  host.dataset.configurationSaveFeedback = ''
  summarySlot.style.display = 'contents'
  host.hidden = true
  Object.assign(footer.style, {
    position: 'sticky',
    bottom: '0',
    zIndex: '1',
    display: 'grid',
    gap: 'var(--ui-space-2)',
    minWidth: '0',
    padding: 'var(--ui-space-2) 0',
    borderTop: '1px solid var(--ui-color-divider)',
    background: 'var(--ui-color-surface)',
  })
  Object.assign(actions.style, {
    position: 'static',
    padding: '0',
    borderTop: '0',
    flexWrap: 'wrap',
    alignItems: 'center',
  })
  actions.before(footer)
  footer.append(host, actions)
  actions.prepend(summarySlot)

  let root: Root | undefined = signal.aborted ? undefined : createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
  let result: SaveResult | undefined
  let expanded = false
  let editable = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let activeKey: string | undefined
  let view = 0
  let comparing = false
  let copyNotice = ''
  let disposed = signal.aborted
  const recoveries = new Map<string, Recovery>()

  const cancel = () => {
    revision++
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const render = (sync = true) => {
    if (disposed || signal.aborted || !root) return
    const recovery = activeKey ? recoveries.get(activeKey) : undefined
    if (recovery) result = recovery.result
    if (saveButton) {
      saveButton.textContent = recovery
        ? (recovery.busy ? '正在检查…' : recovery.previous ? '检查上次保存结果' : '检查保存结果')
        : reviewLabel ?? saveLabel
    }
    actions.hidden = !editable
    footer.hidden = !editable && (!result || !expanded)
    host.hidden = !result || !expanded
    const element = (
      <ConfigurationSaveFeedbackView
        doc={doc}
        summarySlot={summarySlot}
        result={result}
        expanded={expanded}
        recovery={recovery}
        comparing={comparing}
        copyNotice={copyNotice}
        onExpand={() => { expanded = true; render(false) }}
        onClose={() => { cancel(); expanded = false; render(false) }}
        onToggleCompare={() => { comparing = !comparing; render(false) }}
      />
    )
    if (sync) flushSync(() => root?.render(element))
    else root.render(element)
  }

  const clear = () => {
    cancel()
    activeKey = undefined
    view++
    comparing = false
    copyNotice = ''
    result = undefined
    expanded = false
    render()
  }

  const bind = (key: string) => {
    if (activeKey === key) return
    clear()
    activeKey = key
    if (recoveries.has(key)) expanded = true
    render()
  }

  const themeObserver = new MutationObserver(() => render(false))
  if (!disposed) {
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    cancel()
    themeObserver.disconnect()
    recoveries.clear()
    const currentRoot = root
    root = undefined
    currentRoot?.unmount()
    summarySlot.remove()
  }

  if (signal.aborted) dispose()
  else {
    signal.addEventListener('abort', dispose, { once: true })
    render()
  }

  const feedback = {
    setReviewing(value: boolean) { reviewLabel = value ? '继续核对' : undefined; render() },
    setEditable(value: boolean) { editable = value; render() },
    clear,
    bind,
    async checkPending(key: string): Promise<boolean> {
      bind(key)
      const recovery = recoveries.get(key)
      if (!recovery) return false
      await recovery.check()
      return true
    },
    edited() {
      copyNotice = ''
      if (activeKey && recoveries.has(activeKey)) { render(); return }
      cancel()
      result = undefined
      expanded = false
      render()
    },
    forget() {
      if (activeKey) recoveries.delete(activeKey)
      clear()
    },
    async save<D extends SaveDocument>(options: SaveAttempt<D>): Promise<void> {
      bind(options.key)
      const existing = recoveries.get(options.key)
      if (existing) { await existing.check(); return }
      const selectedView = view
      const visible = () => !signal.aborted && activeKey === options.key && view === selectedView && options.isCurrent()
      try {
        const saved = await options.write()
        if (visible()) options.accept(saved, false)
      } catch (error) {
        if (!visible()) return
        const blocked = isConfigurationSaveBlockedError(error) ? error : undefined
        if (!blocked && options.handleError?.(error)) return
        const operationId = blocked?.operationId ?? (isConfigurationSaveUnconfirmed(error) ? error.operationId : undefined)
        if (!operationId || (!blocked && !options.check)) { feedback.failure(error); return }
        const check = async () => {
          if (!blocked) return options.check!(operationId)
          const state = await blocked.check()
          return { state: state === 'saved' ? 'previous-saved' as const : state }
        }
        cancel()
        expanded = true
        const current = () => !signal.aborted && activeKey === options.key && options.isCurrent()
        const recovery: Recovery = {
          previous: !!blocked,
          result: blocked ? { type: 'warning', title: '请检查上次保存结果', description: blocked.message } : uncertain(),
          busy: false,
          async copy() {
            if (!current()) return
            const selected = view
            try {
              await writeClipboardText(options.content(), doc.defaultView!.navigator)
              if (current() && selected === view) copyNotice = '草稿已复制。'
            } catch {
              if (current() && selected === view) copyNotice = '复制失败，请手动选中编辑内容并复制。'
            }
            if (current() && selected === view) render()
          },
          async check() {
            if (recovery.busy || !current()) return
            recovery.busy = true
            recovery.compare = undefined
            expanded = true
            comparing = false
            copyNotice = ''
            const selected = view
            render()
            const active = () => current() && selected === view
            try {
              const status = await check()
              if (!active()) return
              if (status.state === 'previous-saved' || status.state === 'not-committed') {
                recoveries.delete(options.key)
                const message = status.state === 'previous-saved'
                  ? '上次操作已保存。当前草稿已保留，请重新读取并核对差异后保存。'
                  : '已确认上次操作未写入文件，当前草稿可以继续修改。'
                if (options.previousResolved) { feedback.edited(); options.previousResolved(message) }
                else result = { type: 'warning', title: '当前草稿尚未保存', description: message }
                return
              }
              if (status.state === 'failed') {
                recoveries.delete(options.key)
                if (status.reason === 'revision-conflict' && options.onConflict) { feedback.edited(); options.onConflict() }
                else feedback.failure(new Error('保存未完成'))
                return
              }
              if (status.state === 'writing' || status.state === 'unknown') {
                recovery.result = {
                  ...uncertain(),
                  description: status.state === 'writing'
                    ? '这次保存仍在处理中，请稍后检查。'
                    : '暂时无法确定保存结果，请稍后再次检查；关闭窗口前请先复制草稿。',
                }
                return
              }
              const disk = await options.read()
              if (!active()) return
              if (status.state === 'saved' && disk.revision === status.revision && disk.content === status.content) {
                recoveries.delete(options.key)
                options.accept(disk, true, operationId)
                return
              }
              if (options.onConflict) {
                recoveries.delete(options.key)
                feedback.edited()
                options.onConflict()
                return
              }
              recovery.result = { type: 'warning', title: '配置文件已变化', description: '当前文件内容已变化，请对比文件与草稿后继续编辑。' }
              recovery.compare = {
                content: disk.content,
                draft: options.content,
                async adopt() {
                  if (recovery.busy || !current()) return
                  recovery.busy = true
                  const selected = view
                  render()
                  try {
                    const latestStatus = await check()
                    if (!current() || selected !== view) return
                    if (latestStatus.state === 'writing' || latestStatus.state === 'unknown') {
                      recovery.compare = undefined
                      recovery.result = { ...uncertain(), description: '原保存尚未结束或无法核实，请先检查保存结果。' }
                      return
                    }
                    const latest = await options.read()
                    if (!current() || selected !== view) return
                    if (latest.revision !== disk.revision || latest.content !== disk.content) {
                      recovery.compare = undefined
                      recovery.result = { ...uncertain(), description: '文件再次发生变化，请重新检查并对比。' }
                      return
                    }
                    recoveries.delete(options.key)
                    options.rebase(latest)
                    feedback.edited()
                  } catch (error) {
                    if (current() && selected === view) recovery.result = { ...uncertain(), description: checkErrorHint(error) }
                  } finally {
                    recovery.busy = false
                    if (current() && selected === view) render()
                  }
                },
              }
            } catch (error) {
              if (active()) recovery.result = { ...uncertain(), description: checkErrorHint(error) }
            } finally {
              recovery.busy = false
              if (active()) render()
            }
          },
        }
        recoveries.set(options.key, recovery)
        render()
      }
    },
    restore(identity?: string) {
      if (activeKey && recoveries.has(activeKey)) { render(); return }
      if (!identity) { clear(); return }
      if (result?.identity === identity && result.type === 'success') return
      cancel()
      result = { type: 'success', title: '保存成功', description: configurationSavedHint, identity }
      expanded = false
      render()
    },
    success(identity: string, options: { notice?: string; extra?: string; pendingEdits?: boolean } = {}) {
      cancel()
      result = {
        type: 'success',
        title: options.pendingEdits ? '上次修改已保存' : '保存成功',
        description: [options.pendingEdits ? options.notice : configurationSavedHint, !options.pendingEdits && options.notice, options.extra].filter(Boolean).join('\n'),
        identity,
      }
      expanded = true
      render()
      if (!options.notice) {
        const current = revision
        timer = setTimeout(() => {
          if (signal.aborted || current !== revision) return
          timer = undefined
          expanded = false
          render()
        }, 5_000)
      }
    },
    failure(error: unknown) {
      cancel()
      const unconfirmed = isConfigurationSaveUnconfirmed(error)
      result = unconfirmed ? uncertain() : { type: 'error', title: '保存失败', description: configurationSaveErrorHint(error) }
      expanded = true
      render()
    },
  }
  return feedback
}
