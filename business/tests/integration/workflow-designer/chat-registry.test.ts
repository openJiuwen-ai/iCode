// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createChatRegistry, type ChatRegistry, type ChatSessionEntry } from '../../../domain/workflow-designer/src/client/chat-registry.js'
import type { Chat } from '../../../domain/workflow-designer/src/client/chat.js'
import type { ChatPreparation } from '../../../domain/workflow-designer/src/contract.js'

interface FakeOptions {
  usable?: boolean
  streaming?: boolean
  closeGate?: Promise<void>
  prepareGate?: Promise<void>
  failPrepare?: string
}

interface Fake {
  chat: Chat
  calls: string[]
  set(state: { usable?: boolean; streaming?: boolean }): void
}

function fakeChat(sessionId: string, options: FakeOptions = {}): Fake {
  const calls: string[] = []
  let usable = options.usable ?? false
  let streaming = options.streaming ?? false
  let preparing = false
  let problem: string | undefined
  let aborted = false
  let established = false
  let task: Promise<void> = Promise.resolve()
  const chat: Chat = {
    current: () => (established ? { sessionId, resumed: false } : undefined),
    usable: () => usable,
    streaming: () => streaming,
    preparation(): ChatPreparation {
      if (preparing) return { state: 'preparing' }
      if (problem !== undefined) return { state: 'failed', problem }
      return usable ? { state: 'ready', session: { sessionId, resumed: false } } : { state: 'preparing' }
    },
    beginPrepare() {
      calls.push('prepare')
      preparing = true
      problem = undefined
      task = (async () => {
        await options.prepareGate
        if (aborted) { preparing = false; problem = '会话准备已中止'; return }
        if (options.failPrepare !== undefined) { preparing = false; problem = options.failPrepare; return }
        established = true
        usable = true
        preparing = false
      })()
    },
    async awaitPrepare() { await task.catch(() => {}) },
    abortPrepare() { aborted = true },
    async send() { calls.push('send'); return { accepted: true } },
    read() {
      calls.push('read')
      return {
        events: [], cursor: 0, truncated: false, streaming, unknownUpdates: 0, permissions: [], inputs: [],
        ...(established ? { sessionId } : {}),
        preparation: chat.preparation(),
      }
    },
    async stop() { calls.push('stop'); return { stopped: true } },
    async answer() { calls.push('answer'); return { answered: true } },
    async answerInput() { calls.push('answerInput'); return { answered: true } },
    async setMode() { calls.push('setMode'); return {} },
    async close() { calls.push('close'); established = false; usable = false; await options.closeGate },
  }
  return {
    chat, calls,
    set: next => {
      if (next.usable !== undefined) usable = next.usable
      if (next.streaming !== undefined) streaming = next.streaming
    },
  }
}

const entry = (key: string, fake: Fake, notice = ''): ChatSessionEntry => ({ key, cwd: `/tmp/${key}`, chat: fake.chat, notice })

async function settle(registry: ChatRegistry, key: string): Promise<ChatPreparation | undefined> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve))
    let state: ChatPreparation | undefined
    try { state = registry.snapshot(key, 0).preparation } catch { state = undefined }
    if (state === undefined || state.state !== 'preparing') return state
  }
  throw new Error(`script ${key} never finished preparing`)
}

async function settleEntry(registry: ChatRegistry, key: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve))
    try { registry.snapshot(key, 0); return } catch { }
  }
  throw new Error(`script ${key} never got an entry`)
}

const drain = async () => { await new Promise(resolve => setImmediate(resolve)) }

caseTest('one ACP connection per script: each request reaches only its own session', { category: 'unit', reason: 'Sessions are keyed by script now; a request must never be served by another script’s connection, which is the session-misdelivery defect this replaces.' }, async () => {
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({ create: async key => entry(key, (created[key] = fakeChat(`sess-${key}`))) })

  assert.deepEqual(registry.beginPrepare('A'), { state: 'preparing' })
  await settle(registry, 'A')
  registry.beginPrepare('B')
  await settle(registry, 'B')
  assert.equal(registry.snapshot('A', 0).sessionId, 'sess-A')
  assert.equal(registry.snapshot('B', 0).sessionId, 'sess-B')
  assert.notEqual(created.A, created.B, 'each script owns a distinct ACP connection')

  await registry.use('A', chat => chat.send('hi-A'))
  await registry.use('B', chat => chat.send('hi-B'))
  const settled = (fake: Fake) => fake.calls.filter(call => call !== 'read')
  assert.deepEqual(settled(created.A), ['prepare', 'send'])
  assert.deepEqual(settled(created.B), ['prepare', 'send'], 'B must not see A’s prompt')
})

