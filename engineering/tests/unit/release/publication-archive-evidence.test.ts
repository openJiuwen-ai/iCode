// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicationRoutes } from '../../../release/src/routes/publication.js'
import { signedArchiveUrl } from '../../../release/src/artifact-archive.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import assert from 'node:assert/strict'
import { caseTest, type Flow } from '../../../testing/flow-test.js'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { archivePublicationEvidence } from '../../../release/src/publication-archive-evidence.js'
import { readCatalogArchive } from '../../../release/src/npm-catalog-records.js'
import { readPublicationEvidence } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/publication-evidence.cjs'
import { sha256 } from '../../../release/src/releases.js'
import type { MainCandidate } from '../../../release/contracts/main-candidate.js'
import { execFileSync } from 'node:child_process'

caseTest('publication evidence retains original source and verification bytes once and rejects changed or missing archives', {
  category: 'unit', reason: 'Real immutable npm storage verifies evidence identity, same-batch reuse, archive loss and corruption; the fixture is not production admission.',
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow)
  try {
    const sourceCommit = 'a'.repeat(40), combination = { id: 'b'.repeat(64), operationKey: 'c'.repeat(64) }
    const checks = { runId: 12, attempt: 1, workflowSha: sourceCommit }
    const unit = { key: 'check:fixture', platform: 'linux', fingerprint: 'd'.repeat(64) }
    const report = { schema: 1, protocol: 11, status: 'passed', gateScope: 'main-prepublication',
      identity: { head: sourceCommit, run: checks.runId, attempt: checks.attempt }, missingOrFailed: [], requiredUnits: [unit],
      results: { 'linux:check:fixture': { status: 'passed', complete: true, fingerprint: unit.fingerprint, scenarios: [] } } }
    const files = { 'checks.json': Buffer.from(JSON.stringify(report)),
      'plan.json': Buffer.from(JSON.stringify({ sourceCommit, operationKey: combination.operationKey })),
      'receipt.json': Buffer.from(JSON.stringify({ runId: 13, attempt: 2, combination })),
      'source.tar.gz': Buffer.alloc(2 * 1024 * 1024 + 37, 7) }
    const candidate = { sourceCommit, checks, combination,
      publication: { runId: 13, attempt: 2, workflowSha: sourceCommit, planSha256: sha256(files['plan.json']), receiptSha256: sha256(files['receipt.json']) },
      catalog: { reference: { registry: fixture.config.registry } } } as Omit<MainCandidate, 'id' | 'evidence'>
    const evidence = await archivePublicationEvidence(fixture.config, candidate, files)
    assert.deepEqual(await archivePublicationEvidence(fixture.config, candidate, files), evidence, 'identical source and checks reuse exact immutable npm references')
    const complete = { ...candidate, id: 'e'.repeat(64), evidence } as MainCandidate
    const read = (id: string, reference: typeof evidence.reference) => readCatalogArchive(fixture.config, id, reference)
    assert.deepEqual(await readPublicationEvidence(complete, read), files)
    const reusedPlan = { sourceCommit, operationKey: '1'.repeat(64), existingCombinationId: combination.id }
    const reusedFiles = { ...files, 'plan.json': Buffer.from(JSON.stringify(reusedPlan)) }
    const reusedCandidate = { ...candidate, publication: { ...candidate.publication, planSha256: sha256(reusedFiles['plan.json']) } }
    const reusedEvidence = await archivePublicationEvidence(fixture.config, reusedCandidate, reusedFiles)
    assert.deepEqual(await readPublicationEvidence({ ...reusedCandidate, id: 'f'.repeat(64), evidence: reusedEvidence }, read), reusedFiles,
      'a reused combination is identified by existingCombinationId, not the new publication operationKey')
    const wrongPlan = { ...reusedPlan, existingCombinationId: 'f'.repeat(64) }
    const wrongFiles = { ...reusedFiles, 'plan.json': Buffer.from(JSON.stringify(wrongPlan)) }
    await assert.rejects(archivePublicationEvidence(fixture.config,
      { ...reusedCandidate, publication: { ...reusedCandidate.publication, planSha256: sha256(wrongFiles['plan.json']) } }, wrongFiles), /identity differs/)
    await assert.rejects(readPublicationEvidence(complete, async () => { throw new Error('missing archived source') }), /missing archived source/)
    await assert.rejects(readPublicationEvidence(complete, async (id, reference) => Buffer.concat([await read(id, reference), Buffer.from('changed')])), /digest differs/)
    await assert.rejects(readPublicationEvidence({ ...complete, publication: { ...complete.publication, attempt: 3 } }, read), /identity or inventory/)
    await assert.rejects(archivePublicationEvidence(fixture.config, candidate, { ...files, 'plan.json': Buffer.from('{}') }), /original plan or receipt/)
    const incomplete = { ...report, results: {} }
    await assert.rejects(archivePublicationEvidence(fixture.config, candidate, { ...files, 'checks.json': Buffer.from(JSON.stringify(incomplete)) }), /missing or incomplete/)
    await assert.rejects(archivePublicationEvidence(fixture.config, candidate, { ...files,
      'checks.json': Buffer.from(JSON.stringify({ ...report, identity: { ...report.identity, head: 'f'.repeat(40) } })) }), /original necessary plan/)
    await assert.rejects(archivePublicationEvidence(fixture.config, candidate, { ...files,
      'checks.json': Buffer.from(JSON.stringify({ ...report, inputCatalog: { version: 1, files: [], manifests: {} },
        requiredUnits: [{ ...unit, inputsRef: 'f'.repeat(64), conditions: {} }] })) }), /Missing or ambiguous input manifest reference/)
    const measured = JSON.parse(execFileSync('python3', ['-c', `
import json,sys
sys.path.insert(0,'engineering/testing')
import evidence_inputs as codec
report=json.load(sys.stdin)
inputs={f'engineering/release/source-{index:04}.ts':'a'*64 for index in range(1100)}
state={'inputs':inputs,'conditions':{'platform':'linux'}}
fingerprint=codec.input_state_digest(state)
report['requiredUnits']=[{'key':f'check:fixture-{index}','platform':'linux','fingerprint':fingerprint,**state} for index in range(377)]
report['results']={f"linux:{unit['key']}":{'status':'passed','complete':True,'fingerprint':fingerprint,'inputState':state} for unit in report['requiredUnits']}
logical=len(json.dumps(report,separators=(',',':')).encode())
wire=json.dumps(codec.encode(report),separators=(',',':'))
print(json.dumps({'logicalBytes':logical,'wire':wire}))
`], { input: JSON.stringify(report), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })) as { logicalBytes: number; wire: string }
    assert.ok(measured.logicalBytes > 32 * 1024 * 1024)
    assert.ok(Buffer.byteLength(measured.wire) < 1024 * 1024)
    const compactFiles = { ...files, 'checks.json': Buffer.from(measured.wire) }
    const compactRef = await archivePublicationEvidence(fixture.config, candidate, compactFiles)
    assert.deepEqual((await readPublicationEvidence({ ...complete, evidence: compactRef }, read))['checks.json'], compactFiles['checks.json'],
      '377 shared input manifests retain their exact compact wire proof without raising the 32 MiB evidence limit')
  } finally { await fixture.close() }
})

