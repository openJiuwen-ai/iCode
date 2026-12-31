// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { Transport } from '../../../../business/domain/data-platform/src/client/transport.js'
import type { ObjectFetch } from '../../../../business/domain/data-platform/src/client/body-transport.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import type { FlushResult, StatusProjection } from '../../../../business/domain/data-platform/src/contract.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


const logger = { info() {}, warn() {}, error() {} }

const blob = (bytes: number, seed: number) => {
  const value = Buffer.alloc(bytes, seed)
  return { sha256: createHash('sha256').update(value).digest('hex'), bytes: value }
}

const makeStore = async (root: string): Promise<LocalStore> => {
  const dataDir = join(root, 'data')
  const store = new LocalStore({ dataDir, logger, clientVersion: 'test' })
  await store.initialize()
  await mkdir(join(dataDir, 'state'), { recursive: true })
  return store
}

const allFiles = async (directory: string, prefix = ''): Promise<Array<{ path: string; contents: string }>> => {
  const files: Array<{ path: string; contents: string }> = []
  for (const name of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, name.name)
    if (name.isDirectory()) files.push(...await allFiles(path, `${prefix}${name.name}/`))
    else files.push({ path: `${prefix}${name.name}`, contents: await readFile(path, 'utf8') })
  }
  return files
}

const makeObjectServer = () => {
  const record = { begins: 0, verifies: 0, puts: 0 }
  let created = 0
  const call: CallClientPlugin = async (_plugin, envelope) => {
    const { input } = envelope as { input: Record<string, unknown> & { action: string } }
    switch (input.action) {
      case 'object.begin': {
        record.begins += 1
        const objects = input.objects as Array<{ sha256: string; sizeBytes: number }>
        return {
          items: objects.map(item => ({
            sha256: item.sha256, status: 'ticket', uploadId: `u-${++created}`,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            ticket: {
              key: `t/default/o/${item.sha256.slice(0, 2)}/${item.sha256}`,
              url: `https://fake-obs.invalid/upload?key=${encodeURIComponent(item.sha256)}&size=${item.sizeBytes}`,
              method: 'POST', headers: {},
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              successStatuses: [201],
              body: { kind: 'multipart-form', fields: { key: `t/default/o/${item.sha256.slice(0, 2)}/${item.sha256}`, policy: 'fake-policy-not-a-secret' }, fileField: 'file' },
            },
          })),
        }
      }
      case 'object.verify': {
        record.verifies += 1
        return { items: (input.items as Array<{ sha256: string }>).map(item => ({ sha256: item.sha256, status: 'verified', sizeBytes: 1, changeTag: 'fake-change-tag' })) }
      }
      default:
        record.puts += 1
        return { outcome: 'stored' }
    }
  }
  const fetch: ObjectFetch = async () => new Response(null, { status: 201, headers: { etag: 'fake-etag-1' } })
  return { call, fetch, record }
}

