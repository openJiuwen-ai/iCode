// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { traceChecks, type ObservedTraceCheck } from './trace-audit.js'
import test, { type TestContext } from 'node:test'
import strictAssert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getCallSites } from 'node:util'
import { writeFileSync, renameSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import { assertTraceOperation } from './trace.js'
import { businessInstances, type FeatureActor, type FeatureOperationContract, type FeatureTrigger, type ObservedFeaturePath } from '../../observability/diagnostics/src/feature-analysis.js'

export type CaseCategory = 'business' | 'unit' | 'trace-contract' | 'harness'
export type Assertions = typeof strictAssert
type Attributes = NonNullable<TelemetryRecord['attributes']>
interface Checkpoint { event: string; attributes?: Attributes }
export interface FeatureExpectation { id: string; actor: FeatureActor; trigger: FeatureTrigger; pathScope?: 'instance' | 'attempt' }
export interface CaseQualityFlowRef { flowKey: string; stepKey: string }
export interface CaseQualityMetadata {
  title: string
  summary: string
  domainKey: string
  relatedDomainKeys?: string[]
  flowRefs?: CaseQualityFlowRef[]
  actors?: string[]
  steps: string[]
}
export interface FlowReport {
  assertionsComplete: boolean
  operations: Array<{ name: string; componentId: string; terminal: 'ok' | 'error'; checkpoints: Array<{ name: string; event: string; attributes?: Attributes; executed: boolean }> }>
  featurePaths?: ObservedFeaturePath[]
}
export interface OperationExpectation {
  name: string
  componentId: string
  operationId: () => string | undefined
  read: () => TelemetryRecord[] | Promise<TelemetryRecord[]>
  terminal: 'ok' | 'error'
  parent?: () => { traceId: string; spanId: string } | undefined
  checkpoints: Record<string, Checkpoint>
}
const registrations: Array<{ name: string; caseId?: string; file: string; line: number; column: number; category: CaseCategory; reason?: string; timeoutMs?: number; status: string; invocation?: string; audit?: unknown; leakedResources?: Record<string, number> }> = []
const CASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
function checkedCaseId(caseId?: string): string | undefined {
  if (caseId === undefined) return undefined
  if (typeof caseId !== 'string' || !CASE_ID_RE.test(caseId)) throw new Error('invalid categorized scenario caseId')
  return caseId
}
function checkedQualityMetadata(quality?: CaseQualityMetadata): void {
  if (quality === undefined) return
  if (!quality || typeof quality !== 'object' || Array.isArray(quality)) throw new Error('invalid quality metadata')
  if (typeof quality.title !== 'string' || !quality.title.trim()) throw new Error('quality metadata requires title')
  if (typeof quality.summary !== 'string' || !quality.summary.trim()) throw new Error('quality metadata requires summary')
  if (typeof quality.domainKey !== 'string' || !CASE_ID_RE.test(quality.domainKey)) throw new Error('quality metadata requires valid domainKey')
  if (!Array.isArray(quality.steps) || !quality.steps.length || quality.steps.some(step => typeof step !== 'string' || !step.trim())) {
    throw new Error('quality metadata requires non-empty steps')
  }
  if (quality.relatedDomainKeys !== undefined) {
    if (!Array.isArray(quality.relatedDomainKeys) || quality.relatedDomainKeys.some(key => typeof key !== 'string' || !CASE_ID_RE.test(key))) {
      throw new Error('quality metadata has invalid relatedDomainKeys')
    }
    if (new Set(quality.relatedDomainKeys).size !== quality.relatedDomainKeys.length || quality.relatedDomainKeys.includes(quality.domainKey)) {
      throw new Error('quality metadata relatedDomainKeys must be unique and not repeat domainKey')
    }
  }
  if (quality.flowRefs !== undefined) {
    if (!Array.isArray(quality.flowRefs) || quality.flowRefs.some(ref => !ref || typeof ref !== 'object' || typeof ref.flowKey !== 'string' || !CASE_ID_RE.test(ref.flowKey) || typeof ref.stepKey !== 'string' || !CASE_ID_RE.test(ref.stepKey))) {
      throw new Error('quality metadata has invalid flowRefs')
    }
    const keys = quality.flowRefs.map(ref => `${ref.flowKey}:${ref.stepKey}`)
    if (new Set(keys).size !== keys.length) throw new Error('quality metadata has duplicate flowRefs')
  }
  if (quality.actors !== undefined && (!Array.isArray(quality.actors) || quality.actors.some(actor => typeof actor !== 'string' || !actor.trim()))) {
    throw new Error('quality metadata has invalid actors')
  }
}
let persisting: Promise<void> = Promise.resolve()
const TRACKED_LEAK_RESOURCES = new Set([
  'ProcessWrap',
  'TCPServerWrap',
  'PipeServerWrap',
  'FSEventWrap',
  'FSWatcher',
  'StatWatcher',
  'Timeout',
  'Worker',
])
const fileScopedResources: Record<string, number> = {}
export function noteFileScopedResource(kind: string, delta: number): void {
  const next = (fileScopedResources[kind] ?? 0) + delta
  if (next <= 0) delete fileScopedResources[kind]
  else fileScopedResources[kind] = next
}
function countTrackedResources(): Record<string, number> {
  const counts: Record<string, number> = {}
  const read = (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo
  if (typeof read !== 'function') return counts
  for (const name of read()) {
    if (TRACKED_LEAK_RESOURCES.has(name)) counts[name] = (counts[name] ?? 0) + 1
  }
  for (const [kind, reserved] of Object.entries(fileScopedResources)) {
    if (counts[kind]) counts[kind] = Math.max(0, counts[kind] - reserved)
  }
  return counts
}
function diffTrackedResources(before: Record<string, number>, after: Record<string, number>): Record<string, number> | undefined {
  const leaked: Record<string, number> = {}
  let found = false
  for (const [kind, count] of Object.entries(after)) {
    const delta = count - (before[kind] ?? 0)
    if (delta > 0) {
      leaked[kind] = delta
      found = true
    }
  }
  return found ? leaked : undefined
}
function attachLeakCheck(
  t: Pick<TestContext, 'after'>,
  before: Record<string, number>,
  recordLeaks: (leaked: Record<string, number>) => Promise<void>,
) {
  t.after(async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    let leaked = diffTrackedResources(before, countTrackedResources())
    if (leaked) {
      await new Promise<void>(resolve => setTimeout(resolve, 15))
      await new Promise<void>(resolve => setImmediate(resolve))
      leaked = diffTrackedResources(before, countTrackedResources())
    }
    if (leaked) await recordLeaks(leaked)
  })
}
function register(name: string, category: CaseCategory, reason?: string, initialStatus = 'registered', timeoutMs?: number, caseId?: string) {
  const validatedCaseId = checkedCaseId(caseId)
  const caller = getCallSites(20, { sourceMap: true }).find(site => site.scriptName.endsWith('.test.ts'))
  if (!caller) throw new Error('categorized cases must be registered from a .test.ts file')
  const record: (typeof registrations)[number] = { name, ...(validatedCaseId ? { caseId: validatedCaseId } : {}), category, reason, ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}), file: caller.scriptName.startsWith('file:') ? fileURLToPath(caller.scriptName) : caller.scriptName,
    line: caller.lineNumber, column: caller.columnNumber, status: initialStatus, invocation: process.env.ICODE_TEST_INVOCATION }
  if (registrations.some(row => row.name === name && row.file === record.file)) throw new Error('duplicate categorized scenario name')
  if (validatedCaseId && registrations.some(row => row.caseId === validatedCaseId)) throw new Error(`duplicate categorized scenario caseId: ${validatedCaseId}`)
  registrations.push(record)
  const save = () => {
    persisting = persisting.then(() => {
      const directory = process.env.ICODE_TEST_CASES_DIR
      if (!directory) return
      const file = join(directory, `${process.pid}.json`)
      const temporary = `${file}.${process.hrtime.bigint().toString(36)}.tmp`
      writeFileSync(temporary, JSON.stringify(registrations))
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(temporary, file)
          return
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          if (attempt >= 4 || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
        }
      }
    })
    return persisting
  }
  void save()
  return Object.assign(
    (status: string, audit?: unknown) => { record.status = status; record.audit = audit; void save() },
    { recordLeaks: (leaked: Record<string, number>) => { record.leakedResources = leaked; return save() } },
  )
}
type AssertionScope = { active: boolean; assertions: number; failures: unknown[]; pending: Set<Promise<unknown>> }
const scope = new AsyncLocalStorage<AssertionScope>()
function assertions(owner: AssertionScope): Assertions {
  const wrap = (fn: (...args: any[]) => any) => (...args: any[]) => {
    if (!owner.active || scope.getStore() !== owner) throw new Error('assertion outside its checkpoint/precondition')
    owner.assertions++
    try {
      const result = Reflect.apply(fn, strictAssert, args)
      if (result instanceof Promise) {
        owner.pending.add(result)
        void result.then(() => owner.pending.delete(result), error => { owner.pending.delete(result); owner.failures.push(error) })
      }
      return result
    } catch (error) { owner.failures.push(error); throw error }
  }
  return new Proxy(strictAssert, {
    apply(target, _receiver, args) { return wrap(target)(...args) },
    get(target, key) {
      if (key === 'strict') throw new Error('use the supplied assertion capability directly')
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? wrap(value) : value
    },
  }) as Assertions
}

