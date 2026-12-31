// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import type { Assertions } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { caseTest as test, Flow } from '../../../testing/flow-test.js'
import { checkFlowTests, inspectFlowSource, inspectBusinessHelpers } from '../../../testing/flow-tests.js'
import { holdTimeout, testGate } from '../../../testing/async.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
const root = fileURLToPath(new URL('../../../..', import.meta.url))

test('test gates retain arrivals before observation and release only the held operation', { category: 'harness', reason: 'Deterministic ordering must work with both observer-first and operation-first execution, without replacing real I/O.' }, async t => {
  for (const operationFirst of [false, true]) {
    const gate = testGate<number>(t, 'real boundary')
    const observation = operationFirst ? undefined : gate.entered
    let completed = false
    const work = gate.enter(42).then(() => { completed = true })
    assert.equal(await (observation ?? gate.entered), 42)
    assert.equal(completed, false)
    assert.throws(() => gate.enter(43), /more than once/)
    gate.release(); gate.release()
    await work
    assert.equal(completed, true)
  }
  const early = testGate(t, 'released before arrival')
  early.release(); await early.enter(); await early.entered
})

test('test gates propagate failure, cancellation, missing arrival and missing release', { category: 'harness', reason: 'Negative controls reject absent scenarios and bound blocked operations instead of reporting a false race-test pass.' }, async t => {
  const failed = testGate(t, 'failed boundary')
  const error = new Error('I/O failed')
  failed.fail(error)
  await assert.rejects(failed.entered, error)
  await assert.rejects(failed.enter(), error)
  const controller = new AbortController()
  const cancelled = testGate({ signal: controller.signal, after: t.after.bind(t) }, 'cancelled boundary')
  const pending = cancelled.enter()
  controller.abort(error)
  await assert.rejects(pending, error)
  const expire = holdTimeout(t, 20)
  const missing = testGate(t, 'missing boundary', 20)
  await expire()
  await assert.rejects(missing.entered, /missing boundary: not entered/)
  const blocked = testGate(t, 'blocked boundary', 20)
  const stalled = blocked.enter()
  await expire()
  await assert.rejects(stalled, /blocked boundary: not released/)
  assert.throws(() => testGate(t, 'invalid deadline', 0), /positive integer/)
  for (const reached of [false, true]) {
    let cleanup!: () => void
    const abandoned = testGate({ signal: t.signal, after: callback => { cleanup = callback as () => void } }, 'abandoned boundary')
    const pending = reached ? abandoned.enter() : abandoned.entered
    assert.throws(cleanup, /test finished before (arrival|release)/)
    await assert.rejects(pending, /test finished before/)
  }
  let cleanup!: () => void
  const ignored = testGate({ signal: t.signal, after: callback => { cleanup = callback as () => void } }, 'unobserved deadline', 20)
  await expire()
  assert.throws(cleanup, /unobserved deadline: not entered/)
  await assert.rejects(ignored.entered, /unobserved deadline: not entered/)
})