caseTest('upload tickets and object states are never persisted to the data dir', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-body-'))
  try {
    const store = await makeStore(root)
    const body = blob(4096, 21)
    await store.enqueue([{
      kind: 'event_batch' as const,
      idempotencyKey: `event-batch:ticketless:${body.sha256}`,
      sessionId: 'sess-1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      payload: JSON.stringify({ schema: 'event-batch/1.0', sessionId: 'sess-1' }),
      blobs: [body],
    }])
    const { call, fetch, record } = makeObjectServer()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server', fetchImpl: fetch })
    const outcome = await transport.upload(call, await store.claim(10), 30_000)
    checkpoint.equal(outcome.acknowledged.length, 1, '直传链路先走通')
    checkpoint.equal(record.puts, 1)

    const files = await allFiles(join(root, 'data'))
    checkpoint.ok(files.length > 0, 'dataDir 必须有队列与暂存文件（否则断言空转）')
    for (const file of files) {
      checkpoint.equal(file.contents.includes('fake-obs.invalid'), false, `票据 URL 不得落盘：${file.path}`)
      checkpoint.equal(file.contents.includes('fake-policy-not-a-secret'), false, `票据 policy 不得落盘：${file.path}`)
      checkpoint.equal(file.contents.includes('u-1'), false, `uploadId 不得落盘：${file.path}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


interface ProvidedService {
  version: string
  health(): unknown
  call(input: unknown, callPlugin?: CallClientPlugin): Promise<unknown>
}

function fakeContext(onProvide: (service: ProvidedService) => void): { context: Context; dispose: () => void } {
  const loggerStub = { info: () => {}, warn: () => {}, error: () => {} }
  const disposers: Array<() => void> = []
  const context = {
    logger: () => loggerStub,
    provide: (_id: string, value: ProvidedService) => { onProvide(value) },
    observe: {
      run: async (_name: string, _attributes: unknown, body: (operation: { event: () => void; result: () => void }) => unknown) =>
        body({ event: () => {}, result: () => {} }),
      event: () => {},
    },
    effect: (register: () => (() => void) | void) => {
      const dispose = register()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  } as unknown as Context
  return { context, dispose: () => { for (const dispose of disposers.splice(0)) dispose() } }
}

const accountAccess: CallClientPlugin = async (pluginId, input) => {
  if (pluginId !== 'account-access') throw new Error(`unexpected plugin call: ${pluginId}`)
  const action = (input as { action?: unknown } | undefined)?.action
  if (action === 'status') return { account: { signedIn: true } }
  if (action === 'request-identity') return { contractVersion: 1, subject: 'body-test', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  throw new Error(`unexpected account-access action: ${String(action)}`)
}

const SESSION = 'aaaaaaaa-1111-2222-3333-444444444444'
const DIRECTORY = 'aaaa11112222'

async function startHarness(): Promise<{ root: string; service: ProvidedService; dispose: () => void }> {
  const root = await mkdtemp(join(tmpdir(), 'icode-body-discipline-'))
  let service: ProvidedService | undefined
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
  ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub hook handler for tests\n'
  const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
  const host = fakeContext(value => { service = value })
  await dataPlatformClient(host.context, {
    dataDir: join(root, 'core'), businessUrl: 'https://hub.example.invalid',
  } as ClientPluginConfig)
  if (!service) throw new Error('plugin did not provide its service')
  return { root, service, dispose: host.dispose }
}

caseTest('a drain round with zero progress and no reason records an explicit error instead of staying silent', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await mkdir(join(sessionsRoot, DIRECTORY), { recursive: true })
    await writeFile(join(sessionsRoot, DIRECTORY, 'session.json'), JSON.stringify({
      meta: { session_id: SESSION, schema_version: 1, title: SESSION, message_count: 0, created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T10:00:00.000000+08:00' },
      state: { turn_counter: 0, total_session_tokens: 0, messages: [] },
    }))
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    await service.call({ action: 'collection.configure', sessionsRoot }, accountAccess)

    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async () => ({
      failures: [], captured: [SESSION],
      units: [{
        kind: 'session' as const,
        idempotencyKey: `session:${SESSION}:0:${'a'.repeat(64)}`,
        sessionId: SESSION,
        createdAt: new Date().toISOString(),
        payload: JSON.stringify({ schema: 'session/1.0', sessionId: SESSION, contentHash: 'a'.repeat(64) }),
      }],
      sessions: 1,
      repositories: 0,
    }))
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) => ({
      outcome: 'nothing-pending' as const, acknowledged: [], retry: [], terminal: [], pending: units.length,
    }))

    const result = await service.call({ action: 'flush' }, accountAccess) as FlushResult
    checkpoint.equal(result.uploaded, 0, '本轮零进展')
    checkpoint.equal(result.pending > 0, true, '队列里仍有待上报单元（不是没有待办）')
    checkpoint.match(result.lastError ?? '', /上行无进展/, '必须给出显式归因而不是静默')

    const status = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.match(status.lastError ?? '', /上行无进展/, '状态投影必须能看到零进展的显式错误')
    checkpoint.equal(status.drain, 'trigger-only', '未提供受管后台调用（config.dependencies）时后台调度必须显式不可用')
    const managed = status.dependencies.find(entry => entry.id === 'managed-flush')
    checkpoint.ok(managed, '依赖面板必须有 managed-flush 条目')
    checkpoint.equal(managed!.availability, 'unavailable', '受管后台调用缺失必须显式可见')
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a flush round without a configured collection scope is a steady state, not an upload failure', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async () => {
  const { root, service, dispose } = await startHarness()
  try {
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)

    const result = await service.call({ action: 'flush' }, accountAccess) as FlushResult
    checkpoint.equal(result.outcome, 'nothing-pending', '队列没有待上报单元时结果是 nothing-pending，不是 blocked')
    checkpoint.equal(result.uploaded, 0)
    checkpoint.equal(result.lastError, undefined, '采集范围未配置不得被记成上行失败（lastError）')

    const status = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.equal(status.capture, 'unconfigured', '未配置采集范围必须在状态投影里可见')
    checkpoint.equal(status.lastError, undefined, '后台/手动 flush 都不得把 unconfigured 写进持久 lastError（否则页面常驻误导性失败横幅）')

  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the background drain is scheduled only when the managed background call is provided', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-body-background-'))
  let service: ProvidedService | undefined
  const backgroundCalls: unknown[] = []
  const host = fakeContext(value => { service = value })
  try {
    ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
    ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub hook handler for tests\n'
    const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
    await dataPlatformClient(host.context, {
      dataDir: join(root, 'core'), businessUrl: 'https://hub.example.invalid',
      dependencies: { call: async (target: string, input: unknown) => {
        backgroundCalls.push({ target, input })
        if (target === 'account-access' && (input as { action?: string })?.action === 'status') return { account: { signedIn: true } }
        throw new Error('unexpected background call')
      } },
    } as unknown as ClientPluginConfig)
    if (!service) throw new Error('plugin did not provide its service')
    const status = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.equal(status.drain, 'scheduled', '受管后台调用已提供时 drain 必须是 scheduled')
    const managed = status.dependencies.find(entry => entry.id === 'managed-flush')
    checkpoint.equal(managed!.availability, 'available', 'managed-flush 依赖必须反映后台调度可用')
    checkpoint.equal(backgroundCalls.length, 0, 'status 命令本身不得占用后台通道（首拍在 60s+抖动之后）')
  } finally {
    host.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('re-enabling collection consent drops the stale consent-gate failure instead of leaving a false upload banner', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process: a background round records the consent gate while consent is off, and enabling consent must remove that exact stale reason without inventing an upload success.',
}, async () => {
  const { root, service, dispose } = await startHarness()
  try {
    await service.call({ action: 'consent.set', enabled: false }, accountAccess)
    const blocked = await service.call({ action: 'flush' }, accountAccess) as FlushResult
    checkpoint.equal(blocked.outcome, 'blocked')
    checkpoint.equal(blocked.blockedBy, 'consent')
    const before = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.match(before.lastError ?? '', /采集授权未开启/, '授权关闭时状态投影如实给出阻塞原因')

    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    const after = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.equal(after.consent.enabled, true)
    checkpoint.equal(after.lastError, undefined, '授权门重新打开后不得继续显示“上报失败：采集授权未开启”')
    checkpoint.equal(after.lastSuccessAt, before.lastSuccessAt, '清掉旧阻塞原因不等于一次成功，lastSuccessAt 不动')
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})