caseTest('a request for a script without a live session fails loudly instead of being forwarded', { category: 'unit', reason: 'Falling back to whatever session happens to be live is exactly the silent cross-talk the reviewer reproduced; an unaddressed script must be an explicit refusal.' }, async () => {
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({ create: async key => entry(key, (created[key] = fakeChat(`sess-${key}`))) })
  registry.beginPrepare('A')
  await settle(registry, 'A')
  created.A.calls.length = 0

  await assert.rejects(registry.use('C', chat => chat.send('x')), /还没准备好/)
  assert.throws(() => registry.snapshot('C', 0), /还没准备好/)
  assert.deepEqual(created.A.calls, [], 'an unprepared script must not borrow the live session')
})

caseTest('reading a script that is still preparing gives a snapshot instead of refusing', { category: 'unit', reason: 'Preparation moved off the host call, so the UI polls session.read from the moment it asks for a session — during the first milliseconds there is no entry at all. Refusing that read would turn a normal in-progress preparation into an error state in the panel.' }, async () => {
  let openGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { openGate = resolve })
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({
    create: async key => { await gate; return entry(key, (created[key] = fakeChat(`sess-${key}`))) },
  })

  assert.deepEqual(registry.beginPrepare('A'), { state: 'preparing' })
  await drain()
  const pending = registry.snapshot('A', 0)
  assert.deepEqual(pending.preparation, { state: 'preparing' }, 'no entry yet: the read still answers, and answers honestly')
  assert.deepEqual(pending.events, [])
  assert.equal(registry.liveCount(), 0, 'the entry really does not exist yet')

  assert.deepEqual(registry.beginPrepare('A'), { state: 'preparing' })

  openGate!()
  await settle(registry, 'A')
  const ready = registry.snapshot('A', 0)
  assert.equal(ready.preparation.state, 'ready')
  assert.equal(ready.sessionId, 'sess-A')
})

caseTest('concurrent prepares for the same script start exactly one ACP process', { category: 'unit', reason: 'Two ACP processes competing for one session trip the engine’s active-session lock; single-flight keeps one process per script even under concurrent calls.' }, async () => {
  let creations = 0
  const registry = createChatRegistry({
    create: async key => { creations += 1; return entry(key, fakeChat(`sess-${key}`)) },
  })
  const first = registry.beginPrepare('A')
  const second = registry.beginPrepare('A')
  assert.deepEqual([first, second], [{ state: 'preparing' }, { state: 'preparing' }])
  await settle(registry, 'A')
  assert.equal(creations, 1)
  assert.equal(registry.liveCount(), 1)
  assert.equal(registry.snapshot('A', 0).preparation.state, 'ready')
})

caseTest('a session whose last turn failed is prepared again instead of being handed back', { category: 'unit', reason: 'Retrying after a failed turn must clear the failure and resume the conversation; handing the errored session back is why the retry button did nothing.' }, async () => {
  const fake = fakeChat('sess-A')
  const registry = createChatRegistry({ create: async key => entry(key, fake) })
  registry.beginPrepare('A')
  await settle(registry, 'A')
  assert.equal(fake.calls.filter(call => call === 'prepare').length, 1)

  fake.set({ usable: false })
  registry.beginPrepare('A')
  await settle(registry, 'A')
  assert.equal(fake.calls.filter(call => call === 'prepare').length, 2, 'the failed session must be re-prepared')
  assert.equal(fake.calls.filter(call => call === 'close').length, 0, 'retrying must reuse the process, not restart it')
})

caseTest('a prepare that fails is reported as failed with its reason instead of staying in progress', { category: 'unit', reason: 'Preparation now runs in the background, so a failure has no rejection to travel on: it must be carried by the read model with the real reason, otherwise a handshake that never comes back would read as an eternal "preparing" and the retry button would never appear.' }, async () => {
  const registry = createChatRegistry({
    create: async key => entry(key, fakeChat('sess-A', { failPrepare: 'ACP 会话进程已退出（code 1）' })),
  })
  registry.beginPrepare('A')
  const failed = await settle(registry, 'A')
  assert.deepEqual(failed, { state: 'failed', problem: 'ACP 会话进程已退出（code 1）' })
  assert.deepEqual(registry.snapshot('A', 0).preparation, { state: 'failed', problem: 'ACP 会话进程已退出（code 1）' })
})