function fixture() {
  const common = { operationId: 'op-1', traceId: '1'.repeat(32), spanId: '2'.repeat(16), componentId: 'test', nodeId: 'node', version: '1', status: 'ok' as const, startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:01Z' }
  const records: TelemetryRecord[] = [
    { ...common, kind: 'span', name: 'work' },
    ...['operation.started', 'phase.done', 'operation.completed'].map(name => ({ ...common, kind: 'event' as const, name, parentSpanId: common.spanId, attributes: { name: 'work' } })),
  ]
  const flow = new Flow(25)
  const operation = flow.operation({ name: 'work', componentId: 'test', terminal: 'ok', operationId: () => 'op-1', read: () => records, checkpoints: { done: { event: 'phase.done' } } })
  return { flow, operation, records }
}

test('every maintained Node test declares its category without legacy exemptions', { category: 'harness', reason: 'Static classification and assertion ownership gate.' }, () => {
  const result = checkFlowTests(root)
  assert.deepEqual(result.errors, [])
  assert.equal(result.legacy, 0)
  console.log(`Categorized files: ${result.categorized}; classification is not Trace verification`)
})

test('checkpoint requires real lifecycle, exact event and correct parent', { category: 'harness', reason: 'Negative controls for the assertion framework itself.' }, async () => {
  for (const mutation of ['none', 'missing-span', 'missing-event', 'duplicate', 'wrong-parent', 'wrong-id', 'wrong-terminal', 'before-start', 'after-end', 'invalid-time', 'reversed-time']) {
    const { flow, operation, records } = fixture()
    if (mutation === 'missing-span') records.shift()
    if (mutation === 'missing-event') records.splice(2, 1)
    if (mutation === 'duplicate') records.push({ ...records[2] })
    if (mutation === 'wrong-parent') records[2].parentSpanId = '3'.repeat(16)
    if (mutation === 'wrong-id') records[2].operationId = 'other'
    if (mutation === 'wrong-terminal') records[3].name = 'operation.failed'
    if (mutation === 'before-start') records[2].startedAt = '2025-12-31T23:59:59Z'
    if (mutation === 'after-end') records[2].endedAt = '2026-01-01T00:00:02Z'
    if (mutation === 'invalid-time') records[2].startedAt = 'invalid'
    if (mutation === 'reversed-time') {
      records[2].startedAt = '2026-01-01T00:00:01Z'
      records[2].endedAt = '2026-01-01T00:00:00Z'
    }

    await operation.checkpoint('done', (check: Assertions) => { check.equal(1, 1) })
    if (mutation === 'none') await flow.finish()
    else await assert.rejects(flow.finish(), { name: /Error/ }, mutation)
  }
})

test('Trace diagnostics distinguish lifecycle gaps from checkpoint attribute mismatches', { category: 'harness', reason: 'Missing evidence must identify the exact operation and checkpoint without weakening validation.' }, async () => {
  for (const mutation of ['span', 'start', 'event', 'attributes', 'component']) {
    const records = fixture().records
    records[2].attributes = { result: 'old' }
    if (mutation === 'span') records.shift()
    if (mutation === 'start') records.splice(1, 1)
    if (mutation === 'event') records.splice(2, 1)
    if (mutation === 'component') records[2].componentId = 'sibling'
    const flow = new Flow(1)
    const operation = flow.operation({ name: 'work', componentId: 'test', terminal: 'ok', operationId: () => 'op-1', read: () => records,
      checkpoints: { published: { event: 'phase.done', attributes: { result: 'new' } } },
    })
    await operation.checkpoint('published', (check: Assertions) => { check.equal(1, 1) })
    await assert.rejects(flow.finish(), (error: Error) => {
      assert.match(error.message, /test\/work operationId=op-1/)
      if (mutation === 'span') assert.match(error.message, /; span;/)
      else if (mutation === 'start') assert.match(error.message, /operation.started/)
      else if (mutation === 'attributes') assert.match(error.message, /checkpoint published: event phase.done attributes mismatch \(required \{"result":"new"\}; actual \[\{"result":"old"\}\]\)/)
      else assert.match(error.message, /checkpoint published: missing event phase.done/)
      return true
    })
  }
})

test('missing checkpoints, empty checks, swallowed assertions and leaked capabilities fail', { category: 'harness', reason: 'Runtime completeness and helper ownership.' }, async () => {
  await assert.rejects(new Flow().finish(), /no operation/)
  await assert.rejects(fixture().flow.finish(), /not executed/)
  const empty = fixture()
  await assert.rejects(empty.operation.checkpoint('done', () => {}), /execute an assertion/)
  await assert.rejects(empty.flow.finish(), /business assertions failed/)
  const failed = fixture()
  await assert.rejects(failed.operation.checkpoint('done', (check: Assertions) => { check.fail('business mismatch') }), /business mismatch/)
  await assert.rejects(failed.flow.finish(), /business assertions failed/)
  const swallowed = fixture()
  await assert.rejects(swallowed.operation.checkpoint('done', (check: Assertions) => {
    try { check.fail('must not be swallowed') } catch { }
  }), /caught assertion failure/)
  const leaked = fixture()
  let capability!: typeof assert
  await leaked.operation.checkpoint('done', (check: Assertions) => { capability = check; check.ok(true) })
  assert.throws(() => capability.ok(true), /outside/)
  await leaked.flow.finish()
  const unfinished = fixture()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const work = unfinished.operation.checkpoint('done', async (check: Assertions) => { await gate; check.ok(true) })
  await assert.rejects(unfinished.flow.finish(), /unfinished/)
  release(); await work
})

test('static classification handles aliases and rejects direct assertions and unawaited checkpoints', { category: 'harness', reason: 'Legal and illegal syntax for the test contract checker.' }, () => {
  const valid = "import { flowTest as scenario } from '../support/flow-test.js'; scenario('x', {category:'business'}, async flow=>{await flow.precondition('port', a=>a.ok(true))})"
  assert.deepEqual(inspectFlowSource('fixture.ts', valid), [])
  assert.ok(inspectFlowSource('fixture.ts', valid.replace('await flow.', 'flow.')).length)
  assert.ok(inspectFlowSource('fixture.ts', "import check from 'node:assert/strict';" + valid).length)
  assert.ok(inspectFlowSource('fixture.ts', valid.replace("category:'business'", "category:'unit'")).length)
  assert.ok(inspectFlowSource('fixture.ts', "import test from 'node:test'; test('x',()=>{})").length)
  assert.deepEqual(inspectFlowSource('fixture.ts', valid.replace("category:'business'", "category:'business',feature:{id:'component-upgrade',actor:'admin',trigger:'interactive'}")), [])
  assert.ok(inspectFlowSource('fixture.ts', valid.replace("category:'business'", "category:'business',feature:{id:featureId,actor:'admin',trigger:'interactive'}")).some(error => error.includes('feature metadata')))
  const scoped = valid.replace("category:'business'", "category:'business',feature:{id:'retry',actor:'user',trigger:'interactive',pathScope:'attempt'}")
  assert.deepEqual(inspectFlowSource('fixture.ts', scoped), [])
  assert.ok(inspectFlowSource('fixture.ts', scoped.replace("'attempt'", "'request'")).some(error => error.includes('pathScope')))
})

test('verified flow reports a stable feature path from the production operation contract', { category: 'harness', reason: 'Feature catalogs must be derived from completed runtime Trace verification rather than a second hand-written flow.' }, async () => {
  const { flow, operation } = fixture()
  await operation.checkpoint('done', (check: Assertions) => { check.equal(1, 1) })
  await flow.finish()
  const report = flow.report({ id: 'fixture-feature', actor: 'system', trigger: 'automatic' })
  assert.equal(report.featurePaths?.length, 1)
  assert.deepEqual(report.featurePaths?.[0], {
    featureId: 'fixture-feature', actor: 'system', trigger: 'automatic', outcome: 'completed', operations: [{
      name: 'work', componentId: 'test', terminal: 'ok', checkpoints: [{ name: 'done', event: 'phase.done' }],
    }],
  })
})


test('attempt paths isolate verified retry outcomes and reject unrelated operations', {
  category: 'harness', reason: 'Only repeated calls to a single root within one business instance can contribute separate attempt paths.',
}, async () => {
  const { observedOperation, observedTestContext } = await import('../../../testing/observed-operation-flow.js')
  const feature = { id: 'retry', actor: 'user', trigger: 'interactive' } as const
  for (const mode of ['retry', 'another-instance', 'another-operation', 'single'] as const) {
    const { context, records } = observedTestContext('retry-binding')
    const flow = new Flow()
    try {
      await observedOperation(flow, () => records, { name: 'save', componentId: 'fixture', terminal: 'error' }, async (check: Assertions) => {
        await check.rejects(context.observe.run('save', { componentId: 'fixture', 'business.instance.id': 'a' }, async () => {
          throw new Error('save failed')
        }), /save failed/)
      })
      if (mode !== 'single') {
        const name = mode === 'another-operation' ? 'commit' : 'save'
        await observedOperation(flow, () => records, { name, componentId: 'fixture', terminal: 'ok' }, async (check: Assertions) => {
          check.equal(await context.observe.run(name, { componentId: 'fixture', 'business.instance.id': mode === 'another-instance' ? 'b' : 'a' }, async () => 7), 7)
        })
      }
      await flow.finish()
      const reportAttempts = () => flow.report({ ...feature, pathScope: 'attempt' })
      if (mode !== 'retry') {
        assert.throws(reportAttempts, /one root operation in one business instance/)
        continue
      }
      assert.deepEqual(flow.report(feature).featurePaths?.map(path => path.operations.length), [2])
      assert.deepEqual(reportAttempts().featurePaths?.map(path => [path.outcome, path.operations.length]), [['failed', 1], ['completed', 1]])
    } finally {
      await context.fiber.dispose()
    }
  }
})

test('attempt paths reject nested calls even when the test omits the parent relationship', {
  category: 'harness', reason: 'A nested operation in the same Trace is not an independent retry.',
}, async () => {
  const { observedTestContext } = await import('../../../testing/observed-operation-flow.js')
  const { context, records } = observedTestContext('nested-retry')
  const flow = new Flow()
  try {
    const save = (id: string) => flow.operation({
      name: 'save', componentId: 'fixture', terminal: 'ok', operationId: () => id, read: () => records,
      checkpoints: { result: { event: 'operation.completed' } },
    })
    const child = save('child')
    const parent = save('parent')
    const attributes = { componentId: 'fixture', 'business.instance.id': 'a' }
    await parent.checkpoint('result', async (check: Assertions) => {
      const value = await context.observe.run('save', { ...attributes, 'operation.id': 'parent' }, async () =>
        context.observe.run('save', { ...attributes, 'operation.id': 'child' }, async () => 7))
      check.equal(value, 7)
    })
    await child.checkpoint('result', (check: Assertions) => {
      const spans = records.filter(record => record.kind === 'span' && record.name === 'save')
      check.equal(spans.length, 2)
      check.equal(spans.find(span => span.operationId === 'child')!.parentSpanId, spans.find(span => span.operationId === 'parent')!.spanId)
    })
    await flow.finish()
    assert.throws(() => flow.report({ id: 'retry', actor: 'user', trigger: 'interactive', pathScope: 'attempt' }), /distinct traces/)
  } finally {
    await context.fiber.dispose()
  }
})

test('Runner preserves categorized source identity and fails missing business verification', { category: 'harness', reason: 'Actual child Runner evidence and exit status, including a diagnostic.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.flow-contract-'))
  const api = pathToFileURL(join(root, 'engineering/testing/flow-test.ts')).href
  try {
    for (const fail of [false, true]) {
      const file = join(directory, `${fail ? 'failure' : 'success'}.test.ts`)
      const output = join(directory, 'result.json')
      writeFileSync(file, fail
        ? `import {flowTest} from ${JSON.stringify(api)}; flowTest('missing business operation', {category:'business'}, async()=>{});`
        : `import {caseTest} from ${JSON.stringify(api)}; caseTest('classified harness', {category:'harness',reason:'fixture'}, t=>{t.diagnostic('fixture diagnostic')});`)
      const result = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), file], {
        cwd: root, encoding: 'utf8', env: { ...process.env, ICODE_TEST_RESULTS: output },
      })
      assert.equal(result.status, fail ? 1 : 0, result.stderr)
      const report = JSON.parse(readFileSync(output, 'utf8'))
      assert.equal(report.files.length, 1, JSON.stringify(report.files))
      assert.ok(report.files[0].file.endsWith(`${fail ? 'failure' : 'success'}.test.ts`))
      assert.equal(report.files[0].scenarios.length, 1)
      assert.equal(report.files[0].scenarios[0].category, fail ? 'business' : 'harness')
      assert.equal(report.files[0].scenarios[0].contract, fail ? 'failed' : 'verified')
      assert.equal(report.files[0].status, fail ? 'failed' : 'passed')
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})


