// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { emitHelpersRegion, emitNodeRegion, emitWiringRegion, generateScript } from '../../../domain/workflow-designer/src/client/script-generate.js'
import { readMeta } from '../../../domain/workflow-designer/src/client/script-meta.js'
import type { AgentNodeSpec, PredicateSpec, PythonNodeSpec, ScriptModel, Statement } from '../../../domain/workflow-designer/src/client/script-model.js'


const python = (id: string, over: Partial<PythonNodeSpec> = {}): PythonNodeSpec => ({
  kind: 'python', id, fn: id, arity: 1, isAsync: false,
  timeoutSeconds: 300, retry: { maxAttempts: 1, backoff: 0 },
  body: `def ${id}(value):\n    return value.text`,
  ...over,
})

const agent = (id: string, over: Partial<AgentNodeSpec> = {}): AgentNodeSpec => ({
  kind: 'agent', id, profile: 'Code', model: null, instructionsSuffix: null,
  timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 },
  ...over,
})

const predicate = (name: string, form: PredicateSpec['form'], body = ''): PredicateSpec => ({ name, form, body })
const always = (name: string, value = true): PredicateSpec => predicate(name, { kind: 'always', value })

const model = (statements: Statement[], title = 'Sample', description: string | null = null): ScriptModel => ({ title, description, statements })


caseTest('emitNodeRegion returns the python body byte-for-byte including its def line', { category: 'unit', reason: 'The plugin never rewrites a python body: the region content must be exactly the user function so a reader can take it back unchanged.' }, () => {
  const node = python('collect', { body: 'def collect(value):\n    return value.text.strip()' })
  assert.equal(emitNodeRegion(node), 'def collect(value):\n    return value.text.strip()')
})

caseTest('emitNodeRegion normalises only the trailing newline so the region content is the function', { category: 'unit', reason: 'A body that already ends in a newline would otherwise push a blank line into the region; stripping it keeps region text == body, which is what makes the round trip stable.' }, () => {
  assert.equal(emitNodeRegion(python('x', { body: 'def x(value):\n    return value\n' })), 'def x(value):\n    return value')
})


caseTest('python nodes omit the engine defaults and write the surviving overrides in engine order', { category: 'unit', reason: 'Canonical form means "equals the default" is never written; timeout=None is a real override (no deadline) and must survive, unlike the 300-second default.' }, () => {
  const wiring = emitWiringRegion(model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b', { timeoutSeconds: null }) },
    { kind: 'node', node: python('c', { timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 2.5 } }) },
  ], 'Defaults'))
  assert.equal(wiring, [
    'wf = WorkflowBuilder("Defaults")',
    '',
    'n_a = wf.python("a", a)',
    'n_b = wf.python("b", b, timeout=None)',
    'n_c = wf.python("c", c, timeout=45, retry=Retry(max_attempts=2, backoff=2.5))',
    '',
    'workflow = wf.build()',
  ].join('\n'))
})

caseTest('agent nodes omit every null selector and the {3, 0} default retry, keeping real overrides', { category: 'unit', reason: 'Agents default to no deadline and three attempts; model/instructions_suffix/timeout are optional, so only genuine overrides may appear in the call.' }, () => {
  const wiring = emitWiringRegion(model([
    { kind: 'node', node: agent('w') },
    { kind: 'node', node: agent('x', { model: 'Corpus Mock', instructionsSuffix: 'be terse', timeoutSeconds: 90, retry: { maxAttempts: 2, backoff: 2.5 } }) },
  ], 'Agents'))
  assert.equal(wiring, [
    'wf = WorkflowBuilder("Agents")',
    '',
    'n_w = wf.agent("w", profile="Code")',
    'n_x = wf.agent("x", profile="Code", model="Corpus Mock", instructions_suffix="be terse", timeout=90, retry=Retry(max_attempts=2, backoff=2.5))',
    '',
    'workflow = wf.build()',
  ].join('\n'))
})


