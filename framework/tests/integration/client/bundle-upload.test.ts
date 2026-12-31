// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { assertTraceSpan } from '../../../../engineering/testing/trace.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { bundleUploadCommandHeader, stageBundleUpload, sweepBundleUploads } from '../../../shared/http/bundle-upload.js'
import { bundleUploadLimit } from '../../../shared/plugin-contracts/calls.js'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, basename } from 'node:path'
import { Readable } from 'node:stream'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

const credential = 'local'
const componentId = 'bundle-upload-probe'

const businessSource = `import { readFile } from 'node:fs/promises'
export const version = "1.0.0"
export default ctx => ctx.provide("${componentId}", {
  version,
  health: () => true,
  call: async (input, _call, _caller, request) => {
    if (input && input.action === 'inspect') {
      const content = await readFile(input.filePath)
      return { size: content.length, text: content.toString('utf8'), filePath: input.filePath, marker: input.marker, hostOperation: request?.hostOperation }
    }
    if (input && input.action === 'context') return { hostOperation: request?.hostOperation }
    if (input && input.action === 'explode') throw new Error('bundle upload probe exploded')
    return { ok: false }
  }
})
`

const manifest = {
  id: componentId,
  version: '1.0.0',
  hostApi: '4',
  business: 'business.mjs',
  contract: 'contract.mjs',
}

const commandHeader = (command: unknown) => Buffer.from(JSON.stringify(command), 'utf8').toString('base64url')

async function eventually(accept: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await accept()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('condition timed out')
}

