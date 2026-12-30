// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { bundleUploadCommandHeader, bundleUploadKeyHeader, bundleUploadOffsetHeader } from '../../../shared/http/bundle-upload.js'
import { bundleUploadChunkLimit } from '../../../shared/plugin-contracts/calls.js'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const credential = 'local'
const componentId = 'bundle-upload-chunk-gateway-probe'

const businessSource = `import { readFile } from 'node:fs/promises'
export const version = "1.0.0"
export default ctx => ctx.provide("${componentId}", {
  version,
  health: () => true,
  call: async (input) => {
    if (input && input.action === 'inspect') {
      const content = await readFile(input.filePath)
      return { size: content.length, text: content.toString('utf8'), marker: input.marker }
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

async function eventually(accept: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await accept()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('condition timed out')
}

function portOf(server: { address(): unknown }): number {
  const address = server.address()
  if (typeof address !== 'object' || address === null || !('port' in address)) throw new Error('server is not listening')
  return (address as { port: number }).port
}

caseTest('Gateway proxies bundle upload chunks to Core without staging them, passes 409/413 through and lets a keyed upload run without a body', {
  category: 'unit', reason: 'The browser→Gateway→Core chunk route must forward each octet body unchanged (never staging it with the Gateway upload helper), return Core 409 {received} and 413 answers untouched, reject an invalid key/offset/command before the request reaches Core, and forward a keyed /api/bundles/<id>/upload with content-length 0 so Core consumes the assembled file and deletes it. Exercised through a real startUiServer and a real in-process Core with a real bundle.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-chunk-gateway-'))
  const dataDir = join(root, 'core')
  const gatewayDataDir = join(root, 'gateway')
  const directory = join(root, 'bundle')
  const stagingDir = join(dataDir, 'bundle-uploads')
  await Promise.all([mkdir(directory, { recursive: true }), mkdir(gatewayDataDir, { recursive: true })])
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'business.mjs'), businessSource)
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = await startCore({ port: 0, credential, dataDir })
  const ui = startUiServer(0, `http://127.0.0.1:${core.port}`, { dataDir: gatewayDataDir })
  await once(ui, 'listening')
  const stagingEntries = async () => {
    try { return await readdir(stagingDir) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  }
  try {
    const coreBase = `http://127.0.0.1:${core.port}`
    const apply = await fetch(`${coreBase}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, artifactPath: directory }),
    })
    checkpoint.equal(apply.status, 200, await apply.text())

    const base = `http://127.0.0.1:${portOf(ui)}`
    const chunk = async (init: { key?: string, offset?: string | number, command?: unknown, body?: BodyInit, headers?: Record<string, string> } = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader(init.command ?? { action: 'inspect' }),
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
    const complete = async (key: string, init: { headers?: Record<string, string>, body?: BodyInit } = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          [bundleUploadKeyHeader]: key,
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect', marker: 'through-gateway' }),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
      })
      return { status: response.status, body: await response.json().catch(() => ({} as Record<string, never>)) }
    }

    const key = 'a1'.repeat(16)
    checkpoint.deepEqual(await chunk({ key, offset: 0, body: 'hello ' }), { status: 200, body: { received: 6 } })
    checkpoint.deepEqual(await chunk({ key, offset: 6, body: 'world' }), { status: 200, body: { received: 11 } })
    checkpoint.equal(await readFile(join(stagingDir, `${key}.bin`), 'utf8'), 'hello world')

    const gap = await chunk({ key, offset: 4, body: 'XXXX' })
    checkpoint.equal(gap.status, 409, JSON.stringify(gap.body))
    checkpoint.equal((gap.body as { received?: number }).received, 11)
    checkpoint.equal(typeof (gap.body as { error?: unknown }).error, 'string')
    checkpoint.equal(await readFile(join(stagingDir, `${key}.bin`), 'utf8'), 'hello world')

    const invalidKey = 'A'.repeat(32)
    const rejectedKey = await chunk({ key: invalidKey, offset: 0 })
    checkpoint.equal(rejectedKey.status, 400)
    checkpoint.match((rejectedKey.body as { error: string }).error, /invalid bundle upload key/)
    const rejectedOffset = await chunk({ key, offset: '1.5' })
    checkpoint.equal(rejectedOffset.status, 400)
    checkpoint.match((rejectedOffset.body as { error: string }).error, /invalid bundle upload offset/)
    checkpoint.equal((await chunk({ key, offset: 11, headers: { 'content-type': 'text/plain' } })).status, 415)
    checkpoint.equal((await chunk({ key, offset: 11, headers: { [bundleUploadCommandHeader]: '!!!' } })).status, 400)
    checkpoint.equal((await cancel(invalidKey)).status, 400)
    checkpoint.equal(await readFile(join(stagingDir, `${key}.bin`), 'utf8'), 'hello world')

    const oversized = await fetch(`${base}/api/bundles/${componentId}/upload-chunk`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/octet-stream',
        [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
        [bundleUploadKeyHeader]: key,
        [bundleUploadOffsetHeader]: '11',
      },
      body: Buffer.alloc(bundleUploadChunkLimit + 1),
    })
    checkpoint.equal(oversized.status, 413)
    checkpoint.match(((await oversized.json()) as { error: string }).error, /exceeds chunk limit/)
    checkpoint.equal(await readFile(join(stagingDir, `${key}.bin`), 'utf8'), 'hello world')

    const ok = await complete(key, { headers: { 'content-length': '0' } })
    checkpoint.equal(ok.status, 200, JSON.stringify(ok.body))
    const result = (ok.body as { result: { size: number, text: string, marker: string } }).result
    checkpoint.equal(result.text, 'hello world')
    checkpoint.equal(result.size, 11)
    checkpoint.equal(result.marker, 'through-gateway', 'the Gateway must forward the decoded command fields unchanged')
    await eventually(async () => (await stagingEntries()).length === 0)
    checkpoint.deepEqual(await stagingEntries(), [], 'a keyed upload must delete its assembled file')

    const absentKey = 'b2'.repeat(16)
    checkpoint.equal((await complete(absentKey, { headers: { 'content-length': '0' } })).status, 404)
    checkpoint.equal((await complete('not-a-key', { headers: { 'content-length': '0' } })).status, 400)
    checkpoint.equal((await complete(absentKey, { headers: { 'content-length': '5' }, body: 'bytes' })).status, 400)

    checkpoint.deepEqual(await chunk({ key: absentKey, offset: 0, body: 'partial' }), { status: 200, body: { received: 7 } })
    const firstDelete = await cancel(absentKey)
    checkpoint.deepEqual({ status: firstDelete.status, body: firstDelete.body }, { status: 200, body: { deleted: true } })
    checkpoint.deepEqual(await cancel(absentKey), { status: 200, body: { deleted: false } })
    checkpoint.deepEqual(await stagingEntries(), [])
  } finally {
    await closeTestServer(ui)
    await ui.closeTrace()
    await core.close()
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await rm(root, { recursive: true, force: true })
  }
})
