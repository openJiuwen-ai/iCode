// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { applyScriptEdit, ScriptEditError } from '../../../domain/workflow-designer/src/client/script-edit.js'
import type { AgentNodeSpec, PredicateSpec, PythonNodeSpec, ScriptModel, Statement } from '../../../domain/workflow-designer/src/client/script-model.js'


const python = (id: string, over: Partial<PythonNodeSpec> = {}): PythonNodeSpec => ({
  kind: 'python', id, fn: id, arity: 1, isAsync: false,
  timeoutSeconds: 300, retry: { maxAttempts: 1, backoff: 0 },
  body: `def ${id}(value):\n    return value`, ...over,
})

const agent = (id: string, over: Partial<AgentNodeSpec> = {}): AgentNodeSpec => ({
  kind: 'agent', id, profile: 'Reviewer', model: null, instructionsSuffix: null,
  timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 }, ...over,
})

const always = (name: string, value = true): PredicateSpec => ({ name, form: { kind: 'always', value }, body: '' })
const compare = (name: string): PredicateSpec => ({
  name, form: { kind: 'compare', source: 'data', path: ['status'], operator: '==', literal: { kind: 'string', value: 'approved' } }, body: '',
})

const model = (statements: Statement[], title = 'Sample'): ScriptModel => ({ title, description: null, statements })

const sample = () => model([
  { kind: 'node', node: python('collect') },
  { kind: 'node', node: agent('writer') },
  { kind: 'edge', src: 'collect', dst: 'writer', when: compare('approved') },
  {
    kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'draft', exit: 'draft',
    body: [{ kind: 'node', node: python('draft') }],
    until: always('done'), maxIterations: 3, onExhausted: 'continue',
  },
  { kind: 'join', sources: ['writer'], dst: 'writer', combine: always('merge') },
  { kind: 'start', node: 'collect' },
  { kind: 'output', node: 'writer' },
])

const nodeOf = (result: ScriptModel, id: string): PythonNodeSpec | AgentNodeSpec => {
  for (const statement of result.statements) {
    if (statement.kind === 'node' && statement.node.id === id) return statement.node
  }
  throw new Error(`node ${id} missing from the edited model`)
}

caseTest('a python edit replaces only timeout and retry and leaves the function body alone', { category: 'unit', reason: 'The python body is the user function the agent writes; the dialog is only allowed to configure the engine knobs around it, so an edit must not touch the body bytes.' }, () => {
  const before = sample()
  const after = applyScriptEdit(before, { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 1.5 } })
  const node = nodeOf(after, 'collect') as PythonNodeSpec
  assert.equal(node.timeoutSeconds, 45)
  assert.deepEqual(node.retry, { maxAttempts: 2, backoff: 1.5 })
  assert.equal(node.body, 'def collect(value):\n    return value')
  assert.equal((nodeOf(before, 'collect') as PythonNodeSpec).timeoutSeconds, 300)
})

caseTest('an agent edit replaces every configurable field and keeps the node in place', { category: 'unit', reason: 'agent nodes carry profile/model/instructions_suffix/timeout/retry, all of which come from the manifest; a dialog edit must land exactly there and nowhere else.' }, () => {
  const after = applyScriptEdit(sample(), {
    kind: 'agent', nodeId: 'writer', profile: 'QA', model: 'Corpus Mock',
    instructionsSuffix: 'be terse', timeoutSeconds: 90, retry: { maxAttempts: 5, backoff: 2 },
  })
  const node = nodeOf(after, 'writer') as AgentNodeSpec
  assert.deepEqual(node, {
    kind: 'agent', id: 'writer', profile: 'QA', model: 'Corpus Mock',
    instructionsSuffix: 'be terse', timeoutSeconds: 90, retry: { maxAttempts: 5, backoff: 2 },
  })
  assert.deepEqual(after.statements.map(statement => statement.kind), sample().statements.map(statement => statement.kind))
  assert.equal(after.statements[1]?.kind === 'node' ? after.statements[1].node.id : '', 'writer')
})

caseTest('a loop edit reaches a loop statement and its nested body keeps its shape', { category: 'unit', reason: 'max_iterations/on_exhausted live on the loop statement (the until predicate is a separate function), and the body callback must survive the replacement untouched.' }, () => {
  const after = applyScriptEdit(sample(), { kind: 'loop', nodeId: 'refine', maxIterations: 7, onExhausted: 'fail' })
  const loop = after.statements.find(statement => statement.kind === 'loop')
  assert.ok(loop && loop.kind === 'loop')
  assert.equal(loop.maxIterations, 7)
  assert.equal(loop.onExhausted, 'fail')
  assert.equal(loop.bodyFn, '_loop_body_refine')
  assert.deepEqual(loop.body.map(statement => (statement.kind === 'node' ? statement.node.id : '')), ['draft'])
})

