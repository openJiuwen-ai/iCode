// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { parseScript } from '../../../domain/workflow-designer/src/client/script-parse.js'
import { diffManifest, toManifest, validateModel } from '../../../domain/workflow-designer/src/client/script-graph.js'
import type { EngineManifest } from '../../../domain/workflow-designer/src/contract.js'
import type {
  EdgeStatement, JoinStatement, LoopStatement, NodeStatement,
  PredicateSpec, PythonNodeSpec, ScriptModel, Statement, SwitchStatement,
} from '../../../domain/workflow-designer/src/client/script-model.js'

const SUPPORT_DIR = join(import.meta.dirname, '../../support/workflow-designer')
const SCRIPT_DIR = join(SUPPORT_DIR, 'scripts')
const ORACLE_DIR = join(SUPPORT_DIR, 'oracle')
const NEGATIVE_DIR = join(SCRIPT_DIR, 'negative')

const readCorpus = (relative: string): string => readFileSync(join(SCRIPT_DIR, relative), 'utf8')
const readOracle = (name: string): EngineManifest =>
  JSON.parse(readFileSync(join(ORACLE_DIR, `${name}.manifest.json`), 'utf8')) as EngineManifest

const GRAPH_LEVEL: { file: string; code: string }[] = [
  { file: 'cycle.py', code: 'cycle' },
  { file: 'join-other-in-edge.py', code: 'join-target-other-in-edge' },
  { file: 'no-output.py', code: 'output-missing' },
  { file: 'start-twice.py', code: 'start-twice' },
  { file: 'switch-twice.py', code: 'switch-twice' },
  { file: 'unreachable.py', code: 'unreachable' },
]
const READER_LEVEL = ['bad-name.py', 'reserved-name.py', 'nested-loop.py', 'loop-body-not-callable.py']


const pred = (name: string): PredicateSpec => ({ name, form: { kind: 'always', value: true }, body: `def ${name}(value):\n    return True` })
const py = (id: string, arity: 1 | 2 = 1): PythonNodeSpec =>
  ({ kind: 'python', id, fn: id, arity, isAsync: false, timeoutSeconds: 300, retry: { maxAttempts: 1, backoff: 0 }, body: `def ${id}(value):\n    return value` })
const node = (spec: PythonNodeSpec): NodeStatement => ({ kind: 'node', node: spec })
const edge = (src: string, dst: string, when: PredicateSpec | null = null): EdgeStatement => ({ kind: 'edge', src, dst, when })
const start = (id: string): Statement => ({ kind: 'start', node: id })
const output = (id: string): Statement => ({ kind: 'output', node: id })
const model = (statements: Statement[]): ScriptModel => ({ title: 'T', description: null, statements })
const codesOf = (script: ScriptModel): string[] => validateModel(script).errors.map((issue) => issue.code)


caseTest('the five positive corpus scripts project to the oracle manifest field-for-field', { category: 'unit', reason: 'The self-held reader is only trustworthy if its projection equals the graph the engine actually ran; the oracle manifests are captured from real runs, so a field-for-field match is the evidence that the projection is faithful.' }, () => {
  for (const name of ['linear', 'branching', 'looping', 'agentic', 'staging']) {
    const parsed = parseScript(readCorpus(`${name}.py`), name)
    assert.equal(parsed.state, 'parsed', `${name} 应可解析`)
    const script = parsed.model
    assert.ok(script, `${name} 缺模型`)
    const validation = validateModel(script)
    assert.deepEqual(validation.errors, [], `${name} 不应有校验错误：${JSON.stringify(validation.errors)}`)

    const ours = toManifest(script)
    const engine = readOracle(name)
    const diffs = diffManifest(ours, engine)
    assert.deepEqual(diffs, [], `${name} 与 oracle 不一致：\n${diffs.join('\n')}`)
    assert.deepEqual(ours, engine, `${name} 深比较不一致`)
  }
})


caseTest('negative corpus: graph-level violations carry the engine-stable code', { category: 'unit', reason: 'The reader lets these graphs through on purpose; the validator owns their evidence, and each one must surface the code that mirrors the engine error recorded in negative-errors.json.' }, () => {
  for (const row of GRAPH_LEVEL) {
    const parsed = parseScript(readCorpus(`negative/${row.file}`), row.file.replace(/\.py$/, ''))
    assert.equal(parsed.state, 'parsed', `${row.file} 是图级违规，读取器应读得出模型`)
    const script = parsed.model
    assert.ok(script, `${row.file} 缺模型`)
    const codes = codesOf(script)
    assert.ok(codes.includes(row.code), `${row.file} 期望错误码 ${row.code}，实际 ${JSON.stringify(codes)}`)
  }
})