caseTest('emitHelpersRegion covers every expressible predicate form and keeps custom bodies verbatim', { category: 'unit', reason: 'The helpers region is the only place the three callables are defined; each form must render to the exact expression a reader can map back to the model, and custom code must not be touched.' }, () => {
  const predicates: PredicateSpec[] = [
    always('always_on'),
    always('always_off', false),
    predicate('is_short', { kind: 'compare', source: 'text', path: [], operator: '<', literal: { kind: 'number', value: 20 } }),
    predicate('has_name', { kind: 'compare', source: 'data', path: ['profile', 'name'], operator: '==', literal: { kind: 'string', value: 'hot' } }),
    predicate('not_flag', { kind: 'compare', source: 'data', path: ['flag'], operator: '!=', literal: { kind: 'boolean', value: true } }),
    predicate('is_missing', { kind: 'compare', source: 'data', path: ['x'], operator: '==', literal: { kind: 'null' } }),
    predicate('custom_rule', { kind: 'custom' }, 'def custom_rule(value):\n    return len(value.text) > 3'),
  ]
  assert.equal(emitHelpersRegion(predicates), [
    'def always_on(value):',
    '    return True',
    '',
    'def always_off(value):',
    '    return False',
    '',
    'def is_short(value):',
    '    return value.text < 20',
    '',
    'def has_name(value):',
    '    return value.data["profile"]["name"] == "hot"',
    '',
    'def not_flag(value):',
    '    return value.data["flag"] != True',
    '',
    'def is_missing(value):',
    '    return value.data["x"] == None',
    '',
    'def custom_rule(value):',
    '    return len(value.text) > 3',
  ].join('\n'))
})

caseTest('string literals escape quotes, backslashes and control characters while keeping non-ASCII verbatim', { category: 'unit', reason: 'Python 3 source is UTF-8, so Chinese must be written literally; the ASCII metacharacters still have to be escaped so the literal parses back to the same string.' }, () => {
  const predicates = [
    predicate('quoted', { kind: 'compare', source: 'text', path: [], operator: '==', literal: { kind: 'string', value: 'he said "hi"\n\tdone\\end' } }),
    predicate('chinese', { kind: 'compare', source: 'text', path: [], operator: '==', literal: { kind: 'string', value: '需求评审' } }),
  ]
  assert.equal(emitHelpersRegion(predicates), [
    'def quoted(value):',
    '    return value.text == "he said \\"hi\\"\\n\\tdone\\\\end"',
    '',
    'def chinese(value):',
    '    return value.text == "需求评审"',
  ].join('\n'))
})

caseTest('numbers render in Python style: integers stay integers and floats keep their decimal point', { category: 'unit', reason: 'Numbers are the values most likely to drift between a model and source text; the exact literal (45 vs 2.5) is what makes the round trip stable.' }, () => {
  const predicates = [
    predicate('eq_int', { kind: 'compare', source: 'data', path: ['n'], operator: '>', literal: { kind: 'number', value: 45 } }),
    predicate('eq_float', { kind: 'compare', source: 'data', path: ['n'], operator: '<', literal: { kind: 'number', value: 2.5 } }),
  ]
  assert.equal(emitHelpersRegion(predicates), [
    'def eq_int(value):',
    '    return value.data["n"] > 45',
    '',
    'def eq_float(value):',
    '    return value.data["n"] < 2.5',
  ].join('\n'))
})


caseTest('edges, switch, join and chain render the exact engine calls with conditional and combine names', { category: 'unit', reason: 'The wiring sequence is the manifest order; every edge form must map one-to-one to its wf.* call so the reader can rebuild the model and the engine records the same graph.' }, () => {
  const wiring = emitWiringRegion(model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b') },
    { kind: 'node', node: python('c') },
    { kind: 'switch', src: 'a', cases: [{ when: always('is_hot'), dst: 'b' }, { when: always('is_cold'), dst: 'c' }], default: 'a' },
    { kind: 'join', sources: ['b', 'c'], dst: 'a', combine: always('merge') },
    { kind: 'edge', src: 'a', dst: 'b', when: null },
    { kind: 'edge', src: 'b', dst: 'c', when: always('cond') },
    { kind: 'chain', nodes: ['a', 'b', 'c'] },
  ], 'Branch'))
  assert.equal(wiring, [
    'wf = WorkflowBuilder("Branch")',
    '',
    'n_a = wf.python("a", a)',
    'n_b = wf.python("b", b)',
    'n_c = wf.python("c", c)',
    'wf.switch(n_a, [(is_hot, n_b), (is_cold, n_c)], n_a)',
    'wf.join([n_b, n_c], n_a, combine=merge)',
    'wf.edge(n_a, n_b)',
    'wf.edge(n_b, n_c, when=cond)',
    'wf.chain(n_a, n_b, n_c)',
    '',
    'workflow = wf.build()',
  ].join('\n'))
})

caseTest('a join without a combine drops the keyword entirely', { category: 'unit', reason: 'combine is optional; an absent combine must not be written as a placeholder, or the engine would receive a non-callable.' }, () => {
  const wiring = emitWiringRegion(model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b') },
    { kind: 'join', sources: ['a'], dst: 'b', combine: null },
  ], 'Joinless'))
  assert.ok(wiring.includes('wf.join([n_a], n_b)'))
  assert.ok(!wiring.includes('combine='))
})