test('business helper imports cannot hide native assertions behind re-exports', { category: 'harness', reason: 'Transitive assertion ownership, including a legal guarded helper.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.flow-helper-'))
  try {
    const entry = join(directory, 'entry.ts')
    const helper = join(directory, 'helper.ts')
    writeFileSync(entry, "export { check } from './helper.js'")
    writeFileSync(helper, "import native from 'node:assert/strict'; export const check = () => native.ok(true)")
    assert.ok(inspectBusinessHelpers(root, entry).some(error => error.includes('unguarded assertions')))
    writeFileSync(helper, "export const check = (assert: {ok(value: unknown): void}) => assert.ok(true)")
    assert.deepEqual(inspectBusinessHelpers(root, entry), [])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('checkpoint migration retains original assertions and rejects unbound, unawaited and swallowed failures', { category: 'harness', reason: 'Subprocess controls for business audit outcomes and assertion signatures.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.checkpoint-contract-'))
  const api = pathToFileURL(join(root, 'engineering/testing/flow-test.ts')).href
  try {
    for (const [name, body, businessStatus] of [
      ['unbound', 'for(let i=0;i<3;i++) checkpoint.equal(i,i); await checkpoint.rejects(Promise.reject(Error("expected")), /expected/)', 'passed'],
      ['original', 'checkpoint.equal(1,2,"original business mismatch")', 'failed'],
      ['swallowed', 'try {checkpoint.equal(1,2)} catch {}', 'failed'],
      ['unfinished', 'checkpoint.rejects(new Promise(()=>{}))', 'failed'],
    ]) {
      const file = join(directory, `${name}.test.ts`)
      const report = join(directory, `${name}.json`)
      writeFileSync(file, `import {businessTest, checkpoint} from ${JSON.stringify(api)}; businessTest('${name}',{category:'business'},async()=>{${body}})`)
      const result = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), file], {
        cwd: root, encoding: 'utf8', env: { ...process.env, ICODE_TRACE_AUDIT: report },
      })
      assert.equal(result.status, 1, result.stdout + result.stderr)
      const actual = JSON.parse(readFileSync(report, 'utf8')).cases[0]
      assert.equal(actual.audit.businessStatus, businessStatus)
      assert.equal(actual.audit.lifecycle, 'unbound')
      assert.equal(actual.status, 'failed')
      if (name === 'unbound') {
        assert.equal(actual.audit.checkpoints.length, 2)
        assert.equal(actual.audit.checkpoints[0].executions, 3)
      }
      if (name === 'original') assert.match(result.stdout, /original business mismatch/)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('migration bindings verify actual lifecycle and do not reuse a sibling checkpoint', { category: 'harness', reason: 'A migration adapter has a positive path and rejects incomplete mappings.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.checkpoint-binding-'))
  const api = pathToFileURL(join(root, 'engineering/testing/flow-test.ts')).href
  try {
    for (const extra of [false, true]) {
      const file = join(directory, `${extra ? 'incomplete' : 'complete'}.test.ts`)
      const report = join(directory, 'audit.json')
      const records = fixture().records
      const id = `${relative(root, file).replaceAll('\\', '/')}:3:12`
      writeFileSync(file, `import {businessTest, checkpoint} from ${JSON.stringify(api)};
businessTest('binding', {category:'business'}, async(t,trace)=>{
checkpoint.equal(1,1);
${extra ? 'checkpoint.ok(true);' : ''}
trace.operation({name:'work',componentId:'test',terminal:'ok',operationId:()=> 'op-1',read:()=>${JSON.stringify(records)},checkpoints:{${JSON.stringify(id)}:{event:'phase.done'}}});
});`)
      const result = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), file], {
        cwd: root, encoding: 'utf8', env: { ...process.env, ICODE_TRACE_AUDIT: report },
      })
      const actual = JSON.parse(readFileSync(report, 'utf8')).cases[0]
      assert.equal(result.status, extra ? 1 : 0, result.stdout + result.stderr + JSON.stringify(actual))
      assert.equal(actual.audit.lifecycle, 'verified')
      assert.equal(actual.audit.checkpoints[0].status, 'verified')
      if (extra) assert.equal(actual.audit.checkpoints[1].status, 'unbound')
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})


