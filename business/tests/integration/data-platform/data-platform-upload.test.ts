// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backoffMsFor, EVIDENCE_BACKOFF_CAP_MS, EVIDENCE_BACKOFF_BASE_MS, MAX_EVIDENCE_UNIT_ATTEMPTS, MAX_UNIT_ATTEMPTS } from '../../../../business/domain/data-platform/src/contract.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { BODY_CONCURRENCY, Transport } from '../../../../business/domain/data-platform/src/client/transport.js'
import type { ObjectFetch } from '../../../../business/domain/data-platform/src/client/body-transport.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


const logger = { info() {}, warn() {}, error() {} }

const makeStore = async (root: string): Promise<LocalStore> => {
  const dataDir = join(root, 'data')
  const store = new LocalStore({ dataDir, logger, clientVersion: 'test' })
  await store.initialize()
  await mkdir(join(dataDir, 'state'), { recursive: true })
  return store
}

const blob = (bytes: number, seed: number) => {
  const value = Buffer.alloc(bytes, seed)
  return { sha256: createHash('sha256').update(value).digest('hex'), bytes: value }
}

const enqueueBody = async (store: LocalStore, body: { sha256: string; bytes: Buffer }, key: string): Promise<void> => {
  await store.enqueue([{
    kind: 'event_batch' as const,
    idempotencyKey: `${key}:${body.sha256}`,
    sessionId: 'sess-1',
    createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    payload: JSON.stringify({ schema: 'event-batch/1.0', sessionId: 'sess-1' }),
    blobs: [body],
  }])
}

type VerifyScript = 'verified' | 'missing' | 'mismatch' | 'unknown'

export interface FakeObjectRecord {
  begins: Array<Array<{ sha256: string; sizeBytes: number; channel?: string }>>
  verifies: Array<Array<{ uploadId: string; sha256: string; etag?: string }>>
  puts: number
}

const makeObjectServer = (options: { verifyScript?: VerifyScript[]; stored?: Set<string>; beginDelayMs?: number } = {}) => {
  const record: FakeObjectRecord = { begins: [], verifies: [], puts: 0 }
  let created = 0
  const call: CallClientPlugin = async (_plugin, envelope) => {
    const { input } = envelope as { input: Record<string, unknown> & { action: string } }
    if (options.beginDelayMs) await new Promise(resolve => setTimeout(resolve, options.beginDelayMs))
    switch (input.action) {
      case 'object.begin': {
        const objects = input.objects as Array<{ sha256: string; sizeBytes: number; channel?: string }>
        record.begins.push(objects)
        return {
          items: objects.map(item => options.stored?.has(item.sha256)
            ? { sha256: item.sha256, status: 'stored' }
            : {
              sha256: item.sha256, status: 'ticket', uploadId: `u-${++created}`, expiresAt: new Date(Date.now() + 300_000).toISOString(),
              ticket: {
                key: `t/default/o/${item.sha256.slice(0, 2)}/${item.sha256}`,
                url: `https://fake-obs.invalid/upload?key=${encodeURIComponent(item.sha256)}&size=${item.sizeBytes}`,
                method: 'POST', headers: {},
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
                successStatuses: [201],
                body: { kind: 'multipart-form', fields: { key: `t/default/o/${item.sha256.slice(0, 2)}/${item.sha256}`, policy: 'fake-policy-not-a-secret' }, fileField: 'file' },
              },
            }),
        }
      }
      case 'object.verify': {
        const round = record.verifies.length
        const script = options.verifyScript?.[round] ?? 'verified'
        record.verifies.push(input.items as Array<{ uploadId: string; sha256: string; etag?: string }>)
        return {
          items: (input.items as Array<{ sha256: string }>).map(item => script === 'verified'
            ? { sha256: item.sha256, status: 'verified', sizeBytes: 1, changeTag: 'fake-change-tag' }
            : script === 'missing'
              ? { sha256: item.sha256, status: 'missing' }
              : script === 'mismatch'
                ? { sha256: item.sha256, status: 'mismatch', expectedSize: 12345, actualSize: 999, expectedEtag: 'etag-expected', actualEtag: 'etag-actual' }
                : { sha256: item.sha256, status: 'unknown' }),
        }
      }
      default:
        record.puts += 1
        return { outcome: 'stored' }
    }
  }
  return { call, record }
}