caseTest('negative corpus: the cases the reader already refuses stay reader failures, covered one-to-one', { category: 'unit', reason: 'Four engine violations never reach the graph (dynamic/`->`/`join:` names and a loop body that is not a callable); asserting they stay unparsed keeps the validator from silently claiming coverage it does not have.' }, () => {
  for (const file of READER_LEVEL) {
    const parsed = parseScript(readCorpus(`negative/${file}`), file.replace(/\.py$/, ''))
    assert.equal(parsed.state, 'unparsed', `${file} 读取器应判 unparsed`)
    assert.equal(parsed.model, null, `${file} 无模型时不应给出图`)
  }
  const engineCases = Object.keys(JSON.parse(readFileSync(join(ORACLE_DIR, 'negative-errors.json'), 'utf8')) as Record<string, string>)
  const covered = [...GRAPH_LEVEL.map((row) => row.file), ...READER_LEVEL].map((file) => file.replace(/\.py$/, ''))
  assert.deepEqual([...engineCases].sort(), [...covered].sort())
})


caseTest('a join target reached by another direct edge is join-target-other-in-edge', { category: 'unit', reason: 'A join owns its target; an extra direct in-edge would make the merged value ambiguous, which the builder rejects after the whole graph is known.' }, () => {
  const join: JoinStatement = { kind: 'join', sources: ['x', 'y'], dst: 'z', combine: pred('combine') }
  const script = model([node(py('x')), node(py('y')), node(py('w')), node(py('z')), edge('x', 'y'), edge('x', 'w'), join, edge('w', 'z'), start('x'), output('z')])
  assert.ok(codesOf(script).includes('join-target-other-in-edge'))
})

caseTest('a cycle inside a single scope reports the node that closes the loop', { category: 'unit', reason: 'The engine rejects any cycle; the validator must detect it per scope, matching the builder which runs the check on every scope member set.' }, () => {
  const script = model([node(py('alpha')), node(py('beta')), edge('alpha', 'beta'), edge('beta', 'alpha'), start('alpha'), output('beta')])
  assert.ok(codesOf(script).includes('cycle'))
})

caseTest('a node unreachable from start is reported', { category: 'unit', reason: 'The manifest is scheduled from start, so an unreachable node would never run; reachability is a build error, not a warning.' }, () => {
  const script = model([node(py('alpha')), node(py('beta')), node(py('orphan')), edge('alpha', 'beta'), edge('orphan', 'beta'), start('alpha'), output('beta')])
  assert.ok(codesOf(script).includes('unreachable'))
})

caseTest('a second switch on the same source is switch-twice', { category: 'unit', reason: 'A node can route through exactly one switch; a second one would leave two competing default edges the engine refuses.' }, () => {
  const first: SwitchStatement = { kind: 'switch', src: 'source', cases: [{ when: pred('first'), dst: 'a' }], default: 'b' }
  const second: SwitchStatement = { kind: 'switch', src: 'source', cases: [{ when: pred('second'), dst: 'c' }], default: 'b' }
  const script = model([node(py('source')), node(py('a')), node(py('b')), node(py('c')), first, second, start('source'), output('b')])
  assert.ok(codesOf(script).includes('switch-twice'))
})

caseTest('calling start() twice is start-twice', { category: 'unit', reason: 'A graph has one entry; a second start() is rejected at call time and must not silently keep either node.' }, () => {
  const script = model([node(py('a')), node(py('b')), edge('a', 'b'), start('a'), start('b'), output('b')])
  assert.ok(codesOf(script).includes('start-twice'))
})

caseTest('a model with no output() is output-missing', { category: 'unit', reason: 'The engine requires at least one output() at build time; without it there is nothing to hand back to the caller.' }, () => {
  const script = model([node(py('a')), node(py('b')), edge('a', 'b'), start('a')])
  assert.ok(codesOf(script).includes('output-missing'))
})

caseTest('a loop entry with an in-edge is loop-entry-has-in-edge', { category: 'unit', reason: 'graph.py requires the loop entry to be a pure start of its scope; an in-edge means the loop could begin mid-flow, which the engine refuses.' }, () => {
  const loop: LoopStatement = {
    kind: 'loop', id: 'lp', bodyFn: 'lp_body', entry: 'e', exit: 'x',
    body: [node(py('e')), node(py('x')), edge('x', 'e'), edge('e', 'x')],
    until: pred('done'), maxIterations: 2, onExhausted: 'continue',
  }
  const script = model([loop, start('lp'), output('lp')])
  assert.ok(codesOf(script).includes('loop-entry-has-in-edge'))
})

