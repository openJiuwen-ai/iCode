// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { appendEntryFact, checkEntryJournal, deliverEntryFacts, type EntryFact, type EntryJournal } from '../../../domain/team-collaboration/src/client/entry-measurement.js'
import { assessEntryWindow, type EntryWindow } from '../../support/team-collaboration/entry-slo.js'

const startMs = Date.parse('2026-12-20T10:00:00Z')
const endMs = startMs + 900_000
const intent = (id: number, atMs = startMs): EntryFact => ({ operationId: String(id), event: 'intent', atMs })
const cohort = (response: (index: number) => EntryFact['event'] | number): EntryWindow => {
  const starts = Array.from({ length: 100 }, (_, i) => intent(i))
  const facts = starts.flatMap((item, index): EntryFact[] => {
    const result = response(index)
    return [item, { ...item, event: typeof result === 'number' ? 'opened' : result, atMs: item.atMs + (typeof result === 'number' ? result : 1_000) }]
  }).sort((a, b) => a.atMs - b.atMs)
  return { startMs, observedThroughMs: endMs + 60_000, journals: [{ facts }], linkedOperationIds: starts.map(item => item.operationId), evidenceComplete: true }
}

caseTest('entry delivery only advances on acknowledgement and preserves facts appended in flight', {
  category: 'unit', reason: 'Browser delivery can disconnect after admission, while another receipt arrives or the prompt is reopened.',
}, async () => {
  const memory = new Map<string, string>()
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) }
  const first = intent(1, Date.now())
  appendEntryFact(storage, 'scope', first)
  await assert.rejects(deliverEntryFacts(storage, 'scope', async () => { throw new Error('disconnected') }), /disconnected/)
  assert.equal(JSON.parse(memory.get('scope')!).pendingFrom, 0)
  const events: EntryFact[] = []
  const send = async (fact: EntryFact) => {
    events.push(fact)
    if (fact.event === 'intent') appendEntryFact(storage, 'scope', { ...first, event: 'opened', atMs: first.atMs + 1 })
  }
  await Promise.all([deliverEntryFacts(storage, 'scope', send), deliverEntryFacts(storage, 'scope', send)])
  await deliverEntryFacts(storage, 'scope', send)
  assert.deepEqual(events.map(item => item.event), ['intent', 'opened'])
  assert.equal(JSON.parse(memory.get('scope')!).pendingFrom, undefined)
  appendEntryFact(storage, 'other', intent(2, Date.now() - 4_000_000))
  await assert.rejects(deliverEntryFacts(storage, 'other', send), /已过期/)
  assert.equal(events.length, 2)
})

caseTest('entry SLO distinguishes missed deadlines from unknown evidence and final confirmation', {
  category: 'unit', reason: 'A known wait must not make a measured 94 percent deadline breach disappear behind the final-result sample floor.',
}, () => {
  for (const status of ['waiting', 'pending', 'setup', 'failed', 120_000] as const) {
    const report = assessEntryWindow(cohort(i => i < 94 ? 10_000 : status))
    assert.equal(report.verdict, 'breached')
    assert.equal(report.deadlineKnownRate, 1)
    assert.equal(report.onTimeRate, 0.94)
    assert.equal(report.finalConfirmationRate, status === 'failed' || status === 120_000 ? 1 : 0.94)
    assert.equal(report.p95Ms, 10_000)
  }
  const missing = assessEntryWindow(cohort(i => i < 94 ? 10_000 : 'unknown'))
  assert.equal(missing.verdict, 'unverified')
  assert.equal(missing.results.unknown, 6)
  assert.deepEqual(missing.gaps, ['deadline-unknown'])
})

