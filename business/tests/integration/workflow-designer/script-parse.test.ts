// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { generateScript } from '../../../domain/workflow-designer/src/client/script-generate.js'
import { parseScript } from '../../../domain/workflow-designer/src/client/script-parse.js'
import { collectPredicates } from '../../../domain/workflow-designer/src/client/script-meta.js'
import type {
  AgentNodeSpec, EdgeStatement, JoinStatement, LoopStatement,
  NodeStatement, ParsedScript, PythonNodeSpec, Statement, SwitchStatement,
} from '../../../domain/workflow-designer/src/client/script-model.js'
import { REGION_CLOSE_PREFIX, REGION_OPEN_PREFIX } from '../../../domain/workflow-designer/src/client/script-model.js'

const SCRIPT_DIR = join(import.meta.dirname, '../../support/workflow-designer/scripts')

const readCorpus = (name: string): string => readFileSync(join(SCRIPT_DIR, name), 'utf8')
const parseCorpus = (name: string): ParsedScript => parseScript(readCorpus(name), name.replace(/\.py$/, ''))

function asNode(statement: Statement): NodeStatement {
  if (statement.kind !== 'node') throw new Error(`expected a node statement, got ${statement.kind}`)
  return statement
}
function asPython(statement: Statement): PythonNodeSpec {
  const node = asNode(statement)
  if (node.node.kind !== 'python') throw new Error('expected a python node')
  return node.node
}
function asAgent(statement: Statement): AgentNodeSpec {
  const node = asNode(statement)
  if (node.node.kind !== 'agent') throw new Error('expected an agent node')
  return node.node
}
function asEdge(statement: Statement): EdgeStatement {
  if (statement.kind !== 'edge') throw new Error(`expected an edge, got ${statement.kind}`)
  return statement
}
function asSwitch(statement: Statement): SwitchStatement {
  if (statement.kind !== 'switch') throw new Error(`expected a switch, got ${statement.kind}`)
  return statement
}
function asJoin(statement: Statement): JoinStatement {
  if (statement.kind !== 'join') throw new Error(`expected a join, got ${statement.kind}`)
  return statement
}
function asLoop(statement: Statement): LoopStatement {
  if (statement.kind !== 'loop') throw new Error(`expected a loop, got ${statement.kind}`)
  return statement
}
const codes = (parsed: ParsedScript): string[] => parsed.diagnostics.map((item) => item.code)
const hasCode = (parsed: ParsedScript, code: string): boolean => codes(parsed).includes(code)


caseTest('linear.py reads as a two-node line with engine defaults and the explicit overrides', { category: 'unit', reason: 'The simplest generated shape must map one-to-one: ids, arity, effective timeout (300 vs 45) and retry (1/0 vs 2/2.5) are the facts the graph is built from.' }, () => {
  const parsed = parseCorpus('linear.py')
  assert.equal(parsed.state, 'parsed')
  assert.equal(parsed.meta.state, 'absent')
  const model = parsed.model
  assert.ok(model)
  assert.equal(model.title, 'Brief Summary')
  assert.equal(model.description, 'Collect a brief and summarise it in one pass')
  assert.equal(model.statements.length, 5)

  const collect = asPython(model.statements[0])
  assert.equal(collect.id, 'collect')
  assert.equal(collect.fn, 'collect')
  assert.equal(collect.arity, 1)
  assert.equal(collect.isAsync, false)
  assert.equal(collect.timeoutSeconds, 300)
  assert.deepEqual(collect.retry, { maxAttempts: 1, backoff: 0 })

  const summarise = asPython(model.statements[1])
  assert.equal(summarise.arity, 2)
  assert.equal(summarise.timeoutSeconds, 45)
  assert.deepEqual(summarise.retry, { maxAttempts: 2, backoff: 2.5 })

  const edge = asEdge(model.statements[2])
  assert.deepEqual({ src: edge.src, dst: edge.dst, when: edge.when }, { src: 'collect', dst: 'summarise', when: null })
  assert.deepEqual(model.statements[3], { kind: 'start', node: 'collect' })
  assert.deepEqual(model.statements[4], { kind: 'output', node: 'summarise' })

  assert.ok(parsed.functions.collect.includes('def collect'))
  assert.ok(!parsed.functions.summarise.endsWith('\n'))
})