test('classification discovers tests in newly introduced directories and aliased declarations', { category: 'harness', reason: 'New business suites cannot escape classification by moving outside existing suite directories.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.discovery-'))
  try {
    mkdirSync(join(directory, 'business/tests/unit/new-domain/nested'), { recursive: true })
    mkdirSync(join(directory, 'engineering/testing'), { recursive: true })
    writeFileSync(join(directory, 'engineering/testing/flow-test.ts'), 'export {}')
    const file = join(directory, 'business/tests/unit/new-domain/nested/entry.test.ts')
    writeFileSync(file, "import test from 'node:test'; test('unclassified',()=>{})")
    assert.ok(checkFlowTests(directory).errors.some(error => error.includes('no categorized cases')))
    writeFileSync(file, "import {flowTest as scenario} from '../../../../../engineering/testing/flow-test.js'; scenario('new business',{category:'business'},async flow=>{})")
    const inventory = checkFlowTests(directory)
    assert.deepEqual(inventory.errors, [])
    assert.equal(inventory.categorized, 1)
    assert.equal(inventory.cases[0].category, 'business')
    assert.equal(inventory.cases[0].name, 'new business')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('classification and helper ownership cover the six responsibility test roots', { category: 'harness', reason: 'Relocated business suites and helpers retain positive discovery and native assertion rejection.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.owner-discovery-'))
  try {
    mkdirSync(join(directory, 'engineering/testing'), { recursive: true })
    writeFileSync(join(directory, 'engineering/testing/flow-test.ts'), 'export {}')
    for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) {
      const folder = join(directory, owner, 'tests/unit/sample')
      mkdirSync(folder, { recursive: true })
      const file = join(folder, `${owner}.test.ts`)
      writeFileSync(file, "import {caseTest as scenario} from '../../../../engineering/testing/flow-test.js'; scenario('classified',{category:'harness',reason:'fixture'},()=>{})")
    }
    assert.equal(checkFlowTests(directory).categorized, 6)
    assert.deepEqual(checkFlowTests(directory).errors, [])
    const helper = join(directory, 'business/tests/support/assertion.ts')
    mkdirSync(join(directory, 'business/tests/support'), { recursive: true })
    writeFileSync(helper, "import assert from 'node:assert/strict'; export const check = () => assert.ok(true)")
    const entry = join(directory, 'business/tests/unit/sample/business.test.ts')
    writeFileSync(entry, "import {flowTest} from '../../../../engineering/testing/flow-test.js'; import '../../support/assertion.js'; flowTest('business',{category:'business'},async()=>{})")
    assert.ok(checkFlowTests(directory).errors.some(error => error.includes('unguarded assertions')))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('classification skips top-level test scratch directories without exempting nested directories', { category: 'harness', reason: 'Parallel runner/flow/startup scratch fixtures under <scope>/tests/.<tmp> must not race with checkFlowTests, while nested directories remain enforced.' }, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.scratch-filter-'))
  try {
    mkdirSync(join(directory, 'engineering/tests/.test-runner-tmp'), { recursive: true })
    mkdirSync(join(directory, 'framework/tests/.scenario-lifetime-tmp'), { recursive: true })
    mkdirSync(join(directory, 'business/tests/coverage/owner-tmp'), { recursive: true })
    mkdirSync(join(directory, 'business/tests/unit/sample'), { recursive: true })
    mkdirSync(join(directory, 'engineering/testing'), { recursive: true })
    writeFileSync(join(directory, 'engineering/testing/flow-test.ts'), 'export {}')
    writeFileSync(join(directory, 'engineering/tests/.test-runner-tmp/unclassified.test.ts'), "import test from 'node:test'; test('scratch',()=>{})")
    writeFileSync(join(directory, 'framework/tests/.scenario-lifetime-tmp/unclassified.test.ts'), "import test from 'node:test'; test('scratch',()=>{})")
    writeFileSync(join(directory, 'business/tests/coverage/owner-tmp/unclassified.test.ts'), "import test from 'node:test'; test('scratch',()=>{})")
    writeFileSync(join(directory, 'business/tests/unit/sample/valid.test.ts'), "import {caseTest} from '../../../../engineering/testing/flow-test.js'; caseTest('valid',{category:'harness',reason:'fixture'},()=>{})")
    const clean = checkFlowTests(directory)
    assert.deepEqual(clean.errors, [])
    assert.equal(clean.categorized, 1)
    mkdirSync(join(directory, 'business/tests/unit/.nested'), { recursive: true })
    writeFileSync(join(directory, 'business/tests/unit/.nested/unclassified.test.ts'), "import test from 'node:test'; test('nested',()=>{})")
    const nested = checkFlowTests(directory)
    assert.ok(nested.errors.some(error => error.includes('business/tests/unit/.nested/unclassified.test.ts') && error.includes('no categorized cases')))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('direct operation binding rejects historical records and same-name sibling calls', { category: 'harness', reason: 'Checks direct invocation helper identity against real telemetry from isolated operations.' }, async () => {
  const { observedOperation, observedTestContext } = await import('../../../testing/observed-operation-flow.js')
  for (const mode of ['current', 'historical-only', 'duplicate-call'] as const) {
    const { context, records } = observedTestContext('direct-binding')
    const flow = new Flow(25)
    try {
      await context.observe.run('save', { componentId: 'fixture' }, async () => 7)
      const historical = records.slice()
      await observedOperation(flow, () => mode === 'historical-only' ? historical : records, {
        name: 'save', componentId: 'fixture', terminal: 'ok',
      }, async (check: Assertions) => {
        check.equal(await context.observe.run('save', { componentId: 'fixture' }, async () => 7), 7)
        if (mode === 'duplicate-call') await context.observe.run('save', { componentId: 'fixture' }, async () => 8)
      })
      await context.fiber.dispose()
      if (mode === 'current') await flow.finish()
      else await assert.rejects(flow.finish(), mode === 'historical-only' ? /missing operation identity/ : /expected one span|duplicate|exactly once/)
    } finally { await context.fiber.dispose() }
  }
})

test('staged binding preserves the returned promise and rejects reuse or missing checkpoints', { category: 'harness', reason: 'Protects staged asynchronous business bindings without synthesizing evidence.' }, async () => {
  const { bindObservedOperation, observedTestContext } = await import('../../../testing/observed-operation-flow.js')
  for (const complete of [true, false]) {
    const { context, records } = observedTestContext('staged-binding')
    const flow = new Flow(25)
    let calls = 0
    const binding = bindObservedOperation(flow, () => records, { name: 'close', componentId: 'fixture', terminal: 'ok', checkpoints: {
      finished: { event: 'operation.completed', attributes: { name: 'close' } },
    } })
    let original: Promise<number> | undefined
    try {
      const returned = binding.run(() => {
        original = context.observe.run('close', { componentId: 'fixture' }, async () => { calls++; return 7 })
        return original
      })
      assert.equal(returned, original)
      assert.throws(() => binding.run(() => { calls++; return 8 }), /only invoke once/)
      const value = await returned
      assert.equal(calls, 1)
      if (complete) await binding.checkpoint('finished', (check: Assertions) => { check.equal(value, 7) })
      await context.fiber.dispose()
      if (complete) await flow.finish()
      else await assert.rejects(flow.finish(), /checkpoint not executed/)
    } finally { await context.fiber.dispose() }
  }
})

test('nested request binding validates every parent link before accepting child evidence', { category: 'harness', reason: 'Rejects crossed HTTP and business-operation parent chains.' }, async () => {
  const { observedOperation, observedTestContext } = await import('../../../testing/observed-operation-flow.js')
  for (const crossed of [false, true]) {
    const { context, records } = observedTestContext('nested-binding')
    const flow = new Flow(25)
    try {
      await observedOperation(flow, () => records, { name: 'work', componentId: 'worker', terminal: 'ok', parentOperations: [
        { name: 'http', componentId: 'gateway' }, { name: 'dispatch', componentId: 'gateway' },
      ] }, async (check: Assertions) => {
        const value = await context.observe.run('http', { componentId: 'gateway' }, () =>
          context.observe.run('dispatch', { componentId: 'gateway' }, () =>
            context.observe.run('work', { componentId: 'worker' }, async () => 7)))
        check.equal(value, 7)
      })
      await context.fiber.dispose()
      if (crossed) records.find(record => record.kind === 'span' && record.name === 'dispatch')!.parentSpanId = 'f'.repeat(16)
      if (crossed) await assert.rejects(flow.finish(), /injected request chain/)
      else await flow.finish()
    } finally { await context.fiber.dispose() }
  }
})

test('static UI race guards reject broad page checkbox selectors, unscoped ant-select options, and new waitForTimeout calls', {
  category: 'harness',
  reason: 'Verifies the AST guards in flow-tests.ts block flaky Playwright anti-patterns while allowing scoped and helper-based alternatives.',
}, () => {
  const header = "import { caseTest } from '../../../testing/flow-test.js';\n"
  const wrap = (body: string) => `${header}caseTest('fixture', { category: 'unit', reason: 'fixture' }, async () => {\n${body}\n})\n`

  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await page.getByRole('checkbox').last().check()")).some(e => e.includes('scope checkbox interaction')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await f.page.getByRole('checkbox').first().click()")).some(e => e.includes('scope checkbox interaction')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await page.getByRole('row', { name: /#7/ }).getByRole('checkbox').check()")), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await page.getByRole('checkbox').first().waitFor()")), [])

  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await page.locator('.ant-select-item-option-content').filter({ hasText: 'A' }).click()")).some(e => e.includes('selectAntdOption')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await f.page.locator('.ant-select-item-option').getByText('A').click()")).some(e => e.includes('selectAntdOption')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content').allTextContents()")).some(e => e.includes('openAntdSelectDropdown')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("await dialog.locator('.ant-select-dropdown').getByText('A').click()")).some(e => e.includes('openAntdSelectDropdown')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap("const dropdown = await openAntdSelectDropdown(page, '域'); await dropdown.locator('.ant-select-item-option').getByText('A').click()")), [])

  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap('await page.waitForTimeout(100)')).some(e => e.includes('avoid waitForTimeout()')))
  assert.ok(inspectFlowSource('business/tests/integration/project-management/project-live.test.ts', wrap('await page.waitForTimeout(100)')).some(e => e.includes('avoid waitForTimeout()')))
  assert.deepEqual(inspectFlowSource('framework/tests/integration/ui/ui-shell-contracts.test.ts', wrap('await page.waitForTimeout(100); await page.waitForTimeout(200); await page.waitForTimeout(300)')), [])
  assert.ok(inspectFlowSource('framework/tests/integration/ui/ui-shell-contracts.test.ts', wrap('await page.waitForTimeout(100); await page.waitForTimeout(200); await page.waitForTimeout(300); await page.waitForTimeout(400)')).some(e => e.includes('avoid waitForTimeout()')))

  const toctouSameLocator = `
    const card = f.page.locator('[data-config-entry=skill]')
    await f.page.waitForFunction(() => document.querySelector('[data-config-entry=skill]')?.textContent?.includes('来源 2 项'))
    const text = await card.innerText()
    assert.match(text, /来源 2 项/)
  `
  const toctouInlineSelector = `
    await page.waitForFunction(() => document.querySelector('[data-status]')?.textContent?.includes('done'))
    const text = await page.locator('[data-status]').textContent()
    assert.equal(text, 'done')
  `
  const safeSingleFrame = `
    const text = await (await f.page.waitForFunction(() => {
      const el = document.querySelector('[data-config-entry=skill]')
      return el?.textContent?.includes('来源 2 项') ? el.textContent : null
    })).jsonValue()
    assert.match(String(text), /来源 2 项/)
  `
  const safeWithAriaBusy = `
    await page.waitForFunction(() => document.querySelector('[data-config-entry=skill]')?.getAttribute('aria-busy') === 'false')
    const text = await page.locator('[data-config-entry=skill]').innerText()
    assert.match(text, /来源 2 项/)
  `
  const safeDifferentTarget = `
    await page.waitForFunction(() => document.querySelector('[data-config-entry=skill]')?.textContent?.includes('来源 2 项'))
    const text = await page.locator('[data-summary]').innerText()
    assert.match(text, /ready/)
  `
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(toctouSameLocator)).some(e => e.includes('separate innerText()/textContent()')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(toctouInlineSelector)).some(e => e.includes('separate innerText()/textContent()')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(safeSingleFrame)), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(safeWithAriaBusy)), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(safeDifferentTarget)), [])
  assert.deepEqual(inspectFlowSource('business/tests/integration/agent-resources/resource-publication-ui.test.ts', wrap(toctouInlineSelector)), [])
  assert.ok(inspectFlowSource('business/tests/integration/agent-resources/resource-publication-ui.test.ts', wrap(`${toctouInlineSelector}\n${toctouInlineSelector}`)).some(e => e.includes('separate innerText()/textContent()')))

  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal(await card.textContent(), 'done')`)).some(e => e.includes('assertLocatorText')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.match(await card.innerText(), /done/)`)).some(e => e.includes('assertLocatorText')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.ok(String(await card.textContent()).includes('done'))`)).some(e => e.includes('assertLocatorText')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`await assertLocatorText(card, 'done')`)), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal((await card.innerText()).includes('secret'), false)`)), [])

  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal(await card.isVisible(), true)`)).some(e => e.includes('assertLocatorVisible')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal(await card.count(), 0)`)).some(e => e.includes('assertLocatorCount')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal(await card.getAttribute('aria-disabled'), 'true')`)).some(e => e.includes('assertLocatorAttribute')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.equal(await input.inputValue(), 'v')`)).some(e => e.includes('assertLocatorValue')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`assert.ok(!(await box.isChecked()))`)).some(e => e.includes('assertLocatorChecked')))
  assert.ok(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`checkpoint.equal(await btn.isDisabled(), true)`)).some(e => e.includes('assertLocatorDisabled')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-ui.test.ts', wrap(`await assertLocatorVisible(card); await assertLocatorCount(card, 0); await assertLocatorDisabled(btn, true)`)), [])
  assert.deepEqual(inspectFlowSource('framework/tests/integration/ui/update-notifications.test.ts', wrap(`assert.equal(await card.isVisible(), true)`)), [])
  assert.ok(inspectFlowSource('framework/tests/integration/ui/update-notifications.test.ts', wrap(`assert.equal(await card.isVisible(), true); assert.equal(await card.count(), 1)`)).some(e => e.includes('assertLocatorVisible')))
})