caseTest('entry SLO uses nearest rank among on-time receipts with inclusive deadlines', {
  category: 'unit', reason: 'Historical histogram estimates and timing every outcome both change the boundary of the 30 second SLO.',
}, () => {
  const boundary = assessEntryWindow(cohort(i => i < 95 ? 30_000 : 60_000))
  assert.equal(boundary.p95Ms, 30_000)
  assert.equal(boundary.verdict, 'met')
  assert.equal(boundary.onTime, 100)
  const slow = assessEntryWindow(cohort(i => i < 90 ? 10_000 : 40_000))
  assert.equal(slow.verdict, 'breached')
  assert.equal(slow.p95Ms, 40_000)
  const late = assessEntryWindow(cohort(i => i < 95 ? 30_000 : 60_001))
  assert.equal(late.onTimeRate, 0.95)
  assert.equal(late.p95Ms, 30_000)
  assert.equal(late.verdict, 'met')
  const noSuccess = assessEntryWindow(cohort(() => 'failed'))
  assert.equal(noSuccess.p95Ms, null)
  assert.equal(noSuccess.verdict, 'breached')
})

caseTest('entry SLO counts one user clock through polling, retries and late cancellation across adjacent windows', {
  category: 'unit', reason: 'Only a proven early cancellation excludes an intent. A retry cannot reset the original user clock or count a duplicate receipt.',
}, () => {
  const input = cohort(() => 10_000)
  const retry = intent(100, endMs - 10_000)
  const cancelled = intent(101, endMs - 5_000)
  const late = intent(102, endMs - 2_000)
  input.journals.push({ facts: [
    retry, cancelled, late, intent(103, endMs),
    { ...cancelled, event: 'cancelled', atMs: endMs + 1 },
    { ...retry, event: 'retry', atMs: endMs + 35_000 },
    { ...retry, event: 'opened', atMs: endMs + 55_000 },
    { ...retry, event: 'opened', atMs: endMs + 56_000 },
    { ...late, event: 'cancelled', atMs: endMs + 58_000 },
  ] })
  input.linkedOperationIds.push('100', '102')
  const report = assessEntryWindow(input)
  assert.equal(report.valid, 102)
  assert.equal(report.cancelled, 1)
  assert.equal(report.onTime, 100)
  assert.equal(report.firstAttemptOpened, 100)
  assert.equal(report.results.opened, 101)
  assert.equal(report.results.unknown, 1)
  assert.equal(report.verdict, 'met')
  assert.equal(assessEntryWindow({ ...input, startMs: endMs, observedThroughMs: endMs + 960_000 }).valid, 1)
})

caseTest('entry reconciliation checks both populations and rejects contradictory clocks and cancellations', {
  category: 'unit', reason: 'Losing six admissions cannot turn 100 visible successes into proof that the entire population met its objective.',
}, () => {
  const sample = cohort(() => 1_000)
  const duplicate = assessEntryWindow({ ...sample, linkedOperationIds: [...sample.linkedOperationIds, '0'] })
  assert.equal(duplicate.verdict, 'unverified')
  assert.equal(duplicate.duplicateInstances, 1)
  assert.deepEqual(duplicate.gaps, ['duplicate-instances'])
  const unmatched = assessEntryWindow({ ...sample, linkedOperationIds: [...sample.linkedOperationIds, '100', '101', '102', '103', '104', '105'] })
  assert.equal(unmatched.verdict, 'unverified')
  assert.equal(unmatched.extraInstances, 6)
  assert.deepEqual(unmatched.gaps, ['extra-instances'])
  const add = (...facts: EntryFact[]) => assessEntryWindow({ ...sample, journals: [...sample.journals, { facts }] })
  assert.deepEqual(add(intent(0, startMs - 1)).gaps, ['conflicting-intent'])
  assert.deepEqual(add({ ...intent(0, startMs + 1), event: 'cancelled' }).gaps, ['conflicting-cancellation', 'too-few-intents'])
  const failure = cohort(i => i < 94 ? 1_000 : 'failed')
  failure.journals.push({ facts: [{ ...intent(95, startMs + 5_000), event: 'cancelled' }] })
  const rejected = assessEntryWindow(failure)
  assert.equal(rejected.cancelled, 0)
  assert.equal(rejected.results.failed, 6)
  assert.equal(rejected.verdict, 'breached')
})