caseTest('branching.py reads the switch cases, the join sources/combine and the conditional bypass', { category: 'unit', reason: 'Branch topology is the part the graph editor manipulates; the switch order, the default branch and the join combine name must survive exactly.' }, () => {
  const parsed = parseCorpus('branching.py')
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model
  assert.ok(model)

  const bypass = asEdge(model.statements[9])
  assert.deepEqual({ src: bypass.src, dst: bypass.dst, when: bypass.when?.name }, { src: 'ingest', dst: 'quick', when: 'is_trivial' })
  assert.equal(bypass.when?.form.kind, 'custom')

  const sw = asSwitch(model.statements[10])
  assert.equal(sw.src, 'pick')
  assert.equal(sw.default, 'fallback')
  assert.deepEqual(sw.cases.map((item) => ({ when: item.when.name, dst: item.dst })), [
    { when: 'is_hot', dst: 'fast_path' },
    { when: 'is_cold', dst: 'slow_path' },
  ])

  const join = asJoin(model.statements[11])
  assert.deepEqual(join.sources, ['fast_path', 'slow_path', 'quick', 'fallback'])
  assert.equal(join.dst, 'merge')
  assert.equal(join.combine?.name, 'merge_results')
  assert.equal(join.combine?.form.kind, 'custom')

  assert.deepEqual(model.statements[12], { kind: 'edge', src: 'merge', dst: 'render', when: null })
  assert.deepEqual(model.statements[13], { kind: 'start', node: 'ingest' })
  assert.deepEqual(model.statements[14], { kind: 'output', node: 'render' })
})

caseTest('looping.py reads the loop body in source order with entry/exit, max_iterations and on_exhausted', { category: 'unit', reason: 'A loop body is a separate builder callback; its node order, the returned entry/exit and the keyword constants (MAX_ROUNDS) are exactly what the engine manifest records.' }, () => {
  const parsed = parseCorpus('looping.py')
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model
  assert.ok(model)

  assert.equal(asPython(model.statements[0]).id, 'prepare')

  const loop = asLoop(model.statements[1])
  assert.equal(loop.id, 'refine')
  assert.equal(loop.bodyFn, 'refine_round')
  assert.equal(loop.entry, 'start_round')
  assert.equal(loop.exit, 'finish')
  assert.equal(loop.maxIterations, 3)
  assert.equal(loop.onExhausted, 'fail')
  assert.equal(loop.until.name, 'is_finished')
  assert.equal(loop.until.form.kind, 'custom')

  assert.deepEqual(loop.body.map((item) => item.kind), ['node', 'node', 'node', 'edge', 'edge'])
  assert.equal(asPython(loop.body[0]).id, 'start_round')
  assert.equal(asPython(loop.body[1]).id, 'work')
  assert.equal(asPython(loop.body[2]).id, 'finish')
  const innerEdge = asEdge(loop.body[4])
  assert.deepEqual({ src: innerEdge.src, dst: innerEdge.dst, when: innerEdge.when?.name }, { src: 'work', dst: 'finish', when: 'is_ready' })

  assert.equal(asPython(model.statements[2]).id, 'render')
})

caseTest('agentic.py reads the agent profile/model/instructions_suffix (a module constant) and the timeout/retry overrides', { category: 'unit', reason: 'Agent and python fields come straight from the builder call; a string constant used as instructions_suffix must resolve to its value, not be treated as dynamic.' }, () => {
  const parsed = parseCorpus('agentic.py')
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model
  assert.ok(model)

  const writer = asAgent(model.statements[1])
  assert.equal(writer.id, 'writer')
  assert.equal(writer.profile, 'Code')
  assert.equal(writer.model, 'Corpus Mock')
  assert.equal(writer.instructionsSuffix, 'Keep the draft under 200 words and end it with a one-line summary.')
  assert.equal(writer.timeoutSeconds, 90)
  assert.deepEqual(writer.retry, { maxAttempts: 3, backoff: 5 })

  assert.equal(asPython(model.statements[0]).id, 'seed')
  assert.equal(asPython(model.statements[2]).id, 'tidy')
})