export class Flow {
  private closed = false
  private pending = new Set<Promise<unknown>>()
  private failures: unknown[] = []
  private operations: Array<{ expected: OperationExpectation; used: Set<string>; records?: TelemetryRecord[]; span?: TelemetryRecord; parent?: { name: string; componentId: string } }> = []
  constructor(private readonly deadlineMs = 2_000) {}

  private run<T>(body: (assert: Assertions) => T | Promise<T>) {
    if (this.closed) throw new Error('flow already ended')
    const owner: AssertionScope = { active: true, assertions: 0, failures: [], pending: new Set() }
    const work = scope.run(owner, async () => {
      try {
        const result = await body(assertions(owner))
        if (owner.failures.length) throw new AggregateError(owner.failures, 'caught assertion failure')
        if (owner.pending.size) throw new Error('unfinished asynchronous assertion')
        if (!owner.assertions) throw new Error('checkpoint/precondition must execute an assertion')
        return result
      } finally { owner.active = false }
    })
    this.pending.add(work)
    void work.then(() => this.pending.delete(work), error => { this.pending.delete(work); this.failures.push(error) })
    return work
  }

  precondition<T>(reason: string, body: (assert: Assertions) => T | Promise<T>) {
    if (!reason.trim()) throw new Error('precondition requires a reason')
    return this.run(body)
  }

