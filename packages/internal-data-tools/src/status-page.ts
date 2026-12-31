// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId, type BrowserOperation } from '@icode-teams/plugin-sdk/ui/observation'
import { createVisibilityAwarePoller, isDocumentHidden, ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'

export async function invokeUiTask<T>(
  send: (request: Record<string, unknown>) => Promise<unknown>,
  command: object,
  signal: AbortSignal,
  accepted?: () => void,
): Promise<T> {
  const receipt = await send({ action: 'ui.submit', command })
  if (!receipt || typeof receipt !== 'object' || !('state' in receipt) || receipt.state !== 'accepted'
    || !('id' in receipt) || typeof receipt.id !== 'string') throw new Error('插件未返回受理回执')
  accepted?.()
  while (!signal.aborted) {
    const reply = await send({ action: 'ui.result', id: receipt.id })
    if (!reply || typeof reply !== 'object' || !('state' in reply)) throw new Error('任务状态响应无效')
    if (reply.state === 'completed' && 'result' in reply) return reply.result as T
    if (reply.state !== 'running') throw new Error('任务状态无效')
    if (signal.aborted) break
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, 250)
      signal.addEventListener('abort', done, { once: true })
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
    })
  }
  throw signal.reason
}

export class CommandFailure extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'CommandFailure'
    this.status = status
  }
}

type Invoke<Command> = <T>(command: Command, options?: { quiet?: boolean }) => Promise<T>

interface StatusOptions<Command, Projection> {
  endpoint: string
  tracePrefix: string
  direct: (command: Command) => boolean
  status: Command
  intervalMs: number
  active?: { intervalMs: number; test: (projection: Projection) => boolean }
}

export interface StatusPageServices<Command, Projection> {
  readonly signal: AbortSignal
  readonly invoke: Invoke<Command>
  readonly guarded: (work: () => Promise<string | void>) => Promise<void>
  readonly isBusy: () => boolean
  readonly whenIdle: () => Promise<void>
  readonly setStatus: (message: string) => void
  readonly setFailure: (message?: string) => void
  readonly statusProjection: () => Projection | undefined
  readonly onStatus: (listener: (projection: Projection) => void) => void
  readonly onBusy: (listener: (busy: boolean) => void) => void
  readonly loadStatus: () => Promise<Projection>
  readonly ownerDocument: Document | undefined
}

export interface PageRoot<Command, Projection> {
  readonly status: HTMLParagraphElement
  readonly failure: HTMLParagraphElement
  readonly services: StatusPageServices<Command, Projection>
  readonly dispose: () => void
}