caseTest('staging.py reads the async body flag and keeps the PEP 723 block and docstring in a raw segment', { category: 'unit', reason: 'async is a manifest fact the reader must report; the inline metadata and module docstring are user-owned text and must stay outside any writable region.' }, () => {
  const parsed = parseCorpus('staging.py')
  assert.equal(parsed.state, 'parsed')
  assert.equal(parsed.meta.state, 'absent')
  const model = parsed.model
  assert.ok(model)

  const stage = asPython(model.statements[0])
  assert.equal(stage.isAsync, true)
  assert.equal(stage.arity, 1)
  const render = asPython(model.statements[1])
  assert.equal(render.isAsync, false)
  assert.equal(render.arity, 2)

  assert.equal(parsed.document.length, 1)
  const raw = parsed.document[0]
  assert.equal(raw.kind, 'raw')
  if (raw.kind === 'raw') {
    assert.ok(raw.text.startsWith('# /// script'))
    assert.ok(raw.text.includes('"""Stage a first pass asynchronously'))
  }
})


caseTest('negative corpus maps each engine violation to a reader outcome without over-claiming', { category: 'unit', reason: 'The reader owns syntax, the committed subset and engine node names; graph validation (cycle/join shape/start/output/reachability) belongs to the reconciler, so those parse fine and only their evidence is asserted here.' }, () => {
  const table: { file: string; state: 'parsed' | 'unparsed'; code: string | null }[] = [
    { file: 'bad-name.py', state: 'unparsed', code: 'reserved-name' },
    { file: 'reserved-name.py', state: 'unparsed', code: 'reserved-name' },
    { file: 'nested-loop.py', state: 'unparsed', code: 'outside-subset' },
    { file: 'loop-body-not-callable.py', state: 'unparsed', code: 'unknown-function' },
    { file: 'cycle.py', state: 'parsed', code: null },
    { file: 'join-other-in-edge.py', state: 'parsed', code: null },
    { file: 'no-output.py', state: 'parsed', code: null },
    { file: 'start-twice.py', state: 'parsed', code: null },
    { file: 'switch-twice.py', state: 'parsed', code: null },
    { file: 'unreachable.py', state: 'parsed', code: null },
  ]
  for (const row of table) {
    const parsed = parseCorpus(`negative/${row.file}`)
    assert.equal(parsed.state, row.state, row.file)
    if (row.code !== null) assert.ok(hasCode(parsed, row.code), `${row.file} 缺诊断 ${row.code}: ${JSON.stringify(codes(parsed))}`)
    else assert.equal(parsed.model === null, false, `${row.file} 应可读出模型`)
  }

  const cycle = parseCorpus('negative/cycle.py').model
  assert.ok(cycle)
  assert.deepEqual(cycle.statements.filter((item) => item.kind === 'edge').map((item) => asEdge(item)).map((item) => `${item.src}->${item.dst}`), ['alpha->beta', 'beta->alpha'])

  const twice = parseCorpus('negative/start-twice.py').model
  assert.ok(twice)
  assert.equal(twice.statements.filter((item) => item.kind === 'start').length, 2)

  const switches = parseCorpus('negative/switch-twice.py').model
  assert.ok(switches)
  assert.equal(switches.statements.filter((item) => item.kind === 'switch').length, 2)

  const noOutput = parseCorpus('negative/no-output.py').model
  assert.ok(noOutput)
  assert.equal(noOutput.statements.some((item) => item.kind === 'output'), false)
})


const HEADER = [
  'from chrys.workflows import WorkflowBuilder',
  '',
  '',
  'def a_body(value):',
  '    return value',
  '',
  '',
  'def b_body(value):',
  '    return value',
  '',
  '',
].join('\n')

const assemble = (lines: string[]): string => HEADER + lines.join('\n')

const BASE_BODY = [
  'wf = WorkflowBuilder("T")',
  '',
  'a = wf.python("a", a_body)',
  'b = wf.python("b", b_body)',
  'wf.edge(a, b)',
  'wf.start(a)',
  'wf.output(b)',
  '',
  'workflow = wf.build()',
]

