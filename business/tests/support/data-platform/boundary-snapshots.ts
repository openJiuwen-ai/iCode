// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionObjectRef, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { type Assertions } from '../../../../engineering/testing/flow-test.js'
import type { UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'

import { sha256Hex } from './boundary-repository.js'
export interface SnapshotUploads {
  uploadLegacyBlob: (accessToken: string, bytes: Buffer, channel: string) => Promise<{ sha256: string; size: number }>
  publishPersonalSnapshot: (input: {
    accessToken: string
    scope: { kind: 'personal-session'; sessionSpaceId: string }
    bindingId: string
    streamId: string
    nativeSessionId: string
    adapterId: string
    instanceId: string
    workspaceId: string
    title: string
    cwd: string
    bytes: Buffer
    format: string
    nativeFormat: string
    checkpointId: string
    turnCounter: number
    sourceRevision?: number
    alreadyRegistered?: boolean
  }) => Promise<{ snapshotRef: SharedSnapshotRef; rootRef: SessionObjectRef; chunkRef: SessionObjectRef; sha256: string }>
}

export function snapshotUploads(checkpoint: Assertions, businessUrl: string, okBusiness: <T>(componentId: string, input: unknown, accessToken: string) => Promise<T>): SnapshotUploads {
  const uploadLegacyBlob = async (accessToken: string, bytes: Buffer, channel: string) => {
    const digest = sha256Hex(bytes)
    const begun = await okBusiness<{
      items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }>
    }>('data-platform-server', {
      action: 'object.begin',
      objects: [{ sha256: digest, sizeBytes: bytes.length, channel }],
    }, accessToken)
    const item = begun.items[0]!
    if (item.status === 'ticket') {
      const putRes = await fetch(item.ticket!.url, {
        method: item.ticket!.method,
        headers: item.ticket!.headers,
        body: new Uint8Array(bytes),
      })
      checkpoint.ok(item.ticket!.successStatuses.includes(putRes.status), `blob upload status ${putRes.status}`)
      await putRes.body?.cancel()
      const verified = await okBusiness<{ items: Array<{ status: string }> }>('data-platform-server', {
        action: 'object.verify',
        items: [{ sha256: digest, uploadId: item.uploadId }],
      }, accessToken)
      checkpoint.equal(verified.items[0]!.status, 'verified')
    } else {
      checkpoint.equal(item.status, 'stored')
    }
    return { sha256: digest, size: bytes.length }
  }

  const publishPersonalSnapshot: SnapshotUploads['publishPersonalSnapshot'] = async params => {
    const context = { scope: params.scope, bindingId: params.bindingId, scopeRevision: 1 }
    const sourceRevision = params.sourceRevision ?? 1
    const shared = <T = Record<string, unknown>>(payload: Record<string, unknown>) =>
      okBusiness<T>('data-platform-server', { ...context, ...payload }, params.accessToken)
    if (!params.alreadyRegistered) {
      await shared({
        action: 'shared-session.source.register',
        operationId: `reg-${params.streamId}-${sourceRevision}`,
        streamId: params.streamId,
        title: params.title,
        identity: {
          adapterId: params.adapterId,
          instanceId: params.instanceId,
          nativeSessionId: params.nativeSessionId,
          workspaceId: params.workspaceId,
        },
      })
      await shared({
        action: 'shared-session.bind',
        operationId: `bind-${params.streamId}-${sourceRevision}`,
        streamId: params.streamId,
        selection: 'entire-session',
        expectedScopeRevision: 0,
      })
    }
    const digest = sha256Hex(params.bytes)
    const chunkRef: SessionObjectRef = { kind: 'chunk', sha256: digest, sizeBytes: params.bytes.length }
    const pageBytes = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: [chunkRef] }), 'utf8')
    const rootRef: SessionObjectRef = { kind: 'page', sha256: sha256Hex(pageBytes), sizeBytes: pageBytes.length }
    const descriptor = {
      mode: 'full-stream',
      format: params.format,
      checkpoint: params.checkpointId,
      branchId: params.checkpointId,
      selection: 'entire-session',
      complete: true,
      content: { sha256: digest, sizeBytes: params.bytes.length },
      native: {
        format: params.nativeFormat,
        schemaVersion: 1,
        sessionId: params.nativeSessionId,
        checkpoint: params.checkpointId,
        sha256: digest,
        bytes: params.bytes.length,
        turnCounter: params.turnCounter,
        completeness: 'saved-native-state',
        history: 'current-saved-branch',
      },
      source: { cwd: params.cwd, deviceId: params.instanceId },
    }
    const pub = await shared<{ publicationId: string }>({
      action: 'shared-session.snapshot.prepare',
      operationId: `prep-${params.streamId}-${sourceRevision}`,
      streamId: params.streamId,
      sourceRevision,
      root: rootRef,
      descriptor,
    })
    for (const [obj, body] of [[chunkRef, params.bytes], [rootRef, pageBytes]] as const) {
      const prepared = await shared<{ state: string; ticket?: UploadAccess }>({
        action: 'shared-session.object.prepare',
        direct: false,
        publicationId: pub.publicationId,
        object: obj,
      })
      checkpoint.equal(prepared.ticket, undefined)
      if (prepared.state === 'upload') {
        const uploadRes = await fetch(`${businessUrl}/business/data-platform-server/content-upload`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${params.accessToken}`,
            'content-type': 'application/octet-stream',
            'x-icode-content-reference': Buffer.from(JSON.stringify({ ...context, publicationId: pub.publicationId, object: obj }), 'utf8').toString('base64url'),
          },
          body: new Uint8Array(body),
        })
        checkpoint.equal(uploadRes.status, 200, await uploadRes.text())
      }
      await shared({
        action: 'shared-session.object.verify',
        publicationId: pub.publicationId,
        object: obj,
      })
    }
    const finalized = await shared<{ snapshotRef: SharedSnapshotRef }>({
      action: 'shared-session.snapshot.finalize',
      operationId: `fin-${params.streamId}-${sourceRevision}`,
      publicationId: pub.publicationId,
    })
    return { snapshotRef: finalized.snapshotRef, rootRef, chunkRef, sha256: digest }
  }
  return { uploadLegacyBlob, publishPersonalSnapshot }
}
