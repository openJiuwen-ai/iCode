// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const credential = 'local'

const module = (id: string, body: string) => `export const version = "1.0.0"
export default ctx => ctx.provide("${id}", {
  version,
  health: () => true,
  call: async (input, callPlugin) => { ${body} },
})
`

const slowSource = module('probe-slow', `
    if (input && input.action === 'sleep') { await new Promise(resolve => setTimeout(resolve, input.ms)); return { ok: true } }
    return { ok: false }`)

const callerSource = module('probe-caller', `
    if (input.action === 'state') return { state:globalThis.probeState }
    if (input.action === 'cancellable') {
      globalThis.probeState = 'running'
      try {
        await callPlugin('probe-slow',{action:'sleep',ms:2000})
        globalThis.probeState = 'finished'
      } catch (error) { globalThis.probeState = error.name }
      return {}
    }
    if (input && input.action === 'nested') {
      try { return await callPlugin('probe-slow', { action: 'sleep', ms: input.ms }) }
      catch (error) { return { nested: 'failed', message: error instanceof Error ? error.message : String(error) } }
    }
    return { ok: false }`)

const slowManifest = { id: 'probe-slow', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'probe-slow' }, peerActions: ['sleep'] }
const callerManifest = {
  id: 'probe-caller', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs',
  pluginScope: { layer: 'business', id: 'probe-caller' },
  dependencies: [{ componentId: 'probe-slow', range: '>=1.0.0-0 <2.0.0-0', actions: ['sleep'] }],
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

caseTest('a client plugin call inherits the per-call budget requested by the top-level route', {
  category: 'unit', reason: 'A top-level /api/bundles/<id>/call with x-icode-business-call-timeout-ms must propagate its timeoutMs to nested plugin calls: without propagation every hop falls back to pluginExecutionTimeoutMs (the launch chain team-collaboration→agent-management→agent-execution→agent-resources would cut a large Skill download at 30s). The fixture lowers the default to 250ms and proves a nested 600ms call fails without a wider top-level budget and succeeds with one.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-call-timeout-'))
  const dataDir = join(root, 'core')
  const slowDirectory = join(root, 'slow')
  const callerDirectory = join(root, 'caller')
  await mkdir(slowDirectory, { recursive: true })
  await mkdir(callerDirectory, { recursive: true })
  await writeFile(join(slowDirectory, 'manifest.json'), JSON.stringify(slowManifest))
  await writeFile(join(slowDirectory, 'business.mjs'), slowSource)
  await writeFile(join(slowDirectory, 'contract.mjs'), 'export {}\n')
  await writeFile(join(callerDirectory, 'manifest.json'), JSON.stringify(callerManifest))
  await writeFile(join(callerDirectory, 'business.mjs'), callerSource)
  await writeFile(join(callerDirectory, 'contract.mjs'), 'export {}\n')
  const core = await startCore({ port: 0, credential, dataDir, pluginExecutionTimeoutMs: 250 })
  try {
    const base = `http://127.0.0.1:${core.port}`
    const apply = async (manifest: unknown, artifactPath: string) => {
      const response = await fetch(`${base}/api/bundles/apply`, {
        method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ manifest, artifactPath }),
      })
      checkpoint.equal(response.status, 200, await response.text())
    }
    await apply(slowManifest, slowDirectory)
    await apply(callerManifest, callerDirectory)
    const call = async (id: string, input: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${base}/api/bundles/${id}/call`, {
        method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(input),
      })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }
    await eventually(async () => call('probe-slow', { action: 'sleep', ms: 1 }), result => result.status === 200)
    const controller = new AbortController()
    const running = fetch(`${base}/api/bundles/probe-caller/call`, {
      method:'POST', signal:controller.signal,
      headers:{ authorization:`Bearer ${credential}`, 'content-type':'application/json',
        'x-icode-business-call-timeout-ms':'5000', 'x-icode-cancel-on-disconnect':'1' },
      body:JSON.stringify({action:'cancellable'}),
    })
    const readState = async () => (await call('probe-caller',{action:'state'})).body.result?.state
    await eventually(readState, state => state === 'running')
    controller.abort()
    await checkpoint.rejects(running,{name:'AbortError'})
    await eventually(readState, state => state === 'AbortError')
    const overDefault = await call('probe-slow', { action: 'sleep', ms: 600 })
    checkpoint.equal(overDefault.status, 400, 'the 250ms default must cut a 600ms call')
    const nestedDefault = await call('probe-caller', { action: 'nested', ms: 600 })
    checkpoint.notEqual(nestedDefault.body.result?.ok, true, 'without a wider budget the nested 600ms call must not complete')
    const nestedWide = await call('probe-caller', { action: 'nested', ms: 600 }, { 'x-icode-business-call-timeout-ms': '5000' })
    checkpoint.equal(nestedWide.status, 200, JSON.stringify(nestedWide.body))
    checkpoint.equal(nestedWide.body.result?.ok, true, 'the nested call must inherit the top-level 5s budget')
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})
