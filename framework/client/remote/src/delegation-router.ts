// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type {
  RemoteDesktopLaunchRequest,
  RemoteDesktopTerminalList,
} from '../../../shared/plugin-contracts/remote-delegation.js'
import { businessCallLimit } from '../../../shared/plugin-contracts/calls.js'
import {
  isDelegatedAccountActionAllowed,
  isDelegatedAuthActionAllowed,
  isValidRemoteEndpointId,
  REMOTE_ENDPOINT_HEADER,
  type RemoteStreamKind,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'
import type { MuxStream, MuxStreamMeta, StreamMux } from '../../../shared/remote-tunnel/src/mux.js'

const DEFAULT_MAX_JSON_BODY_BYTES = businessCallLimit
const DEFAULT_MAX_OTLP_BODY_BYTES = 4 * 1024 * 1024

export const DELEGATION_ROUTES = {
  account: '/delegation/account',
  auth: '/delegation/auth',
  otlpTraces: '/delegation/otlp/v1/traces',
  otlpLogs: '/delegation/otlp/v1/logs',
  desktopListTerminals: '/delegation/desktop/list-terminals',
  desktopSelectTerminal: '/delegation/desktop/select-terminal',
  desktopLaunchTerminal: '/delegation/desktop/launch-terminal',
  desktopChooseDirectory: '/delegation/desktop/choose-directory',
} as const

const ALLOWED_REVERSE_STREAM_KINDS = new Set<RemoteStreamKind>([
  'reverse-delegation',
  'reverse-otlp',
  'reverse-desktop',
])

export interface DelegationRequestContext {
  readonly endpointId: string
  readonly traceparent?: string
  readonly tracestate?: string
  readonly operationId?: string
}

export interface DelegationOtlpRelayResponse {
  status: number
  body?: string | Buffer
  contentType?: string
}

export interface DelegationDesktopHandlers {
  listTerminals?: (context: DelegationRequestContext) => Promise<RemoteDesktopTerminalList>
  selectTerminal?: (terminalId: string, context: DelegationRequestContext) => Promise<void>
  launchTerminal: (request: RemoteDesktopLaunchRequest, context: DelegationRequestContext) => Promise<{ launched: boolean; commandLine?: string; message?: string }>
  chooseDirectory: (initialPath: string | undefined, context: DelegationRequestContext) => Promise<string | undefined>
}

export interface DelegationRouterOptions {
  endpointId: string
  isAuthResolveEnvAllowed: () => boolean | Promise<boolean>
  callAccount: (input: Record<string, unknown>, context: DelegationRequestContext) => Promise<unknown>
  callAuth: (input: Record<string, unknown>, context: DelegationRequestContext) => Promise<unknown>
  forwardOtlp?: (
    signal: 'traces' | 'logs',
    body: Buffer,
    headers: Record<string, string>,
    context: DelegationRequestContext,
  ) => Promise<DelegationOtlpRelayResponse>
  desktop?: DelegationDesktopHandlers
  maxJsonBodyBytes?: number
  maxOtlpBodyBytes?: number
}

export interface DelegationRouter {
  readonly endpointId: string
  readonly server: Server
  handleStream(stream: Duplex, meta?: Pick<MuxStreamMeta, 'kind'>): boolean
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>
  attachToMux(mux: StreamMux): () => void
  close(): Promise<void>
}

class RequestBodyError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'RequestBodyError'
    this.status = status
    this.code = code
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', String(body.length))
  res.end(body)
}

function extractSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new RequestBodyError(413, 'PAYLOAD_TOO_LARGE', `delegation request body exceeds ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await readBoundedBody(req, maxBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    throw new RequestBodyError(
      400,
      'INVALID_JSON',
      `invalid JSON body: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegation JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

const SAFE_TERMINAL_COMMAND_PATTERN = /^[A-Za-z0-9._/@:+-]+$/
const SAFE_TERMINAL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const SENSITIVE_ENV_KEY_PATTERN = /^ICODE_TEAMS_.*(?:TOKEN|SECRET|PASSWORD|KEY)/i
const DELEGATED_ENTERPRISE_READONLY_ACTIONS = new Set(['get', 'check'])
const UNICODE_QUOTE_PATTERN = /[\u2018-\u201f]/

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasUnsafeLaunchChars(value: string): boolean {
  return hasControlChars(value) || UNICODE_QUOTE_PATTERN.test(value)
}

function validateAccountDelegationPayload(body: Record<string, unknown>): void {
  if (!isDelegatedAccountActionAllowed(body.action)) {
    throw new RequestBodyError(403, 'DELEGATION_ACTION_FORBIDDEN', `delegated account action forbidden: ${String(body.action ?? '')}`)
  }
  if (body.action === 'enterprise') {
    const inner = body.input
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated enterprise command requires an input object')
    }
    const subAction = (inner as { action?: unknown }).action
    if (typeof subAction !== 'string' || !DELEGATED_ENTERPRISE_READONLY_ACTIONS.has(subAction)) {
      throw new RequestBodyError(
        403,
        'DELEGATION_ACTION_FORBIDDEN',
        `delegated enterprise sub-action forbidden: ${String(subAction ?? '')}`,
      )
    }
  }
  if (body.action === 'invoke' || body.action === 'invoke-bound') {
    if (body.componentId === 'account-access-server') {
      const inner = body.input
      if (!inner || typeof inner !== 'object' || Array.isArray(inner) || (inner as { action?: unknown }).action !== 'status') {
        throw new RequestBodyError(
          403,
          'DELEGATION_ACTION_FORBIDDEN',
          'delegated account-access-server invocation is limited to status',
        )
      }
    }
  }
  if (body.action === 'content-upload-plan' || body.action === 'content-download-plan') {
    if (typeof body.delegatedCaller !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(body.delegatedCaller)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content plan requires a valid delegatedCaller')
    }
    if (typeof body.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(body.componentId)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content plan requires a valid componentId')
    }
    if (!body.reference || typeof body.reference !== 'object' || Array.isArray(body.reference)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content plan requires a reference object')
    }
    if (!body.expectedIdentity || typeof body.expectedIdentity !== 'object' || Array.isArray(body.expectedIdentity)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content plan requires expectedIdentity')
    }
    if (body.action === 'content-upload-plan') {
      if (body.contentMd5Base64 !== undefined && (typeof body.contentMd5Base64 !== 'string' || !body.contentMd5Base64 || body.contentMd5Base64.length > 64)) {
        throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content upload plan has invalid contentMd5Base64')
      }
    } else if (body.contentMd5Base64 !== undefined) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'delegated content download plan must not carry contentMd5Base64')
    }
  }
}

function validateLaunchTerminalPayload(body: Record<string, unknown>): RemoteDesktopLaunchRequest {
  if (typeof body.cwd !== 'string' || !body.cwd.trim() || hasUnsafeLaunchChars(body.cwd) || !body.cwd.startsWith('/')) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal requires a safe absolute POSIX cwd')
  }
  if (
    typeof body.command !== 'string'
    || !body.command.trim()
    || hasUnsafeLaunchChars(body.command)
    || !SAFE_TERMINAL_COMMAND_PATTERN.test(body.command)
  ) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal requires a safe executable command')
  }
  if (!Array.isArray(body.args) || !body.args.every((item) => typeof item === 'string' && !hasUnsafeLaunchChars(item))) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal requires safe string[] args')
  }
  let env: Record<string, string> | undefined
  if (body.env !== undefined) {
    if (!body.env || typeof body.env !== 'object' || Array.isArray(body.env)) {
      throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal env must be a string map')
    }
    env = {}
    for (const [key, value] of Object.entries(body.env as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new RequestBodyError(400, 'INVALID_PAYLOAD', `launch-terminal invalid env key: ${key}`)
      }
      if (typeof value !== 'string' || hasUnsafeLaunchChars(value)) {
        throw new RequestBodyError(400, 'INVALID_PAYLOAD', `launch-terminal env.${key} must be a safe string`)
      }
      if (SENSITIVE_ENV_KEY_PATTERN.test(key)) {
        continue
      }
      env[key] = value
    }
  }
  if (body.toolName !== undefined && (typeof body.toolName !== 'string' || hasUnsafeLaunchChars(body.toolName))) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal toolName must be a safe string')
  }
  if (body.terminal !== undefined && (typeof body.terminal !== 'string' || !SAFE_TERMINAL_ID_PATTERN.test(body.terminal))) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'launch-terminal terminal must be a valid terminal id')
  }
  return {
    cwd: body.cwd,
    command: body.command,
    args: body.args as string[],
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(body.toolName !== undefined ? { toolName: body.toolName } : {}),
    ...(body.terminal !== undefined ? { terminal: body.terminal } : {}),
  }
}

function validateSelectTerminalPayload(body: Record<string, unknown>): string {
  if (typeof body.terminal !== 'string' || !SAFE_TERMINAL_ID_PATTERN.test(body.terminal)) {
    throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'select-terminal requires a valid terminal id')
  }
  return body.terminal
}