test('direct and repeated frame waits cannot substitute for browser completion', {
  category: 'harness', reason: 'Covers both browser-side scroll sampling and repeated Playwright calls without banning real frame observers.',
}, () => {
  const inspect = (body: string, file = 'framework/tests/integration/ui/sample.test.ts') => inspectFlowSource(file, `
    import { caseTest } from '../../../testing/flow-test.js'
    caseTest('example', { category: 'unit', reason: 'fixture' }, async () => { ${body} })
  `)
  for (const body of [
    'await page.waitForFunction(async () => { for (let i = 0; i < 5; i++) { await new Promise(requestAnimationFrame); if (el.scrollTop !== top) return false } return true })',
    'for (let stable = 0; stable < 3;) { stable = ready() ? stable + 1 : 0; await page.evaluate(() => new Promise<void>(r => window.requestAnimationFrame(() => r()))) }',
    'while (++frames <= 5) await new Promise(r => requestAnimationFrame(r))',
  ]) assert.ok(inspect(body).some(error => error.includes('counted frame waits')), body)
  const nested = 'await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => requestAnimationFrame(resolve))));'
  assert.ok(inspect(nested).some(error => error.includes('nested frame waits')))
  assert.ok(inspect("await page.evaluate('new Promise(requestAnimationFrame)')").some(error => error.includes('direct frame waits')))
  assert.ok(inspect('await page.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)').some(error => error.includes('nested frame waits')))
  const legacy = 'framework/tests/integration/ui/teams-extensions-view.test.ts'
  assert.ok(inspect(nested, legacy).some(error => error.includes('nested frame waits')))
  assert.ok(inspect('await new Promise(requestAnimationFrame)').some(error => error.includes('direct frame waits')))
  assert.ok(inspect(nested.repeat(2), legacy).some(error => error.includes('nested frame waits')))
  for (const body of [
    'await new Promise(resolve => view.addEventListener("scrollend", () => requestAnimationFrame(resolve)))',
    'await waitForScrollEnd(viewport, () => link.click(), "down")',
    'requestAnimationFrame(function sample() { records.push(read()); requestAnimationFrame(sample) })',
    'for (let i = 0; i < 3; i++) { await page.waitForFunction(() => ready()); requestAnimationFrame(draw) }',
    'for (let i = 0; i < 3; i++) { const note = "new Promise(requestAnimationFrame)" }',
  ]) assert.deepEqual(inspect(body), [], body)
})