const makeFetch = (options: { status?: number; failFirst?: number; alwaysFail?: boolean; delayMs?: number } = {}) => {
  const calls: Array<{ url: string; method?: string; headers?: Record<string, string>; body: unknown }> = []
  let inFlight = 0
  let maxInFlight = 0
  const fetch: ObjectFetch = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body })
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs))
      if (options.alwaysFail || (options.failFirst && calls.length <= options.failFirst)) throw new Error('fake network failure')
      return new Response(null, { status: options.status ?? 201, headers: { etag: 'fake-etag-1' } })
    } finally {
      inFlight -= 1
    }
  }
  return { fetch, calls, maxInFlight: () => maxInFlight }
}

caseTest('a session or event ownership conflict in a successful envelope is terminal and never acknowledged', {
  category: 'unit', reason: 'Exercises transport result classification with an isolated queue and a fake business channel.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-conflict-'))
  try {
    const store = await makeStore(root)
    await store.enqueue((['session', 'event_batch'] as const).map(kind => ({
      kind, idempotencyKey: kind, sessionId: 'opaque', createdAt: new Date().toISOString(), payload: '{"sessionId":"opaque"}',
    })))
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server' })
    const outcome = await transport.upload(async () => ({ outcome: 'conflict' }), await store.claim(10), 30_000)
    checkpoint.deepEqual(outcome.acknowledged, [])
    checkpoint.deepEqual(outcome.retry, [])
    checkpoint.deepEqual(outcome.terminal.map(item => item.state), ['conflict', 'conflict'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the same body is uploaded once even when many event pages reference it', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const shared = blob(1024, 7)
    await store.enqueue(Array.from({ length: 4 }, (_, index) => ({
      kind: 'event_batch' as const,
      idempotencyKey: `event-batch:page-${index}:${shared.sha256}`,
      sessionId: 'sess-1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      payload: JSON.stringify({ schema: 'event-batch/1.0', sessionId: 'sess-1', pageIndex: index }),
      blobs: [shared],
    })))
    const { call, record } = makeObjectServer()
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 4, '全部单元都应确认')
    checkpoint.equal(record.begins.length, 1, '同一正文只 begin 一次')
    checkpoint.deepEqual(record.begins[0]!.map(item => item.sha256), [shared.sha256], 'begin 按内容寻址去重（跨单元）')
    checkpoint.equal(record.begins[0]![0]!.sizeBytes, shared.bytes.length, 'begin 必须声明本地暂存的真实长度')
    checkpoint.equal(record.begins[0]![0]!.channel, 'event_batch', 'channel 登记首个上传意图的类型')
    checkpoint.equal(observed.calls.length, 1, '同一正文只直传一次')
    checkpoint.equal(record.verifies.length, 1, '同一正文只 verify 一次')
    checkpoint.equal(record.verifies[0]![0]!.etag, 'fake-etag-1', '直传捕获的 etag 响应头要传给 verify 比对')
    checkpoint.equal(record.puts, 4, '每个单元各自登记索引（正文先行，索引后发）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the direct upload posts the ticket form verbatim with the file appended last and no manual content-type', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(2048, 3)
    await enqueueBody(store, body, 'event-batch:form')
    const { call } = makeObjectServer()
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1)
    checkpoint.equal(observed.calls.length, 1)
    const init = observed.calls[0]!
    checkpoint.equal(init.method, 'POST', '票据声明 POST 表单直传')
    checkpoint.equal(
      Object.keys(init.headers ?? {}).find(name => name.toLowerCase() === 'content-type'), undefined,
      '绝不手动设置 multipart Content-Type（boundary 由 fetch 生成）',
    )
    checkpoint.ok(init.body instanceof FormData, '表单票据必须以 FormData 直传')
    const form = init.body as FormData
    checkpoint.equal(form.get('key'), `t/default/o/${body.sha256.slice(0, 2)}/${body.sha256}`, '票据 fields 按 Object.entries 原样逐项 append')
    checkpoint.equal(form.get('policy'), 'fake-policy-not-a-secret', 'policy 字段原样提交，不解读')
    const entries = [...form.entries()]
    checkpoint.equal(entries[entries.length - 1]![0], 'file', 'file 字段必须最后追加')
    const file = form.get('file')
    checkpoint.ok(file instanceof Blob && file.size === body.bytes.length, 'file 即本地暂存的正文字节')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('bodies upload concurrently but bounded, and every transfer arrives', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const bodies = [blob(512, 1), blob(512, 2), blob(512, 3)]
    for (const [index, body] of bodies.entries()) await enqueueBody(store, body, `event-batch:multi-${index}`)
    const { call, record } = makeObjectServer()
    const observed = makeFetch({ delayMs: 25 })
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 3)
    checkpoint.equal(observed.calls.length, 3, '每个正文各自直传一次')
    checkpoint.equal(record.begins.length, 1, '三个正文一批 begin（≤ OBJECT_BATCH_LIMIT）')
    checkpoint.ok(observed.maxInFlight() > 1, `正文直传必须并发（观测到最大在途 ${observed.maxInFlight()}）`)
    checkpoint.ok(observed.maxInFlight() <= BODY_CONCURRENCY, `并发必须有界（观测到最大在途 ${observed.maxInFlight()}）`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a transfer whose status is outside successStatuses is rejected and never reaches verify or the index action', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 5)
    await enqueueBody(store, body, 'event-batch:bad-status')
    const { call, record } = makeObjectServer()
    const observed = makeFetch({ status: 200 })
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 0, '成功码不符不得确认该单元')
    checkpoint.equal(record.verifies.length, 0, '直传未成功不得 verify')
    checkpoint.equal(record.puts, 0, '正文未确认不得发送索引动作（不产生「有索引无原文」）')
    checkpoint.equal(outcome.retry.length, 1, '单元按可重试退回队列')
    checkpoint.match(outcome.retry[0].reason, /HTTP 200，期望 201/, '失败原因必须点名成功码校验')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failed transfer retries on the same ticket while it is still valid', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 9)
    await enqueueBody(store, body, 'event-batch:retry-ticket')
    const { call, record } = makeObjectServer()
    const observed = makeFetch({ failFirst: 1 })
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1, '票据内重试成功后单元确认')
    checkpoint.equal(observed.calls.length, 2, '同一直传了两次（失败 + 重试）')
    checkpoint.equal(observed.calls[0].url, observed.calls[1].url, '重试必须复用同一票据 URL')
    checkpoint.equal(record.begins.length, 1, '票据未过期不得重新 begin')
    checkpoint.equal(record.verifies.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a verify miss restarts from begin and still reaches verified', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 11)
    await enqueueBody(store, body, 'event-batch:missing-restart')
    const { call, record } = makeObjectServer({ verifyScript: ['missing', 'verified'] })
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1, 'missing 重走后单元确认')
    checkpoint.equal(record.begins.length, 2, 'missing 消耗一轮：两轮各 begin 一次')
    checkpoint.equal(observed.calls.length, 2, '两轮各直传一次')
    checkpoint.equal(record.verifies.length, 2, '两轮各 verify 一次')
    checkpoint.equal(record.puts, 1, '索引动作只在 verify 通过后发送一次')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a verify answer of unknown re-begins on the next round instead of failing the body terminally', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(2048, 12)
    await enqueueBody(store, body, 'event-batch:unknown-restart')
    const { call, record } = makeObjectServer({ verifyScript: ['unknown', 'verified'] })
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1, 'unknown 重走后单元确认')
    checkpoint.equal(outcome.terminal.length, 0, 'unknown 不得进终态（可自愈的登记漂移，不是内容不符）')
    checkpoint.equal(record.begins.length, 2, 'unknown 消耗一轮：两轮各 begin 一次')
    checkpoint.equal(record.verifies.length, 2, '两轮各 verify 一次')
    checkpoint.equal(record.puts, 1, '索引动作只在 verify 通过后发送一次')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a verify mismatch is a terminal failure and the body is never re-uploaded', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(12345, 13)
    await enqueueBody(store, body, 'event-batch:mismatch')
    const { call, record } = makeObjectServer({ verifyScript: ['mismatch'] })
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 0, 'mismatch 不得确认该单元')
    checkpoint.equal(outcome.terminal.length, 1, 'mismatch 是显式终态')
    checkpoint.equal(outcome.terminal[0].state, 'failed')
    checkpoint.match(outcome.terminal[0].reason, /期望 12345 字节，实际 999 字节/, '终态原因必须给出期望 vs 实际')
    checkpoint.match(outcome.terminal[0].reason, /etag-expected.*etag-actual/, 'etag 差异也要可见')
    checkpoint.equal(observed.calls.length, 1, 'mismatch 之后不得自动重传')
    checkpoint.equal(record.puts, 0, '终态单元不得发送索引动作')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a body the server already stores skips the direct transfer entirely', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(4096, 15)
    await enqueueBody(store, body, 'event-batch:stored')
    const { call, record } = makeObjectServer({ stored: new Set([body.sha256]) })
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1)
    checkpoint.equal(observed.calls.length, 0, '服务端 stored 短路：不再直传')
    checkpoint.equal(record.verifies.length, 0, 'stored 短路不需要 verify')
    checkpoint.equal(record.puts, 1, '索引动作照常发送')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an object superseded by an index overwrite is re-begun on the next round and revived instead of failing the unit', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 23)
    await enqueueBody(store, body, 'event-batch:first')
    const states = new Map<string, 'pending' | 'verified' | 'superseded'>()
    const stored = new Set<string>()
    const inner = makeObjectServer({ stored })
    const call: CallClientPlugin = async (pluginId, envelope) => {
      const { input } = envelope as { input: { action: string } }
      if (input.action === 'object.begin') {
        if (states.get(body.sha256) === 'superseded') { states.set(body.sha256, 'verified'); stored.add(body.sha256) }
        else if (states.get(body.sha256) === undefined) states.set(body.sha256, 'pending')
      }
      if (input.action === 'object.verify') states.set(body.sha256, 'verified')
      if (input.action.endsWith('.put') && states.get(body.sha256) !== 'verified') {
        throw Object.assign(new Error(`object-not-registered: ${body.sha256}`), { status: 400 })
      }
      return await inner.call(pluginId, envelope)
    }
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const first = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(first.acknowledged.length, 1, '第一轮直传后确认')

    states.set(body.sha256, 'superseded')
    await enqueueBody(store, body, 'event-batch:second')
    const second = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(second.acknowledged.length, 1, '汰换后的对象重新 begin 即转回 verified，索引动作照常确认')
    checkpoint.equal(second.terminal.length, 0, '不得因为跨轮缓存跳过 begin 而撞上 400 object-not-registered')
    checkpoint.equal(inner.record.begins.length, 2, '第二轮必须重新 begin（票据与对象状态不跨轮缓存）')
    checkpoint.equal(observed.calls.length, 1, '服务端 stat 复核命中：转正的对象不重传')
    checkpoint.equal(inner.record.puts, 2, '两轮各发送一次索引动作')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a round whose budget is exhausted before the first transfer defers the unit and resumes next round', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 17)
    await enqueueBody(store, body, 'event-batch:budget')
    const { call, record } = makeObjectServer({ beginDelayMs: 80 })
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const first = await transport.upload(call, await store.claim(10), 30)
    checkpoint.equal(first.acknowledged.length, 0, '预算耗尽就不得确认该单元')
    checkpoint.equal(first.retry.length, 1, '超预算的单元退回队列')
    checkpoint.match(first.retry[0].reason, /预算耗尽/, '退回原因必须是预算耗尽')
    checkpoint.equal(observed.calls.length, 0, '预算耗尽不得开始直传')
    checkpoint.equal(record.puts, 0, '未确认正文不得发送索引动作')

    await store.release(first.retry.map(item => item.unitId), first.retry[0].reason, new Date(Date.now() - 1_000).toISOString())
    const second = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(second.acknowledged.length, 1, '下一轮重新 begin 后确认')
    checkpoint.equal(record.begins.length, 2, '两轮各 begin 一次（票据与对象状态不持久化）')
    checkpoint.equal(observed.calls.length, 1)
    checkpoint.equal(record.puts, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a locally missing staged blob fails the referencing unit terminally without any server call', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const body = blob(1024, 19)
    await enqueueBody(store, body, 'event-batch:missing-blob')
    const { rmSync } = await import('node:fs')
    rmSync(store.blobPath(body.sha256))
    const { call, record } = makeObjectServer()
    const observed = makeFetch()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: observed.fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 0)
    checkpoint.equal(outcome.terminal.length, 1, '本地暂存缺失是终态失败（重试无法找回字节）')
    checkpoint.match(outcome.terminal[0].reason, /本地正文暂存缺失/)
    checkpoint.equal(record.begins.length, 0, '本地缺失不发 object.begin')
    checkpoint.equal(record.puts, 0, '不得发送索引动作')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('failed units back off before being retried and eventually reach a terminal state', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    await store.enqueue([{
      kind: 'session' as const,
      idempotencyKey: 'session:sess-1:0:hash',
      sessionId: 'sess-1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      payload: JSON.stringify({ schema: 'session/1.0', sessionId: 'sess-1' }),
    }])
    const [id] = (await store.claim(10)).map(unit => unit.unitId)
    checkpoint.equal(store.unit(id)?.attempts, 1, '认领即计数一次尝试')

    const until = new Date(Date.now() + 60_000).toISOString()
    await store.release([id], '服务端暂时不可用', until)
    checkpoint.equal(store.unit(id)?.nextAttemptAt, until, '退回时写入退避到期时间')
    checkpoint.equal((await store.claim(10)).length, 0, '退避未到期不得再认领')

    await store.release([id], '服务端暂时不可用', new Date(Date.now() - 1_000).toISOString())
    checkpoint.equal((await store.claim(10)).length, 1, '到期后可再次认领')
    checkpoint.equal(store.unit(id)?.attempts, 2, '再次认领继续累加尝试次数')

    await store.discard([id], '重试上限后仍未成功')
    checkpoint.equal(store.counts().dropped, 1, '超过上限进终态 dropped（留计数）')
    checkpoint.equal(store.unit(id)?.droppedReason, '重试上限后仍未成功', '终态必须带原因')
    checkpoint.equal(await store.retry([id]), 1)
    checkpoint.equal((await store.claim(1))[0]?.attempts, 1, '人工重试重新获得完整预算')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('backoff grows exponentially and is capped', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(backoffMsFor(1), 2_000)
  checkpoint.equal(backoffMsFor(2), 4_000)
  checkpoint.equal(backoffMsFor(3), 8_000)
  checkpoint.equal(backoffMsFor(20), 300_000, '退避封顶')
  checkpoint.equal(backoffMsFor(1, 'evidence'), EVIDENCE_BACKOFF_BASE_MS, '证据渠道使用长退避')
  checkpoint.equal(backoffMsFor(20, 'evidence'), EVIDENCE_BACKOFF_CAP_MS, '证据渠道按独立上限封顶')
  checkpoint.ok(MAX_UNIT_ATTEMPTS >= 5, '重试上限必须给长时间故障留出余量')
})