  operation(expected: OperationExpectation) {
    if (this.closed) throw new Error('flow already ended')
    if (!expected.name || !expected.componentId || !['ok', 'error'].includes(expected.terminal)
      || !Object.keys(expected.checkpoints).length) throw new Error('operation requires identity, terminal and checkpoints')
    expected = { ...expected, checkpoints: structuredClone(expected.checkpoints) }
    const row = { expected, used: new Set<string>() }
    this.operations.push(row)
    return {
      checkpoint: <T>(name: string, body: (assert: Assertions) => T | Promise<T>) => {
        if (!Object.hasOwn(expected.checkpoints, name) || row.used.has(name)) throw new Error(`unknown or duplicate checkpoint: ${name}`)
        row.used.add(name)
        return this.run(body)
      },
    }
  }

  report(feature?: FeatureExpectation): FlowReport {
    const base = {
      assertionsComplete: this.failures.length === 0 && this.pending.size === 0,
      operations: this.operations.map(({ expected, used }) => ({ name: expected.name, componentId: expected.componentId,
        terminal: expected.terminal, checkpoints: Object.entries(expected.checkpoints).map(([name, point]) => ({ name, event: point.event, ...(point.attributes ? { attributes: point.attributes } : {}), executed: used.has(name) })) })),
    }
    if (!feature || this.operations.some(row => !row.records || !row.span)) return base
    const unique = new Map<string, TelemetryRecord>()
    for (const row of this.operations) for (const record of row.records!) unique.set(JSON.stringify([record.nodeId, record.traceId, record.spanId, record.kind, record.name, record.startedAt]), record)
    const instances = businessInstances([...unique.values()])
    const featurePaths: ObservedFeaturePath[] = []
    const appendPath = (rows: typeof this.operations, records: readonly TelemetryRecord[]) => {
      const operations: FeatureOperationContract[] = rows.map(row => ({ name: row.expected.name, componentId: row.expected.componentId, terminal: row.expected.terminal,
        checkpoints: Object.entries(row.expected.checkpoints).map(([name, point]) => ({ name, event: point.event, ...(point.attributes ? { attributes: point.attributes } : {}) })),
        ...(row.parent ? { parent: row.parent } : {}),
      }))
      const declaredResults = rows.flatMap(row => Object.values(row.expected.checkpoints).flatMap(point => Object.entries(point.attributes ?? {})
        .filter(([key]) => ['outcome', 'phase', 'status'].includes(key)).map(([, value]) => value)))
      const pending = declaredResults.some(value => ['pending', 'waiting', 'unknown'].includes(String(value)))
      const failed = declaredResults.includes('failed') || rows.some(row => row.expected.terminal === 'error') || records.some(record => record.status === 'error' && record.kind !== 'snapshot')
      const recovered = declaredResults.some(value => ['rolled-back', 'restored', 'recovered'].includes(String(value)))
      featurePaths.push({ featureId: feature.id, actor: feature.actor, trigger: feature.trigger, outcome: recovered ? 'recovered' : pending ? 'pending' : failed ? 'failed' : 'completed', operations })
    }
    if (feature.pathScope === 'attempt') {
      const root = this.operations[0]?.expected
      const traces = new Set(this.operations.map(row => row.span!.traceId))
      if (instances.length !== 1 || this.operations.length < 2 || traces.size !== this.operations.length || this.operations.some(row =>
        row.expected.name !== root.name || row.expected.componentId !== root.componentId)) {
        throw new Error('attempt paths require repeated calls to one root operation in one business instance across distinct traces')
      }
      for (const row of this.operations) appendPath([row], row.records!)
    } else {
      for (const instance of instances) {
        const identities = new Set(instance.records.map(record => `${record.traceId}/${record.spanId}`))
        const rows = this.operations.filter(row => identities.has(`${row.span!.traceId}/${row.span!.spanId}`))
          .sort((a, b) => a.span!.startedAt.localeCompare(b.span!.startedAt) || a.expected.name.localeCompare(b.expected.name))
        if (rows.length) appendPath(rows, instance.records)
      }
    }
    return { ...base, featurePaths }
  }

