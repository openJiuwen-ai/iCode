// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { bundleUploadCommandHeader } from '../../../shared/http/bundle-upload.js'
import { bundleUploadLimit } from '../../../shared/plugin-contracts/calls.js'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const credential = 'local'
const componentId = 'bundle-upload-gateway-probe'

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
    if (input && input.action === 'explode') throw new Error('gateway bundle upload probe exploded')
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

caseTest('Gateway forwards bundle uploads to Core, rejects bad envelopes before staging and leaves no staged file behind', {
  category: 'unit', reason: 'The browser→Gateway→Core upload route must reject a non-octet body (415), a missing or malformed x-icode-upload-command (400) and a declared length above the 4 GiB bound (413) before Core stages anything, forward the command header unchanged on success, and leave the Core bundle-uploads staging directory empty after both a successful and a failed plugin call. Exercised through a real startUiServer and a real in-process Core with a real bundle.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-upload-gateway-'))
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

    const payload = Buffer.alloc(64 * 1024, 7)
    const ok = await upload({ command: { action: 'inspect', marker: 'through-gateway' }, body: payload })
    checkpoint.equal(ok.status, 200, JSON.stringify(ok.body))
    const result = (ok.body as { result: { size: number, text: string, marker: string } }).result
    checkpoint.equal(result.size, payload.length)
    checkpoint.equal(result.text, payload.toString('utf8'))
    checkpoint.equal(result.marker, 'through-gateway', 'the Gateway must forward the decoded command fields unchanged')
    await eventually(async () => (await stagingEntries()).length === 0)
    checkpoint.equal((await stagingEntries()).length, 0, 'a successful upload must not leave its staged file behind')

    const failed = await upload({ command: { action: 'explode' } })
    checkpoint.equal(failed.status, 400)
    checkpoint.match((failed.body as { error: string }).error, /gateway bundle upload probe exploded/)
    await eventually(async () => (await stagingEntries()).length === 0)
    checkpoint.equal((await stagingEntries()).length, 0, 'a failed plugin call must not leave its staged file behind')

    checkpoint.equal((await upload({ command: { action: 'inspect' }, headers: { 'content-type': 'text/plain' } })).status, 415)

    for (const init of [
      {},
      { rawCommand: '!!!' },
      { rawCommand: Buffer.from('not json', 'utf8').toString('base64url') },
      { command: [1, 2] },
      { command: { action: 'inspect', filePath: '/etc/passwd' } },
    ] as const) {
      const rejected = await upload(init)
      checkpoint.equal(rejected.status, 400, `command ${JSON.stringify(init)} must be rejected at the gateway`)
      checkpoint.equal(typeof (rejected.body as { error?: unknown }).error, 'string')
    }

    const declared = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${base}/api/bundles/${componentId}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/octet-stream',
          [bundleUploadCommandHeader]: commandHeader({ action: 'inspect' }),
          'content-length': String(bundleUploadLimit + 1),
        },
      }, response => { response.resume(); resolve(response.statusCode!) })
      request.on('error', reject)
      request.flushHeaders()
    })
    checkpoint.equal(declared, 413)
    checkpoint.equal((await stagingEntries()).length, 0, 'a rejected upload must not reach Core staging')
  } finally {
    await closeTestServer(ui)
    await ui.closeTrace()
    await core.close()
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await rm(root, { recursive: true, force: true })
  }
})
