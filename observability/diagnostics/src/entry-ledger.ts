// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { atomicReadUtf8, atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { ObservationRecordReader, TelemetryRecord } from '../../telemetry/contracts/evidence.js'
import type { EntryWindowSummary } from '../contracts/alerts-and-tools.js'
import { assessEntryWindow, deadline, quarterHour, validEntryFact, type EntryFact, type EntryJournal } from './entry-slo.js'

const segmentMs = 5 * 60_000
const segmentCount = 16
const capacity = 4096
const ledgerOperationId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const bucket = (at: number) => Math.floor(at / segmentMs)
const key = (node: string, id: string) => createHash('sha256').update(JSON.stringify([node, id])).digest('hex')

interface Segment {
  index: number
  facts: { nodeId: string; fact: EntryFact }[]
  full: boolean
}

export async function openEntryLedger(dataFile: string, now: () => number) {
  const file = (slot: number) => `${dataFile}.entry-${slot}.json`
  const segments = new Map<number, Segment>()
  const active = new Map<number, Promise<void>>()
  let pendingCount = 0
  await Promise.all(Array.from({ length: segmentCount }, async (_, slot) => {
    let data: string
    try { data = await atomicReadUtf8(file(slot)) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const segment: Segment = JSON.parse(data)
    if (!segment || !Number.isSafeInteger(segment.index) || segment.index < 0 || segment.index % segmentCount !== slot
      || typeof segment.full !== 'boolean' || !Array.isArray(segment.facts) || segment.facts.length > capacity
      || segment.facts.some(item => !item || typeof item.nodeId !== 'string' || !item.nodeId
        || !validEntryFact(item.fact) || !ledgerOperationId.test(item.fact.operationId)
        || bucket(item.fact.atMs) !== segment.index)) throw new Error('invalid entry ledger segment')
    segments.set(slot, segment)
  }))

  const append = async (nodeId: string, input: unknown) => {
    if (!nodeId || !validEntryFact(input) || !ledgerOperationId.test(input.operationId)
      || input.atMs > now() + 30_000 || input.atMs < now() - 60 * 60_000) throw new HttpError(400, 'invalid session entry fact')
    if (pendingCount >= 256) throw new HttpError(429, 'entry ledger write queue full')
    const fact = { ...input }
    const index = bucket(fact.atMs)
    const slot = index % segmentCount
    const update = async () => {
      const current = segments.get(slot)
      if (current && current.index > index) throw new HttpError(409, 'entry ledger interval expired')
      const segment = current?.index === index ? current : { index, facts: [], full: false }
      if (segment.facts.some(item => item.nodeId === nodeId && item.fact.operationId === fact.operationId
        && item.fact.atMs === fact.atMs && item.fact.event === fact.event)) return
      if (segment.full) throw new HttpError(429, 'entry ledger capacity exceeded')
      const next: Segment = segment.facts.length >= capacity ? { ...segment, full: true }
        : { ...segment, facts: [...segment.facts, { nodeId, fact }] }
      await atomicWrite(file(slot), JSON.stringify(next), 0o600)
      segments.set(slot, next)
      if (next.full) throw new HttpError(429, 'entry ledger capacity exceeded')
    }
    pendingCount++
    const pending = active.get(slot)
    const write = pending ? pending.then(update, update) : update()
    active.set(slot, write)
    try { await write } finally {
      pendingCount--
      if (active.get(slot) === write) active.delete(slot)
    }
  }

  const read = (since: number, until: number, nodes: ReadonlySet<string>) => {
    const journals: EntryJournal[] = []
    const starts = new Map<string, number>()
    const owners = new Map<string, string>()
    let complete = true
    for (const segment of segments.values()) {
      if (segment.index < bucket(since) || segment.index > bucket(until)) continue
      if (segment.full && (segment.index + 1) * segmentMs > since) complete = false
      const facts: EntryFact[] = []
      for (const { nodeId, fact } of segment.facts) {
        if (!nodes.has(nodeId) || fact.atMs > until) continue
        const operationId = key(nodeId, fact.operationId)
        facts.push({ ...fact, operationId })
        owners.set(operationId, nodeId)
        if (fact.event === 'intent') starts.set(operationId, Math.min(fact.atMs, starts.get(operationId) ?? fact.atMs))
      }
      if (facts.length) journals.push({ facts: facts.sort((a, b) => a.atMs - b.atMs) })
    }
    return { journals, starts, owners, complete }
  }
  return { append, read, close: async () => { await Promise.all(active.values()) } }
}

export type EntryLedger = Awaited<ReturnType<typeof openEntryLedger>>

export async function reconcileEntries(ledger: EntryLedger, observation: Pick<ObservationRecordReader, 'readWindow'>,
  nodes: ReadonlySet<string>, nowMs: number, complete: (startMs: number, endMs: number) => boolean): Promise<EntryWindowSummary[]> {
  const end = Math.floor((nowMs - deadline) / quarterHour) * quarterHour
  const since = end - 2 * quarterHour
  const { journals, starts, owners, complete: ledgerComplete } = ledger.read(since - quarterHour, end + deadline, nodes)
  const links = new Map<string, TelemetryRecord>()
  let truncated = false
  const jobs = nodes.size ? await observation.readWindow({
    since: new Date(since).toISOString(), until: new Date(end + deadline).toISOString(),
    nodeIds: [...nodes], maxBytes: 8 * 1024 * 1024, onTruncated: () => { truncated = true },
  }, item => item.kind === 'span' && item.name === 'collab.icode.job' && item.componentId === 'team-collaboration'
    && item.attributes?.['entry.scope'] === 'task' && nodes.has(item.nodeId), 10_001) : []
  for (const job of jobs) {
    if (!job.operationId || !job.traceId || !job.version || !Number.isFinite(Date.parse(job.startedAt))
      || !Number.isFinite(Date.parse(job.endedAt))) { truncated = true; continue }
    const id = key(job.nodeId, job.operationId)
    owners.set(id, job.nodeId)
    const previous = links.get(id)
    if (!previous || Date.parse(job.endedAt) < Date.parse(previous.endedAt)) links.set(id, job)
  }
  return [since, since + quarterHour].map(startMs => {
    const endMs = startMs + quarterHour
    const inWindow = (at: number) => at >= startMs && at < endMs
    const linkedOperationIds = [...links].filter(([id, job]) => inWindow(starts.get(id) ?? Date.parse(job.startedAt))
      && Date.parse(job.endedAt) <= endMs + deadline).map(([id]) => id)
    const affected = new Set<string>()
    let sample: EntryWindowSummary['sample']
    const report = assessEntryWindow({ startMs, observedThroughMs: nowMs, journals, linkedOperationIds,
      evidenceComplete: ledgerComplete && !truncated && jobs.length <= 10_000 && complete(startMs, endMs + deadline) }, id => {
      affected.add(owners.get(id)!)
      const job = links.get(id)
      if (job && Date.parse(job.endedAt) <= endMs + deadline) sample ??= { traceId: job.traceId, version: job.version }
    })
    const participants = new Set(linkedOperationIds.map(id => owners.get(id)!))
    for (const [id, at] of starts) if (inWindow(at)) participants.add(owners.get(id)!)
    return { ...report, nodeIds: [...participants].sort(), affectedNodeIds: [...affected].sort(), ...(sample && { sample }) }
  })
}
