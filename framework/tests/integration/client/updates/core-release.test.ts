// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCore } from '../../../../client/core/src/runtime.js'
import { packSampleBundle } from '../../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import { sha256, signRelease } from '../../../../../engineering/release/src/releases.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

flowTest('Core verifies releases, preserves committed versions on failure, retries and cancels disconnected downloads', { category: 'business',  timeout: 10_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-release-'))
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, { name: 'core.local_api', componentId: 'client-core', terminal: 'ok', checkpoints: {
    committed: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
  } })
  await observed.checkpoint('committed', async (checkpoint: Assertions) => {
  const keys = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const artifacts = new Map<string, Buffer>()
  for (const version of ['1.0.0', '2.0.0']) artifacts.set(version, Buffer.from(JSON.stringify(await packSampleBundle(version, join(root, `${version}.json`)))))
  let mode: 'ok' | 'unavailable' | 'hanging' = 'ok'
  let requests = 0
  let entered!: () => void
  let closed!: () => void
  const downloading = new Promise<void>(resolve => { entered = resolve })
  const cancelled = new Promise<void>(resolve => { closed = resolve })
  const source = createServer((request, response) => {
    requests++
    if (mode === 'unavailable') { response.writeHead(503); return response.end() }
    if (mode === 'hanging') {
      response.once('close', closed)
      response.write('partial')
      entered()
      return
    }
    response.end(artifacts.get(request.url!.slice(1)))
  })
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(source.address() as { port: number }).port}`
  const core = await startCore({ port: 0, credential: 'release-secret', dataDir: root, extensionPublicKey: keys.publicKey, recordTelemetry: record => records.push(record) })
  const endpoint = `http://127.0.0.1:${core.port}/api/bundles/release`
  const release = (version: string) => {
    const digest = sha256(artifacts.get(version)!)
    return { componentId: 'sample-tool-management', version, artifact: `${origin}/${version}`, sha256: digest,
      signature: signRelease(keys.privateKey, 'sample-tool-management', version, digest), hostApi: '2', publisher: 'test' }
  }
  const post = (body: unknown, signal?: AbortSignal) => {
    const headers = { authorization: 'Bearer release-secret', 'content-type': 'application/json' }
    traceHeaders(headers)
    return fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal })
  }
  const inventory = () => readFile(join(root, 'native-inventory.json'), 'utf8')
  try {
    checkpoint.equal((await fetch(endpoint, { method: 'POST', body: JSON.stringify(release('1.0.0')) })).status, 401)
    checkpoint.equal(requests, 0)
    checkpoint.equal((await post({ ...release('1.0.0'), artifact: 'file:///outside' })).status, 400)
    checkpoint.equal(requests, 0)
    checkpoint.equal((await observed.run(() => post(release('1.0.0')))).status, 200)
    const original = await inventory()
    mode = 'unavailable'
    checkpoint.equal((await post(release('2.0.0'))).status, 503)
    checkpoint.equal(await inventory(), original)
    mode = 'ok'
    checkpoint.equal((await post(release('2.0.0'))).status, 200)
    const updated = await inventory()
    checkpoint.equal(JSON.parse(updated)[0].previous.manifest.version, '1.0.0')
    const incomplete = await packSampleBundle('3.0.0', join(root, '3.0.0.json'))
    delete incomplete.files[incomplete.manifest.business]
    artifacts.set('3.0.0', Buffer.from(JSON.stringify(incomplete)))
    checkpoint.equal((await post(release('3.0.0'))).status, 400, 'a missing declared file is a permanent artifact rejection')
    checkpoint.equal(await inventory(), updated)
    mode = 'hanging'
    const abort = new AbortController()
    const pending = checkpoint.rejects(post(release('1.0.0'), abort.signal), /abort/i)
    await downloading
    const duringDownload = await fetch(`http://127.0.0.1:${core.port}/api/bundles/sample-tool-management/call`, {
      method: 'POST', headers: { authorization: 'Bearer release-secret', 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'still-active' }),
    })
    checkpoint.equal(duringDownload.status, 200, 'preparing a candidate must not block calls to the active version')
    checkpoint.equal((await duringDownload.json()).result.version, '2.0.0')
    checkpoint.equal(await inventory(), updated)
    abort.abort()
    await Promise.all([pending, cancelled])
    mode = 'ok'
    checkpoint.equal((await post(release('2.0.0'))).status, 200, 'cancelled download must release the lifecycle queue')
    checkpoint.equal(await inventory(), updated)
    await checkpoint.rejects(readdir(join(root, 'native-downloads')), { code: 'ENOENT' }, 'direct archiving must not create temporary native-downloads directories')
    checkpoint.deepEqual((await readdir(join(root, 'native-artifacts'))).filter(entry => entry.startsWith('.')), [], 'completed and cancelled preparation must not retain hidden archive staging directories')
  } finally {
    await core.close()
    await closeTestServer(source)
    await rm(root, { recursive: true, force: true })
  }
  })
})