caseTest('a predicate edit rewrites every reference with the same function name', { category: 'unit', reason: 'Predicate identity is the function name, so one expressible form is shared by every edge/switch/join/until that names it; leaving one reference on the old form would make the script self-inconsistent.' }, () => {
  const shared: ScriptModel = model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b') },
    { kind: 'node', node: python('c') },
    { kind: 'switch', src: 'a', cases: [{ when: always('is_hot'), dst: 'b' }, { when: always('is_cold', false), dst: 'c' }], default: 'a' },
    { kind: 'edge', src: 'b', dst: 'c', when: always('is_hot') },
  ])
  const form = { kind: 'compare' as const, source: 'text' as const, path: [], operator: '!=' as const, literal: { kind: 'string' as const, value: 'idle' } }
  const after = applyScriptEdit(shared, { kind: 'predicate', name: 'is_hot', form })
  const switchStatement = after.statements.find(statement => statement.kind === 'switch')
  assert.ok(switchStatement && switchStatement.kind === 'switch')
  assert.deepEqual(switchStatement.cases[0]!.when.form, form)
  assert.deepEqual(switchStatement.cases[1]!.when.form, { kind: 'always', value: false })
  const edge = after.statements.find(statement => statement.kind === 'edge')
  assert.ok(edge && edge.kind === 'edge')
  assert.deepEqual(edge.when?.form, form)
})

caseTest('a predicate edit also reaches the references inside a loop body', { category: 'unit', reason: 'Loop bodies are a separate statement list and may carry conditional edges, so a form change has to reach them too or the two copies of the same function name would diverge.' }, () => {
  const inLoop: ScriptModel = model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b') },
    { kind: 'edge', src: 'a', dst: 'b', when: always('ready') },
    {
      kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'a', exit: 'b',
      body: [
        { kind: 'node', node: python('a') },
        { kind: 'node', node: python('b') },
        { kind: 'edge', src: 'a', dst: 'b', when: always('ready') },
      ],
      until: always('done'), maxIterations: 2, onExhausted: 'continue',
    },
  ])
  const form = { kind: 'always' as const, value: false }
  const after = applyScriptEdit(inLoop, { kind: 'predicate', name: 'ready', form })
  const topEdge = after.statements.find(statement => statement.kind === 'edge')
  assert.ok(topEdge && topEdge.kind === 'edge')
  assert.deepEqual(topEdge.when?.form, form)
  const loop = after.statements.find(statement => statement.kind === 'loop')
  assert.ok(loop && loop.kind === 'loop')
  const bodyEdge = loop.body.find(statement => statement.kind === 'edge')
  assert.ok(bodyEdge && bodyEdge.kind === 'edge')
  assert.deepEqual(bodyEdge.when?.form, form)
  assert.deepEqual(loop.until.form, { kind: 'always', value: true })
})

caseTest('a predicate edit pairs each reference with its own body in traversal order (loop until before body)', { category: 'unit', reason: 'findPredicates records a loop\'s until before its body, so replacePredicates must consume the collected specs in that same order; otherwise a name used both as until and inside the body would get the two bodies swapped. Same-name references normally share one source, but the edit is a pure model transform and must not rely on that.' }, () => {
  const untilBody = 'def ready(value):\n    return value.data["a"] == 1'
  const edgeBody = 'def ready(value):\n    return value.data["b"] == 2'
  const inLoop: ScriptModel = model([
    {
      kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'a', exit: 'b',
      body: [
        { kind: 'node', node: python('a') },
        { kind: 'node', node: python('b') },
        { kind: 'edge', src: 'a', dst: 'b', when: { name: 'ready', form: { kind: 'custom' }, body: edgeBody } },
      ],
      until: { name: 'ready', form: { kind: 'custom' }, body: untilBody },
      maxIterations: 2, onExhausted: 'continue',
    },
  ])
  const form = { kind: 'always' as const, value: true }
  const after = applyScriptEdit(inLoop, { kind: 'predicate', name: 'ready', form })
  const loop = after.statements[0]
  assert.ok(loop.kind === 'loop')
  assert.deepEqual(loop.until, { name: 'ready', form, body: untilBody })
  const bodyEdge = loop.body.find(statement => statement.kind === 'edge')
  assert.ok(bodyEdge && bodyEdge.kind === 'edge')
  assert.deepEqual(bodyEdge.when, { name: 'ready', form, body: edgeBody })
})

caseTest('edits that name something absent fail loudly instead of changing a neighbour', { category: 'unit', reason: 'A script can be rewritten by the agent between opening the dialog and applying it; the store must report that plainly rather than silently edit whatever is found first.' }, () => {
  assert.throws(() => applyScriptEdit(sample(), { kind: 'python', nodeId: 'missing', timeoutSeconds: null, retry: { maxAttempts: 1, backoff: 0 } }), (error: unknown) => error instanceof ScriptEditError && /找不到节点 missing/.test(String(error)))
  assert.throws(() => applyScriptEdit(sample(), { kind: 'agent', nodeId: 'collect', profile: 'QA', model: null, instructionsSuffix: null, timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 } }), /不是 agent 节点/)
  assert.throws(() => applyScriptEdit(sample(), { kind: 'loop', nodeId: 'collect', maxIterations: 2, onExhausted: 'continue' }), /找不到循环 collect/)
  assert.throws(() => applyScriptEdit(sample(), { kind: 'predicate', name: 'nope', form: { kind: 'always', value: true } }), /找不到谓词 nope/)
})