caseTest('Core stages a bundle upload, injects filePath into the plugin call and removes the staged file when the call settles', {
  category: 'unit', reason: 'The /api/bundles/<id>/upload route streams the octet body into a private staging file below the Core dataDir, merges the decoded x-icode-upload-command with the staged filePath, runs the same browserCallError fence and timeout header rules as /call, answers { result } like /call, and must delete the staged file on success and on plugin failure. Exercised against a real in-process Core with a real bundle; no browser or account flow involved.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-'))
  const dataDir = join(root, 'core')
  const directory = join(root, 'bundle')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'business.mjs'), businessSource)
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  const core = await startCore({ port: 0, credential, dataDir, recordTelemetry(record) { records.push(record) } })
  const stagingDir = join(dataDir, 'bundle-uploads')
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  try {
    const base = `http://127.0.0.1:${core.port}`
    const apply = await fetch(`${base}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, artifactPath: directory }),
    })
    checkpoint.equal(apply.status, 200, await apply.text())

    const upload = async (init: { command?: unknown, rawCommand?: string, body?: BodyInit, headers?: Record<string, string> } = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          ...(init.rawCommand !== undefined ? { [bundleUploadCommandHeader]: init.rawCommand }
            : init.command !== undefined ? { [bundleUploadCommandHeader]: commandHeader(init.command) } : {}),
          ...init.headers,
        },
        body: init.body ?? 'payload',
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }

    const payload = Buffer.alloc(256 * 1024, 0)
    for (let index = 0; index < payload.length; index++) payload[index] = index % 251
    const stagedPaths: string[] = []
    const ok = await upload({ command: { action: 'inspect', marker: 'round-trip' }, body: payload })
    checkpoint.equal(ok.status, 200, JSON.stringify(ok.body))
    const result = (ok.body as { result: { size: number, text: string, filePath: string, marker: string, hostOperation: string } }).result
    checkpoint.equal(result.size, payload.length)
    checkpoint.equal(result.text, payload.toString('utf8'))
    checkpoint.equal(result.marker, 'round-trip', 'the decoded command fields must reach the plugin unchanged')
    checkpoint.match(relative(stagingDir, result.filePath), /^[a-f0-9-]+\.bin$/, 'the staged file must be an immediate child of the Core staging directory on every platform')
    checkpoint.equal(result.hostOperation, 'bundle-upload', 'only the upload route supplies the trusted host operation')
    checkpoint.match(result.filePath, /\.bin$/)
    stagedPaths.push(result.filePath)
    await eventually(async () => (await readdir(stagingDir)).length === 0)
    checkpoint.equal((await readdir(stagingDir)).includes(basename(result.filePath)), false, 'the staged file must be deleted after the call')
    await eventually(async () => records.some(record => record.kind === 'span' && record.name === 'core.bundle_call'))
    assertTraceSpan(records, { name: 'core.bundle_call', status: 'ok' })

    const forged = await fetch(`${base}/api/bundles/${componentId}/call`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'context', hostOperation: 'bundle-upload' }),
    })
    checkpoint.equal(forged.status, 200)
    checkpoint.equal((await forged.json() as { result: { hostOperation?: string } }).result.hostOperation, undefined, 'ordinary request bodies cannot forge upload provenance')

    checkpoint.equal((await upload({ command: { action: 'inspect' }, headers: { 'x-icode-business-call-timeout-ms': '600000' } })).status, 200)
    await eventually(async () => (await readdir(stagingDir)).length === 0)

    for (const init of [
      {},
      { rawCommand: '!!!' },
      { rawCommand: Buffer.from('not json', 'utf8').toString('base64url') },
      { command: [1, 2] },
      { command: 'plain' },
      { command: { action: 'inspect', filePath: '/etc/passwd' } },
    ] as const) {
      const rejected = await upload(init)
      checkpoint.equal(rejected.status, 400, `command ${JSON.stringify(init)} must be rejected`)
      checkpoint.equal(typeof (rejected.body as { error?: unknown }).error, 'string')
    }

    const tooLong = await upload({ rawCommand: 'a'.repeat(8193) })
    checkpoint.equal(tooLong.status, 400)
    checkpoint.match((tooLong.body as { error: string }).error, /上传命令头.*过长/)

    for (const value of ['0', 'abc', '600001', '1.5']) {
      const rejected = await upload({ command: { action: 'inspect' }, headers: { 'x-icode-business-call-timeout-ms': value } })
      checkpoint.equal(rejected.status, 400, `budget ${JSON.stringify(value)} must be rejected`)
      checkpoint.match((rejected.body as { error: string }).error, /invalid business call timeout/)
    }

    checkpoint.equal((await upload({ command: { action: 'inspect' }, headers: { 'content-type': 'text/plain' } })).status, 415)

    const declared = await new Promise<number>(resolve => {
      const request = httpRequest(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
          'content-length': String(bundleUploadLimit + 1),
        },
      }, response => { response.resume(); resolve(response.statusCode!) })
      request.on('error', error => { throw error })
      request.flushHeaders()
    })
    checkpoint.equal(declared, 413)

    const failed = await upload({ command: { action: 'explode' } })
    checkpoint.equal(failed.status, 400)
    checkpoint.match((failed.body as { error: string }).error, /bundle upload probe exploded/)
    await eventually(async () => records.some(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.status === 'error'))
    await eventually(async () => (await readdir(stagingDir)).length === 0)
    checkpoint.equal((await readdir(stagingDir)).length, 0, 'a failed plugin call must not leak its staged file')
    checkpoint.deepEqual(stagedPaths.length, 1)
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core bundle upload staging enforces the byte bound while streaming and removes the partial file', {
  category: 'unit', reason: 'stageBundleUpload counts streamed bytes against the bound so a sender lying about content-length is still cut; the overflow must delete the temporary file and the completed path must pass through fsync+rename. Exercised with a small injected bound so the streaming counter is covered without a 4 GiB body.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-stage-'))
  const directory = join(root, 'staging')
  try {
    const request = (chunks: Buffer[], headers: Record<string, string> = {}) =>
      Object.assign(Readable.from(chunks), { headers }) as unknown as IncomingMessage
    const overflow = stageBundleUpload(request([Buffer.alloc(1024), Buffer.alloc(1024)]), directory, 1024)
    await checkpoint.rejects(overflow, (error: unknown) => error instanceof RangeError && /exceeds bundle upload limit/.test((error as Error).message))
    checkpoint.equal((await readdir(directory)).length, 0, 'an over-limit stream must not leave a temporary file behind')

    const declared = stageBundleUpload(request([Buffer.alloc(8)], { 'content-length': '2048' }), directory, 1024)
    await checkpoint.rejects(declared, RangeError)
    checkpoint.equal((await readdir(directory)).length, 0)

    const staged = await stageBundleUpload(request([Buffer.from('abc'), Buffer.from('def')]), directory, 1024)
    checkpoint.equal(staged.size, 6)
    checkpoint.equal(staged.path.startsWith(directory), true)
    checkpoint.equal(await readFile(staged.path, 'utf8'), 'abcdef')
    checkpoint.equal((await readdir(directory)).filter(name => name.endsWith('.tmp')).length, 0, 'a completed stage must leave only the renamed file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core startup sweep removes only stale staging leftovers', {
  category: 'unit', reason: 'A crashed Core can leave *.bin/*.tmp staging files behind, so startup removes files older than an hour while preserving a fresh upload that a concurrently starting owner may still be writing. A missing staging directory is not an error. Exercised directly against the sweep with injected mtimes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-sweep-'))
  const directory = join(root, 'bundle-uploads')
  try {
    await mkdir(directory, { recursive: true })
    const staleBin = join(directory, 'stale.bin')
    const staleTmp = join(directory, 'stale.tmp')
    const freshBin = join(directory, 'fresh.bin')
    const other = join(directory, 'keep.json')
    await Promise.all([writeFile(staleBin, 'old'), writeFile(staleTmp, 'old'), writeFile(freshBin, 'new'), writeFile(other, 'x')])
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await Promise.all([utimes(staleBin, old, old), utimes(staleTmp, old, old)])
    checkpoint.equal(await sweepBundleUploads(directory), 2)
    checkpoint.deepEqual((await readdir(directory)).sort(), ['fresh.bin', 'keep.json'])
    checkpoint.equal(await sweepBundleUploads(join(root, 'missing')), 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