caseTest('a loop emits an independent body function before the wf.loop call, using scope in the body', { category: 'unit', reason: 'Chrys requires loop body to be a callable, so the body statements cannot be inlined; they must live in a def whose handles and scope prefix the reader recognises.' }, () => {
  const wiring = emitWiringRegion(model([
    {
      kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'start_round', exit: 'finish',
      body: [
        { kind: 'node', node: python('start_round') },
        { kind: 'node', node: python('finish') },
        { kind: 'edge', src: 'start_round', dst: 'finish', when: always('is_ready') },
      ],
      until: always('is_finished'), maxIterations: 3, onExhausted: 'fail',
    },
  ], 'Loops'))
  assert.equal(wiring, [
    'wf = WorkflowBuilder("Loops")',
    '',
    'def _loop_body_refine(scope):',
    '    n_start_round = scope.python("start_round", start_round)',
    '    n_finish = scope.python("finish", finish)',
    '    scope.edge(n_start_round, n_finish, when=is_ready)',
    '    return n_start_round, n_finish',
    '',
    'n_refine = wf.loop("refine", _loop_body_refine, is_finished, max_iterations=3, on_exhausted="fail")',
    '',
    'workflow = wf.build()',
  ].join('\n'))
})

caseTest('on_exhausted defaults are not assumed to be continue, it is written from the model', { category: 'unit', reason: 'on_exhausted is a behavioural switch; the generator must follow the model value rather than the SDK default so the round trip preserves it.' }, () => {
  const wiring = emitWiringRegion(model([
    { kind: 'loop', id: 'spin', bodyFn: '_loop_body_spin', entry: 'e', exit: 'x', body: [], until: always('done'), maxIterations: 1, onExhausted: 'continue' },
  ]))
  assert.ok(wiring.includes('n_spin = wf.loop("spin", _loop_body_spin, done, max_iterations=1, on_exhausted="continue")'))
})


const linear: ScriptModel = {
  title: 'Brief Summary',
  description: 'Collect a brief and summarise it in one pass',
  statements: [
    { kind: 'node', node: python('collect', { body: 'def collect(value):\n    return value.text.strip()' }) },
    { kind: 'node', node: python('summarise', { arity: 2, timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 2.5 }, body: 'def summarise(value, ctx):\n    return value.text' }) },
    { kind: 'edge', src: 'collect', dst: 'summarise', when: null },
    { kind: 'start', node: 'collect' },
    { kind: 'output', node: 'summarise' },
  ],
}

caseTest('generateScript produces the full, stable file layout for a linear workflow', { category: 'unit', reason: 'The whole file, not just a region, is the artefact the plugin writes to disk; locking it end to end is the strongest guarantee that the reader gets identical bytes back.' }, () => {
  assert.equal(generateScript({ model: linear, workflowId: 'brief' }), [
    '# /// script',
    '# requires-python = ">=3.9"',
    '# ///',
    '# @icode-teams:meta {"v":1,"workflow_id":"brief","title":"Brief Summary","digest":"sha256:80f742dccfb8892aec46f8e507144a2532884a4cb5cbe995c352745b99cf5006","predicates":{}}',
    '',
    'from chrys.workflows import NodeContext, Retry, SourceValue, WorkflowBuilder, WorkflowValue',
    '',
    '# >>> node:collect',
    'def collect(value):',
    '    return value.text.strip()',
    '# <<< node:collect',
    '',
    '# >>> node:summarise',
    'def summarise(value, ctx):',
    '    return value.text',
    '# <<< node:summarise',
    '',
    '# >>> wiring',
    'wf = WorkflowBuilder("Brief Summary", description="Collect a brief and summarise it in one pass")',
    '',
    'n_collect = wf.python("collect", collect)',
    'n_summarise = wf.python("summarise", summarise, timeout=45, retry=Retry(max_attempts=2, backoff=2.5))',
    'wf.edge(n_collect, n_summarise)',
    'wf.start(n_collect)',
    'wf.output(n_summarise)',
    '',
    'workflow = wf.build()',
    '# <<< wiring',
    '',
  ].join('\n'))
})

caseTest('generating the same model twice is byte-for-byte identical', { category: 'unit', reason: 'Stability is the contract that lets the plugin write a script and read it back without diffing; two runs over one model must not differ in a single byte.' }, () => {
  assert.equal(generateScript({ model: linear, workflowId: 'brief' }), generateScript({ model: linear, workflowId: 'brief' }))
})