function parseStrictPathname(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.startsWith('/')) {
    throw new RequestBodyError(403, 'DELEGATION_FORBIDDEN', 'delegation route forbidden')
  }
  if (rawUrl.includes('..') || rawUrl.includes('\\') || rawUrl.includes('\0')) {
    throw new RequestBodyError(403, 'DELEGATION_FORBIDDEN', 'delegation route forbidden')
  }
  try {
    return new URL(rawUrl, 'http://delegation.local').pathname
  } catch (error) {
    throw new RequestBodyError(
      403,
      'DELEGATION_FORBIDDEN',
      `invalid delegation URL: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function createDelegationRouter(options: DelegationRouterOptions): DelegationRouter {
  if (!isValidRemoteEndpointId(options.endpointId)) {
    throw new Error(`invalid delegation endpointId: ${String(options.endpointId)}`)
  }
  const maxJsonBodyBytes = options.maxJsonBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES
  const maxOtlpBodyBytes = options.maxOtlpBodyBytes ?? DEFAULT_MAX_OTLP_BODY_BYTES

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawOperationId = extractSingleHeader(req, 'x-icode-operation-id')
    const operationId = rawOperationId && /^[A-Za-z0-9:._-]{1,128}$/.test(rawOperationId) ? rawOperationId : undefined
    const context: DelegationRequestContext = {
      endpointId: options.endpointId,
      traceparent: extractSingleHeader(req, 'traceparent'),
      tracestate: extractSingleHeader(req, 'tracestate'),
      ...(operationId ? { operationId } : {}),
    }

    try {
      const pathname = parseStrictPathname(req.url)
      if (req.method !== 'POST') {
        sendJson(res, 403, {
          error: `delegation method forbidden: ${String(req.method ?? '')}`,
          code: 'DELEGATION_FORBIDDEN',
        })
        return
      }
      switch (pathname) {
        case DELEGATION_ROUTES.account: {
          const body = await readJsonObject(req, maxJsonBodyBytes)
          validateAccountDelegationPayload(body)
          const result = await options.callAccount(body, context)
          sendJson(res, 200, { ok: true, result })
          return
        }

        case DELEGATION_ROUTES.auth: {
          const body = await readJsonObject(req, maxJsonBodyBytes)
          if (!isDelegatedAuthActionAllowed(body.action)) {
            sendJson(res, 403, {
              error: `delegated auth action forbidden: ${String(body.action ?? '')}`,
              code: 'DELEGATION_ACTION_FORBIDDEN',
            })
            return
          }
          if (body.action === 'resolve-env') {
            const allowed = await options.isAuthResolveEnvAllowed()
            if (!allowed) {
              sendJson(res, 403, {
                error: 'delegated auth resolve-env is disabled for this remote endpoint',
                code: 'DELEGATION_AUTH_RESOLVE_ENV_DISABLED',
              })
              return
            }
          }
          const result = await options.callAuth(body, context)
          sendJson(res, 200, { ok: true, result })
          return
        }

        case DELEGATION_ROUTES.otlpTraces:
        case DELEGATION_ROUTES.otlpLogs: {
          if (!options.forwardOtlp) {
            sendJson(res, 503, { error: 'local otlp relay is not configured', code: 'OTLP_RELAY_UNAVAILABLE' })
            return
          }
          const signal = pathname === DELEGATION_ROUTES.otlpTraces ? 'traces' : 'logs'
          const body = await readBoundedBody(req, maxOtlpBodyBytes)
          const forwardedHeaders: Record<string, string> = {
            [REMOTE_ENDPOINT_HEADER]: options.endpointId,
          }
          const contentType = extractSingleHeader(req, 'content-type')
          if (contentType) forwardedHeaders['content-type'] = contentType
          const contentEncoding = extractSingleHeader(req, 'content-encoding')
          if (contentEncoding) forwardedHeaders['content-encoding'] = contentEncoding
          if (context.traceparent) forwardedHeaders.traceparent = context.traceparent
          if (context.tracestate) forwardedHeaders.tracestate = context.tracestate
          if (context.operationId) forwardedHeaders['x-icode-operation-id'] = context.operationId

          const relayed = await options.forwardOtlp(signal, body, forwardedHeaders, context)
          const responseBody = relayed.body === undefined
            ? Buffer.alloc(0)
            : Buffer.isBuffer(relayed.body)
              ? relayed.body
              : Buffer.from(relayed.body, 'utf8')
          res.statusCode = relayed.status
          res.setHeader('content-type', relayed.contentType ?? 'application/json; charset=utf-8')
          res.setHeader('content-length', String(responseBody.length))
          res.end(responseBody)
          return
        }

        case DELEGATION_ROUTES.desktopListTerminals: {
          if (!options.desktop?.listTerminals) {
            sendJson(res, 503, { error: 'desktop terminal list capability unavailable', code: 'DESKTOP_UNAVAILABLE' })
            return
          }
          await readJsonObject(req, maxJsonBodyBytes)
          const result = await options.desktop.listTerminals(context)
          sendJson(res, 200, { ok: true, result })
          return
        }

        case DELEGATION_ROUTES.desktopSelectTerminal: {
          if (!options.desktop?.selectTerminal) {
            sendJson(res, 503, { error: 'desktop terminal selection capability unavailable', code: 'DESKTOP_UNAVAILABLE' })
            return
          }
          const body = await readJsonObject(req, maxJsonBodyBytes)
          const terminalId = validateSelectTerminalPayload(body)
          await options.desktop.selectTerminal(terminalId, context)
          sendJson(res, 200, { ok: true, result: { selected: true } })
          return
        }

        case DELEGATION_ROUTES.desktopLaunchTerminal: {
          if (!options.desktop?.launchTerminal) {
            sendJson(res, 503, { error: 'desktop terminal launch capability unavailable', code: 'DESKTOP_UNAVAILABLE' })
            return
          }
          const body = await readJsonObject(req, maxJsonBodyBytes)
          const payload = validateLaunchTerminalPayload(body)
          const result = await options.desktop.launchTerminal(payload, context)
          sendJson(res, 200, { ok: true, result })
          return
        }

        case DELEGATION_ROUTES.desktopChooseDirectory: {
          if (!options.desktop?.chooseDirectory) {
            sendJson(res, 503, { error: 'desktop choose-directory capability unavailable', code: 'DESKTOP_UNAVAILABLE' })
            return
          }
          const body = await readJsonObject(req, maxJsonBodyBytes)
          if (body.initialPath !== undefined && typeof body.initialPath !== 'string') {
            throw new RequestBodyError(400, 'INVALID_PAYLOAD', 'choose-directory initialPath must be a string')
          }
          const selected = await options.desktop.chooseDirectory(body.initialPath as string | undefined, context)
          sendJson(res, 200, { ok: true, result: { path: selected } })
          return
        }

        default: {
          sendJson(res, 403, {
            error: `delegation route forbidden: ${pathname}`,
            code: 'DELEGATION_FORBIDDEN',
          })
          return
        }
      }
    } catch (error) {
      if (error instanceof RequestBodyError) {
        sendJson(res, error.status, { error: error.message, code: error.code })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      const rawStatus = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
        ? (error as { status: number }).status
        : undefined
      const status = rawStatus !== undefined && Number.isSafeInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600
        ? rawStatus
        : 500
      const rawCode = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' && (error as { code: string }).code
        ? (error as { code: string }).code
        : undefined
      const code = rawCode ?? (status === 409 ? 'DELEGATION_CONFLICT' : status === 403 ? 'DELEGATION_FORBIDDEN' : status === 401 ? 'DELEGATION_UNAUTHORIZED' : status >= 400 && status < 500 ? 'DELEGATION_BAD_REQUEST' : 'DELEGATION_INTERNAL_ERROR')
      sendJson(res, status, { error: message, code })
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res)
  })

  const handleStream = (stream: Duplex, meta?: Pick<MuxStreamMeta, 'kind'>): boolean => {
    const muxStream = stream as Partial<MuxStream>
    const kind = meta?.kind ?? muxStream.kind
    if (kind !== undefined && !ALLOWED_REVERSE_STREAM_KINDS.has(kind)) {
      const reason = `reverse stream kind forbidden on delegation router: ${String(kind)}`
      if (typeof muxStream.reset === 'function') {
        muxStream.reset(reason)
      } else {
        stream.destroy()
      }
      return false
    }
    server.emit('connection', stream)
    return true
  }

  return {
    endpointId: options.endpointId,
    server,
    handleStream,
    handleRequest,
    attachToMux(mux: StreamMux): () => void {
      return mux.onStream((stream, meta) => {
        handleStream(stream, meta)
      })
    },
    async close(): Promise<void> {
      if (!server.listening) {
        server.closeAllConnections()
        return
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    },
  }
}
