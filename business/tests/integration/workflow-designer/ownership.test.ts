// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { acquireStateOwnership } from '../../../domain/workflow-designer/src/client/ownership.js'
import { createScriptsStore } from '../../../domain/workflow-designer/src/client/scripts-store.js'


const COMPONENT = 'workflow-designer'

async function temporary(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `wd-ownership-${label}-`)))
}

const lockPath = (dir: string): string => join(dir, 'ownership.lock')

async function seedLock(dir: string, fields: { componentId?: string; hostname?: string; ageMs?: number } = {}): Promise<{ token: string }> {
  const record = {
    token: randomUUID(), pid: 999_999, hostname: fields.hostname ?? hostname(),
    componentId: fields.componentId ?? COMPONENT, acquiredAt: new Date().toISOString(),
  }
  await writeFile(lockPath(dir), `${JSON.stringify(record)}\n`)
  if (fields.ageMs) {
    const stamp = new Date(Date.now() - fields.ageMs)
    await utimes(lockPath(dir), stamp, stamp)
  }
  return { token: record.token }
}

caseTest('ownership: the first acquisition holds the lease and release frees it for the next generation', { category: 'unit', reason: 'The lease is the single-writer fact that the handover depends on: a fresh data directory must yield to its first owner, and release must hand it over so a successor can acquire it — otherwise an update would either corrupt state or wedge the new generation forever.' }, async () => {
  const dir = await temporary('first')
  try {
    const a = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000 })
    await a.attempt()
    assert.equal(a.held(), true, 'the first generation owns a fresh data directory')

    const b = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000 })
    await b.attempt()
    assert.equal(b.held(), false, 'a successor must not take over while the first still holds the lease')

    await a.release()
    await b.ready
    assert.equal(b.held(), true, 'release must hand the lease to the waiting successor')
    await b.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: a live predecessor lease is not preempted and the successor waits for release', { category: 'unit', reason: 'Client plugins run as worker threads of one process, so the successor shares a PID with its predecessor; liveness must come from the heartbeat freshness, not from the PID, or the candidate would start writing over the state its still-running predecessor owns.' }, async () => {
  const dir = await temporary('handover')
  try {
    const a = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000 })
    await a.attempt()
    assert.equal(a.held(), true)

    const b = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 2_000 })
    await b.attempt()
    assert.equal(b.held(), false)

    const raced = await Promise.race([b.ready.then(() => 'acquired'), delay(400).then(() => 'waiting')])
    assert.equal(raced, 'waiting', 'a live predecessor must not be preempted even though both share a PID')

    await a.release()
    await b.ready
    assert.equal(b.held(), true, 'the successor acquires only after the predecessor releases')
    await b.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: a stale lease left by a crashed generation is recovered and reported', { category: 'unit', reason: 'A host crash or an unrun dispose can leave a lock file behind; recovering it is only legitimate once its heartbeat has demonstrably expired, and the recovery must be reported rather than silent — an unreported takeover hides a real crash from the operator.' }, async () => {
  const dir = await temporary('stale')
  try {
    await seedLock(dir, { ageMs: 60_000 })
    const problems: string[] = []
    const owner = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, leaseMs: 8_000, heartbeatMs: 1_000, acquireTimeoutMs: 2_000, onProblem: message => { problems.push(message) } })
    await owner.attempt()
    assert.equal(owner.held(), true, 'an expired lease is recoverable')
    assert.ok(problems.some(message => /stale/.test(message)), 'recovering a stale lock must be reported')
    await owner.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: a foreign component or another host is refused instead of being silently adopted', { category: 'unit', reason: 'The lock files are identified by component and host: adopting another component\'s store or a shared data directory would corrupt unrelated state, so the mismatch must fail loudly.' }, async () => {
  const dir = await temporary('foreign')
  try {
    await seedLock(dir, { componentId: 'someone-else' })
    const foreignComponent = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 500 })
    await assert.rejects(foreignComponent.attempt(), /belongs to component someone-else/)

    await rm(lockPath(dir), { force: true })
    await seedLock(dir, { hostname: 'another-host' })
    const foreignHost = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 500 })
    await assert.rejects(foreignHost.attempt(), /belongs to host another-host/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: the heartbeat refreshes the lease without killing the holder', { category: 'unit', reason: 'The heartbeat is the only thing keeping the lease fresh, and it refreshes through its own file handle: on a platform where setting timestamps through a read-only handle is refused (Windows EPERM futime) the very first tick would mark the holder failed, and "failure" is never cleared — every later write would then be refused as "ownership unavailable". The lease must survive its own heartbeats everywhere.' }, async () => {
  const dir = await temporary('heartbeat')
  try {
    const problems: string[] = []
    const owner = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, heartbeatMs: 50, leaseMs: 500, acquireTimeoutMs: 1_000, onProblem: message => { problems.push(message) } })
    await owner.attempt()
    assert.equal(owner.held(), true)
    await delay(300)
    assert.deepEqual(problems, [], 'the lease refresh must not report a problem')
    assert.equal(owner.problem(), undefined)
    assert.equal(await owner.withOwnership(async () => 'still writable'), 'still writable', 'a heartbeat must not take the lease away from its holder')
    await owner.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: a held lease allows writes and a token takeover is detected so later writes fail', { category: 'unit', reason: 'Every persistent write runs under the held lease: once another generation replaces the record, this instance must stop writing instead of silently publishing behind the new owner. Takeover is detected by the heartbeat (which refreshes the lease and re-checks the token), so a taken-over writer fails its next write.' }, async () => {
  const dir = await temporary('takeover')
  try {
    const owner = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000, heartbeatMs: 100, leaseMs: 1_000 })
    await owner.attempt()
    assert.equal(await owner.withOwnership(async () => 42), 42, 'a held lease allows the guarded operation to run')

    await seedLock(dir)
    const deadline = Date.now() + 5_000
    while (!owner.problem() && Date.now() < deadline) await delay(25)
    assert.match(String(owner.problem()), /taken over/)
    await assert.rejects(owner.withOwnership(async () => 1), /taken over|unavailable/)
    await owner.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ownership: release removes only its own lock record', { category: 'unit', reason: 'Release runs during dispose while a successor may already have taken over: deleting the lock unconditionally would destroy the successor\'s lease and let yet another instance adopt the directory — release must check the token and leave a record that is no longer its own in place.' }, async () => {
  const dir = await temporary('own-release')
  try {
    const seeded = await seedLock(dir)
    const owner = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000 })
    await owner.attempt()
    assert.equal(owner.held(), false, 'a live foreign record is not adoptable, so this generation never held the lease')

    await owner.release()
    const remaining = JSON.parse(await readFile(lockPath(dir), 'utf8')) as { token: string }
    assert.equal(remaining.token, seeded.token, 'the successor\'s lock record survives our release')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('store writes wait for confirmed ownership before touching the registry', { category: 'unit', reason: 'The store is the single place every registry mutation passes through; gating its write methods on ownership is what keeps a candidate from writing over the state its still-running predecessor owns. The gate must block the whole read-modify-write (not just the final persist), or the candidate would still race on the loaded snapshot.' }, async () => {
  const dir = await temporary('gate')
  try {
    const seed = createScriptsStore({ dataDir: dir })
    const created = await seed.create({ action: 'script.create', title: '并发', workflowId: 'ownership_probe', scriptPath: join(dir, '.chrys', 'workflows', 'ownership_probe.py') })
    if (!created.created) throw new Error(created.needsConfirmation.message)
    const probeKey = created.entry.key

    let grant!: () => void
    const gate = new Promise<void>(resolve => { grant = resolve })
    const gated = createScriptsStore({ dataDir: dir, ownership: { withOwnership: operation => gate.then(() => operation()) } })

    const pending = gated.recordChatSession(probeKey, 'abcdefabcdef').then(() => 'done', (error: unknown) => `error:${String(error)}`)
    const raced = await Promise.race([pending, delay(200).then(() => 'waiting')])
    assert.equal(raced, 'waiting', 'a write must not proceed until ownership is confirmed')

    grant()
    assert.equal(await pending, 'done', 'the write completes once ownership is granted')
    assert.equal(await seed.chatSessionId(probeKey), 'abcdefabcdef', 'the granted write really landed in the registry')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('a store write is refused while a predecessor holds the lease and lands only after release', { category: 'unit', reason: 'The real update window: the candidate\'s store is created while the old instance still owns the data directory. Its write must fail loudly after the acquire timeout instead of queueing silently behind a predecessor that may never release (it crashed), and the registry must stay untouched so the surviving generation starts from the predecessor\'s state, not from a half-written candidate snapshot.' }, async () => {
  const dir = await temporary('lease-write')
  try {
    const predecessor = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 2_000 })
    await predecessor.attempt()
    assert.equal(predecessor.held(), true)

    const candidate = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 300, heartbeatMs: 50, leaseMs: 8_000 })
    const store = createScriptsStore({ dataDir: dir, ownership: candidate })
    const failure = await store.create({ action: 'script.create', title: '候选', workflowId: 'candidate_probe', scriptPath: join(dir, 'candidate_probe.py') }).then(() => null, (reason: unknown) => reason)
    assert.ok(failure instanceof Error, 'a write under an unacquired lease must reject')
    assert.match(failure.message, /ownership unavailable/)
    assert.deepEqual(await store.list(), [], '被拒绝的写没有碰注册表')

    await predecessor.release()
    const successor = acquireStateOwnership({ dataDir: dir, componentId: COMPONENT, acquireTimeoutMs: 1_000 })
    await successor.attempt()
    const settled = createScriptsStore({ dataDir: dir, ownership: successor })
    const created = await settled.create({ action: 'script.create', title: '接手', workflowId: 'successor_probe', scriptPath: join(dir, '.chrys', 'workflows', 'successor_probe.py') })
    if (!created.created) throw new Error(created.needsConfirmation.message)
    assert.deepEqual((await settled.list()).map(item => item.key), [created.entry.key], 'release 之后新一代可以正常写入')
    await successor.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