test('static blind-sleep guard blocks new non-loop fixed delays while allowing polling loops, zero-delay yields, deadline timers, and ratcheted legacy ceilings', {
  category: 'harness',
  reason: 'Prevents flaky fixed-sleep startup/async races like multi-agent-foundation.test.ts from entering new tests without false positives on polling loops or explicit timer deadlines.',
}, () => {
  const header = "import { caseTest } from '../../../testing/flow-test.js';\n"
  const wrap = (body: string, extraImports = '') => `${extraImports}${header}caseTest('fixture', { category: 'unit', reason: 'fixture' }, async () => {\n${body}\n})\n`

  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await new Promise(resolve => setTimeout(resolve, 150))')).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await new Promise(resolve => { setTimeout(() => resolve(), 50) })')).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await delay(100)')).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await sleep(50)')).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await waitMs(40)', "import { setTimeout as waitMs } from 'node:timers/promises';\n")).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.ok(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await tp.setTimeout(40)', "import * as tp from 'node:timers/promises';\n")).some(e => e.includes('avoid blind fixed-delay sleep')))

  assert.deepEqual(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('while (!ready) { await new Promise(resolve => setTimeout(resolve, 20)) }')), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('for (let i = 0; i < 10; i++) { await delay(10) }')), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('await delay(0); await new Promise(resolve => setTimeout(resolve, 0))')), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap('const sleep = async (ms: number) => { await new Promise(resolve => setTimeout(resolve, ms)) }')), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-async.test.ts', wrap("await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('timeout')), 5000); onReady(() => { clearTimeout(timer); resolve(undefined) }) })")), [])

  assert.ok(inspectFlowSource('business/tests/integration/agent-management/multi-agent-foundation.test.ts', wrap('await new Promise(resolve => setTimeout(resolve, 150))')).some(e => e.includes('avoid blind fixed-delay sleep')))
  assert.deepEqual(inspectFlowSource('business/tests/integration/account-access/account-access.test.ts', wrap('await new Promise(resolve => setTimeout(resolve, 100))')), [])
  assert.ok(inspectFlowSource('business/tests/integration/account-access/account-access.test.ts', wrap('await new Promise(resolve => setTimeout(resolve, 100)); await new Promise(resolve => setTimeout(resolve, 100))')).some(e => e.includes('avoid blind fixed-delay sleep')))
})

