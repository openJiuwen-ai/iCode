// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ICodeEntryResult } from '../../contracts/icode-entry.js'

const outcomes = ['opened', 'failed', 'waiting', 'setup', 'pending', 'unknown', 'cancelled'] as const
type Result = typeof outcomes[number]
type EntryEvent = 'intent' | 'retry' | Result
export interface EntryFact {
  operationId: string
  atMs: number
  event: EntryEvent
}
export interface EntryJournal {
  facts: EntryFact[]
  truncatedThroughMs?: number
  pendingFrom?: number
}

const maxFacts = 4096
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0
const validId = (value: string) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)

export function checkEntryJournal(journal: EntryJournal) {
  if (!journal || !Array.isArray(journal.facts) || journal.facts.length > maxFacts
    || journal.pendingFrom !== undefined && (!instant(journal.pendingFrom) || journal.pendingFrom >= journal.facts.length)
    || journal.truncatedThroughMs !== undefined && !instant(journal.truncatedThroughMs)
    || journal.facts.some((fact, index) => !fact || !validId(fact.operationId) || !instant(fact.atMs)
      || fact.atMs < (journal.facts[index - 1]?.atMs ?? journal.truncatedThroughMs ?? 0)
      || fact.event !== 'intent' && fact.event !== 'retry' && !outcomes.includes(fact.event))) {
    throw new Error('会话入口计量记录无效')
  }
}

export function entryReceipt(value: ICodeEntryResult): Result {
  if (value.status !== 'attention') return value.status
  if (value.waitingUser || value.manualRequired || value.disposition === 'waiting_user') return 'waiting'
  if (value.disposition === 'unknown' || value.recovery === 'verify') return 'unknown'
  if (value.disposition === 'failed' || value.reason === 'request-ended') return 'failed'
  return 'unknown'
}

export function appendEntryFact(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string, fact: EntryFact) {
  const raw = storage.getItem(key)
  const journal: EntryJournal = raw === null ? { facts: [] } : JSON.parse(raw)
  checkEntryJournal(journal)
  const previous = journal.facts.findLast(item => item.operationId === fact.operationId)
  if (previous?.event === 'opened' || previous?.event === 'cancelled'
    || previous?.event === fact.event && fact.event !== 'retry') return
  if (!instant(fact.atMs) || fact.atMs < (journal.facts.at(-1)?.atMs ?? 0) || !validId(fact.operationId)) {
    throw new Error('会话入口计量时间或身份无效')
  }
  if (journal.facts.length === maxFacts) {
    journal.truncatedThroughMs = journal.facts.shift()!.atMs
    if (journal.pendingFrom !== undefined) journal.pendingFrom = Math.max(0, journal.pendingFrom - 1)
  }
  journal.pendingFrom ??= journal.facts.length
  journal.facts.push(fact)
  storage.setItem(key, JSON.stringify(journal))
}

const deliveries = new Map<string, Promise<void>>()

export function deliverEntryFacts(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string,
  post: (fact: EntryFact) => Promise<void>): Promise<void> {
  const active = deliveries.get(key)
  if (active) return active
  const read = () => {
    const raw = storage.getItem(key)
    const journal: EntryJournal = raw === null ? { facts: [] } : JSON.parse(raw)
    checkEntryJournal(journal)
    return journal
  }
  const dispatch = async () => {
    let journal = read()
    let expired = 0
    while (journal.pendingFrom !== undefined) {
      const fact = journal.facts[journal.pendingFrom]!
      if (fact.atMs + 3_600_000 >= Date.now()) await post(fact)
      else expired++
      const current = read()
      if (current.pendingFrom === undefined) return
      const head = current.facts[current.pendingFrom]!
      if (head.operationId !== fact.operationId || head.event !== fact.event || head.atMs !== fact.atMs) {
        throw new Error('会话入口计量队列已截断')
      }
      if (++current.pendingFrom === current.facts.length) delete current.pendingFrom
      storage.setItem(key, JSON.stringify(current))
      journal = current
    }
    if (expired) throw new Error(`会话入口计量记录已过期 ${expired} 条`)
  }
  const promise = dispatch().finally(() => { deliveries.delete(key) })
  deliveries.set(key, promise)
  return promise
}
