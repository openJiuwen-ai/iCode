// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const credential = 'local'
const componentId = 'call-timeout-probe'

const businessSource = `export const version = "1.0.0"
export default ctx => ctx.provide("${componentId}", {
  version,
  health: () => true,
  call: async (input) => {
    if (input && input.action === 'ping') return { ok: true }
    if (input && input.action === 'sleep') { await new Promise(resolve => setTimeout(resolve, input.ms)); return { ok: true } }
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

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (accept(value)) return value
    } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw lastError ?? new Error('condition timed out')
}

caseTest('Core applies a per-call business-call timeout budget from the x-icode-business-call-timeout-ms header', {
  category: 'unit', reason: 'The /api/bundles/<id>/call route forwards an optional x-icode-business-call-timeout-ms header as the per-call BundleExecution budget so long object byte transfers can exceed the 30s default; invalid values are rejected with 400 before the call, and a valid budget actually bounds plugin execution.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-call-timeout-'))
  const dataDir = join(root, 'core')
  const directory = join(root, 'bundle')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'business.mjs'), businessSource)
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  const core = await startCore({ port: 0, credential, dataDir })
  try {
    const base = `http://127.0.0.1:${core.port}`
    const apply = await fetch(`${base}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, artifactPath: directory }),
    })
    checkpoint.equal(apply.status, 200, await apply.text())

    const call = async (input: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${base}/api/bundles/${componentId}/call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(input),
      })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }

    await eventually(async () => call({ action: 'ping' }), result => result.status === 200)

    for (const value of ['0', 'abc', '600001', '1.5']) {
      const result = await call({ action: 'ping' }, { 'x-icode-business-call-timeout-ms': value })
      checkpoint.equal(result.status, 400, `header ${JSON.stringify(value)} must be rejected`)
      checkpoint.match(result.body.error, /invalid business call timeout/)
    }

    checkpoint.equal((await call({ action: 'ping' }, { 'x-icode-business-call-timeout-ms': '600000' })).status, 200)
    checkpoint.equal((await call({ action: 'ping' })).status, 200)

    checkpoint.equal((await call({ action: 'sleep', ms: 200 })).status, 200, 'the default budget tolerates a 200ms sleep')
    const timedOut = await call({ action: 'sleep', ms: 500 }, { 'x-icode-business-call-timeout-ms': '100' })
    checkpoint.equal(timedOut.status, 400, 'a 100ms per-call budget must reject a 500ms sleep')
    checkpoint.match(timedOut.body.error, /timed out after 100ms/)
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})