caseTest('generateScript embeds the emit* region outputs unchanged between their markers', { category: 'unit', reason: 'The region helpers are the units the save path reuses; if the assembled file ever diverged from them, a targeted region rewrite would not reproduce the file.' }, () => {
  const withCondition = model([
    { kind: 'node', node: python('a') },
    { kind: 'node', node: python('b') },
    { kind: 'edge', src: 'a', dst: 'b', when: always('is_ok') },
    { kind: 'start', node: 'a' },
    { kind: 'output', node: 'b' },
  ], 'Conditional')
  const text = generateScript({ model: withCondition, workflowId: 'conditional' })
  assert.ok(text.includes(`# >>> helpers\n${emitHelpersRegion([always('is_ok')])}\n# <<< helpers`))
  assert.ok(text.includes(`# >>> node:a\n${emitNodeRegion(python('a'))}\n# <<< node:a`))
  assert.ok(text.includes(`# >>> node:b\n${emitNodeRegion(python('b'))}\n# <<< node:b`))
  assert.ok(text.includes(`# >>> wiring\n${emitWiringRegion(withCondition)}\n# <<< wiring`))
})

caseTest('an empty helpers region and an absent python node region are both omitted', { category: 'unit', reason: 'Marker regions are content-addressed: writing an empty helpers block, or a node block when there is no python node, would make the reader treat noise as content.' }, () => {
  const text = generateScript({ model: model([
    { kind: 'node', node: agent('writer') },
    { kind: 'start', node: 'writer' },
    { kind: 'output', node: 'writer' },
  ], 'Agent only'), workflowId: 'agent_only' })
  assert.ok(!text.includes('# >>> helpers'))
  assert.ok(!text.includes('# >>> node:writer'))
  assert.ok(text.includes('# >>> wiring'))
  assert.ok(text.includes('n_writer = wf.agent("writer", profile="Code")'))
})


caseTest('the annotated script has exactly one meta line right after the PEP 723 block and reads back valid', { category: 'unit', reason: 'Chrys parses the PEP 723 block as TOML, so the annotation must sit outside it; a single valid line is what makes python bodies and predicates editable rather than read-only.' }, () => {
  const text = generateScript({ model: linear, workflowId: 'brief' })
  const lines = text.split('\n')
  const metaLines = lines.filter(line => line.startsWith('# @icode-teams:meta'))
  assert.equal(metaLines.length, 1)
  const closeIndex = lines.indexOf('# ///')
  assert.equal(lines[closeIndex + 1], metaLines[0])
  const report = readMeta(text, 'brief')
  assert.equal(report.state, 'valid')
  assert.equal(report.meta?.workflowId, 'brief')
  assert.equal(readMeta(text, 'renamed').state, 'stale')
})

caseTest('title and description strings are quoted and escaped in the builder call', { category: 'unit', reason: 'The title is user text; quotes and newlines must be escaped or the generated Python would not parse, while Chinese stays literal for a UTF-8 source.' }, () => {
  const wiring = emitWiringRegion(model([{ kind: 'node', node: python('a') }], '需求 "评审"', 'line1\nline2'))
  assert.ok(wiring.startsWith('wf = WorkflowBuilder("需求 \\"评审\\"", description="line1\\nline2")\n'))
})

caseTest('a null description is omitted from the builder call', { category: 'unit', reason: 'description defaults to None on the engine side, so the canonical form omits it rather than writing description=None.' }, () => {
  const wiring = emitWiringRegion(model([{ kind: 'node', node: python('a') }], 'No description', null))
  assert.ok(wiring.startsWith('wf = WorkflowBuilder("No description")\n'))
  assert.ok(!wiring.includes('description='))
})


caseTest('generation refuses a node id that the engine accepts but the generator cannot turn into a variable', { category: 'unit', reason: 'The reader accepts whatever the engine accepts (Bad-Name loads fine), but the wiring writes n_<id>: refusing is the only honest answer instead of writing broken Python.' }, () => {
  const bad = model([{ kind: 'node', node: python('Bad-Name') }])
  assert.throws(() => generateScript({ model: bad, workflowId: 'brief' }), /合法的 Python 标识符|小写标识符/)
  const badLoopBody = model([{
    kind: 'loop', id: 'again', bodyFn: 'not a function', entry: 'a', exit: 'b',
    body: [{ kind: 'node', node: python('a') }, { kind: 'node', node: python('b') }],
    until: always('done'), maxIterations: 2, onExhausted: 'continue',
  }])
  assert.throws(() => emitWiringRegion(badLoopBody), /标识符/)
})

caseTest('generation refuses a predicate name that is not a python identifier', { category: 'unit', reason: 'Predicate names become function names in the helpers region; an empty or dotted name would make the generated script unparseable.' }, () => {
  assert.throws(() => emitHelpersRegion([always('not.a.name')]), /标识符/)
})
