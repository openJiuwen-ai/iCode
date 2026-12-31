// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const events = ['intent', 'retry', 'opened', 'failed', 'waiting', 'setup', 'pending', 'unknown', 'cancelled'] as const

export interface EntryFact {
  operationId: string
  atMs: number
  event: typeof events[number]
}

export interface EntryJournal {
  facts: EntryFact[]
  truncatedThroughMs?: number
}

export function validEntryFact(value: unknown): value is EntryFact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const fact = value as EntryFact
  return Object.keys(fact).length === 3 && typeof fact.operationId === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(fact.operationId)
    && Number.isSafeInteger(fact.atMs) && fact.atMs >= 0 && events.includes(fact.event)
}

export const quarterHour = 15 * 60_000
export const deadline = 60_000

export interface EntryWindow {
  startMs: number
  observedThroughMs: number
  journals: EntryJournal[]
  linkedOperationIds: string[]
  evidenceComplete: boolean
}

export function assessEntryWindow(input: EntryWindow, onAffected?: (operationId: string) => void) {
  const { startMs, observedThroughMs, journals, linkedOperationIds, evidenceComplete } = input
  if (!Number.isSafeInteger(startMs) || startMs < 0 || startMs % quarterHour
    || !Number.isSafeInteger(observedThroughMs) || observedThroughMs < startMs
    || !Array.isArray(journals) || !Array.isArray(linkedOperationIds)
    || linkedOperationIds.some(id => typeof id !== 'string' || !id)
    || typeof evidenceComplete !== 'boolean') throw new Error('会话验收窗口或证据无效')
  const endMs = startMs + quarterHour
  const settledAt = endMs + deadline
  const linked = new Set(linkedOperationIds)
  const distinctLinks = linked.size
  const attempts = new Map<string, EntryFact[]>()
  const gaps = new Set<string>()
  if (linked.size !== linkedOperationIds.length) gaps.add('duplicate-instances')
  if (observedThroughMs < settledAt) gaps.add('not-settled')
  if (!evidenceComplete) gaps.add('incomplete-evidence')
  for (const journal of journals) {
    if (!journal || !Array.isArray(journal.facts) || journal.facts.length > 4096
      || journal.truncatedThroughMs !== undefined && (!Number.isSafeInteger(journal.truncatedThroughMs) || journal.truncatedThroughMs < 0)
      || journal.facts.some((fact, i) => !validEntryFact(fact) || fact.atMs < (journal.facts[i - 1]?.atMs ?? journal.truncatedThroughMs ?? 0))) {
      throw new Error('会话入口计量记录无效')
    }
    if (journal.truncatedThroughMs !== undefined && journal.truncatedThroughMs >= startMs) gaps.add('truncated')
    for (const fact of journal.facts) {
      if (fact.atMs > Math.min(observedThroughMs, settledAt)) continue
      const group = attempts.get(fact.operationId)
      if (group) group.push(fact)
      else attempts.set(fact.operationId, [fact])
    }
  }
  let valid = 0, cancelled = 0, associated = 0, firstAttemptOpened = 0, deadlineKnown = 0
  const results = { opened: 0, failed: 0, waiting: 0, setup: 0, pending: 0, unknown: 0 }
  const durations: number[] = []
  for (const [id, facts] of attempts) {
    facts.sort((a, b) => a.atMs - b.atMs)
    const intents = facts.filter(item => item.event === 'intent')
    const intent = intents[0]
    if (!intent) {
      if (facts.some(item => item.atMs >= startMs && item.atMs < endMs)) gaps.add('missing-intent')
      continue
    }
    if (!intents.some(item => item.atMs >= startMs && item.atMs < endMs)) continue
    if (intents.some(item => item.atMs !== intent.atMs) || facts[0]!.atMs < intent.atMs) gaps.add('conflicting-intent')
    const correlated = linked.delete(id)
    const receipt = facts.find(item => item.event === 'opened')
    const cancellation = facts.find(item => item.event === 'cancelled')
    if (cancellation && cancellation.atMs < intent.atMs + deadline
      && !facts.some(item => (item.event === 'opened' || item.event === 'failed') && item.atMs <= cancellation.atMs)) {
      if (receipt || facts.some(item => item.event === 'retry' && item.atMs >= cancellation.atMs)) gaps.add('conflicting-cancellation')
      cancelled++
      continue
    }
    valid++
    if (correlated) associated++
    const byDeadline = facts.findLast(item => item.event !== 'cancelled' && item.atMs <= intent.atMs + deadline)
    if (receipt || byDeadline && !['intent', 'retry', 'unknown'].includes(byDeadline.event)) deadlineKnown++
    if (receipt) {
      results.opened++
      if (!facts.slice(0, facts.indexOf(receipt)).some(item => item.event === 'retry')) firstAttemptOpened++
      const elapsed = receipt.atMs - intent.atMs
      if (elapsed > 30_000) onAffected?.(id)
      if (elapsed >= 0 && elapsed <= deadline) durations.push(elapsed)
    } else {
      onAffected?.(id)
      const last = facts.map(item => item.event).findLast(event => event !== 'cancelled')
      if (!last || last === 'intent' || last === 'retry') results.unknown++
      else results[last]++
    }
  }
  const ratio = (count: number) => valid ? count / valid : null
  const p95Ms = durations.length ? durations.sort((a, b) => a - b)[Math.ceil(0.95 * durations.length) - 1]! : null
  const onTimeRate = ratio(durations.length)
  if (linked.size) gaps.add('extra-instances')
  if (valid < 100) gaps.add('too-few-intents')
  if (associated < 0.99 * valid) gaps.add('low-correlation')
  if (deadlineKnown < 0.95 * valid) gaps.add('deadline-unknown')
  const verdict: 'unverified' | 'breached' | 'met' = gaps.size ? 'unverified'
    : onTimeRate === null || onTimeRate < 0.95 || p95Ms === null || p95Ms > 30_000 ? 'breached' : 'met'
  return {
    startMs, endMs, settledAt, verdict, gaps: [...gaps], valid, cancelled, associated, correlationRate: ratio(associated), missingInstances: valid - associated,
    duplicateInstances: linkedOperationIds.length - distinctLinks, extraInstances: linked.size, results,
    onTime: durations.length, onTimeRate, p95Ms, slow: durations.filter(ms => ms > 30_000).length,
    firstAttemptOpened, firstAttemptRate: ratio(firstAttemptOpened),
    deadlineKnownRate: ratio(deadlineKnown), finalConfirmationRate: ratio(results.opened + results.failed),
  }
}

export type EntryReport = ReturnType<typeof assessEntryWindow>