  async finish() {
    if (this.closed) throw new Error('flow already ended')
    this.closed = true
    if (this.pending.size) throw new Error('unfinished checkpoint/precondition; await every checkpoint')
    if (this.failures.length) throw new AggregateError(this.failures, 'business assertions failed')
    if (!this.operations.length) throw new Error('business flow has no operation/checkpoint')
    const identities = new Set<string>()
    for (const { expected, used } of this.operations) {
      for (const name of Object.keys(expected.checkpoints)) if (!used.has(name)) throw new Error(`checkpoint not executed: ${name}`)
      const id = expected.operationId()
      if (!id) throw new Error(`missing operation identity: ${expected.name}`)
      const identity = `${id}/${expected.name}/${expected.componentId}`
      if (identities.has(identity)) throw new Error('duplicate operation expectation')
      identities.add(identity)
      const deadline = Date.now() + this.deadlineMs
      let records: TelemetryRecord[]
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          records = (await Promise.race([
            expected.read(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Trace collection deadline exceeded')), Math.max(1, deadline - Date.now())) }),
          ])).filter(record => record.operationId === id)
        } finally { clearTimeout(timer) }
        const terminal = expected.terminal === 'ok' ? 'operation.completed' : 'operation.failed'
        const ownComponent = records.filter(record => record.componentId === expected.componentId)
        const missing: string[] = []
        if (!ownComponent.some(record => record.kind === 'span' && record.name === expected.name)) missing.push('span')
        for (const name of ['operation.started', terminal]) {
          if (!ownComponent.some(record => record.kind === 'event' && record.name === name && record.attributes?.name === expected.name)) missing.push(name)
        }
        for (const [name, point] of Object.entries(expected.checkpoints)) {
          const events = ownComponent.filter(record => record.kind === 'event' && record.name === point.event)
          if (!events.length) missing.push(`checkpoint ${name}: missing event ${point.event}`)
          else if (!events.some(record => Object.entries(point.attributes ?? {}).every(([key, value]) => record.attributes?.[key] === value))) {
            missing.push(`checkpoint ${name}: event ${point.event} attributes mismatch (required ${JSON.stringify(point.attributes ?? {})}; actual ${JSON.stringify(events.map(record => record.attributes))})`)
          }
        }
        if (!missing.length) break
        if (Date.now() >= deadline) throw new Error(`Trace evidence incomplete: ${expected.componentId}/${expected.name} operationId=${id}; ${missing.join('; ')}`)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      const span = assertTraceOperation(records, { name: expected.name, componentId: expected.componentId, status: expected.terminal })
      const row = this.operations.find(item => item.expected === expected)!
      row.records = records
      row.span = span
      if (expected.parent) {
        const parent = expected.parent()
        strictAssert.ok(parent, 'expected parent identity is missing')
        strictAssert.equal(span.traceId, parent.traceId, 'operation must retain parent Trace')
        strictAssert.equal(span.parentSpanId, parent.spanId, 'operation must reference expected parent Span')
        const parentRow = this.operations.find(item => item.span?.traceId === parent.traceId && item.span.spanId === parent.spanId)
        if (parentRow) row.parent = { name: parentRow.expected.name, componentId: parentRow.expected.componentId }
      }
      for (const [name, point] of Object.entries(expected.checkpoints)) {
        const matches = records.filter(record => record.kind === 'event' && record.name === point.event
          && record.componentId === expected.componentId
          && Object.entries(point.attributes ?? {}).every(([key, value]) => record.attributes?.[key] === value))
        strictAssert.equal(matches.length, 1, `checkpoint Trace must match exactly once: ${name}`)
        strictAssert.equal(matches[0].traceId, span.traceId, `checkpoint Trace identity: ${name}`)
        strictAssert.equal(matches[0].parentSpanId, span.spanId, `checkpoint parent: ${name}`)
        const start = records.find(record => record.name === 'operation.started' && record.parentSpanId === span.spanId)!
        const end = records.find(record => record.name === (expected.terminal === 'ok' ? 'operation.completed' : 'operation.failed') && record.parentSpanId === span.spanId)!
        const pointStart = Date.parse(matches[0].startedAt)
        const pointEnd = Date.parse(matches[0].endedAt)
        strictAssert.ok(Number.isFinite(pointStart) && Number.isFinite(pointEnd)
          && pointStart >= Date.parse(start.startedAt) && pointEnd >= pointStart
          && pointEnd <= Date.parse(end.endedAt), `checkpoint outside operation lifetime: ${name}`)

      }
    }
  }
}