caseTest('a loop whose exit only has conditional in-edges warns loop_exit_all_conditional', { category: 'unit', reason: 'An iteration can produce no exit value; the engine records a build warning rather than an error, and the plugin must surface it verbatim.' }, () => {
  const loop: LoopStatement = {
    kind: 'loop', id: 'lp', bodyFn: 'lp_body', entry: 'e', exit: 'x',
    body: [node(py('e')), node(py('x')), edge('e', 'x', pred('go'))],
    until: pred('done'), maxIterations: 2, onExhausted: 'continue',
  }
  const script = model([loop, start('lp'), output('lp')])
  const validation = validateModel(script)
  assert.deepEqual(validation.errors, [])
  assert.deepEqual(validation.warnings, [{
    code: 'loop_exit_all_conditional',
    nodeId: 'lp',
    message: "loop 'lp' exit 'x' only has conditional in-edges; an iteration with no exit value fails the run with loop_no_value.",
  }])
})


const asyncPred = (name: string): PredicateSpec => ({ name, form: { kind: 'custom' }, body: `async def ${name}(value):\n    return True`, isAsync: true })

caseTest('an async predicate in when/until/combine is predicate-async, so the view disables save with a reason', { category: 'unit', reason: 'The engine refuses an async edge when/switch case/join combine/loop until (_require_sync). The reader keeps the model but must surface a validation error, otherwise the UI would let the user save a workflow the engine cannot load.' }, () => {
  const edgeScript = model([node(py('a')), node(py('b')), edge('a', 'b', asyncPred('hot')), start('a'), output('b')])
  assert.ok(codesOf(edgeScript).includes('predicate-async'), JSON.stringify(codesOf(edgeScript)))

  const loop: LoopStatement = {
    kind: 'loop', id: 'lp', bodyFn: 'lp_body', entry: 'e', exit: 'x',
    body: [node(py('e')), node(py('x')), edge('e', 'x')],
    until: asyncPred('done'), maxIterations: 2, onExhausted: 'continue',
  }
  assert.ok(codesOf(model([loop, start('lp'), output('lp')])).includes('predicate-async'))

  const join: JoinStatement = { kind: 'join', sources: ['x', 'y'], dst: 'z', combine: asyncPred('merge') }
  const joinScript = model([node(py('x')), node(py('y')), node(py('z')), join, start('x'), output('z')])
  assert.ok(codesOf(joinScript).includes('predicate-async'))
})


caseTest('an output pointing at a loop-body node is output-not-top-level', { category: 'unit', reason: 'graph.py refuses an output that is not a top-level node; a loop-body node is only a valid target inside its own scope, so pointing output at it must be an explicit error.' }, () => {
  const loop: LoopStatement = {
    kind: 'loop', id: 'lp', bodyFn: 'lp_body', entry: 'e', exit: 'x',
    body: [node(py('e')), node(py('x')), edge('e', 'x')],
    until: pred('done'), maxIterations: 2, onExhausted: 'continue',
  }
  assert.ok(codesOf(model([loop, start('lp'), output('x')])).includes('output-not-top-level'))
  assert.equal(codesOf(model([loop, start('lp'), output('lp')])).includes('output-not-top-level'), false)
})


caseTest('diffManifest surfaces changed, missing and extra fields between two manifests', { category: 'unit', reason: 'The detail page has to name what differs from the engine manifest instead of silently trusting either side, so the differ must catch per-field edits, removed edges and added outputs.' }, () => {
  const engine = readOracle('linear')
  assert.deepEqual(diffManifest(engine, engine), [], 'identical manifests must diff clean')

  const ours = structuredClone(engine)
  ours.nodes[0].timeout = 999
  ours.nodes[1].retry = { max_attempts: 5, backoff: 1 }
  ours.edges = []
  ours.outputs = [...ours.outputs, 'ghost']
  const diffs = diffManifest(ours, engine)
  assert.ok(diffs.some((line) => line.includes('timeout')), JSON.stringify(diffs))
  assert.ok(diffs.some((line) => line.includes('retry')), JSON.stringify(diffs))
  assert.ok(diffs.some((line) => line.includes('collect->summarise')), JSON.stringify(diffs))
  assert.ok(diffs.some((line) => line.includes('outputs')), JSON.stringify(diffs))

  const trimmed = structuredClone(engine)
  trimmed.nodes = trimmed.nodes.filter((item) => item.id !== 'summarise')
  assert.ok(diffManifest(trimmed, engine).some((line) => line.includes('节点缺失: summarise')))
})
