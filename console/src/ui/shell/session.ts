// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserObservation } from '../../../../framework/client/ui/src/contracts/browser-observation.js'
import { createSingleFlight } from '../../../../framework/shared/async-control/async-control.js'

export interface ControlSession {
  accessToken: string
  refreshToken: string
  userId: string
}

export type SessionState = { status: 'anonymous'; error?: string } | { status: 'authenticated'; session: ControlSession }

export interface SessionStorage {
  read(): ControlSession | undefined
  write(session: ControlSession | undefined): void
}

export type ClientPageSession = Pick<SessionController, 'request' | 'snapshot' | 'subscribe'>

export interface SessionController {
  snapshot(): SessionState
  restore(): SessionState
  login(username: string, password: string): Promise<ControlSession>
  logout(): void
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: (state: SessionState) => void): () => void
}

export class ControlRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'ControlRequestError'
  }
}

const validSession = (value: unknown): value is ControlSession => {
  if (!value || typeof value !== 'object') return false
  const session = value as Record<string, unknown>
  return typeof session.accessToken === 'string' && session.accessToken.length > 0
    && typeof session.refreshToken === 'string' && session.refreshToken.length > 0
    && typeof session.userId === 'string' && session.userId.length > 0
}

const readJson = async (response: Response): Promise<Record<string, unknown>> => {
  try { return await response.json() as Record<string, unknown> } catch (error) {
    if (response.ok) throw error
    return {}
  }
}

export function createSessionController(options: {
  fetch: typeof fetch
  storage: SessionStorage
  observation?: Pick<BrowserObservation, 'tracedFetch'>
}): SessionController {
  let state: SessionState = { status: 'anonymous' }
  let epoch = 0
  const listeners = new Set<(state: SessionState) => void>()
  const notify = () => { for (const listener of [...listeners]) listener(state) }
  const setAnonymous = (error?: string) => { state = { status: 'anonymous', ...(error ? { error } : {}) }; options.storage.write(undefined); notify() }
  const send = (name: string, input: RequestInfo | URL, init?: RequestInit) =>
    options.observation ? options.observation.tracedFetch(name, input, init) : options.fetch(input, init)

  const createRefreshFlight = (flightEpoch: number) => createSingleFlight(async (): Promise<boolean> => {
    const current = state
    if (current.status !== 'authenticated') return false
    const response = await send('control.session.refresh', '/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: current.session.refreshToken }),
    })
    if (flightEpoch !== epoch) return false
    if (!response.ok) { setAnonymous(); return false }
    const body = await readJson(response)
    if (flightEpoch !== epoch || !validSession(body)) return false
    state = { status: 'authenticated', session: body }
    options.storage.write(body)
    notify()
    return true
  })
  let refreshFlight = createRefreshFlight(epoch)

  const refresh = (requestEpoch: number): Promise<boolean> => {
    if (requestEpoch !== epoch) return Promise.resolve(false)
    return refreshFlight.run()
  }

  const request = async <T>(path: string, init?: RequestInit, retry = true): Promise<T> => {
    const requestEpoch = epoch
    const current = state
    const headers = new Headers(init?.headers)
    if (current.status === 'authenticated') headers.set('authorization', `Bearer ${current.session.accessToken}`)
    if (typeof init?.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
    const response = await send('control.api.request', path, { ...init, headers })
    if (requestEpoch !== epoch) throw new ControlRequestError(0, 'session changed')
    if (response.status === 401 && retry && current.status === 'authenticated' && current.session.refreshToken) {
      const refreshed = await refresh(requestEpoch)
      if (requestEpoch !== epoch) throw new ControlRequestError(0, 'session changed')
      if (!refreshed) {
        setAnonymous()
        throw new ControlRequestError(401, '登录已过期')
      }
      return request<T>(path, init, false)
    }
    if (response.status === 204) return undefined as T
    const body = await readJson(response)
    if (requestEpoch !== epoch) throw new ControlRequestError(0, 'session changed')
    if (!response.ok) throw new ControlRequestError(response.status, typeof body.error === 'string' ? body.error : `请求失败 ${response.status}`)
    return body as T
  }

  return {
    snapshot: () => state,
    restore() {
      let saved: ControlSession | undefined
      try { saved = options.storage.read() }
      catch (error) {
        setAnonymous(`保存的登录状态无效：${error instanceof Error ? error.message : String(error)}`)
        return state
      }
      if (saved && validSession(saved)) state = { status: 'authenticated', session: saved }
      else if (saved) setAnonymous('保存的登录状态不完整，请重新登录')
      else state = { status: 'anonymous' }
      notify()
      return state
    },
    async login(username, password) {
      const loginEpoch = ++epoch
      refreshFlight = createRefreshFlight(loginEpoch)
      setAnonymous()
      const response = await send('control.session.login', '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      const body = await readJson(response)
      if (loginEpoch !== epoch) throw new ControlRequestError(0, 'session changed')
      if (!response.ok) throw new ControlRequestError(response.status, typeof body.error === 'string' ? body.error : `请求失败 ${response.status}`)
      if (!validSession(body)) throw new ControlRequestError(0, 'invalid session response')
      state = { status: 'authenticated', session: body }
      options.storage.write(body)
      notify()
      return body
    },
    logout() {
      epoch++
      refreshFlight = createRefreshFlight(epoch)
      setAnonymous()
    },
    request,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
