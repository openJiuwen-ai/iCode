// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../client/core/src/runtime.js'
import {
  BundleUploadError,
  bundleUploadCommandHeader,
  bundleUploadKeyHeader,
  bundleUploadOffsetHeader,
  discardBundleUploadChunk,
  stageBundleUploadChunk,
  sweepBundleUploads,
} from '../../../shared/http/bundle-upload.js'
import { bundleUploadChunkLimit, bundleUploadLimit, clientRequestIdentityHeader } from '../../../shared/plugin-contracts/calls.js'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

const credential = 'local'
const componentId = 'bundle-upload-chunk-probe'

const businessSource = `import { readFile } from 'node:fs/promises'
export const version = "1.0.0"
export default ctx => ctx.provide("${componentId}", {
  version,
  health: () => true,
  call: async (input) => {
    if (input && input.action === 'inspect') {
      const content = await readFile(input.filePath)
      return { size: content.length, text: content.toString('utf8'), filePath: input.filePath, marker: input.marker }
    }
    return { ok: false }
  }
})
`

const manifest = {
  id: componentId,
  version: '1.0.0',
  hostApi: '2',
  business: 'business.mjs',
  contract: 'contract.mjs',
}

const commandHeader = (command: unknown) => Buffer.from(JSON.stringify(command), 'utf8').toString('base64url')

caseTest('keyed staging namespaces chunk files per request identity', {
  category: 'unit', reason: 'The staged chunk file must belong to one login subject: Core derives the storage key from serviceBindingId+subject, so two authenticated callers sharing a raw key get independent files; one caller\u0027s DELETE/finalize cannot observe or consume the other\u0027s staged bytes, and a malformed identity header is rejected before staging.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-chunk-identity-'))
  const dataDir = join(root, 'core')
  const directory = join(root, 'bundle')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'business.mjs'), businessSource)
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  const core = await startCore({ port: 0, credential, dataDir, recordTelemetry() {} })
  try {
    const base = `http://127.0.0.1:${core.port}`
    const apply = await fetch(`${base}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, artifactPath: directory }),
    })
    checkpoint.equal(apply.status, 200, await apply.text())

    const identityHeaders = (subject: string): Record<string, string> => ({
      [clientRequestIdentityHeader]: JSON.stringify({
        contractVersion: 1 as const,
        subject,
        serviceBindingId: `sha256:${'a'.repeat(64)}`,
      }),
    })
    const chunk = async (init: { key: string; offset: number; body: string; subject?: string }) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
          [bundleUploadOffsetHeader]: String(init.offset),
          [bundleUploadKeyHeader]: init.key,
          ...(init.subject ? identityHeaders(init.subject) : {}),
        },
        body: init.body,
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }
    const cancel = async (init: { key: string; subject?: string }) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${credential}`,
          [bundleUploadKeyHeader]: init.key,
          ...(init.subject ? identityHeaders(init.subject) : {}),
        },
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }
    const complete = async (init: { key: string; subject?: string }) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
          [bundleUploadKeyHeader]: init.key,
          ...(init.subject ? identityHeaders(init.subject) : {}),
        },
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }

    const key = 'cd'.repeat(16)
    checkpoint.deepEqual(await chunk({ key, offset: 0, body: 'aaaa', subject: 'user-a' }), { status: 200, body: { received: 4 } })
    checkpoint.deepEqual(await chunk({ key, offset: 0, body: 'bbbb', subject: 'user-b' }), { status: 200, body: { received: 4 } })

    checkpoint.deepEqual(await cancel({ key, subject: 'user-b' }), { status: 200, body: { deleted: true } })
    const bFinalize = await complete({ key, subject: 'user-b' })
    checkpoint.equal(bFinalize.status, 404, 'B 的命名空间已清空，finalize 不得命中 A 的文件')
    const aFinalize = await complete({ key, subject: 'user-a' })
    checkpoint.equal(aFinalize.status, 200, 'B 的清理不得影响 A 的分片')
    const aResult = (aFinalize.body as { result?: { size?: number; text?: string; filePath?: string } }).result
    checkpoint.equal(aResult?.size, 4, 'A 组装的字节数是 A 自己追加的 4 字节')
    checkpoint.equal(aResult?.text, 'aaaa', 'A 组装出的是 A 自己追加的字节')
    checkpoint.equal(typeof aResult?.filePath, 'string', '插件拿到归档文件路径')

    const rawKey = 'ef'.repeat(16)
    checkpoint.deepEqual(await chunk({ key: rawKey, offset: 0, body: 'raw' }), { status: 200, body: { received: 3 } })
    const malformed = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/octet-stream',
        [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
        [bundleUploadOffsetHeader]: '0',
        [bundleUploadKeyHeader]: rawKey,
        [clientRequestIdentityHeader]: 'not-json',
      },
      body: 'x',
    })
    checkpoint.equal(malformed.status, 400, '畸形身份头必须在暂存前拒绝')
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