caseTest('handwritten.py reads as one graph although its top level goes beyond the static subset', {
  category: 'unit',
  reason: 'The engine executes the file, so a module-level frozenset, implicit string join, tuple/dict constants and a constructor call are ordinary Python there. The reader cannot interpret them, but the assembly stays inside the committed subset — so it must read as one graph with notes, not report the whole runnable script as unreadable.',
}, () => {
  const parsed = parseCorpus('handwritten.py')
  assert.equal(parsed.state, 'parsed', '装配在子集内，必须读成 parsed')
  assert.deepEqual(parsed.diagnostics, [], '读不懂的顶层绑定是提示，不是错误')
  assert.ok(parsed.notes.length >= 3, `应当为读不懂的顶层绑定留下提示：${JSON.stringify(parsed.notes)}`)
  for (const note of parsed.notes) {
    assert.ok(['opaque-binding', 'opaque-statement', 'unrecognized-import', 'opaque-argument'].includes(note.code), `提示码要稳定：${note.code}`)
    assert.ok(note.line >= 1, '提示要带行号')
  }
  const model = parsed.model
  assert.ok(model)
  const ids = model.statements.filter(statement => statement.kind === 'node').map(statement => asNode(statement).node.id)
  assert.deepEqual(ids, ['read_request', 'scan_tree', 'fan_out', 'deep_scan', 'merge_findings', 'render_tour'], '装配照旧读成一条链（含新增的 agent 节点）')
  assert.ok(model.statements.some(statement => statement.kind === 'loop'), '循环读出来了')
  assert.ok(model.statements.some(statement => statement.kind === 'switch'), 'switch 读出来了')
  assert.ok(model.statements.some(statement => statement.kind === 'join'), 'join 读出来了')
  assert.equal(parsed.meta.state, 'absent', '手写脚本没有注解块')

  const annotated = model.statements.filter(statement => statement.kind === 'node').map(statement => asNode(statement).node.id)
  assert.ok(annotated.includes('deep_scan'), '标注赋值和普通赋值读法一致')
  const loop = model.statements.find(statement => statement.kind === 'loop')
  assert.ok(loop)
  assert.equal(asLoop(loop).maxIterations, 2, '关键字形式的 max_iterations 也要读出来')
  assert.equal(asLoop(loop).onExhausted, 'continue')
  const agent = asAgent(model.statements.filter(statement => statement.kind === 'node').find(statement => asNode(statement).node.id === 'deep_scan')!)
  assert.equal(agent.profile, 'QA')
  assert.equal(agent.instructionsSuffix, null, '读不出的自由文本留空')
  assert.ok(parsed.notes.some(note => note.code === 'opaque-argument'), '读不出的自由文本要记提示')
})

caseTest('comments and blank lines are discarded lexically and the canonical script parses clean', { category: 'unit', reason: 'Comments are not code; a spaced-out script must read exactly like the compact one, otherwise hand-formatted scripts would fall to unparsed.' }, () => {
  const text = assemble([
    '',
    '# a comment before the builder',
    'wf = WorkflowBuilder("T")  # inline comment',
    '',
    'a = wf.python("a", a_body)   # noqa',
    '',
    '',
    'b = wf.python("b", b_body)',
    'wf.edge(a, b)',
    'wf.start(a)',
    'wf.output(b)',
    '',
    'workflow = wf.build()',
    '',
    '# trailing comment',
    '',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'parsed')
  assert.equal(parsed.diagnostics.length, 0)
  const model = parsed.model
  assert.ok(model)
  assert.equal(model.statements.length, 5)
})

caseTest('timeout=None records no deadline while an omitted timeout records the engine default 300', { category: 'unit', reason: 'The model stores effective values: None is a real override, omission is the 300-second default, and conflating them would make the round trip unstable.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body, timeout=None)',
    'b = wf.python("b", b_body)',
    'wf.edge(a, b)',
    'wf.start(a)',
    'wf.output(b)',
    '',
    'workflow = wf.build()',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model
  assert.ok(model)
  assert.equal(asPython(model.statements[0]).timeoutSeconds, null)
  assert.equal(asPython(model.statements[1]).timeoutSeconds, 300)
})

caseTest('an f-string in a value position is dynamic and enters unparsed', { category: 'unit', reason: 'f-strings are arbitrary expressions; the reader cannot recover their value statically, so it must refuse rather than guess.' }, () => {
  const text = assemble([...BASE_BODY].map((line) => line.replace('WorkflowBuilder("T")', 'WorkflowBuilder(f"T")')))
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'dynamic-value'))
})