export function flowTest(name: string, options: { category: 'business'; feature?: FeatureExpectation; caseId?: string; quality?: CaseQualityMetadata } & import('node:test').TestOptions, body: (flow: Flow, t: Pick<TestContext, 'after' | 'mock' | 'signal'>) => Promise<void>) {
  if (options.category !== 'business') throw new Error('flowTest requires business category')
  if (options.feature && (!/^[a-z0-9][a-z0-9.-]{0,127}$/.test(options.feature.id)
    || !['user', 'admin', 'system'].includes(options.feature.actor) || !['interactive', 'automatic', 'recovery'].includes(options.feature.trigger)
    || options.feature.pathScope !== undefined && !['instance', 'attempt'].includes(options.feature.pathScope))) throw new Error('invalid feature expectation')
  checkedQualityMetadata(options.quality)
  const completed = register(name, 'business', undefined, options.skip ? 'skipped' : 'registered', options.timeout, options.caseId)
  return test(name, options, async t => {
    const resourcesBefore = countTrackedResources()
    const flow = new Flow()
    let bodyCompleted = false
    try {
      await body(flow, t)
      bodyCompleted = true
      await flow.finish()
      completed('verified', { businessStatus: 'passed', lifecycle: 'verified', ...flow.report(options.feature) })
    } catch (error) {
      const report = flow.report(options.feature?.pathScope === 'attempt' ? undefined : options.feature)
      completed('failed', { businessStatus: bodyCompleted && report.assertionsComplete ? 'passed' : 'failed', lifecycle: 'failed', ...report })
      throw error
    } finally {
      attachLeakCheck(t, resourcesBefore, completed.recordLeaks)
    }
  })
}