async function eventually(accept: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await accept()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('condition timed out')
}

caseTest('Core appends bundle upload chunks by offset, serves the assembled file to a keyed upload and discards by key', {
  category: 'unit', reason: 'The /api/bundles/<id>/upload-chunk route appends an octet body to <stagingDir>/<key>.bin only when x-icode-upload-offset equals the received size, answers 409 with the received size without touching acknowledged bytes, enforces the per-chunk and total bounds, and the keyed /api/bundles/<id>/upload names that assembled file instead of carrying a body (404 when the key was never staged); DELETE is idempotent. Exercised against a real in-process Core with a real bundle that reads filePath.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-chunk-'))
  const dataDir = join(root, 'core')
  const directory = join(root, 'bundle')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'business.mjs'), businessSource)
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  const records: TelemetryRecord[] = []
  const core = await startCore({ port: 0, credential, dataDir, recordTelemetry(record) { records.push(record) } })
  const stagingDir = join(dataDir, 'bundle-uploads')
  try {
    const base = `http://127.0.0.1:${core.port}`
    const apply = await fetch(`${base}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, artifactPath: directory }),
    })
    checkpoint.equal(apply.status, 200, await apply.text())

    const chunk = async (init: { key?: string, offset?: string | number, command?: unknown, rawCommand?: string, body?: BodyInit, headers?: Record<string, string> } = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          ...(init.rawCommand !== undefined ? { [bundleUploadCommandHeader]: init.rawCommand }
            : { [bundleUploadCommandHeader]: commandHeader(init.command ?? { action: 'inspect' }) }),
          [bundleUploadOffsetHeader]: String(init.offset ?? 0),
          ...(init.key !== undefined ? { [bundleUploadKeyHeader]: init.key } : {}),
          ...init.headers,
        },
        body: init.body ?? 'payload',
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }
    const cancel = async (key?: string) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${credential}`, ...(key !== undefined ? { [bundleUploadKeyHeader]: key } : {}) },
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }
    const complete = async (key: string, init: { command?: unknown, headers?: Record<string, string>, body?: BodyInit } = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadKeyHeader]: key,
          [bundleUploadCommandHeader]: commandHeader(init.command ?? { action: 'inspect' }),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }

    const key = 'ab'.repeat(16)
    const stagingFile = join(stagingDir, `${key}.bin`)

    checkpoint.deepEqual(await chunk({ key, offset: 0, body: 'hello ' }), { status: 200, body: { received: 6 } })
    checkpoint.deepEqual(await chunk({ key, offset: 6, body: 'world' }), { status: 200, body: { received: 11 } })
    checkpoint.equal(await readFile(stagingFile, 'utf8'), 'hello world')
    const gap = await chunk({ key, offset: 4, body: 'XXXX' })
    checkpoint.equal(gap.status, 409, JSON.stringify(gap.body))
    checkpoint.equal((gap.body as { received?: number }).received, 11)
    checkpoint.equal(typeof (gap.body as { error?: unknown }).error, 'string')
    checkpoint.equal(await readFile(stagingFile, 'utf8'), 'hello world', 'a rejected offset must not touch acknowledged bytes')
    const ahead = await chunk({ key, offset: 12, body: '!' })
    checkpoint.equal(ahead.status, 409)
    checkpoint.equal((ahead.body as { received?: number }).received, 11)

    for (const invalid of ['', 'abc', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(65), `${'a'.repeat(30)}../`]) {
      const rejected = await chunk({ key: invalid, offset: 0 })
      checkpoint.equal(rejected.status, 400, `key ${JSON.stringify(invalid)} must be rejected`)
      checkpoint.match((rejected.body as { error: string }).error, /invalid bundle upload key/)
    }
    const missingKey = await chunk({ offset: 0 })
    checkpoint.equal(missingKey.status, 400)
    checkpoint.match((missingKey.body as { error: string }).error, /invalid bundle upload key/)

    for (const invalid of ['-1', '1.5', '', '01', 'abc', '1e3']) {
      const rejected = await chunk({ key, offset: invalid })
      checkpoint.equal(rejected.status, 400, `offset ${JSON.stringify(invalid)} must be rejected`)
      checkpoint.match((rejected.body as { error: string }).error, /invalid bundle upload offset/)
    }
    checkpoint.equal(await readFile(stagingFile, 'utf8'), 'hello world', 'header rejections must not append bytes')

    for (const init of [{ rawCommand: '!!!' }, { rawCommand: Buffer.from('not json', 'utf8').toString('base64url') }, { command: [1, 2] }, { command: { action: 'inspect', filePath: '/etc/passwd' } }] as const) {
      const rejected = await chunk({ key, offset: 11, ...init })
      checkpoint.equal(rejected.status, 400, `command ${JSON.stringify(init)} must be rejected`)
      checkpoint.equal(typeof (rejected.body as { error?: unknown }).error, 'string')
    }
    checkpoint.equal((await chunk({ key, offset: 11, command: undefined, headers: { [bundleUploadCommandHeader]: '' } })).status, 400)
    checkpoint.equal((await chunk({ key, offset: 11, headers: { 'content-type': 'text/plain' } })).status, 415)
    checkpoint.equal(await readFile(stagingFile, 'utf8'), 'hello world')

    const declared = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
          [bundleUploadKeyHeader]: key,
          [bundleUploadOffsetHeader]: '11',
          'content-length': String(bundleUploadChunkLimit + 1),
        },
      }, response => { response.resume(); request.destroy(); resolve(response.statusCode!) })
      request.on('error', reject)
      request.flushHeaders()
    })
    checkpoint.equal(declared, 413)
    checkpoint.equal(await readFile(stagingFile, 'utf8'), 'hello world')

    const ok = await complete(key, { command: { action: 'inspect', marker: 'assembled' }, headers: { 'content-length': '0' } })
    checkpoint.equal(ok.status, 200, JSON.stringify(ok.body))
    const result = (ok.body as { result: { size: number, text: string, filePath: string, marker: string } }).result
    checkpoint.equal(result.text, 'hello world')
    checkpoint.equal(result.size, 11)
    checkpoint.equal(result.marker, 'assembled', 'the decoded command fields must reach the plugin unchanged')
    checkpoint.equal(result.filePath, stagingFile, 'a keyed upload must consume the assembled key file')
    await eventually(async () => (await readdir(stagingDir)).length === 0)
    checkpoint.deepEqual(await readdir(stagingDir), [], 'the assembled file must be deleted after the call')

    const absentKey = 'cd'.repeat(16)
    const absent = await complete(absentKey, { headers: { 'content-length': '0' } })
    checkpoint.equal(absent.status, 404, JSON.stringify(absent.body))
    checkpoint.equal(typeof (absent.body as { error?: unknown }).error, 'string')

    const withBody = await complete(absentKey, { body: 'bytes' })
    checkpoint.equal(withBody.status, 400)

    checkpoint.deepEqual(await chunk({ key: absentKey, offset: 0, body: 'partial' }), { status: 200, body: { received: 7 } })
    checkpoint.equal((await readdir(stagingDir)).includes(`${absentKey}.bin`), true)
    const firstDelete = await cancel(absentKey)
    checkpoint.equal(firstDelete.status, 200)
    checkpoint.deepEqual(firstDelete.body, { deleted: true })
    checkpoint.equal((await readdir(stagingDir)).includes(`${absentKey}.bin`), false, 'cancel must remove the partial file')
    const secondDelete = await cancel(absentKey)
    checkpoint.equal(secondDelete.status, 200)
    checkpoint.deepEqual(secondDelete.body, { deleted: false })
    checkpoint.equal((await cancel()).status, 400)

    await eventually(async () => records.some(record => record.kind === 'span' && record.name === 'core.bundle_call'))
    checkpoint.equal(records.some(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.status === 'ok'), true,
      'chunk staging must be observed as an upload-level core.bundle_call span')
    checkpoint.equal(records.some(record => record.kind === 'span' && /chunk/i.test(record.name)), false,
      'chunk staging must reuse core.bundle_call instead of emitting a span per chunk')
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core chunk staging bounds a single append, rolls back a failed one and removes stale keyed files', {
  category: 'unit', reason: 'stageBundleUploadChunk must fsync each accepted append, reject a chunk above 64 MiB or a total above 4 GiB, keep the previously acknowledged prefix after a rejected chunk, delete the keyed file on total overflow, and the startup sweep must treat <key>.bin like any other staging file (fresh series preserved, stale removed). Exercised with injected bounds so no large body is needed, plus utimes for the sweep.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-chunk-stage-'))
  const directory = join(root, 'bundle-uploads')
  try {
    const request = (chunks: Buffer[], headers: Record<string, string> = {}) =>
      Object.assign(Readable.from(chunks), { headers }) as unknown as IncomingMessage
    const key = 'ef'.repeat(16)
    const file = join(directory, `${key}.bin`)

    checkpoint.deepEqual(await stageBundleUploadChunk(request([Buffer.from('12345678')]), directory, key, 0, { chunkLimit: 8, totalLimit: 100 }), { received: 8 })
    await checkpoint.rejects(stageBundleUploadChunk(request([Buffer.from('123456789')]), directory, key, 8, { chunkLimit: 8, totalLimit: 100 }),
      (error: unknown) => error instanceof BundleUploadError && error.status === 413)
    checkpoint.equal(await readFile(file, 'utf8'), '12345678')
    await checkpoint.rejects(stageBundleUploadChunk(request([Buffer.from('abcdefgh')]), directory, key, 8, { chunkLimit: 8, totalLimit: 10 }),
      (error: unknown) => error instanceof BundleUploadError && error.status === 413)
    await checkpoint.rejects(readFile(file), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')
    checkpoint.deepEqual(await stageBundleUploadChunk(request([Buffer.from('1234')]), directory, key, 0, { chunkLimit: 8, totalLimit: 100 }), { received: 4 })
    await checkpoint.rejects(stageBundleUploadChunk(request([Buffer.from('1234567')], { 'content-length': '7' }), directory, key, 4, { chunkLimit: 8, totalLimit: 10 }),
      (error: unknown) => error instanceof BundleUploadError && error.status === 413)
    await checkpoint.rejects(readFile(file), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')

    const fresh = '12'.repeat(16)
    await checkpoint.rejects(stageBundleUploadChunk(request([Buffer.from('x')]), directory, fresh, 5),
      (error: unknown) => error instanceof BundleUploadError && error.status === 409 && error.received === 0)
    checkpoint.equal((await readdir(directory)).includes(`${fresh}.bin`), false, 'a rejected first chunk must not create a staging file')

    const staleKey = '34'.repeat(16)
    const freshKey = '56'.repeat(16)
    await Promise.all([
      writeFile(join(directory, `${staleKey}.bin`), 'old'),
      writeFile(join(directory, `${freshKey}.bin`), 'new'),
      writeFile(join(directory, 'keep.json'), 'x'),
    ])
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(join(directory, `${staleKey}.bin`), old, old)
    checkpoint.equal(await sweepBundleUploads(directory), 1)
    checkpoint.deepEqual((await readdir(directory)).sort(), [`${freshKey}.bin`, 'keep.json'])
    checkpoint.equal(await discardBundleUploadChunk(directory, staleKey), false, 'deleting a swept key is idempotent')
    checkpoint.equal(await discardBundleUploadChunk(directory, freshKey), true)
    checkpoint.deepEqual(await readdir(directory), ['keep.json'])

    checkpoint.equal(bundleUploadChunkLimit, 64 * 1024 * 1024)
    checkpoint.equal(bundleUploadLimit, 4 * 1024 * 1024 * 1024)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
