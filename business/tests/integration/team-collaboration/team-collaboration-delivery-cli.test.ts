// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { FsStorage } from '../../../../framework/service/business-host/src/object-storage/fs.js'
import { ContentRequests, streamStoredContent, uploadStoredContent } from '../../../../framework/shared/http/content-stream.js'
import { contentUploadReferenceHeader } from '../../../../framework/shared/plugin-contracts/content-stream.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { AccountContentCache, type ContentDownload, type ContentUpload } from '../../../foundation/account-access/src/client/content-cache.js'
import { executeDeliveryCli } from '../../../domain/team-collaboration/src/client/delivery-cli.js'
import { fetchDeliveryArtifactContent } from '../../../domain/team-collaboration/src/client/ui/project-real-materials.js'
import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import type { OperationReceipt, UploadedArtifact } from '../../../domain/team-collaboration/contracts/contract.js'
import type { DeliveryCommand } from '../../../domain/team-collaboration/contracts/commands.js'

caseTest('delivery CLI uploads and downloads artifacts via contentStream without raw OBS tickets', { category: 'unit', reason: 'Isolates CLI transport and receipt validation using actual files, AccountContentCache and real contentStream HTTP relay backed by filesystem storage; the forwarding fixture does not simulate business authorization or claim Service integration.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-cli-'))
  const carrier = observedTestContext('delivery-cli-transport')
  let storageOrigin = ''
  const storage = new FsStorage({ provider: 'fs', root: join(root, 'objects'), basePrefix: 'cli/' }, () => storageOrigin)
  const storageServer = createServer((incoming, response) => {
    void storage.transfer(incoming, response, new URL(incoming.url!, 'http://localhost')).catch(error => { if (!response.destroyed) { response.writeHead(error.status ?? 500); response.end() } })
  })
  await new Promise<void>(resolve => storageServer.listen(0, '127.0.0.1', resolve))
  storageOrigin = `http://127.0.0.1:${(storageServer.address() as { port: number }).port}`
  const file = join(root, 'proof.txt'), bytes = Buffer.from('fixed CLI evidence'), digest = createHash('sha256').update(bytes).digest('hex')
  const artifact: UploadedArtifact = { kind: 'upload', artifactId: 'artifact-one', nodeId: 'node-one', actorId: 'alice', name: 'proof.txt', contentType: 'text/plain', sizeBytes: bytes.length, digest, digestSource: 'uploader', uploadCondition: 'create-only', state: 'upload-pending', createdAt: new Date().toISOString() }
  const contentRequests = new ContentRequests()
  const contentServer = createServer((incoming, response) => {
    if (incoming.url === '/business/team-collaboration-server/content-upload-plan') {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reference?: Record<string, unknown>; contentMd5Base64?: string }
        if (payload.reference?.kind !== 'delivery-artifact' || payload.reference?.artifactId !== artifact.artifactId) {
          response.writeHead(403, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'permission-denied' })); return
        }
        const ticket = await storage.createUploadAccess({ key: 'artifact-one', sizeBytes: bytes.length, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' }, ...(payload.contentMd5Base64 ? { contentMd5Base64: payload.contentMd5Base64 } : {}) }, AbortSignal.timeout(5000))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ mode: 'direct', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', ...(payload.contentMd5Base64 ? { contentMd5Base64: payload.contentMd5Base64 } : {}), ticket }))
      })().catch(error => { if (!response.destroyed) { response.writeHead((error as { status?: number }).status ?? 500); response.end() } })
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content-download-plan') {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reference?: Record<string, unknown> }
        if (payload.reference?.kind !== 'delivery-artifact' || payload.reference?.artifactId !== artifact.artifactId) {
          response.writeHead(403, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'permission-denied' })); return
        }
        const stat = await storage.stat('artifact-one', AbortSignal.timeout(5000))
        if (!stat.found) { response.writeHead(404, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'content-missing' })); return }
        const ticket = await storage.createDownloadAccess({ key: 'artifact-one', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: stat.changeTag } }, AbortSignal.timeout(5000))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ mode: 'direct', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', fileName: 'proof.txt', ticket }))
      })().catch(error => { if (!response.destroyed) { response.writeHead((error as { status?: number }).status ?? 500); response.end() } })
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content-upload') {
      void contentRequests.run(incoming, response, async (reference, signal) => {
        if (reference.kind !== 'delivery-artifact' || reference.artifactId !== artifact.artifactId) throw Object.assign(new Error('forbidden'), { status: 403 })
        const access = await storage.createUploadAccess({ key: 'artifact-one', sizeBytes: bytes.length, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' } }, signal)
        await uploadStoredContent({ kind: 'upload', key: 'artifact-one', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain' }, access, incoming, signal)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ uploaded: true, sizeBytes: bytes.length, sha256: digest }))
      }, true)
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content') {
      void contentRequests.run(incoming, response, async (reference, signal) => {
        if (reference.kind !== 'delivery-artifact' || reference.artifactId !== artifact.artifactId) throw Object.assign(new Error('forbidden'), { status: 403 })
        const stat = await storage.stat('artifact-one', signal)
        if (!stat.found) throw Object.assign(new Error('missing'), { status: 404 })
        const access = await storage.createDownloadAccess({ key: 'artifact-one', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: stat.changeTag } }, signal)
        await streamStoredContent({ kind: 'object', key: 'artifact-one', changeTag: stat.changeTag, sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', fileName: 'proof.txt' }, access, response, signal)
      })
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => contentServer.listen(0, '127.0.0.1', resolve))
  const contentOrigin = `http://127.0.0.1:${(contentServer.address() as { port: number }).port}`
  const cache = new AccountContentCache(join(root, 'cache'))
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(contentOrigin).href).digest('hex') }
  const callPlugin: CallClientPlugin = async (componentId, raw) => {
    checkpoint.equal(componentId, 'account-access')
    const req = raw as Record<string, unknown>
    if (req.action === 'request-identity') return identity
    if (req.action === 'content.transfer.upload') {
      return cache.transferUpload(
        identity,
        'team-collaboration',
        req as unknown as ContentUpload,
        (contentMd5Base64, signal) => fetch(new URL(`/business/${req.componentId}/content-upload-plan`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference, contentMd5Base64 }), signal, redirect: 'error',
        }),
        (encodedReference, body, signal) => fetch(new URL(`/business/${req.componentId}/content-upload`, contentOrigin), {
          method: 'POST', headers: { [contentUploadReferenceHeader]: encodedReference, 'content-length': String(req.sizeBytes), 'content-type': 'application/octet-stream' },
          body, duplex: 'half', signal, redirect: 'error',
        } as RequestInit & { duplex: 'half' }),
        () => {},
      )
    }
    if (req.action === 'content.transfer.download') {
      return cache.transferDownload(
        identity,
        'team-collaboration',
        req as unknown as ContentDownload,
        signal => fetch(new URL(`/business/${req.componentId}/content-download-plan`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference }), signal, redirect: 'error',
        }),
        signal => fetch(new URL(`/business/${req.componentId}/content`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference }), signal, redirect: 'error',
        }),
        () => {},
      )
    }
    throw new Error('unexpected account-access action')
  }
  const commands: DeliveryCommand[] = []
  const receipt = (command: DeliveryCommand & { operationId: string }, value: unknown): OperationReceipt => ({ contractVersion: 1, operationId: command.operationId, projectId: command.projectId, taskId: '00000000-0000-4000-8000-000000000001', action: command.action, state: 'succeeded', result: value, createdAt: artifact.createdAt })
  let completed: OperationReceipt | undefined
  let corruptCompletion = false
  let preparationOverride: { receipt?: Partial<OperationReceipt>; artifact?: Partial<UploadedArtifact> } | undefined
  try {
    await writeFile(file, bytes); await storage.ready(AbortSignal.timeout(1000))
    const forward = async (command: DeliveryCommand): Promise<unknown> => {
      commands.push(command)
      if (command.action === 'artifact.upload') {
        if (command.digest !== digest || command.sizeBytes !== bytes.length) throw Object.assign(new Error('operation already identifies different file bytes'), { status: 409 })
        return { receipt: { ...receipt(command, { artifact }), ...preparationOverride?.receipt }, artifact: { ...artifact, ...preparationOverride?.artifact } }
      }
      if (command.action === 'artifact.complete') {
        checkpoint.equal(command.artifactId, artifact.artifactId)
        const stat = await storage.stat('artifact-one', AbortSignal.timeout(1000)); checkpoint.equal(stat.found, true)
        if (!stat.found) throw new Error('transfer missing')
        completed ??= receipt(command, { artifact: { ...artifact, state: 'uploaded', changeTag: stat.changeTag } })
        return corruptCompletion ? { ...completed, state: 'failed' } : completed
      }
      if (command.action === 'artifact.get') {
        const stat = await storage.stat('artifact-one', AbortSignal.timeout(1000))
        if (!stat.found) throw Object.assign(new Error('missing'), { status: 404 })
        return {
          artifact: { ...artifact, state: 'uploaded', changeTag: stat.changeTag },
          contentReference: { kind: 'delivery-artifact', projectId: command.projectId, taskId: command.taskId, nodeId: command.nodeId, artifactId: command.artifactId },
        }
      }
      throw new Error('unexpected CLI command')
    }
    const input = { action: 'artifact.upload', values: { project: 'project-one', task: '00000000-0000-4000-8000-000000000001', node: 'node-one', 'operation-id': 'upload-one', file, 'content-type': 'text/plain' } }
    const result = await executeDeliveryCli(carrier.context, input, forward, callPlugin)
    checkpoint.equal(result.status, 'ok')
    const retried = await executeDeliveryCli(carrier.context, input, forward, callPlugin)
    checkpoint.deepEqual(retried, result)
    checkpoint.deepEqual(commands.filter(command => command.action === 'artifact.upload').map(command => command.operationId), ['upload-one', 'upload-one'])
    const completions = commands.filter(command => command.action === 'artifact.complete')
    checkpoint.equal(completions.length, 2); checkpoint.deepEqual(completions[0], completions[1])
    checkpoint.equal(completions[0]!.operationId, `complete-${createHash('sha256').update('upload-one').digest('hex')}`)
    checkpoint.equal(await readFile(file, 'utf8'), bytes.toString())
    const fetched = await executeDeliveryCli(carrier.context, { action: 'artifact.get', values: { project: 'project-one', task: '00000000-0000-4000-8000-000000000001', node: 'node-one', artifact: artifact.artifactId } }, forward, callPlugin)
    checkpoint.equal(fetched.status, 'ok')
    const downloaded = (fetched as { status: 'ok'; value: { download: { path: string; sizeBytes: number; sha256: string } } }).value.download
    checkpoint.equal(downloaded.sizeBytes, bytes.length); checkpoint.equal(downloaded.sha256, digest)
    checkpoint.equal(await readFile(downloaded.path, 'utf8'), bytes.toString())
    checkpoint.equal(JSON.stringify(fetched).includes(storageOrigin), false, 'raw storage URL never appears in CLI output')
    corruptCompletion = true
    checkpoint.equal((await executeDeliveryCli(carrier.context, input, forward, callPlugin)).status, 'unknown', 'unverified completion cannot be reported as delivered')
    corruptCompletion = false
    for (const changeTag of [undefined, '', 'a'.repeat(1025), 'bad\nmarker']) {
      preparationOverride = { artifact: { state: 'uploaded', changeTag } }
      checkpoint.equal((await executeDeliveryCli(carrier.context, input, forward, callPlugin)).status, 'unknown', 'completed replay validates the full change tag')
    }
    preparationOverride = { receipt: { taskId: 'other-task' }, artifact: { state: 'uploaded', changeTag: digest } }
    checkpoint.equal((await executeDeliveryCli(carrier.context, input, forward, callPlugin)).status, 'unknown')
    preparationOverride = { artifact: { state: 'uploaded', changeTag: digest } }
    checkpoint.equal((await executeDeliveryCli(carrier.context, input, forward, callPlugin)).status, 'ok')
    preparationOverride = undefined
    await writeFile(file, 'changed content')
    checkpoint.equal((await executeDeliveryCli(carrier.context, input, forward, callPlugin)).status, 'rejected', 'same operation cannot silently acquire a different file')
  } finally {
    cache.close(); contentRequests.close(); await storage.drain()
    contentServer.closeAllConnections(); await new Promise<void>(resolve => contentServer.close(() => resolve()))
    storageServer.closeAllConnections(); await new Promise<void>(resolve => storageServer.close(() => resolve()))
    await carrier.context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI ArtifactAccess fetches uploaded delivery artifacts through Business Host contentStream and verifies sha256', { category: 'unit', reason: 'Exercises project-real-materials fetchDeliveryArtifactContent against tracedFetch contentStream relay and rejects tampered digests without touching OBS URLs.' }, async () => {
  const payload = Buffer.from('ui-delivery-artifact-payload')
  const digest = createHash('sha256').update(payload).digest('hex')
  const scope = { projectId: 'project-one', taskId: '00000000-0000-4000-8000-000000000001', nodeId: 'node-one' }
  const artifact: UploadedArtifact = { kind: 'upload', artifactId: 'artifact-ui', nodeId: scope.nodeId, actorId: 'alice', name: 'report.txt', contentType: 'text/plain', sizeBytes: payload.length, digest, digestSource: 'uploader', uploadCondition: 'create-only', state: 'uploaded', createdAt: new Date().toISOString() }
  const requests: Array<{ url: string; body: string; headers: Record<string, string> }> = []
  let corrupt = false
  const controller = new AbortController()
  const context = {
    signal: controller.signal,
    regionInput: { requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` } },
    observation: {
      tracedJson: async (_name: string, _url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string }
        if (body.action === 'artifact.get') {
          return { response: { ok: true, status: 200 }, value: { result: { artifact, contentReference: { kind: 'delivery-artifact', ...scope, artifactId: artifact.artifactId } } } }
        }
        throw new Error(`unexpected tracedJson action: ${String(body.action)}`)
      },
      tracedFetch: async (_name: string, url: string, init?: RequestInit) => {
        requests.push({ url, body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
        const body = corrupt ? Buffer.alloc(payload.length, 0x78) : payload
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'content-length': String(body.length), 'x-icode-content-sha256': digest },
        })
      },
    },
  } as unknown as UiMountContext
  const result = await fetchDeliveryArtifactContent(context, scope, artifact, controller.signal)
  checkpoint.equal(result.kind, 'upload')
  if (result.kind !== 'upload') throw new Error('expected upload')
  checkpoint.deepEqual(Buffer.from(result.bytes), payload)
  checkpoint.equal(requests.length, 1)
  checkpoint.equal(requests[0]!.url, '/api/business/team-collaboration-server/content')
  checkpoint.deepEqual(JSON.parse(requests[0]!.body), { reference: { kind: 'delivery-artifact', ...scope, artifactId: artifact.artifactId } })
  corrupt = true
  await checkpoint.rejects(fetchDeliveryArtifactContent(context, scope, artifact, controller.signal), /摘要不匹配/)
})

caseTest('delivery CLI accepts content-stream uploadCondition when storage omits createOnlyUpload', { category: 'unit', reason: 'Proves delivery CLI validates uploadCondition: content-stream and relays unconditional contentStream uploads plus conditional change-tag downloads.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-cli-plain-'))
  const carrier = observedTestContext('delivery-cli-plain-transport')
  let storageOrigin = ''
  const storage = new FsStorage({ provider: 'fs', root: join(root, 'objects'), basePrefix: 'cli-plain/' }, () => storageOrigin)
  const storageServer = createServer((incoming, response) => {
    void storage.transfer(incoming, response, new URL(incoming.url!, 'http://localhost')).catch(error => { if (!response.destroyed) { response.writeHead(error.status ?? 500); response.end() } })
  })
  await new Promise<void>(resolve => storageServer.listen(0, '127.0.0.1', resolve))
  storageOrigin = `http://127.0.0.1:${(storageServer.address() as { port: number }).port}`
  const file = join(root, 'plain.txt'), bytes = Buffer.from('content-stream CLI evidence'), digest = createHash('sha256').update(bytes).digest('hex')
  const artifact: UploadedArtifact = { kind: 'upload', artifactId: 'artifact-plain', nodeId: 'node-one', actorId: 'alice', name: 'plain.txt', contentType: 'text/plain', sizeBytes: bytes.length, digest, digestSource: 'uploader', uploadCondition: 'content-stream', state: 'upload-pending', createdAt: new Date().toISOString() }
  const contentRequests = new ContentRequests()
  const contentServer = createServer((incoming, response) => {
    if (incoming.url === '/business/team-collaboration-server/content-upload-plan') {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reference?: Record<string, unknown>; contentMd5Base64?: string }
        if (payload.reference?.kind !== 'delivery-artifact' || payload.reference?.artifactId !== artifact.artifactId) {
          response.writeHead(403, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'permission-denied' })); return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ mode: 'proxy', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', ...(payload.contentMd5Base64 ? { contentMd5Base64: payload.contentMd5Base64 } : {}) }))
      })().catch(error => { if (!response.destroyed) { response.writeHead((error as { status?: number }).status ?? 500); response.end() } })
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content-download-plan') {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reference?: Record<string, unknown> }
        if (payload.reference?.kind !== 'delivery-artifact' || payload.reference?.artifactId !== artifact.artifactId) {
          response.writeHead(403, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'permission-denied' })); return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ mode: 'proxy', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', fileName: 'plain.txt' }))
      })().catch(error => { if (!response.destroyed) { response.writeHead((error as { status?: number }).status ?? 500); response.end() } })
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content-upload') {
      void contentRequests.run(incoming, response, async (reference, signal) => {
        if (reference.kind !== 'delivery-artifact' || reference.artifactId !== artifact.artifactId) throw Object.assign(new Error('forbidden'), { status: 403 })
        const access = await storage.createUploadAccess({ key: 'artifact-plain', sizeBytes: bytes.length, contentType: 'text/plain', expiresInSeconds: 30 }, signal)
        await uploadStoredContent({ kind: 'upload', key: 'artifact-plain', sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', condition: 'none' }, access, incoming, signal)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ uploaded: true, sizeBytes: bytes.length, sha256: digest }))
      }, true)
      return
    }
    if (incoming.url === '/business/team-collaboration-server/content') {
      void contentRequests.run(incoming, response, async (reference, signal) => {
        if (reference.kind !== 'delivery-artifact' || reference.artifactId !== artifact.artifactId) throw Object.assign(new Error('forbidden'), { status: 403 })
        const stat = await storage.stat('artifact-plain', signal)
        if (!stat.found) throw Object.assign(new Error('missing'), { status: 404 })
        const access = await storage.createDownloadAccess({ key: 'artifact-plain', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: stat.changeTag } }, signal)
        await streamStoredContent({ kind: 'object', key: 'artifact-plain', changeTag: stat.changeTag, sizeBytes: bytes.length, sha256: digest, contentType: 'text/plain', fileName: 'plain.txt' }, access, response, signal)
      })
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => contentServer.listen(0, '127.0.0.1', resolve))
  const contentOrigin = `http://127.0.0.1:${(contentServer.address() as { port: number }).port}`
  const cache = new AccountContentCache(join(root, 'cache'))
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(contentOrigin).href).digest('hex') }
  const callPlugin: CallClientPlugin = async (componentId, raw) => {
    checkpoint.equal(componentId, 'account-access')
    const req = raw as Record<string, unknown>
    if (req.action === 'request-identity') return identity
    if (req.action === 'content.transfer.upload') {
      return cache.transferUpload(
        identity,
        'team-collaboration',
        req as unknown as ContentUpload,
        (contentMd5Base64, signal) => fetch(new URL(`/business/${req.componentId}/content-upload-plan`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference, contentMd5Base64 }), signal, redirect: 'error',
        }),
        (encodedReference, body, signal) => fetch(new URL(`/business/${req.componentId}/content-upload`, contentOrigin), {
          method: 'POST', headers: { [contentUploadReferenceHeader]: encodedReference, 'content-length': String(req.sizeBytes), 'content-type': 'application/octet-stream' },
          body, duplex: 'half', signal, redirect: 'error',
        } as RequestInit & { duplex: 'half' }),
        () => {},
      )
    }
    if (req.action === 'content.transfer.download') {
      return cache.transferDownload(
        identity,
        'team-collaboration',
        req as unknown as ContentDownload,
        signal => fetch(new URL(`/business/${req.componentId}/content-download-plan`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference }), signal, redirect: 'error',
        }),
        signal => fetch(new URL(`/business/${req.componentId}/content`, contentOrigin), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: req.reference }), signal, redirect: 'error',
        }),
        () => {},
      )
    }
    throw new Error('unexpected account-access action')
  }
  const receipt = (command: DeliveryCommand & { operationId: string }, value: unknown): OperationReceipt => ({ contractVersion: 1, operationId: command.operationId, projectId: command.projectId, taskId: '00000000-0000-4000-8000-000000000001', action: command.action, state: 'succeeded', result: value, createdAt: artifact.createdAt })
  try {
    await writeFile(file, bytes); await storage.ready(AbortSignal.timeout(1000))
    const forward = async (command: DeliveryCommand): Promise<unknown> => {
      if (command.action === 'artifact.upload') return { receipt: receipt(command, { artifact }), artifact }
      if (command.action === 'artifact.complete') {
        const stat = await storage.stat('artifact-plain', AbortSignal.timeout(1000))
        if (!stat.found) throw new Error('transfer missing')
        return receipt(command, { artifact: { ...artifact, state: 'uploaded', changeTag: stat.changeTag } })
      }
      if (command.action === 'artifact.get') {
        const stat = await storage.stat('artifact-plain', AbortSignal.timeout(1000))
        if (!stat.found) throw Object.assign(new Error('missing'), { status: 404 })
        return { artifact: { ...artifact, state: 'uploaded', changeTag: stat.changeTag }, contentReference: { kind: 'delivery-artifact', projectId: command.projectId, taskId: command.taskId, nodeId: command.nodeId, artifactId: command.artifactId } }
      }
      throw new Error('unexpected CLI command')
    }
    const uploaded = await executeDeliveryCli(carrier.context, { action: 'artifact.upload', values: { project: 'project-one', task: '00000000-0000-4000-8000-000000000001', node: 'node-one', 'operation-id': 'upload-plain', file, 'content-type': 'text/plain' } }, forward, callPlugin)
    checkpoint.equal(uploaded.status, 'ok')
    const fetched = await executeDeliveryCli(carrier.context, { action: 'artifact.get', values: { project: 'project-one', task: '00000000-0000-4000-8000-000000000001', node: 'node-one', artifact: artifact.artifactId } }, forward, callPlugin)
    checkpoint.equal(fetched.status, 'ok')
    const downloaded = (fetched as { status: 'ok'; value: { download: { path: string; sizeBytes: number; sha256: string } } }).value.download
    checkpoint.equal(downloaded.sizeBytes, bytes.length); checkpoint.equal(downloaded.sha256, digest)
    checkpoint.equal(await readFile(downloaded.path, 'utf8'), bytes.toString())
  } finally {
    cache.close(); contentRequests.close(); await storage.drain()
    contentServer.closeAllConnections(); await new Promise<void>(resolve => contentServer.close(() => resolve()))
    storageServer.closeAllConnections(); await new Promise<void>(resolve => storageServer.close(() => resolve()))
    await carrier.context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})