caseTest('a dynamic top-level constant is only noted, while a dynamic assembly is still refused', { category: 'unit', reason: 'The engine executes the file, so a getattr result bound to a plain constant is ordinary Python and must not fail the script — but the reader still never evaluates it. A binding that reaches for the builder is different: the projected graph could silently lose nodes or edges, so that stays an error.' }, () => {
  const constant = parseScript(assemble(['wf = WorkflowBuilder("T")', 'x = getattr(a_body, "__name__")', ...BASE_BODY.slice(2)]), null)
  assert.equal(constant.state, 'parsed', '无关的常量不该让脚本读不出来')
  assert.ok(constant.notes.some((note) => note.code === 'opaque-binding'), '但要如实记下读不懂')
  assert.equal(constant.model?.statements.some((statement) => statement.kind === 'node'), true, '装配照旧读出来')

  const assembly = parseScript(assemble(['wf = WorkflowBuilder("T")', 'x = getattr(wf, "python")', ...BASE_BODY.slice(2)]), null)
  assert.equal(assembly.state, 'unparsed', '碰到装配的动态写法必须拒绝')
  assert.ok(hasCode(assembly, 'dynamic-value'))
})

caseTest('assembly hidden inside a literal or behind a builder alias is refused, not silently dropped', {
  category: 'unit',
  reason: 'D16: the reader\'s boundary is the assembly, not the literal. A builder call parked in a list/tuple/dict or reached through an alias produces exactly the failure the boundary exists for — a graph that silently loses nodes and edges. It must be refused loudly; only bindings that never touch the builder may pass as notes.',
}, () => {
  const container = parseScript(assemble(['wf = WorkflowBuilder("T")', 'x = [wf.python("c", a_body)]', ...BASE_BODY.slice(2)]), null)
  assert.equal(container.state, 'unparsed', '装在列表字面量里的装配调用必须被拒')
  assert.ok(hasCode(container, 'dynamic-value'))
  assert.equal(container.model, null, '拒了就不许给出半个模型')

  const alias = parseScript(assemble(['wf = WorkflowBuilder("T")', 'w = wf', 'nc = w.python("c", a_body)', ...BASE_BODY.slice(2)]), null)
  assert.equal(alias.state, 'unparsed', 'builder 别名转手的装配也必须被拒')
  assert.ok(hasCode(alias, 'dynamic-value'))

  const harmless = parseScript(assemble(['wf = WorkflowBuilder("T")', 'SKIPPED = frozenset({".git"})', ...BASE_BODY.slice(2)]), null)
  assert.equal(harmless.state, 'parsed', '与装配无关的常量照旧只记提示')
  assert.ok(harmless.notes.length > 0)
})

caseTest('a lambda predicate is reported as unnamed-callable because the manifest only carries __qualname__', { category: 'unit', reason: 'Every lambda shares the name <lambda>, so a lambda can never be identified in the manifest; the reader must flag it explicitly.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body)',
    'b = wf.python("b", b_body)',
    'wf.edge(a, b, when=lambda v: True)',
    'wf.start(a)',
    'wf.output(b)',
    '',
    'workflow = wf.build()',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'unnamed-callable'))
})

caseTest('a top-level if is outside the committed subset', { category: 'unit', reason: 'Only imports, defs, constant assignments and the assembly block are promised; any other top-level statement means the script may build its graph dynamically.' }, () => {
  const text = assemble(['if True:', '    pass', '', ...BASE_BODY])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'outside-subset'))
})

caseTest('an edge onto an unbound node variable is reported as unknown-node', { category: 'unit', reason: 'The reader tracks handle bindings; an edge to a name that was never created cannot be projected to the graph.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body)',
    'wf.edge(a, missing)',
    'wf.start(a)',
    'wf.output(a)',
    '',
    'workflow = wf.build()',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'unknown-node'))
})

caseTest('rebinding a handle variable is reported as duplicate-binding', { category: 'unit', reason: 'A second assignment to the same handle name makes the earlier edge targets ambiguous, so the reader must reject it rather than keep the last one.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body)',
    'a = wf.python("b", b_body)',
    'wf.start(a)',
    'wf.output(a)',
    '',
    'workflow = wf.build()',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'duplicate-binding'))
})

