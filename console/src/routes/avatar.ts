// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { BusinessRuntime } from '../service-client.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { HttpResponseError, json } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

const avatarMaxBytes = 2 * 1024 * 1024

export type AvatarServiceRuntime = BusinessRuntime & Required<Pick<BusinessRuntime, 'businessRequest'>>

export function avatarRuntimeCapable(runtime: BusinessRuntime): runtime is AvatarServiceRuntime {
  return typeof runtime.businessRequest === 'function'
}

interface AvatarCapabilities {
  requestTelemetry: { observe: ObserveService }
  business: AvatarServiceRuntime
}

const forwardedStatuses = new Set([400, 401, 403, 404, 409, 413, 422, 429, 503])

async function proxy<T>(work: () => Promise<T>): Promise<T> {
  try { return await work() } catch (error) {
    if (error instanceof HttpResponseError && forwardedStatuses.has(error.responseStatus)) throw new HttpError(error.responseStatus, error.message)
    throw error
  }
}

const bearerToken = (request: IncomingMessage): string => {
  const value = request.headers.authorization
  if (!value?.startsWith('Bearer ') || !/^[A-Za-z0-9_-]{43}$/.test(value.slice(7))) throw new HttpError(401, 'a business session token is required')
  return value.slice(7)
}

async function collectUpload(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  const timer = setTimeout(() => request.destroy(new HttpError(408, 'avatar upload timed out')), 5000)
  try {
    for await (const chunk of request) {
      size += (chunk as Buffer).length
      if (size > avatarMaxBytes) throw new HttpError(413, `avatar exceeds the ${avatarMaxBytes} byte limit`)
      chunks.push(chunk as Buffer)
    }
  } finally { clearTimeout(timer) }
  if (!size) throw new HttpError(400, 'avatar upload is empty')
  return Buffer.concat(chunks)
}

export function createAvatarRoutes(capabilities: AvatarCapabilities) {
  const { requestTelemetry, business } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'PUT' && url.pathname === '/api/account/avatar') {
      const accessToken = bearerToken(request)
      const contentType = request.headers['content-type']
      if (typeof contentType !== 'string' || !contentType || /[\r\n]/.test(contentType)) throw new HttpError(400, 'a clean content-type is required')
      const bytes = await collectUpload(request)
      const digest = createHash('sha256').update(bytes).digest('hex')
      const committed = await proxy(() => business.businessRequest('account-access-server', { action: 'avatar-upload', bytesBase64: bytes.toString('base64'), contentType: contentType.split(';')[0] }, accessToken)) as { ok: boolean; avatar?: unknown }
      requestTelemetry.observe.event('control.avatar.uploaded', { digest, size: bytes.length })
      return json(response, 200, { ok: true, digest, avatar: committed?.avatar })
    }
    const read = request.method === 'GET' && url.pathname.match(/^\/api\/account\/avatar\/([a-f0-9]{64})$/)
    if (read) {
      const digest = read[1]!
      const token = bearerToken(request)
      const image = await proxy(() => business.businessRequest('account-access-server', { action: 'avatar-image' }, token)) as { digest: string; bytesBase64: string; contentType: string } | null
      if (!image) throw new HttpError(404, 'avatar not found')
      if (image.digest !== digest) throw new HttpError(403, 'this avatar does not belong to the presented session')
      const bytes = Buffer.from(image.bytesBase64, 'base64')
      response.writeHead(200, { 'content-type': image.contentType, 'content-length': bytes.length, 'cache-control': 'private, immutable', 'x-content-type-options': 'nosniff' })
      response.end(bytes)
      return
    }
  }
}
