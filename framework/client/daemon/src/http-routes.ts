// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { observeHttp } from '../../../../observability/telemetry/src/http-observation.js'
import { incomingContext } from '../../../../observability/telemetry/src/telemetry.js'
import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'
import { eventHeartbeatInterval, keepEventStreamAlive, writeEventStream } from '../../../shared/http/event-stream.js'
import { failRequest, json, jsonBody, requestPath } from '../../../shared/http/http.js'
import { clientComponentVersion } from '../../shared/component-version/client-component-version.js'

export function isAuthorizedBearer(header: string | undefined, credential: string): boolean {
  const actual = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '')
  const expected = Buffer.from(credential)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function listenLoopback(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve((server.address() as { port: number }).port)
    })
  })
}

export interface DaemonHttpHandlers {
  credential: string
  observe: ObserveService
  logger: { error(message: string, detail?: unknown): void }
  isClosing: () => boolean
  inventoryError: () => Error | undefined
  getState: () => unknown
  triggerHeartbeat: () => Promise<{ status: number; body: unknown }>
  getPlatformView: () => unknown
  getClientUpdateStatus: () => Promise<unknown>
  restartClientUpdate: (targetId: string) => Promise<{ status: number; body: unknown }>
  retryClientUpdate: (targetId?: string) => Promise<{ status: number; body: unknown }>
  restartCore: () => Promise<{ status: number; body: unknown }>
  deviceRegisterPrecondition: () => Promise<{ status: number; body: unknown } | undefined>
  registerDevice: (claimToken: string) => Promise<{ status: number; body: unknown; afterSend?: () => void }>
  retireSupervision: (instanceId?: string) => Promise<{ status: number; body: unknown; afterSend?: () => void }>
  scheduleUninstall: () => Promise<void>
}

export interface DaemonHttpServer {
  listen(port: number): Promise<number>
  emitPlatform(): void
  close(): Promise<void>
}

export function createDaemonHttpServer(handlers: DaemonHttpHandlers): DaemonHttpServer {
  const eventHeartbeatMs = eventHeartbeatInterval()
  const platformEvents = new Set<ServerResponse>()

  const emitPlatform = () => {
    const event = `event: platform\ndata: ${JSON.stringify(handlers.getPlatformView())}\n\n`
    for (const response of platformEvents) writeEventStream(response, event)
  }

  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    if (handlers.isClosing()) {
      response.setHeader('connection', 'close')
      return json(response, 503, { error: 'Daemon is shutting down' })
    }
    try {
      if (request.method === 'GET' && request.url === '/health') {
        return json(response, 200, {
          status: 'healthy',
          pid: process.pid,
          componentId: 'client-daemon',
          service: 'daemon',
          version: clientComponentVersion,
        })
      }
      if (!isAuthorizedBearer(request.headers.authorization, handlers.credential)) {
        return json(response, 401, { error: 'unauthorized' })
      }
      if (request.method === 'GET' && request.url === '/api/state') {
        return json(response, 200, handlers.getState())
      }
      if (request.method === 'GET' && request.url === '/api/events') {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        platformEvents.add(response)
        keepEventStreamAlive(response, eventHeartbeatMs)
        response.write(`event: platform\ndata: ${JSON.stringify(handlers.getPlatformView())}\n\n`)
        response.once('close', () => platformEvents.delete(response))
        return
      }
      const inventoryFailure = handlers.inventoryError()
      if (inventoryFailure) return json(response, 503, { error: inventoryFailure.message })
      if (request.method === 'POST' && request.url === '/api/management/heartbeat') {
        const input = await jsonBody<unknown>(request, 1_024)
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
          return json(response, 400, { error: 'heartbeat accepts no parameters' })
        }
        const result = await handlers.triggerHeartbeat()
        return json(response, result.status, result.body)
      }
      if ((request.method === 'GET' || request.method === 'POST') && request.url === '/api/recovery/client-update/status') {
        return json(response, 200, await handlers.getClientUpdateStatus())
      }
      if (request.method === 'POST' && request.url === '/api/recovery/client-update/restart') {
        const input = await jsonBody<{ targetId?: string }>(request, 1_024)
        if (!input || Object.keys(input).join() !== 'targetId' || !/^[a-f0-9]{64}$/.test(input.targetId ?? '')) {
          return json(response, 400, { error: 'an exact prepared targetId is required' })
        }
        const result = await handlers.restartClientUpdate(input.targetId!)
        return json(response, result.status, result.body)
      }
      if (request.method === 'POST' && request.url === '/api/recovery/client-update/retry') {
        const input = await jsonBody<Record<string, unknown>>(request, 1_024)
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => key !== 'targetId')
          || input.targetId !== undefined && (typeof input.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetId))) {
          return json(response, 400, { error: 'invalid client update retry request' })
        }
        const result = await handlers.retryClientUpdate(input.targetId as string | undefined)
        return json(response, result.status, result.body)
      }
      if (request.method === 'POST' && request.url === '/api/recovery/restart-core') {
        const input = await jsonBody<Record<string, unknown>>(request, 1_024)
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
          return json(response, 400, { error: 'Core restart accepts no parameters' })
        }
        const result = await handlers.restartCore()
        return json(response, result.status, result.body)
      }
      if (request.method === 'POST' && request.url === '/api/device/register') {
        const blocked = await handlers.deviceRegisterPrecondition()
        if (blocked) return json(response, blocked.status, blocked.body)
        const input = await jsonBody<Record<string, unknown>>(request, 1_024)
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'claimToken')
          || typeof input.claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.claimToken)) {
          return json(response, 400, { error: 'invalid device claim' })
        }
        const result = await handlers.registerDevice(input.claimToken)
        json(response, result.status, result.body)
        result.afterSend?.()
        return
      }
      if (request.method === 'POST' && request.url === '/api/supervision/retire') {
        const input = await jsonBody<{ instanceId?: string }>(request, 1_024)
        const result = await handlers.retireSupervision(input.instanceId)
        json(response, result.status, result.body)
        result.afterSend?.()
        return
      }
      if (request.method === 'POST' && request.url === '/api/operations/uninstall') {
        await handlers.scheduleUninstall()
        return json(response, 202, { accepted: true })
      }
      json(response, 404, { error: 'not found' })
    } catch (error) {
      handlers.logger.error('client-daemon.request.failed', error)
      json(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const server = createServer((request, response) => {
    let path: string
    try { path = requestPath(request.url) } catch (error) {
      handlers.logger.error('client-daemon.request.rejected', error)
      return failRequest(response, error)
    }
    const handled = !path.startsWith('/api/supervision') && !path.startsWith('/api/recovery/core-candidate')
      ? path === '/api/events'
        ? handleRequest(request, response)
        : observeHttp(handlers.observe, {
          name: 'daemon.http.request',
          method: request.method ?? 'GET',
          path,
          parent: incomingContext(request.headers),
          response,
          errorStatus: () => 400,
          quietWhenUntracedOk: (request.method ?? 'GET') === 'GET' && (path === '/health' || path === '/api/state'),
        }, () => handleRequest(request, response))
      : observeHttp(handlers.observe, {
        name: 'daemon.supervision',
        method: request.method ?? 'GET',
        path,
        parent: incomingContext(request.headers),
        response,
        errorStatus: () => 400,
      }, () => handleRequest(request, response))
    void Promise.resolve(handled).catch(error => {
      handlers.logger.error('client-daemon.request.failed', error)
      failRequest(response, error)
    })
  })

  return {
    listen: port => listenLoopback(server, port),
    emitPlatform,
    async close() {
      for (const response of platformEvents) response.end()
      platformEvents.clear()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}