caseTest('an unclosed bracket is a syntax error, not a silent truncation', { category: 'unit', reason: 'A truncated call cannot be tokenised into a statement; the reader must surface syntax rather than read a partial graph.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'syntax'))
})

caseTest('a missing build() is reported as missing-build', { category: 'unit', reason: 'The graph is only produced by build(); a script without it has no manifest and the reader must say so.' }, () => {
  const text = assemble([
    'wf = WorkflowBuilder("T")',
    '',
    'a = wf.python("a", a_body)',
    'wf.start(a)',
    'wf.output(a)',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.ok(hasCode(parsed, 'missing-build'))
})


const REGIONED = [
  'from chrys.workflows import WorkflowBuilder',
  '',
  '# >>> node:a',
  'def a_body(value):',
  '    return value',
  '# <<< node:a',
  '',
  '# >>> node:b',
  'def b_body(value):',
  '    return value',
  '# <<< node:b',
  '',
  '# >>> wiring',
  ...BASE_BODY,
  '# <<< wiring',
].join('\n')

caseTest('paired region markers segment the document and region text excludes the marker lines', { category: 'unit', reason: 'Region text is exactly the rewritable content; the reader must not include the marker lines or it would corrupt a later rewrite.' }, () => {
  const parsed = parseScript(REGIONED, null)
  assert.equal(parsed.state, 'parsed')
  assert.equal(parsed.diagnostics.length, 0)
  const regions = parsed.document.filter((part) => part.kind === 'region')
  assert.deepEqual(regions.map((part) => part.kind === 'region' ? `${part.region}:${part.name ?? ''}` : ''), ['node:a', 'node:b', 'wiring:'])
  const nodeA = parsed.document.find((part) => part.kind === 'region' && part.region === 'node' && part.name === 'a')
  assert.ok(nodeA && nodeA.kind === 'region')
  if (nodeA && nodeA.kind === 'region') assert.equal(nodeA.text, 'def a_body(value):\n    return value')
  const wiring = parsed.document.find((part) => part.kind === 'region' && part.region === 'wiring')
  assert.ok(wiring && wiring.kind === 'region')
  if (wiring && wiring.kind === 'region') assert.ok(wiring.text.includes('workflow = wf.build()'))
  assert.ok(parsed.document.some((part) => part.kind === 'raw' && part.text.includes('from chrys.workflows')))
})

caseTest('the segmented document re-renders byte-for-byte to the original script', { category: 'unit', reason: 'Segmentation must use the same offsets as the splider: raw slices carry their own newlines and a region re-renders to marker line + interior + close marker, so no byte is lost between segments.' }, () => {
  const parsed = parseScript(REGIONED, null)
  const rebuilt = parsed.document.map((part) => {
    if (part.kind === 'raw') return part.text
    const label = part.name === null ? part.region : `${part.region}:${part.name}`
    return `${REGION_OPEN_PREFIX}${label}\n${part.text}\n${REGION_CLOSE_PREFIX}${label}`
  }).join('')
  assert.equal(rebuilt, REGIONED)
})

caseTest('an unclosed region marker is region-unbalanced and the document degrades to a single raw segment', { category: 'unit', reason: 'Rewriting needs trustworthy boundaries; an unclosed marker means no boundary can be trusted, so segmentation must fall back rather than guess.' }, () => {
  const parsed = parseScript(REGIONED.replace('\n# <<< wiring', ''), null)
  assert.equal(parsed.state, 'parsed')
  assert.ok(hasCode(parsed, 'region-unbalanced'))
  assert.equal(parsed.document.length, 1)
  assert.equal(parsed.document[0].kind, 'raw')
})

caseTest('a duplicated region marker is region-duplicate and the document degrades', { category: 'unit', reason: 'Two wiring regions would make the writable target ambiguous; duplicate markers must be an explicit failure.' }, () => {
  const duplicated = REGIONED.replace('# <<< node:a', '# <<< node:a\n\n# >>> wiring\npass\n# <<< wiring')
  const parsed = parseScript(duplicated, null)
  assert.ok(hasCode(parsed, 'region-duplicate'))
  assert.equal(parsed.document.length, 1)
  assert.equal(parsed.document[0].kind, 'raw')
})

caseTest('nested region markers are region-unbalanced', { category: 'unit', reason: 'Regions are flat and non-overlapping by construction; nesting is a corrupted script and must be reported, not flattened.' }, () => {
  const nested = '# >>> wiring\n# >>> helpers\ndef f(value):\n    return True\n# <<< helpers\n# <<< wiring\n'
  const parsed = parseScript(nested, null)
  assert.ok(hasCode(parsed, 'region-unbalanced'))
  assert.equal(parsed.document.length, 1)
  assert.equal(parsed.document[0].kind, 'raw')
})


const PREDICATES = [
  'from chrys.workflows import WorkflowBuilder',
  '',
  '',
  'def a_body(value):',
  '    return value',
  '',
  '',
  'def b_body(value):',
  '    return value',
  '',
  '',
  'def always_on(value):',
  '    return True',
  '',
  '',
  'def never_on(value):',
  '    return False',
  '',
  '',
  'def has_name(value):',
  '    return value.data["profile"]["name"] == "hot"',
  '',
  '',
  'def is_short(value):',
  '    return value.text < 20',
  '',
  '',
  'def is_missing(value):',
  '    return value.data["x"] != None',
  '',
  '',
  'wf = WorkflowBuilder("T")',
  '',
  'a = wf.python("a", a_body)',
  'b = wf.python("b", b_body)',
  'wf.switch(a, [(always_on, b), (never_on, b), (has_name, b), (is_short, b), (is_missing, b)], b)',
  'wf.start(a)',
  'wf.output(b)',
  '',
  'workflow = wf.build()',
].join('\n')

caseTest('the readable predicate forms (always and one comparison) are recovered with data path and text source', { category: 'unit', reason: 'The expressible subset is what the editor can round-trip; a comparison on data must keep its key path, and a text comparison must have an empty path.' }, () => {
  const parsed = parseScript(PREDICATES, null)
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model
  assert.ok(model)
  const sw = asSwitch(model.statements[2])
  assert.deepEqual(sw.cases[0].when.form, { kind: 'always', value: true })
  assert.deepEqual(sw.cases[1].when.form, { kind: 'always', value: false })
  assert.deepEqual(sw.cases[2].when.form, { kind: 'compare', source: 'data', path: ['profile', 'name'], operator: '==', literal: { kind: 'string', value: 'hot' } })
  assert.deepEqual(sw.cases[3].when.form, { kind: 'compare', source: 'text', path: [], operator: '<', literal: { kind: 'number', value: 20 } })
  assert.deepEqual(sw.cases[4].when.form, { kind: 'compare', source: 'data', path: ['x'], operator: '!=', literal: { kind: 'null' } })
  assert.ok(sw.cases[0].when.body.includes('def always_on'))
})


const withHeader = (lines: string[]): string => [
  'from chrys.workflows import WorkflowBuilder',
  '',
  '',
  'def a_body(value):',
  '    return value',
  '',
  '',
  ...lines,
].join('\n')

const ASYNC_EDGE = withHeader([
  'async def hot(value):',
  '    return value.data["x"] == "y"',
  '',
  '',
  'wf = WorkflowBuilder("T")',
  '',
  'a = wf.python("a", a_body)',
  'b = wf.python("b", a_body)',
  'wf.edge(a, b, when=hot)',
  'wf.start(a)',
  'wf.output(b)',
  '',
  'workflow = wf.build()',
])

const ASYNC_UNTIL = withHeader([
  'def lp_body(scope):',
  '    e = scope.python("e", a_body)',
  '    x = scope.python("x", a_body)',
  '    return e, x',
  '',
  '',
  'async def done(value):',
  '    return value.text == "done"',
  '',
  '',
  'wf = WorkflowBuilder("T")',
  '',
  'lp = wf.loop("lp", lp_body, done, max_iterations=2)',
  'wf.start(lp)',
  'wf.output(lp)',
  '',
  'workflow = wf.build()',
])

const ASYNC_COMBINE = withHeader([
  'async def merge_all(value):',
  '    return value.data["n"] > 3',
  '',
  '',
  'wf = WorkflowBuilder("T")',
  '',
  'a = wf.python("a", a_body)',
  'b = wf.python("b", a_body)',
  'c = wf.python("c", a_body)',
  'wf.join([a, b], c, combine=merge_all)',
  'wf.start(a)',
  'wf.output(c)',
  '',
  'workflow = wf.build()',
])

caseTest('an async predicate/until/combine is not the expressible subset: form is custom and it stays out of the annotation table', { category: 'unit', reason: 'The engine rejects an async edge when/switch case/join combine/loop until (_require_sync); if the reader kept the expressible form, a dialog edit would regenerate it as a sync function and silently change semantics. Custom preserves the source and keeps it read-only.' }, () => {
  const edge = parseScript(ASYNC_EDGE, null)
  assert.equal(edge.state, 'parsed', JSON.stringify(edge.diagnostics))
  const when = asEdge(edge.model!.statements[2]).when
  assert.equal(when?.form.kind, 'custom')
  assert.equal(when?.isAsync, true)
  assert.equal('hot' in collectPredicates(edge.model!), false, 'async 谓词不进注解表（弹窗不得把它当可编辑子集）')

  const until = parseScript(ASYNC_UNTIL, null)
  assert.equal(until.state, 'parsed', JSON.stringify(until.diagnostics))
  const loop = asLoop(until.model!.statements[0])
  assert.equal(loop.until.form.kind, 'custom')
  assert.equal(loop.until.isAsync, true)
  assert.equal('done' in collectPredicates(until.model!), false)

  const combine = parseScript(ASYNC_COMBINE, null)
  assert.equal(combine.state, 'parsed', JSON.stringify(combine.diagnostics))
  const join = asJoin(combine.model!.statements[3])
  assert.equal(join.combine?.form.kind, 'custom')
  assert.equal(join.combine?.isAsync, true)
  assert.equal('merge_all' in collectPredicates(combine.model!), false)
})

caseTest('an async loop body is outside the committed subset (the engine build() rejects a coroutine body)', { category: 'unit', reason: 'A loop body must return (entry, exit); an async def returns a coroutine, which build() refuses. The generator only ever writes a sync def, so the reader must refuse loudly rather than rewrite it as if it were sync.' }, () => {
  const text = withHeader([
    'async def lp_body(scope):',
    '    e = scope.python("e", a_body)',
    '    return e, e',
    '',
    '',
    'def done(value):',
    '    return value.text == "done"',
    '',
    '',
    'wf = WorkflowBuilder("T")',
    '',
    'lp = wf.loop("lp", lp_body, done, max_iterations=2)',
    'wf.start(lp)',
    'wf.output(lp)',
    '',
    'workflow = wf.build()',
  ])
  const parsed = parseScript(text, null)
  assert.equal(parsed.state, 'unparsed')
  assert.equal(parsed.model, null)
  assert.ok(hasCode(parsed, 'outside-subset'))
})


const FSTRING_PRED = withHeader([
  'def b_body(value):',
  '    return value',
  '',
  '',
  'def guard(value):',
  '    return value.data["x"] == f"{value.text}"',
  '',
  '',
  'wf = WorkflowBuilder("T")',
  '',
  'a = wf.python("a", a_body)',
  'b = wf.python("b", b_body)',
  'wf.edge(a, b, when=guard)',
  'wf.start(a)',
  'wf.output(b)',
  '',
  'workflow = wf.build()',
])

caseTest('a comparison against an f-string is custom, not an expressible compare', { category: 'unit', reason: 'An f-string is an arbitrary expression; recovering it as a plain string literal would let a dialog edit rewrite `f"{x}"` into a constant and silently change the predicate. The literal branch must reject f-strings exactly like the value parser does.' }, () => {
  const parsed = parseScript(FSTRING_PRED, null)
  assert.equal(parsed.state, 'parsed', JSON.stringify(parsed.diagnostics))
  const when = asEdge(parsed.model!.statements[2]).when
  assert.equal(when?.form.kind, 'custom')

  const text = generateScript({ model: parsed.model!, workflowId: 'fstring_pred' })
  const again = parseScript(text, 'fstring_pred')
  assert.equal(again.state, 'parsed', JSON.stringify(again.diagnostics))
  assert.deepEqual(again.model, parsed.model)
  assert.equal(generateScript({ model: again.model!, workflowId: 'fstring_pred' }), text)
})