caseTest('signed SHA artifact HTTP downloads resume a persisted prefix with exact single-range responses and retain capability checks', {
  category: 'unit', reason: 'Exercises the production publication HTTP route and streaming file transport over loopback with a controlled verified-artifact port; registry publication and export integrity have separate business coverage.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-range-')), file = join(root, 'artifact'), partial = join(root, 'partial')
  const telemetry = setupTelemetry({ serviceName: 'artifact-range-contract' })
  const bytes = Buffer.alloc(4 * 1024 * 1024)
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251
  const digest = sha256(bytes), signingKey = 'r'.repeat(43), path = `/artifacts/sha256/${digest}`
  const exports: Array<{ digest: string; publicOnly: boolean }> = [], failures: unknown[] = []
  let exportedDigest = digest
  const route = createPublicationRoutes({ deploymentEnvironment: 'test', archiveSigningKey: signingKey,
    npmRegistry: { registry: 'http://127.0.0.1:1', cache: join(root, 'unused-registry-cache'), observe: telemetry.observe }, withStore: work => work(), sessionForAdmin: () => { throw new Error('download must not use an admin session') }, catalogCommitted() {},
    artifacts: { async npmDownload(requested, publicOnly) { exports.push({ digest: requested, publicOnly }); if (requested !== digest) throw new HttpError(404, 'published artifact not found'); return { file, url: path, digest: exportedDigest } } } })
  const server = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://127.0.0.1')).then(() => {
      if (!response.headersSent) response.writeHead(404).end()
    }, error => {
      if (response.destroyed) { failures.push(error); return }
      if (response.headersSent) { response.destroy(error); return }
      response.writeHead(error instanceof HttpError ? error.status : 500).end()
    })
  })
  try {
    await writeFile(file, bytes)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = `http://127.0.0.1:${address.port}`, capability = signedArchiveUrl(origin, signingKey, path)
    const first = await fetch(capability)
    assert.equal(first.status, 200); assert.equal(first.headers.get('content-length'), String(bytes.length))
    assert.equal(first.headers.get('accept-ranges'), 'bytes'); assert.equal(first.headers.get('etag'), `"${digest}"`)
    assert.equal(first.headers.get('content-range'), null)
    const reader = first.body!.getReader(), prefix = await reader.read()
    assert.ok(prefix.value?.length && prefix.value.length < bytes.length)
    const output = await open(partial, 'wx', 0o600)
    try { await output.writeFile(prefix.value); await output.sync() } finally { await output.close() }
    await reader.cancel(); reader.releaseLock()
    const retained = await readFile(partial)
    assert.deepEqual(retained, bytes.subarray(0, retained.length))
    const renewed = signedArchiveUrl(origin, signingKey, path, Date.now() + 1000)
    const resumed = await fetch(renewed, { headers: { range: `bytes=${retained.length}-`, 'if-range': first.headers.get('etag')! } })
    assert.equal(resumed.status, 206)
    assert.equal(resumed.headers.get('content-range'), `bytes ${retained.length}-${bytes.length - 1}/${bytes.length}`)
    assert.equal(resumed.headers.get('content-length'), String(bytes.length - retained.length))
    const resumedFile = await open(partial, 'a'), remainder = resumed.body!.getReader()
    try {
      for (;;) { const next = await remainder.read(); if (next.done) break; await resumedFile.writeFile(next.value) }
      await resumedFile.sync()
    } finally { remainder.releaseLock(); await resumedFile.close() }
    assert.equal(sha256(await readFile(partial)), digest, 'the interrupted public download reconstructs the complete immutable artifact')
    for (const [range, start, end] of [['bytes=17-39', 17, 39], ['bytes=-31', bytes.length - 31, bytes.length - 1], [`bytes=${bytes.length - 9}-${bytes.length + 30}`, bytes.length - 9, bytes.length - 1]] as const) {
      const response = await fetch(capability, { headers: { range } })
      assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`)
      assert.equal(response.headers.get('content-length'), String(end - start + 1)); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(start, end + 1))
    }
    for (const range of [`bytes=${bytes.length}-`, 'bytes=9-3', 'bytes=-0', 'bytes=-', 'bytes=0-1,4-5', 'items=0-1', 'bytes=9007199254740992-']) {
      const response = await fetch(capability, { headers: { range } })
      assert.equal(response.status, 416, range); assert.equal(response.headers.get('content-range'), `bytes */${bytes.length}`)
      assert.equal(response.headers.get('content-length'), '0'); assert.equal((await response.arrayBuffer()).byteLength, 0)
    }
    for (const validator of [`"${'0'.repeat(64)}"`, `W/"${digest}"`, new Date().toUTCString()]) {
      const response = await fetch(capability, { headers: { range: 'bytes=99-', 'if-range': validator } })
      assert.equal(response.status, 200); assert.equal(response.headers.get('content-range'), null)
      assert.equal(response.headers.get('content-length'), String(bytes.length)); assert.equal(sha256(Buffer.from(await response.arrayBuffer())), digest)
    }
    const beforeRejected = exports.length
    const tampered = new URL(capability); tampered.searchParams.set('md5', 'x'.repeat(22))
    const expired = signedArchiveUrl(origin, signingKey, path, Date.now() - 10 * 60_000)
    for (const url of [origin + path, tampered.href, expired]) {
      const response = await fetch(url, { headers: { range: 'bytes=17-' } })
      assert.equal(response.status, 403); assert.equal((await response.arrayBuffer()).byteLength, 0)
    }
    assert.equal(exports.length, beforeRejected, 'Range cannot reach the artifact loader without a valid capability')
    const other = new URL(signedArchiveUrl(origin, signingKey, `/artifacts/sha256/${'0'.repeat(64)}`))
    const missing = await fetch(other, { headers: { range: 'bytes=17-' } }); assert.equal(missing.status, 404); await missing.arrayBuffer()
    const publicDownload = await fetch(`${origin}/client-artifacts/sha256/${digest}`, { headers: { range: 'bytes=0-7' } })
    assert.equal(publicDownload.status, 206); assert.deepEqual(Buffer.from(await publicDownload.arrayBuffer()), bytes.subarray(0, 8))
    assert.deepEqual(exports.at(-1), { digest, publicOnly: true }, 'public downloads retain their independent loader allowlist')
    exportedDigest = '0'.repeat(64)
    const changedIdentity = await fetch(capability, { headers: { range: 'bytes=0-7' } })
    assert.equal(changedIdentity.status, 500); await changedIdentity.arrayBuffer()
    assert.ok(failures.every(error => (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE'), 'only the deliberately interrupted first response may fail after headers')
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections(); await closed
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