caseTest('a script whose session could not even be created reports the reason instead of being stuck', { category: 'unit', reason: 'Creating a session can fail before any entry exists (engine unavailable, guidance materials not writable). The read path must carry that reason — otherwise the panel would poll "preparing" forever with nothing to show the user.' }, async () => {
  const registry = createChatRegistry({
    create: async key => { throw new Error(`引擎不可用：${key} 的实例检查失败`) },
  })
  registry.beginPrepare('A')
  await drain()
  const failed = await settle(registry, 'A')
  assert.deepEqual(failed, { state: 'failed', problem: '引擎不可用：A 的实例检查失败' })
  assert.deepEqual(registry.snapshot('A', 0).preparation, { state: 'failed', problem: '引擎不可用：A 的实例检查失败' })
  assert.equal(registry.liveCount(), 0)
})

caseTest('releasing a script closes its process and the next prepare opens a fresh one', { category: 'unit', reason: 'Leaving the orchestrator must actually stop the ACP process (the engine holds the session lock until it exits); a later visit must start clean.' }, async () => {
  const first = fakeChat('sess-A')
  let next = first
  const registry = createChatRegistry({ create: async key => entry(key, next) })
  registry.beginPrepare('A')
  await settle(registry, 'A')

  assert.equal(await registry.release('A'), true, 'an idle session is collected')
  assert.ok(first.calls.includes('close'))
  assert.equal(registry.liveCount(), 0)
  await assert.rejects(registry.use('A', chat => chat.send('x')), /还没准备好/)

  const second = fakeChat('sess-A2')
  next = second
  registry.beginPrepare('A')
  await settle(registry, 'A')
  assert.equal(registry.snapshot('A', 0).sessionId, 'sess-A2')
})

caseTest('releasing while a session is still preparing leaves no engine process behind', { category: 'unit', reason: 'Preparation is a background task now, so a release can arrive while the script has no entry yet — the task keeps running and would open an ACP process after the user already left the page (that process would hold the session’s engine lock until idle collection, ten minutes later).' }, async () => {
  let openGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { openGate = resolve })
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({
    create: async key => { await gate; return entry(key, (created[key] = fakeChat(`sess-${key}`))) },
  })

  registry.beginPrepare('A')
  await drain()
  assert.equal(await registry.release('A'), false, 'there is nothing to close yet: the entry does not exist')
  openGate!()
  await settle(registry, 'A')

  assert.equal(registry.liveCount(), 0, 'the entry created after the release must not be left behind')
  assert.ok(created.A.calls.includes('close'), 'the process created after the release is collected')
  assert.throws(() => registry.snapshot('A', 0), /还没准备好/, 'a released script is explicitly not ready again')
})

caseTest('idle sessions are collected once their window passes, and capacity pressure evicts the least recently used', { category: 'unit', reason: 'Every session is a full engine; without idle collection and a bound, opening many scripts would hold that memory forever. Busy sessions must never be collected mid-turn.' }, async () => {
  let now = 1_000
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({
    now: () => now, idleMs: 100, maxLive: 2,
    create: async key => entry(key, (created[key] = fakeChat(`sess-${key}`))),
  })

  registry.beginPrepare('A')
  await settle(registry, 'A')
  now += 50
  registry.beginPrepare('B')
  await settle(registry, 'B')
  now += 50
  registry.beginPrepare('C')
  await settle(registry, 'C')
  assert.equal(registry.liveCount(), 2)
  assert.ok(created.A.calls.includes('close'), 'the least recently used idle session is collected')
  assert.equal(created.B.calls.includes('close'), false)

  created.B.set({ streaming: true })
  created.C.set({ streaming: true })
  now += 1_000
  registry.beginPrepare('D')
  await settle(registry, 'D')
  assert.equal(created.B.calls.includes('close'), false, 'a streaming session is never collected')
  assert.equal(created.C.calls.includes('close'), false, 'a streaming session is never collected')
  assert.equal(registry.liveCount(), 3, 'a busy session may briefly exceed the soft cap rather than be killed mid-turn')
})