caseTest('pending observation lost on dismiss stays unknown until the original session receipt is recovered', {
  category: 'unit', reason: 'Closing the prompt leaves the background task running and cannot prove a deadline miss or cancel the intent.',
}, () => {
  const sample = cohort(i => i < 94 ? 1_000 : 'pending')
  const interrupted = Array.from({ length: 6 }, (_, i): EntryFact => ({ ...intent(94 + i, startMs + 2_000), event: 'unknown' }))
  sample.journals.push({ facts: interrupted })
  assert.deepEqual(assessEntryWindow(sample).gaps, ['deadline-unknown'])
  const resumed = (elapsed: number, event: EntryFact['event']) => assessEntryWindow({
    ...sample, journals: [...sample.journals, { facts: interrupted.map(fact => ({ ...fact, event, atMs: startMs + elapsed })) }],
  })
  assert.equal(resumed(30_000, 'opened').verdict, 'met')
  assert.equal(resumed(61_000, 'opened').verdict, 'breached')
  assert.equal(resumed(61_000, 'pending').verdict, 'unverified')
})

caseTest('entry SLO refuses incomplete, truncated, inconsistent and unclosed windows', {
  category: 'unit', reason: 'Missing denominator facts or links must not be disguised by a perfect rate in the visible subset.',
}, () => {
  const data = cohort(() => 1_000)
  assert.equal(assessEntryWindow({ ...data, journals: [] }).verdict, 'unverified')
  assert.equal(assessEntryWindow({ ...data, observedThroughMs: endMs + 59_999 }).verdict, 'unverified')
  assert.equal(assessEntryWindow({ ...data, evidenceComplete: false }).verdict, 'unverified')
  assert.equal(assessEntryWindow({ ...data, linkedOperationIds: data.linkedOperationIds.slice(0, 99) }).verdict, 'met')
  assert.equal(assessEntryWindow({ ...data, linkedOperationIds: data.linkedOperationIds.slice(0, 98) }).verdict, 'unverified')
  assert.equal(assessEntryWindow({ ...data, journals: [...data.journals, { facts: [], truncatedThroughMs: startMs }] }).verdict, 'unverified')
  assert.equal(assessEntryWindow({ ...data, journals: [...data.journals, { facts: [intent(1, startMs + 1)] }] }).verdict, 'unverified')
  assert.throws(() => assessEntryWindow({ ...data, startMs: startMs + 1 }), /验收窗口/)
})

caseTest('entry facts preserve first receipt and flag an evicted start without replacing damaged storage', {
  category: 'unit', reason: 'A bounded browser journal must neither double-count polling nor silently lose a measurement window.',
}, () => {
  const memory = new Map<string, string>()
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) }
  const write = (event: EntryFact['event'], atMs: number) => appendEntryFact(storage, 'scope', { ...intent(1, atMs), event })
  write('intent', 1)
  write('pending', 2)
  write('pending', 3)
  write('opened', 4)
  write('opened', 5)
  const snapshot: EntryJournal = JSON.parse(memory.get('scope')!)
  assert.deepEqual(snapshot.facts.map(fact => fact.atMs), [1, 2, 4])
  memory.set('scope', JSON.stringify({ facts: Array.from({ length: 4096 }, (_, i) => intent(i + 5, i)) }))
  write('intent', 5000)
  const bounded: EntryJournal = JSON.parse(memory.get('scope')!)
  assert.equal(bounded.facts.length, 4096)
  assert.equal(bounded.truncatedThroughMs, 0)
  memory.set('scope', '{')
  assert.throws(() => write('intent', 5001), SyntaxError)
  assert.equal(memory.get('scope'), '{')
  assert.throws(() => checkEntryJournal({ facts: [intent(1, 10), intent(2, 9)] }), /计量记录无效/)
})
