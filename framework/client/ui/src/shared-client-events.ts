// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientEventFrame, clientEventsPath, type SharedClientEvent } from '../../../shared/client-event-contracts/contract.js'
import { isValidRemoteEndpointId, LOCAL_ENDPOINT_ID, REMOTE_ENDPOINT_QUERY_PARAM } from './contracts/remote-endpoints.js'
interface Observer { event(value: SharedClientEvent): void; pause(): void; error(cause: unknown, terminal: boolean): void }

export interface SharedClientEventOptions {
  readonly retryDelaysMs?: readonly number[]
  readonly deadlineMs?: number
  readonly reactivationCooldownMs?: number
  readonly endpointId?: string
}

const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 1000, 1500, 2000, 3000, 4000, 5000] as const
const DEFAULT_DEADLINE_MS = 3_000
const DEFAULT_REACTIVATION_COOLDOWN_MS = 5_000

export function subscribeSharedClientEvents(observer: Observer, config: SharedClientEventOptions = {}): () => void {
  if (typeof WebSocket === 'undefined') throw new Error('当前浏览器不支持客户端事件连接')
  const retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const deadlineMs = config.deadlineMs ?? DEFAULT_DEADLINE_MS
  const reactivationCooldownMs = config.reactivationCooldownMs ?? DEFAULT_REACTIVATION_COOLDOWN_MS
  let socket: WebSocket | undefined, listeners: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined
  let stopped = false, pageHidden = false, frozen = false, terminalHalted = false, exhausted = false, failures = 0
  let lastFailureAt = 0
  const lifecycle = new AbortController(), options = { signal: lifecycle.signal }
  const visible = () => !stopped && !pageHidden && !frozen && document.visibilityState !== 'hidden'
  const active = () => visible() && !terminalHalted && !exhausted
  const retire = () => {
    const previous = socket; socket = undefined
    listeners?.abort(); listeners = undefined
    clearTimeout(deadline); deadline = undefined
    previous?.close()
  }
  const pause = () => {
    clearTimeout(retry); retry = undefined; retire(); observer.pause()
  }
  const connect = () => {
    if (!active() || socket || retry) return
    const url = new URL(clientEventsPath, location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    if (config.endpointId && config.endpointId !== LOCAL_ENDPOINT_ID && isValidRemoteEndpointId(config.endpointId)) {
      url.searchParams.set(REMOTE_ENDPOINT_QUERY_PARAM, config.endpointId)
    }
    let current: WebSocket
    try { current = new WebSocket(url) }
    catch (cause) { terminalHalted = true; observer.error(cause, true); return }
    socket = current; listeners = new AbortController()
    const connectionOptions = { signal: listeners.signal }
    let epoch: string | undefined, sequence = -1
    const fail = (cause: unknown, terminal = false) => {
      if (socket !== current) return
      lastFailureAt = Date.now()
      const delay = terminal ? undefined : retryDelaysMs[failures]
      if (terminal) terminalHalted = true
      else if (delay === undefined) exhausted = true
      else failures++
      const stoppedAutoRetry = terminalHalted || exhausted
      retire()
      observer.error(exhausted && !terminal ? new Error('客户端事件连接连续失败，已停止自动重试。请检查访问权限和客户端状态后重新连接。') : cause, stoppedAutoRetry)
      if (active() && delay !== undefined) retry = setTimeout(() => { retry = undefined; connect() }, delay)
    }
    deadline = setTimeout(() => fail(new Error('客户端事件订阅超时，正在重新连接。编辑内容已保留。')), deadlineMs)
    current.addEventListener('message', message => {
      if (socket !== current || !active()) return
      try {
        if (typeof message.data !== 'string' || message.data.length > 4096) throw new Error('客户端事件格式无效')
        const frame = clientEventFrame(JSON.parse(message.data))
        if (epoch !== undefined && frame.epoch !== epoch || frame.sequence <= sequence) return
        const resync = sequence < 0 || frame.sequence > sequence + 1
        epoch = frame.epoch; sequence = frame.sequence
        failures = 0
        exhausted = false
        clearTimeout(deadline); deadline = undefined
        observer.event(resync ? { ...frame.event, type: 'resync' } : frame.event)
      } catch (cause) { fail(cause, true) }
    }, connectionOptions)
    current.addEventListener('error', () => fail(new Error('客户端事件连接失败，正在重新连接。编辑内容已保留。')), connectionOptions)
    current.addEventListener('close', event => fail(new Error('客户端事件连接已断开，请检查访问权限和客户端状态。编辑内容已保留。'), event.code === 1008), connectionOptions)
  }
  const resume = (expediteRetry = false) => {
    if (!visible() || terminalHalted || socket) return
    if (exhausted) {
      if (Date.now() - lastFailureAt < reactivationCooldownMs) return
      exhausted = false
      connect()
      return
    }
    if (expediteRetry && retry) {
      clearTimeout(retry)
      retry = undefined
    }
    connect()
  }
  addEventListener('pagehide', () => { pageHidden = true; pause() }, options)
  addEventListener('pageshow', () => { pageHidden = false; frozen = false; resume() }, options)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') pause(); else resume() }, options)
  document.addEventListener('freeze', () => { frozen = true; pause() }, options)
  document.addEventListener('resume', () => { frozen = false; resume() }, options)
  addEventListener('online', () => { resume(true) }, options)
  connect()
  return () => { stopped = true; lifecycle.abort(); pause() }
}