caseTest('a session that is still preparing is not collected as if it were idle', { category: 'unit', reason: 'A preparing session holds an ACP process that is mid-handshake; collecting it as idle would kill the very process the user is waiting for, and a wait that had no problem would turn into a failure.' }, async () => {
  let openGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { openGate = resolve })
  let now = 1_000
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({
    now: () => now, idleMs: 100, maxLive: 1,
    create: async key => entry(key, (created[key] = fakeChat(`sess-${key}`, { prepareGate: gate }))),
  })

  registry.beginPrepare('A')
  await settleEntry(registry, 'A')
  now += 10_000
  registry.beginPrepare('B')
  await settleEntry(registry, 'B')

  assert.equal(created.A.calls.includes('close'), false, 'the preparing session is not collected as idle')
  openGate!()
  await settle(registry, 'A')
  assert.equal(registry.snapshot('A', 0).preparation.state, 'ready')
})

caseTest('dispose closes every live session and waits for them', { category: 'unit', reason: 'Uninstall/update must not leave engine processes behind; an orphaned ACP process keeps the engine session lock and blocks that script later.' }, async () => {
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({ create: async key => entry(key, (created[key] = fakeChat(`sess-${key}`))) })
  registry.beginPrepare('A')
  await settle(registry, 'A')
  registry.beginPrepare('B')
  await settle(registry, 'B')

  await registry.closeAll(1_200)
  assert.equal(registry.liveCount(), 0)
  assert.ok(created.A.calls.includes('close'))
  assert.ok(created.B.calls.includes('close'))
})

caseTest('dispose collects a session that is still being created', { category: 'unit', reason: 'Uninstall can arrive while a session is still being created (computing the guidance materials runs an engine command that can outlive a dispose cycle). Leaving that process behind means an orphan holding the engine’s session lock after the plugin is gone.' }, async () => {
  let openGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { openGate = resolve })
  const created: Record<string, Fake> = {}
  const registry = createChatRegistry({
    create: async key => { await gate; return entry(key, (created[key] = fakeChat(`sess-${key}`))) },
  })

  registry.beginPrepare('A')
  await drain()
  const disposing = registry.closeAll(1_200)
  await drain()
  openGate!()
  await disposing

  assert.equal(registry.liveCount(), 0)
  assert.ok(created.A.calls.includes('close'), 'the process created during dispose is still collected')
})

caseTest('leaving mid-turn does not kill the running turn, but dispose still collects it', { category: 'unit', reason: 'Navigating away from the orchestrator must not silently abort a turn the engine is still running (the old single-session behaviour kept it alive); uninstall must still leave nothing behind.' }, async () => {
  const fake = fakeChat('sess-A')
  const registry = createChatRegistry({ create: async key => entry(key, fake) })
  registry.beginPrepare('A')
  await settle(registry, 'A')
  fake.set({ streaming: true })

  assert.equal(await registry.release('A'), false, 'a session running a turn is not collected')
  assert.equal(fake.calls.includes('close'), false, 'the running turn keeps its process')
  assert.equal(registry.liveCount(), 1)

  await registry.closeAll(1_200)
  assert.ok(fake.calls.includes('close'), 'dispose must collect it even mid-turn')
  assert.equal(registry.liveCount(), 0)
})

caseTest('hasLive separates the two false meanings of release: no session at all versus a live one that refused to collapse', {
  category: 'unit',
  reason: 'Review P1: the delete and overwrite-create close-outs read release\'s return value, but a bare false is ambiguous — "there was never a session" (deletion must proceed) versus "a turn started between the streaming check and the release" (deletion must fail). hasLive is the discriminator the dispatch layer relies on, so the registry facts have to hold in exactly those shapes: no entry → false; a usable entry → true; a released entry → false; an entry that is present but unusable → false; and the mid-turn combination — release answers false while hasLive still reports true — is the one the close-out treats as failure, while a never-prepared key answers false/false and must read as "nothing to release".',
}, async () => {
  const fake = fakeChat('sess-A')
  const registry = createChatRegistry({ create: async key => entry(key, fake) })

  assert.equal(registry.hasLive('A'), false, 'no entry yet: nothing is live')
  assert.equal(await registry.release('B'), false, 'a never-prepared key has nothing to release')
  assert.equal(registry.hasLive('B'), false, 'the dispatch layer must read this false/false pair as "no session", not as a refusal')

  registry.beginPrepare('A')
  await settle(registry, 'A')
  assert.equal(registry.hasLive('A'), true, 'a usable entry is live')

  fake.set({ usable: false })
  assert.equal(registry.liveCount(), 1, 'the entry is still indexed')
  assert.equal(registry.hasLive('A'), false, 'an entry whose chat is not usable is not live')

  fake.set({ usable: true })
  assert.equal(await registry.release('A'), true, 'an idle session collapses')
  assert.equal(registry.hasLive('A'), false, 'after the release the entry is gone: not live any more')

  registry.beginPrepare('A')
  await settle(registry, 'A')
  fake.set({ streaming: true })
  assert.equal(await registry.release('A'), false, 'a session running a turn is not collected')
  assert.equal(registry.hasLive('A'), true, 'the mid-turn entry is still live: this false means "busy", not "absent"')
  assert.equal(registry.liveCount(), 1)
  await registry.closeAll(1_200)
})