caseTest('an in-flight unit is recovered on restart while a state this build does not know is refused', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    await enqueueBody(store, blob(512, 21), 'event-batch:recovery')
    const [claimed] = await store.claim(1)
    checkpoint.equal(claimed!.state, 'sending', '认领即进入在途态')

    const restarted = await makeStore(root)
    checkpoint.equal(restarted.state().storage, 'ok', '在途状态是可恢复的，不是结构损坏')
    checkpoint.equal(restarted.counts().prepared, 1, '崩溃恢复把在途单元交回待上报')

    const unitFile = join(root, 'data', 'queue', 'units', 'session', `${claimed!.unitId}.json`)
    const stored = JSON.parse(await readFile(unitFile, 'utf8')) as Record<string, unknown>
    await writeFile(unitFile, JSON.stringify({ ...stored, state: 'staging' }))
    const third = await makeStore(root)
    checkpoint.equal(third.state().storage, 'corrupt', '取值集之外的 state 显式失败')
    checkpoint.match(third.state().corruption ?? '', /unknown state: staging/, '损坏原因必须点名该状态')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session and evidence channels preserve separate counts and claims across restarts', {
  category: 'unit',
  reason: 'The store must restore each channel independently, including in-flight deliveries and distinct retry budgets.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-'))
  try {
    const store = await makeStore(root)
    const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString()
    const { accepted } = await store.enqueue([
      { kind: 'session', idempotencyKey: 'session:channel-split', sessionId: 'sess-1', createdAt, payload: '{"schema":"session/1.0","sessionId":"sess-1"}' },
      { kind: 'workspace_state', idempotencyKey: 'workspace-state:channel-split', createdAt, payload: '{"schema":"workspace-state/1.0"}', channel: 'evidence' },
    ])
    const sessionUnit = accepted.find(unit => unit.kind === 'session')!
    const evidenceUnit = accepted.find(unit => unit.kind === 'workspace_state')!
    checkpoint.equal(sessionUnit.channel ?? 'session', 'session', '未标渠道的单元按会话渠道落盘')
    checkpoint.equal(evidenceUnit.channel, 'evidence')

    const sessionFile = join(root, 'data', 'queue', 'units', 'session', `${sessionUnit.unitId}.json`)
    const evidenceFile = join(root, 'data', 'queue', 'units', 'evidence', `${evidenceUnit.unitId}.json`)
    checkpoint.match(await readFile(sessionFile, 'utf8'), new RegExp(sessionUnit.unitId), '会话单元落在 queue/units/session')
    checkpoint.match(await readFile(evidenceFile, 'utf8'), new RegExp(evidenceUnit.unitId), '证据单元落在 queue/units/evidence')

    const split = store.channelCounts()
    checkpoint.equal(split.session.prepared, 1)
    checkpoint.equal(split.evidence.prepared, 1)
    checkpoint.equal(store.counts().prepared, 2, '合并计数仍保留过渡投影')
    checkpoint.deepEqual((await store.claim(10, 'evidence')).map(unit => unit.unitId), [evidenceUnit.unitId], '证据渠道只认自己的单元')
    checkpoint.equal(MAX_EVIDENCE_UNIT_ATTEMPTS, 6, '证据渠道有独立的（更紧的）重试上限')

    const restarted = await makeStore(root)
    checkpoint.deepEqual(restarted.channelCounts(), split)
    checkpoint.deepEqual((await restarted.claim(10, 'session')).map(unit => unit.unitId), [sessionUnit.unitId])
    checkpoint.deepEqual((await restarted.claim(10, 'evidence')).map(unit => unit.unitId), [evidenceUnit.unitId])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ObsUploadError preserves underlying network cause and sanitized origin without leaking ticket query secrets', {
  category: 'unit',
  reason: 'Regression for opaque "fetch failed" diagnostics: uploadWithTicket and BodyTransport must retain cause.code, cause.message, and sanitized target origin while stripping query tokens and signatures.',
}, async () => {
  const { ObsUploadError, uploadWithTicket } = await import('../../../../business/domain/data-platform/src/client/upload-ticket.js')
  const makeTicket = (url: string) => ({
    key: 't/default/o/ab/abcd',
    url,
    method: 'PUT' as const,
    headers: { 'content-type': 'application/octet-stream' },
    body: { kind: 'raw' as const },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    successStatuses: [200],
  })

  const econnCause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:45840'), { code: 'ECONNREFUSED' })
  const econnError = new TypeError('fetch failed', { cause: econnCause })
  await checkpoint.rejects(
    uploadWithTicket(
      makeTicket('http://127.0.0.1:45840/storage/transfer?store=store-1&access=payload.TOP_SECRET_SIGNATURE'),
      new Uint8Array([1, 2, 3]),
      async () => { throw econnError },
      5_000,
    ),
    error => {
      checkpoint.ok(error instanceof ObsUploadError)
      checkpoint.equal((error as Error).cause, econnError)
      checkpoint.match(error.message, /fetch failed/)
      checkpoint.match(error.message, /origin=http:\/\/127\.0\.0\.1:45840/)
      checkpoint.match(error.message, /ECONNREFUSED/)
      checkpoint.doesNotMatch(error.message, /TOP_SECRET_SIGNATURE|access=|store=/)
      return true
    },
  )

  const certCause = Object.assign(new Error('certificate has expired at https://obs.internal.example/bucket?Signature=LEAKED_SIG'), { code: 'CERT_HAS_EXPIRED' })
  await checkpoint.rejects(
    uploadWithTicket(
      makeTicket('https://obs.internal.example/bucket/key?AccessKeyId=AK&Signature=LEAKED_SIG'),
      new Uint8Array([4, 5]),
      async () => { throw new TypeError('fetch failed', { cause: certCause }) },
      5_000,
    ),
    error => {
      checkpoint.ok(error instanceof ObsUploadError)
      checkpoint.match(error.message, /origin=https:\/\/obs\.internal\.example/)
      checkpoint.match(error.message, /CERT_HAS_EXPIRED/)
      checkpoint.match(error.message, /certificate has expired/)
      checkpoint.doesNotMatch(error.message, /LEAKED_SIG|Signature=|AccessKeyId=/)
      return true
    },
  )

  const dualStackCause = Object.assign(
    new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:46840'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED ::1:46840'), { code: 'ECONNREFUSED' }),
    ], ''),
    { code: 'ECONNREFUSED' },
  )
  await checkpoint.rejects(
    uploadWithTicket(
      makeTicket('http://localhost:46840/storage/transfer?store=s&access=SECRET_TOKEN'),
      new Uint8Array([6]),
      async () => { throw new TypeError('fetch failed', { cause: dualStackCause }) },
      5_000,
    ),
    error => {
      checkpoint.ok(error instanceof ObsUploadError)
      checkpoint.match(error.message, /origin=http:\/\/localhost:46840/)
      checkpoint.match(error.message, /ECONNREFUSED/)
      checkpoint.match(error.message, /127\.0\.0\.1:46840/)
      checkpoint.doesNotMatch(error.message, /SECRET_TOKEN/)
      return true
    },
  )

  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-upload-cause-'))
  try {
    const store = await makeStore(root)
    const body = blob(128, 33)
    await enqueueBody(store, body, 'event-batch:cause-propagation')
    const { call } = makeObjectServer()
    const enotfound = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND fake-obs.invalid'), { code: 'ENOTFOUND' }),
    })
    const transport = new Transport({
      store,
      logger,
      serverComponentId: 'data-platform-server',
      fetchImpl: async () => { throw enotfound },
    })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.retry.length, 1)
    checkpoint.match(outcome.retry[0]!.reason, /origin=https:\/\/fake-obs\.invalid/)
    checkpoint.match(outcome.retry[0]!.reason, /ENOTFOUND/)
    checkpoint.doesNotMatch(outcome.retry[0]!.reason, /key=|size=/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