export function defineStatusPage<Command extends { action: string }, Projection>(options: StatusOptions<Command, Projection>) {
  const { endpoint, tracePrefix } = options
  function createInvoke(observation: ObservedUiMountContext['observation'], signal: AbortSignal, accepted: () => void): Invoke<Command> {
    async function send(request: Record<string, unknown>, operation?: BrowserOperation): Promise<unknown> {
      const { response, value } = await observation.tracedJson<{ result?: unknown; error?: string }>(`${tracePrefix}.http`, endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal,
        ...(!operation && { quietWhenOk: true }),
      })
      operation?.event(`${tracePrefix}.response`, { action: String(request.action), status: response.status })
      if (!response.ok || value?.error !== undefined) {
        throw withDiagnosticId(new CommandFailure(value?.error ?? `请求失败（${response.status}）`, response.status), response)
      }
      return value?.result
    }
    return async <T>(command: Command, config?: { quiet?: boolean }): Promise<T> => {
      const direct = options.direct(command)
      if (direct && config?.quiet) return await send(command) as T
      return observation.observeBrowserOperation(`${tracePrefix}.ui`, { action: command.action }, async operation => {
        if (direct) return await send(command, operation) as T
        return invokeUiTask<T>(request => send(request, operation), command, signal, accepted)
      })
    }
  }

  function createPageRoot(container: HTMLElement, context: ObservedUiMountContext, version: string): PageRoot<Command, Projection> {
    const abort = new AbortController()
    const signal = abort.signal
    context.signal.addEventListener('abort', () => abort.abort(), { once: true })

    let disposed = false
    let busy = false
    let current: Projection | undefined
    let idleWaiters: Array<() => void> = []
    const statusListeners: Array<(projection: Projection) => void> = []
    const busyListeners: Array<(busy: boolean) => void> = []

    const status = element('p', ui.note, '正在读取状态…')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    const failure = element('p', `${ui.note} error`)
    failure.setAttribute('role', 'alert')
    failure.hidden = true
    failure.dataset.layer = 'page'

    const setStatus = (message: string): void => { status.textContent = message }
    const invoke = createInvoke(context.observation, signal, () => {
      if (busy && !disposed) setStatus('插件已受理，正在处理…')
    })
    const setFailure = (message?: string): void => {
      failure.hidden = message === undefined
      failure.textContent = message ?? ''
    }

    const flushIdleWaiters = (): void => {
      const pending = idleWaiters
      idleWaiters = []
      for (const resolve of pending) resolve()
    }

    const whenIdle = (): Promise<void> => {
      if (!busy || disposed || signal.aborted) return Promise.resolve()
      return new Promise<void>(resolve => {
        const done = (): void => {
          signal.removeEventListener('abort', done)
          resolve()
        }
        signal.addEventListener('abort', done, { once: true })
        idleWaiters.push(done)
      })
    }

    const intervalMs = () =>
      current !== undefined && options.active?.test(current) ? options.active.intervalMs : options.intervalMs

    const publishStatus = (projection: Projection): void => {
      const previous = intervalMs()
      current = projection
      for (const listener of statusListeners) listener(projection)
      if (intervalMs() < previous) poller.reschedule()
    }

    const loadStatus = async (): Promise<Projection> => {
      const projection = await invoke<Projection>(options.status)
      publishStatus(projection)
      return projection
    }

    const guarded = async (work: () => Promise<string | void>): Promise<void> => {
      if (busy || disposed) return
      busy = true
      for (const listener of busyListeners) listener(true)
      setFailure()
      setStatus('处理中…')
      try {
        const summary = await work()
        setStatus(summary ?? `就绪 · v${version} · 最近刷新 ${formatTime(new Date().toISOString())}`)
      } catch (error) {
        if (!signal.aborted) {
          setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
        }
      } finally {
        busy = false
        flushIdleWaiters()
        if (!disposed) for (const listener of busyListeners) listener(false)
      }
    }

    const services: StatusPageServices<Command, Projection> = {
      signal,
      invoke,
      guarded,
      isBusy: () => busy,
      whenIdle,
      setStatus,
      setFailure,
      statusProjection: () => current,
      onStatus: listener => {
        statusListeners.push(listener)
        if (current !== undefined) listener(current)
      },
      onBusy: listener => busyListeners.push(listener),
      loadStatus,
      ownerDocument: container.ownerDocument,
    }

    const pollStatus = async (): Promise<void> => {
      if (disposed || busy || isDocumentHidden(services.ownerDocument)) return
      try {
        const projection = await invoke<Projection>(options.status, { quiet: true })
        if (disposed) return
        publishStatus(projection)
      } catch (error) {
        if (!signal.aborted && !disposed) setFailure(`状态自动刷新失败：${failureMessage(error)}；会按周期或切换窗口时重试。`)
      }
    }

    const poller = createVisibilityAwarePoller({
      intervalMs,
      tick: pollStatus,
      signal,
      document: services.ownerDocument,
      refreshOnFocus: true,
    })

    return {
      status,
      failure,
      services,
      dispose: () => {
        disposed = true
        poller.stop()
        busy = false
        flushIdleWaiters()
        abort.abort()
      },
    }
  }

  return { createInvoke, createPageRoot }
}

export const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export const button = (label: string, kind: 'default' | 'primary' | 'secondary' | 'danger' = 'default'): HTMLButtonElement => {
  const node = element('button', kind === 'primary' ? ui.buttonPrimary : kind === 'secondary' ? ui.buttonSecondary : kind === 'danger' ? ui.buttonDanger : ui.button)
  node.type = 'button'
  node.textContent = label
  return node
}

export const field = (label: string, placeholder: string, value = ''): { wrapper: HTMLLabelElement; input: HTMLInputElement } => {
  const wrapper = element('label', ui.field, label)
  const input = element('input')
  input.type = 'text'
  input.placeholder = placeholder
  input.value = value
  wrapper.append(input)
  return { wrapper, input }
}

export const section = (title: string, level: 'h3' | 'h4' = 'h3'): { root: HTMLElement; heading: HTMLElement; body: HTMLElement; actions: HTMLElement } => {
  const root = element('section', ui.section)
  const heading = element(level, undefined, title)
  root.append(heading)
  const body = element('div', ui.list)
  const actions = element('div', ui.actions)
  root.append(body, actions)
  return { root, heading, body, actions }
}

export const localStamp = (value: string, withSeconds: boolean): string => {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return value
  const date = new Date(parsed)
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}${withSeconds ? `:${pad(date.getSeconds())}` : ''}`
}

export const formatTime = (value: string | undefined): string => (value === undefined ? '—' : localStamp(value, true))

export const formatSessionTime = (value: string): string => localStamp(value, false)