caseTest('an exclusive guard refuses prepare and use for its key until it is released', {
  category: 'unit',
  reason: 'Review P1: overwrite-create and delete are destructive multi-step actions on one key, and their checks are only meaningful if no concurrent session action can interleave — beginExclusive freezes beginPrepare and use for that key with the verbatim occupation error naming the holder (正被覆盖创建占用／正被删除占用：请稍后重试), the refused send must never reach the chat, snapshot must stay readable (both actions read their busy-check snapshot while holding the guard), and endExclusive must restore prepare immediately plus be idempotent when nothing is held — a leaked guard would refuse that key\'s session forever. The registry is the testable layer for the held window; a channel-level concurrent injection would have to land inside create\'s awaits, which is a nondeterministic race, so the release half is covered over the channel in engine-channel.test.ts.',
}, async () => {
  const fake = fakeChat('sess-k')
  const registry = createChatRegistry({ create: async key => entry(key, fake) })
  registry.beginPrepare('k')
  await settle(registry, 'k')
  const callsBefore = fake.calls.filter(call => call === 'send').length

  registry.beginExclusive('k', '覆盖创建')
  assert.throws(() => registry.beginPrepare('k'), /这个工作流的编排会话正被覆盖创建占用：请稍后重试/, '守卫内的 prepare 被明确拒绝')
  await assert.rejects(
    registry.use('k', chat => chat.send('覆盖创建期间的并发消息')),
    /这个工作流的编排会话正被覆盖创建占用：请稍后重试/,
    '守卫内的 send 被明确拒绝',
  )
  assert.equal(fake.calls.filter(call => call === 'send').length, callsBefore, '被拒绝的 send 根本到不了会话')
  assert.equal(registry.snapshot('k', 0).streaming, false, 'snapshot 不受守卫影响：持有方自己的忙线检查在守卫内读快照')

  assert.throws(() => registry.beginExclusive('k', '删除'), /这个工作流的编排会话正被覆盖创建占用：请稍后重试/, '已占用的键再 seize 必须显式失败，而不是静默换牌')
  await assert.rejects(registry.use('k', chat => chat.send('占用期间的并发消息')), /正被覆盖创建占用/, '守卫仍由原持有者持有')
  registry.endExclusive('k')
  registry.endExclusive('k')

  const restored = registry.beginPrepare('k')
  assert.equal(restored.state, 'ready', 'endExclusive 之后 prepare 立即恢复（幂等：多余的解除是空操作）')
  await registry.closeAll(1_200)
})

caseTest('dispose waits for a release that is already closing the process', { category: 'unit', reason: 'If a release is in flight when the plugin is disposed, closeAll must not return before that process is gone: the host tears this worker down the moment dispose returns.' }, async () => {
  let openGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { openGate = resolve })
  const fake = fakeChat('sess-A', { closeGate: gate })
  const registry = createChatRegistry({ create: async key => entry(key, fake) })
  registry.beginPrepare('A')
  await settle(registry, 'A')

  const releasing = registry.release('A')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registry.liveCount(), 0, 'the entry leaves the index as soon as the release starts')

  let disposed = false
  const disposing = registry.closeAll(1_200).then(() => { disposed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(disposed, false, 'closeAll must wait for the in-flight close, not return early')

  openGate!()
  assert.equal(await releasing, true)
  await disposing
  assert.equal(disposed, true)
})