test('static port TOCTOU guard blocks new probe-and-close freePort helpers while allowing reservations and refused-port tests', {
  category: 'harness',
  reason: 'Verifies flow-tests.ts rejects new listen(0)-then-close port probes while allowing reserveLoopbackPort/port:0 and explicit closed-port fixtures.',
}, () => {
  const header = "import { caseTest } from '../../../testing/flow-test.js';\n"
  const wrap = (helper: string) => `${header}${helper}\ncaseTest('fixture', { category: 'unit', reason: 'fixture' }, async () => {})\n`

  const naiveFreePort = `
    async function freePort() {
      const server = createServer().listen(0, '127.0.0.1')
      await once(server, 'listening')
      const port = server.address().port
      await closeTestServer(server)
      return port
    }
  `
  const naiveArrowPort = `
    const allocatePort = async () => {
      const s = createServer()
      await new Promise(r => s.listen({ port: 0, host: '127.0.0.1' }, r))
      const p = s.address().port
      await new Promise(r => s.close(r))
      return p
    }
  `
  const holdingReservation = `
    const reservePort = async () => {
      const s = createServer().listen(0, '127.0.0.1')
      await once(s, 'listening')
      return { port: s.address().port, release: () => new Promise(r => s.close(r)) }
    }
  `
  const refusedPortFixture = `
    async function refusedPort() {
      const s = createServer().listen(0, '127.0.0.1')
      await once(s, 'listening')
      const p = s.address().port
      await new Promise(r => s.close(r))
      return p
    }
  `

  assert.ok(inspectFlowSource('business/tests/unit/new-port.test.ts', wrap(naiveFreePort)).some(e => e.includes('avoid probe-and-close ephemeral port helpers')))
  assert.ok(inspectFlowSource('business/tests/unit/new-port.test.ts', wrap(naiveArrowPort)).some(e => e.includes('avoid probe-and-close ephemeral port helpers')))
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-port.test.ts', wrap(holdingReservation)), [])
  assert.deepEqual(inspectFlowSource('business/tests/unit/new-port.test.ts', wrap(refusedPortFixture)), [])
  assert.ok(inspectFlowSource('observability/tests/integration/telemetry/trace-flow.test.ts', wrap(naiveFreePort)).some(e => e.includes('avoid probe-and-close ephemeral port helpers')))
})