export function caseTest(name: string, options: { category: Exclude<CaseCategory, 'business'>; reason: string; caseId?: string; quality?: CaseQualityMetadata } & import('node:test').TestOptions, body: (t: TestContext) => void | Promise<void>) {
  if (!['unit', 'trace-contract', 'harness'].includes(options.category) || !options.reason.trim()) throw new Error('non-business case requires category and reason')
  checkedQualityMetadata(options.quality)
  const completed = register(name, options.category, options.reason, options.skip ? 'skipped' : options.todo ? 'todo' : 'registered', options.timeout, options.caseId)
  return test(name, options, async t => {
    const resourcesBefore = countTrackedResources()
    const owner: Audit = { category: options.category, active: true, points: new Map(), failures: [], pending: new Set() }
    try { await auditScope.run(owner, () => body(t)); completed('verified') } catch (error) { completed('failed'); throw error }
    finally {
      owner.active = false
      attachLeakCheck(t, resourcesBefore, completed.recordLeaks)
    }
  })
}

type AuditPoint = { id: string; executions: number; status: 'unbound' | 'verified' | 'failed'; assertionFailures: number }
type Audit = { category: CaseCategory; active: boolean; points: Map<string, AuditPoint>; failures: unknown[]; pending: Set<Promise<unknown>> }
const auditScope = new AsyncLocalStorage<Audit>()
function checkpointCall(fn: (...args: any[]) => any, args: any[]) {
  const owner = auditScope.getStore()
  if (!owner?.active) throw new Error('checkpoint assertion outside an active categorized case')
  const caller = getCallSites(30, { sourceMap: true }).find(site => /\/tests\//.test(site.scriptName) && !site.scriptName.endsWith('/support/flow-test.ts'))
  if (!caller) throw new Error('checkpoint source identity is missing')
  const path = caller.scriptName.startsWith('file:') ? fileURLToPath(caller.scriptName) : caller.scriptName
  const source = relative(resolve(import.meta.dirname, '../..'), path).replaceAll('\\', '/')
  if (!/^(?:business|framework|operations|observability|engineering|console)\/tests\//.test(source)) throw new Error('checkpoint source is outside a registered test root')
  const id = `${source}:${caller.lineNumber}:${caller.columnNumber}`
  const point = owner.points.get(id) ?? { id, executions: 0, status: 'unbound' as const, assertionFailures: 0 }
  owner.points.set(id, point)
  point.executions++
  const failed = (error: unknown) => { point.assertionFailures++; owner.failures.push(error) }
  try {
    const result = Reflect.apply(fn, strictAssert, args)
    if (result instanceof Promise) {
      owner.pending.add(result)
      void result.then(() => owner.pending.delete(result), error => { owner.pending.delete(result); failed(error) })
    }
    return result
  } catch (error) { failed(error); throw error }
}
export const checkpoint: Assertions = new Proxy(strictAssert, {
  apply(target, _receiver, args) { return checkpointCall(target, args) },
  get(target, key) {
    if (key === 'strict') throw new Error('use checkpoint assertions directly')
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? (...args: any[]) => checkpointCall(value, args) : value
  },
}) as Assertions

export class BusinessTrace {
  private expected: OperationExpectation[] = []
  operation(expected: OperationExpectation) { this.expected.push({ ...expected, checkpoints: structuredClone(expected.checkpoints) }) }
  async verify(owner: Audit) {
    const bound = new Set<string>()
    const errors: string[] = []
    for (const expected of this.expected) {
      try {
        const flow = new Flow()
        const operation = flow.operation(expected)
        for (const id of Object.keys(expected.checkpoints)) {
          if (bound.has(id)) throw new Error(`checkpoint bound to multiple operations: ${id}`)
          bound.add(id)
          const point = owner.points.get(id)
          if (!point) continue
          await operation.checkpoint(id, (check: Assertions) => { check.equal(point.assertionFailures, 0) })
        }
        await flow.finish()
        for (const id of Object.keys(expected.checkpoints)) owner.points.get(id)!.status = 'verified'
      } catch (error) {
        errors.push(String(error))
        for (const id of Object.keys(expected.checkpoints)) { const point = owner.points.get(id); if (point) point.status = 'failed' }
      }
    }
    return { lifecycle: this.expected.length ? (errors.length ? 'failed' : 'verified') : 'unbound',
      errors, unbound: [...owner.points.values()].filter(point => !bound.has(point.id)).map(point => point.id) }
  }
}
export function businessTest(name: string, options: import('node:test').TestOptions & { category: 'business' }, body: (t: TestContext, trace: BusinessTrace) => void | Promise<void>) {
  if (options.category !== 'business') throw new Error('businessTest requires business category')
  const completed = register(name, 'business', undefined, options.skip ? 'skipped' : options.todo ? 'todo' : 'registered', options.timeout)
  return test(name, options, async t => {
    const resourcesBefore = countTrackedResources()
    const owner: Audit = { category: 'business', active: true, points: new Map(), failures: [], pending: new Set() }
    const trace = new BusinessTrace()
    const observed: ObservedTraceCheck[] = []
    let failed = false
    let original: unknown
    await traceChecks.run(observed, () => auditScope.run(owner, async () => {
      try { await body(t, trace) } catch (error) { failed = true; original = error }
      finally { owner.active = false }
    }))
    attachLeakCheck(t, resourcesBefore, completed.recordLeaks)
    const verification = await trace.verify(owner)
    const businessFailed = failed || owner.failures.length > 0 || owner.pending.size > 0
    const traceFailed = verification.lifecycle !== 'verified' || verification.unbound.length > 0 || owner.points.size === 0
    const audit = { businessStatus: businessFailed ? 'failed' : 'passed',
      lifecycle: verification.lifecycle, checkpoints: [...owner.points.values()],
      errors: verification.errors, observedTraceChecks: observed, unfinishedAssertions: owner.pending.size }
    completed(businessFailed || traceFailed ? 'failed' : 'verified', audit)
    t.diagnostic(`Trace contract: lifecycle ${verification.lifecycle}; ${owner.points.size} reached checkpoints, ${verification.unbound.length} unbound (test bindings missing, production Trace not adjudicated).`)
    if (failed) throw original
    if (owner.pending.size) throw new Error('unfinished asynchronous checkpoint assertion')
    if (owner.failures.length) throw new AggregateError(owner.failures, 'caught checkpoint assertion failure')
    if (traceFailed) throw new Error(`TRACE_CONTRACT_FAILED: ${name}; lifecycle ${verification.lifecycle}; ${verification.unbound.length} unbound checkpoints; ${verification.errors.join('; ')}`)
  })
}
caseTest.after = test.after
caseTest.before = test.before
caseTest.beforeEach = test.beforeEach
caseTest.afterEach = test.afterEach
