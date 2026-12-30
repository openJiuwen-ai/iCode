// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonBody } from '../../../framework/shared/http/http.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { ClientLogDownloadUrl } from '../../../operations/applications/contracts/operations.js'
import type { ManagedOperation } from '../../../operations/applications/src/operations/index.js'
import type { FleetNode } from '../../../operations/devices/src/fleet/index.js'
import type { AdminActor } from '../../contracts/identity.js'
import { clientLogObjectKey, type ClientLogStorage } from '../client-log-storage.js'

const SHA256_HEX = /^[a-f0-9]{64}$/
const TICKET_TIMEOUT_MS = 10_000
const isLogCollectionKind = (kind: string) => kind === 'collect-logs' || kind === 'collect-remote-logs'

export interface ClientLogTicketCapabilities {
  clientLogStorage: ClientLogStorage
  state: { readonly current: { operations: ManagedOperation[] } }
  readStore: <T>(work: () => Promise<T>) => Promise<T>
  nodeForCredential: (request: IncomingMessage) => FleetNode
  readDownload<T>(request: IncomingMessage, select: (actor: AdminActor, nodeIds: ReadonlySet<string> | undefined) => T): Promise<T>
  onDownloadIssued: (event: { actor: AdminActor; path: string; nodeId: string; operationId: string; endpointId?: string }) => Promise<void>
  requestTelemetry: { observe: ObserveService }
}

export function createClientLogTicketRoutes(capabilities: ClientLogTicketCapabilities) {
  const {
    clientLogStorage,
    state,
    readStore,
    nodeForCredential,
    readDownload,
    onDownloadIssued,
    requestTelemetry,
  } = capabilities

  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if ((request.method === 'GET' || request.method === 'PUT') && url.pathname === '/storage/transfer') {
      const handled = await clientLogStorage.transfer(request, response, url)
      if (handled) return
    }

    const uploadMatch = url.pathname.match(/^\/api\/node\/operations\/([0-9a-f-]+)\/log-upload-ticket$/)
    if (request.method === 'POST' && uploadMatch) {
      const operationId = uploadMatch[1]!
      const operation = await readStore(async () => {
        const node = nodeForCredential(request)
        const found = state.current.operations.find(item => item.id === operationId && item.nodeId === node.id)
        if (!found) throw new HttpError(404, 'operation not found')
        if (!isLogCollectionKind(found.kind)) throw new HttpError(400, 'operation is not a log collection')
        if (found.status !== 'pending') throw new HttpError(409, 'operation is no longer pending')
        return { id: found.id, nodeId: found.nodeId, createdAt: found.createdAt, ...(found.endpointId ? { endpointId: found.endpointId } : {}) }
      })
      clientLogStorage.assertConfigured()
      const input = object(await jsonBody<unknown>(request, 16_384))
      const sizeBytes = input.sizeBytes
      if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
        throw new HttpError(400, 'sizeBytes must be a positive integer')
      }
      const sha256 = string(input.sha256, 'sha256', 64)
      if (!SHA256_HEX.test(sha256)) throw new HttpError(400, 'invalid sha256')
      const ticket = await clientLogStorage.createUploadTicket(
        { nodeId: operation.nodeId, operationId: operation.id, sizeBytes, sha256, createdAt: operation.createdAt },
        AbortSignal.timeout(TICKET_TIMEOUT_MS),
      )
      requestTelemetry.observe.event('control.client_logs.upload_ticket_issued', {
        'target.nodeId': operation.nodeId,
        'target.operationId': operation.id,
        ...(operation.endpointId ? { 'target.endpointId': operation.endpointId } : {}),
        sizeBytes,
      })
      return json(response, 200, ticket)
    }

    const downloadMatch = url.pathname.match(/^\/api\/operations\/([0-9a-f-]+)\/log-download-url$/)
    if (request.method === 'POST' && downloadMatch) {
      const operationId = downloadMatch[1]!
      const target = await readDownload(request, (actor, nodeIds) => {
        const found = state.current.operations.find(item => item.id === operationId)
        if (!found) throw new HttpError(404, 'operation not found')
        if (found.createdBy !== actor.userId || (nodeIds && !nodeIds.has(found.nodeId))) throw new HttpError(403, 'operation is not visible to this administrator')
        if (!isLogCollectionKind(found.kind)) throw new HttpError(400, 'operation is not a log collection')
        if (found.status !== 'succeeded') throw new HttpError(409, `log collection is ${found.status}`)
        const result = found.result
        if (!result || typeof result.objectKey !== 'string' || typeof result.sizeBytes !== 'number' || typeof result.sha256 !== 'string') {
          throw new HttpError(409, 'log collection result is missing uploaded object metadata')
        }
        if (nodeIds) {
          const timestamp = new Date(found.createdAt)
          if (!Number.isFinite(timestamp.getTime()) || result.objectKey !== clientLogObjectKey(clientLogStorage.prefix, timestamp, found.nodeId, found.id)) {
            throw new HttpError(403, 'log object is not visible to this administrator')
          }
        }
        return {
          actor, operationId: found.id,
          nodeId: found.nodeId,
          ...(found.endpointId ? { endpointId: found.endpointId } : {}),
          objectKey: result.objectKey,
          sizeBytes: result.sizeBytes,
          sha256: result.sha256,
          ...(typeof result.sources === 'string' ? { sources: result.sources } : {}),
          ...(typeof result.truncated === 'boolean' ? { truncated: result.truncated } : {}),
        }
      })
      clientLogStorage.assertConfigured()
      let ttlSeconds: number | undefined
      const rawLength = request.headers['content-length']
      const hasBody = rawLength !== undefined && rawLength !== '0' || request.headers['transfer-encoding'] !== undefined
      if (hasBody) {
        const input = object(await jsonBody<unknown>(request, 4_096))
        if (input.ttlSeconds !== undefined) {
          if (typeof input.ttlSeconds !== 'number' || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1) {
            throw new HttpError(400, 'ttlSeconds must be a positive integer')
          }
          ttlSeconds = input.ttlSeconds
        }
      }
      const signed = await clientLogStorage.createDownloadUrl(
        { objectKey: target.objectKey, ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) },
        AbortSignal.timeout(TICKET_TIMEOUT_MS),
      )
      await onDownloadIssued({ actor: target.actor, path: url.pathname, nodeId: target.nodeId, operationId: target.operationId, ...(target.endpointId ? { endpointId: target.endpointId } : {}) })
      requestTelemetry.observe.event('control.client_logs.download_url_issued', {
        'target.nodeId': target.nodeId,
        'target.operationId': target.operationId,
        ...(target.endpointId ? { 'target.endpointId': target.endpointId } : {}),
      })
      const payload: ClientLogDownloadUrl = {
        operationId: target.operationId,
        nodeId: target.nodeId,
        ...(target.endpointId ? { endpointId: target.endpointId } : {}),
        downloadUrl: signed.url,
        expiresAt: signed.expiresAt,
        contentType: 'application/gzip',
        sizeBytes: target.sizeBytes,
        sha256: target.sha256,
        ...(target.sources !== undefined ? { sources: target.sources } : {}),
        ...(target.truncated !== undefined ? { truncated: target.truncated } : {}),
      }
      return json(response, 200, payload)
    }
  }
}