test('Runner propagates stable caseId into ICODE_TEST_RESULTS and rejects duplicate or invalid caseId and quality metadata', {
  category: 'harness',
  reason: 'Verifies end-to-end caseId persistence through flow-test registration and test-reporter into ICODE_TEST_RESULTS JSON while failing fast on duplicate caseIds or invalid quality descriptors.',
}, () => {
  const directory = mkdtempSync(join(root, 'engineering/tests/.case-id-contract-'))
  const api = pathToFileURL(join(root, 'engineering/testing/flow-test.ts')).href
  try {
    const validFile = join(directory, 'valid.test.ts')
    const validOutput = join(directory, 'valid-result.json')
    const records = fixture().records
    writeFileSync(validFile, [
      `import { caseTest, flowTest } from ${JSON.stringify(api)};`,
      `caseTest('tagged unit case', {`,
      `  category: 'unit',`,
      `  reason: 'fixture',`,
      `  caseId: 'dlv-fixture-unit-case',`,
      `  quality: { title: 'Unit fixture', summary: 'Verifies caseId propagation', domainKey: 'eng-testing', relatedDomainKeys: ['eng-release'], flowRefs: [{ flowKey: 'product-release-delivery', stepKey: 'package-prepare' }], actors: ['system'], steps: ['run fixture'] },`,
      `}, () => {});`,
      `caseTest('untagged unit case', { category: 'unit', reason: 'fixture' }, () => {});`,
      `flowTest('tagged business flow', {`,
      `  category: 'business',`,
      `  caseId: 'dlv-fixture-flow-case',`,
      `  quality: { title: 'Flow fixture', summary: 'Verifies flow caseId propagation', domainKey: 'eng-testing', steps: ['verify flow'] },`,
      `}, async flow => {`,
      `  const op = flow.operation({ name: 'work', componentId: 'test', terminal: 'ok', operationId: () => 'op-1', read: () => ${JSON.stringify(records)}, checkpoints: { done: { event: 'phase.done' } } });`,
      `  await op.checkpoint('done', check => { check.equal(1, 1) });`,
      `});`,
    ].join('\n'))
    const validRun = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), validFile], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ICODE_TEST_RESULTS: validOutput },
    })
    assert.equal(validRun.status, 0, validRun.stdout + validRun.stderr)
    const report = JSON.parse(readFileSync(validOutput, 'utf8'))
    assert.equal(report.files.length, 1)
    const byName = new Map<string, any>(report.files[0].scenarios.map((row: any) => [row.name, row]))
    assert.equal(byName.get('tagged unit case')?.caseId, 'dlv-fixture-unit-case')
    assert.equal(byName.get('tagged business flow')?.caseId, 'dlv-fixture-flow-case')
    assert.equal(Object.hasOwn(byName.get('untagged unit case'), 'caseId'), false)

    for (const [label, snippet, pattern] of [
      [
        'duplicate-case-id',
        `import { caseTest } from ${JSON.stringify(api)}; caseTest('a', { category: 'unit', reason: 'r', caseId: 'dup-id' }, () => {}); caseTest('b', { category: 'unit', reason: 'r', caseId: 'dup-id' }, () => {});`,
        /duplicate categorized scenario caseId/,
      ],
      [
        'invalid-case-id',
        `import { caseTest } from ${JSON.stringify(api)}; caseTest('bad', { category: 'unit', reason: 'r', caseId: '  ' }, () => {});`,
        /invalid categorized scenario caseId/,
      ],
      [
        'repeat-related-domain',
        `import { caseTest } from ${JSON.stringify(api)}; caseTest('bad-q', { category: 'unit', reason: 'r', caseId: 'q-id', quality: { title: 't', summary: 's', domainKey: 'eng-testing', relatedDomainKeys: ['eng-testing'], steps: ['s'] } }, () => {});`,
        /relatedDomainKeys must be unique and not repeat domainKey/,
      ],
    ] as const) {
      const badFile = join(directory, `${label}.test.ts`)
      writeFileSync(badFile, snippet)
      const badRun = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), badFile], {
        cwd: root,
        encoding: 'utf8',
      })
      assert.notEqual(badRun.status, 0, label)
      assert.match(badRun.stdout + badRun.stderr, pattern, label)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
