// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { requestJson } from '../../../shared/http/http.js'
import { Pool } from '../../../service/business-host/src/database/pg.js'
import { randomUUID } from 'node:crypto'
import { checkedServerRelease } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { checkedPluginSchema } from '../../../shared/plugin-validation/database-schema.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

caseTest('background job declarations require the new explicit host capability', { category: 'unit', reason: 'A legacy host generation must not silently accept a background capability it cannot execute.' }, () => {
  const artifact = { componentId: 'background-contract', featureId: 'background-contract', version: '1.0.0', hostApi: 'server-v4', backgroundJobs: { startAction: 'job.start', statusAction: 'job.status', cancelAction: 'job.cancel', retryAction: 'job.retry' }, entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export {}', 'contract.js': 'export {}' } }
  const bytes = Buffer.from(JSON.stringify(artifact)), release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' })
  checkpoint.throws(() => checkedServerRelease(release, bytes, checkedPluginSchema), /invalid background job declaration/)
})

caseTest('generic authenticated business transport bounds bytes and stalled bodies without business-specific routes', { category: 'unit', reason: 'A synthetic real Worker checks the common HTTP admission, identity, payload ceiling and recovery contract without a domain workflow.', timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-transport-'))
  const app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', authorizerComponentId: 'transport-probe', pg: testPgOptions() })
  const post = (path: string, body: string, token = 'business-session') => fetch(app.url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body })
  const call = (data: string) => requestJson<{ subject: string; size: number; calls: number }>(app.url + '/business/transport-probe/call', {
    method: 'POST', headers: { authorization: 'Bearer business-session', 'content-type': 'application/json' }, body: JSON.stringify({ input: { data, subject: 'forged-owner' } }),
  })
  try {
    const artifact = Buffer.from(JSON.stringify({ componentId: 'transport-probe', featureId: 'transport-probe', version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: {
      'contract.js': 'export {}',
      'server.js': `export const version='1.0.0'; export default function apply(ctx) {
        let calls=0;
        ctx.provide('transport-probe', {version,health:()=>true,
          authorize(request){if(request.credential!=='business-session')throw Object.assign(new Error('invalid business session'),{status:401});return {subject:'real-owner'}},
          call(input,principal){if(!principal)throw Object.assign(new Error('business identity required'),{status:401});return {subject:principal.subject,size:input.data.length,calls:++calls}}
        })
      }`,
    } }))
    const release = describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' })
    const applied = await post('/components/apply', JSON.stringify({ release, artifact: artifact.toString('base64') }), 'management')
    checkpoint.equal(applied.status, 200, await applied.text())
    const large = await call('x'.repeat(2800000))
    checkpoint.equal(large.size, 2800000)
    checkpoint.equal(large.subject, 'real-owner')
    checkpoint.equal(large.calls, 1)
    const oversized = await post('/business/transport-probe/call', JSON.stringify({ input: { data: 'x'.repeat(3 * 1024 * 1024) } }))
    checkpoint.equal(oversized.status, 413); await oversized.body?.cancel()
    const malformed = await post('/business/transport-probe/call', '{broken')
    checkpoint.equal(malformed.status, 400); await malformed.body?.cancel()
    const denied = await post('/business/transport-probe/call', JSON.stringify({ input: { data: '', accessToken: 'business-session' } }), 'management')
    checkpoint.equal(denied.status, 401); await denied.body?.cancel()
    const removed = await post('/components/account-access-server/avatar', '{}', 'management')
    checkpoint.equal(removed.status, 404); await removed.body?.cancel()
    const stalled: ReturnType<typeof request>[] = [], closed: Promise<void>[] = []
    const stall = async () => {
      const arrived = new Promise<void>(resolve => app.server.once('request', () => resolve()))
      const slow = request(app.url + '/business/transport-probe/call', { method: 'POST', headers: { authorization: 'Bearer business-session', 'content-type': 'application/json', 'content-length': '1000000' }, agent: false })
      stalled.push(slow)
      slow.on('error', () => {})
      closed.push(new Promise<void>(resolve => slow.once('close', resolve)))
      slow.write('{"input":{"data":"' + 'x'.repeat(65536))
      await arrived
    }
    for (let index = 0; index < 15; index++) await stall()
    checkpoint.equal((await call('during-stall')).calls, 2, 'an unfinished body must not hold a Worker invocation')
    await stall()
    const busy = await post('/business/transport-probe/call', JSON.stringify({ input: { data: 'x'.repeat(65536) } }))
    checkpoint.equal(busy.status, 429); await busy.body?.cancel()
    checkpoint.equal((await call('small-request')).calls, 3, 'large body capacity must not block ordinary account and control calls')
    await Promise.all(closed)
    for (const slow of stalled) slow.destroy()
    checkpoint.equal((await call('after-stall')).calls, 4, 'rejected and stalled bodies never execute the plugin or poison its Worker')
    checkpoint.equal((await requestJson<{ ok: boolean }>(app.url + '/health')).ok, true)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('declared background jobs reauthenticate every peer and retain the original principal', { category: 'unit', reason: 'Runs real host and Worker transport against PostgreSQL with a synthetic revocable authorizer and declared peer capability.', timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-background-')), app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'host-calls', authorizerComponentId: 'bg-runner', pg: testPgOptions() })
  const ids = [`ok-${randomUUID()}`, `revoked-${randomUUID()}`]
  const post = (path: string, input: unknown, token: string) => fetch(app.url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input) })
  const call = async (input: unknown, token = 'session') => { const response = await post('/business/bg-runner/call', { input }, token); const body = await response.json() as Record<string, unknown>; if (!response.ok) throw Object.assign(new Error(String(body.error)), { status: response.status }); return body as Record<string, any> }
  const install = async (artifact: Record<string, unknown>) => { const bytes = Buffer.from(JSON.stringify(artifact)), release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }); const response = await post('/components/apply', { release, artifact: bytes.toString('base64') }, 'management'); checkpoint.equal(response.status, 200, await response.text()) }
  try {
    await install({ componentId: 'bg-peer', featureId: 'bg-peer', version: '1.0.0', hostApi: 'server-v2', pluginScope: { layer: 'business', id: 'peer' }, peerActions: ['probe'], entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}', 'server.js': `export const version='1.0.0';export default ctx=>ctx.provide('bg-peer',{version,health:()=>true,call:async(input,principal)=>({subject:principal.subject})})` } })
    await install({ componentId: 'bg-runner', featureId: 'bg-runner', version: '1.0.0', hostApi: 'server-v5', pluginScope: { layer: 'business', id: 'runner' }, dependencies: [{ componentId: 'bg-peer', range: '>=1.0.0-0 <2.0.0-0', actions: ['probe'] }], backgroundJobs: { startAction: 'job.start', statusAction: 'job.status', cancelAction: 'job.cancel', retryAction: 'job.retry' }, entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}', 'server.js': `export const version='1.0.0';export default ctx=>{let revoked=false,started='';ctx.provide('bg-runner',{version,health:()=>true,authorize(r){if(r.credential==='session'&&revoked)throw Object.assign(new Error('revoked'),{status:401});if(!['session','admin','visitor'].includes(r.credential))throw Object.assign(new Error('denied'),{status:401});return {subject:r.credential==='visitor'?'other':'actor'}},call(input){if(input.action==='revoke'){revoked=true;return {ok:true}}if(input.action==='inspect')return {started};return {jobId:input.jobId}},async background(input,principal,peer,signal){started=input.jobId;if(input.jobId.startsWith('revoked-'))await new Promise((resolve,reject)=>{const t=setTimeout(resolve,500);signal.addEventListener('abort',()=>{clearTimeout(t);reject(new Error('aborted'))},{once:true})});const result=await peer('bg-peer',{action:'probe'});if(result.subject!==principal.subject)throw new Error('wrong principal');return {more:false}}})}` } })
    await call({ action: 'job.start', jobId: ids[0] })
    let state = ''
    for (let i = 0; i < 60; i++) { state = (await call({ action: 'job.status', jobId: ids[0] })).background.state; if (state === 'complete') break; await new Promise(resolve => setTimeout(resolve, 100)) }
    checkpoint.equal(state, 'complete')
    await checkpoint.rejects(call({ action: 'job.status', jobId: ids[0] }, 'visitor'), (error: unknown) => (error as { status?: number }).status === 404)
    await call({ action: 'job.start', jobId: ids[1] })
    for (let i = 0; i < 60 && (await call({ action: 'inspect' })).started !== ids[1]; i++) await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.equal((await call({ action: 'inspect' })).started, ids[1]); await call({ action: 'revoke' })
    for (let i = 0; i < 60; i++) { state = (await call({ action: 'job.status', jobId: ids[1] }, 'admin')).background.state; if (state === 'failed') break; await new Promise(resolve => setTimeout(resolve, 100)) }
    checkpoint.equal(state, 'failed'); checkpoint.equal((await call({ action: 'job.status', jobId: ids[1] }, 'admin')).background.failure, 'authorization-revoked')
    await call({ action: 'job.retry', jobId: ids[1] }, 'admin')
    for (let i = 0; i < 60; i++) { state = (await call({ action: 'job.status', jobId: ids[1] }, 'admin')).background.state; if (state === 'complete') break; await new Promise(resolve => setTimeout(resolve, 100)) }
    checkpoint.equal(state, 'complete')
    checkpoint.equal((await call({ action: 'job.retry', jobId: ids[1] }, 'admin')).background.state, 'complete')
  } finally {
    await app.close(); const pool = new Pool({ connectionString: testPgOptions().url, max: 1 }); try { await pool.query('DELETE FROM service_host.service_background_jobs WHERE job_id=ANY($1::text[])', [ids]) } finally { await pool.end() }; await rm(root, { recursive: true, force: true })
  }
})

caseTest('business-host trims redundant telemetry on fast OK calls while preserving errors, slow calls, and traced chains', {
  category: 'trace-contract',
  reason: 'Verifies business-host telemetry de-noising: fast untraced OK HTTP business calls emit <= 3 records total without service.http.request or nested lifecycle noise, fast /health stays quiet, and errors, slow calls, and traced callers retain full evidence.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'service-telemetry-denoise-'))
  const records: TelemetryRecord[] = []
  const app = await createBusinessHost({
    dataDir: root,
    token: 'management',
    callToken: 'calls',
    authorizerComponentId: 'denoise-probe',
    pg: testPgOptions(),
    recordTelemetry: record => records.push(record),
  })
  try {
    const artifact = Buffer.from(JSON.stringify({
      componentId: 'denoise-probe',
      featureId: 'denoise-probe',
      version: '1.0.0',
      hostApi: 'server-v2',
      entry: 'server.js',
      contract: 'contract.js',
      files: {
        'contract.js': 'export {}',
        'server.js': `export const version='1.0.0'; export default function apply(ctx) {
          ctx.provide('denoise-probe', { version, health: () => true,
            authorize(request) { if (request.credential !== 'ok-session') throw Object.assign(new Error('denied'), { status: 401 }); return { subject: 'actor' } },
            async call(input) {
              if (input?.slowMs) await new Promise(resolve => setTimeout(resolve, input.slowMs))
              if (input?.fail) throw Object.assign(new Error('plugin boom'), { status: 500 })
              return { ok: true }
            },
          })
        }`,
      },
    }))
    const release = describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' })
    const applied = await fetch(`${app.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: artifact.toString('base64') }),
    })
    checkpoint.equal(applied.status, 200, await applied.text())

    records.length = 0
    const health = await fetch(`${app.url}/health`)
    checkpoint.equal(health.status, 200)
    await health.text()
    checkpoint.equal(records.length, 0, 'fast untraced /health must emit 0 telemetry records')

    const okResponse = await fetch(`${app.url}/business/denoise-probe/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer ok-session', 'content-type': 'application/json' },
      body: JSON.stringify({ input: { fail: false } }),
    })
    checkpoint.equal(okResponse.status, 200)
    await okResponse.text()
    const okRecords = records.splice(0)
    checkpoint.ok(okRecords.length <= 3, `expected fast untraced OK business call to emit <= 3 telemetry records, got ${okRecords.length}: ${okRecords.map(record => `${record.kind}:${record.name}`).join(', ')}`)
    const okSpanNames = okRecords.filter(record => record.kind === 'span').map(record => record.name)
    checkpoint.equal(okSpanNames.includes('service.http.request'), false, 'fast untraced OK business call should skip service.http.request span')
    checkpoint.ok(okSpanNames.includes('business.request'))
    checkpoint.ok(okSpanNames.includes('service.business.call'))
    const okEvents = okRecords.filter(record => record.kind === 'event')
    checkpoint.equal(okEvents.length, 0, 'fast untraced OK business call should omit redundant lifecycle events')

    const traceId = '1'.repeat(32)
    const parentSpanId = '2'.repeat(16)
    const tracedResponse = await fetch(`${app.url}/business/denoise-probe/call`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ok-session',
        'content-type': 'application/json',
        traceparent: `00-${traceId}-${parentSpanId}-01`,
      },
      body: JSON.stringify({ input: { fail: false } }),
    })
    checkpoint.equal(tracedResponse.status, 200)
    await tracedResponse.text()
    const tracedRecords = records.splice(0)
    const tracedSpanNames = tracedRecords.filter(record => record.kind === 'span' && record.traceId === traceId).map(record => record.name)
    checkpoint.ok(tracedSpanNames.includes('service.http.request'), 'traced business call must preserve service.http.request span')
    checkpoint.ok(tracedSpanNames.includes('business.request'), 'traced business call must preserve business.request span')
    checkpoint.ok(tracedSpanNames.includes('service.business.call'), 'traced business call must preserve service.business.call span')
    checkpoint.ok(tracedRecords.some(record => record.kind === 'event' && record.name === 'http.request.result' && record.traceId === traceId && record.attributes?.['http.response.status_code'] === 200))

    const slowResponse = await fetch(`${app.url}/business/denoise-probe/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer ok-session', 'content-type': 'application/json' },
      body: JSON.stringify({ input: { slowMs: 1_050 } }),
    })
    checkpoint.equal(slowResponse.status, 200)
    await slowResponse.text()
    const slowRecords = records.splice(0)
    checkpoint.ok(slowRecords.some(record => record.kind === 'event' && record.name === 'http.request.result' && record.attributes?.outcome === 'slow'), 'slow untraced business call must emit slow http.request.result event')
    checkpoint.ok(slowRecords.some(record => record.kind === 'event' && record.name === 'operation.completed' && record.attributes?.name === 'business.request'), 'slow business call must emit business.request operation.completed')
    checkpoint.ok(slowRecords.some(record => record.kind === 'event' && record.name === 'operation.completed' && record.attributes?.name === 'service.business.call'), 'slow business call must emit service.business.call operation.completed')

    const errResponse = await fetch(`${app.url}/business/denoise-probe/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer ok-session', 'content-type': 'application/json' },
      body: JSON.stringify({ input: { fail: true } }),
    })
    checkpoint.equal(errResponse.status, 500)
    await errResponse.text()
    const errRecords = records.splice(0)
    const errFailedEvents = errRecords.filter(record => record.kind === 'event' && record.name === 'operation.failed')
    checkpoint.ok(errFailedEvents.length >= 2, `expected full failure lifecycle events on error, got ${errFailedEvents.length}`)
    checkpoint.ok(errRecords.some(record => record.kind === 'event' && record.name === 'http.request.result' && record.status === 'error'), 'error business call must emit error http.request.result event')
    checkpoint.ok(errRecords.length > okRecords.length, `expected error call (${errRecords.length}) to retain richer lifecycle details than fast OK call (${okRecords.length})`)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
