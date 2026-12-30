// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCoreInstance } from '../../../client/shared/core-instance/core-instance.js'

caseTest('Core entrypoint drains and removes its identity despite repeated termination signals', { category: 'trace-contract', reason: 'Repeated OS signals must preserve shutdown cleanup even when no remote Trace sink exists.', skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-signals-'))
  const child = spawn(process.execPath, ['--import', 'tsx', 'framework/client/core/src/entry/client-core.ts'], { env: { ...process.env, ICODE_DATA_DIR: root, ICODE_LOCAL_CREDENTIAL: 'signals-test', ICODE_CORE_PORT: '0' }, stdio: 'ignore' })
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  let accepted: ReturnType<typeof request> | undefined
  try {
    let identity = await readCoreInstance(root)
    const deadline = Date.now() + 5_000
    while (!identity) {
      if (Date.now() >= deadline) throw new Error('Core entrypoint startup timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
      identity = await readCoreInstance(root)
    }
    accepted = request(`http://127.0.0.1:${identity.port}/api/otlp/v1/traces`, { method: 'POST', headers: { authorization: 'Bearer signals-test', 'content-type': 'application/json', 'content-length': '100', expect: '100-continue' } })
    accepted.on('error', () => { })
    accepted.flushHeaders()
    await once(accepted, 'continue')
    accepted.write('{')
    child.kill('SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 100))
    child.kill('SIGTERM')
    const result = await exited
    assert.deepEqual(result, { code: 0, signal: null })
    assert.equal(await readCoreInstance(root), undefined)
  } finally {
    accepted?.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    await rm(root, { recursive: true, force: true })
  }
})
