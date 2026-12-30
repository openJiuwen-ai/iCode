// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { generateScript } from '../../../domain/workflow-designer/src/client/script-generate.js'
import { parseScript } from '../../../domain/workflow-designer/src/client/script-parse.js'
import { toManifest, validateModel } from '../../../domain/workflow-designer/src/client/script-graph.js'
import {
  type AgentNodeSpec, type EdgeStatement, type LoopStatement, type NodeStatement,
  type PredicateSpec, type PythonNodeSpec, type ScriptModel, type Statement,
} from '../../../domain/workflow-designer/src/client/script-model.js'


const CORPUS_DIR = join(import.meta.dirname, '../../support/workflow-designer/scripts')
const readCorpus = (name: string): string => readFileSync(join(CORPUS_DIR, `${name}.py`), 'utf8')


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
const node = (spec: PythonNodeSpec | AgentNodeSpec): NodeStatement => ({ kind: 'node', node: spec })
const edge = (src: string, dst: string, when: PredicateSpec | null = null): EdgeStatement => ({ kind: 'edge', src, dst, when })
const start = (id: string): Statement => ({ kind: 'start', node: id })
const output = (id: string): Statement => ({ kind: 'output', node: id })

function comprehensiveModel(): ScriptModel {
  const whenTrue = always('when_true')
  const isHot = predicate('is_hot', { kind: 'compare', source: 'data', path: ['flag'], operator: '==', literal: { kind: 'string', value: 'hot' } })
  const isCold = predicate('is_cold', { kind: 'compare', source: 'text', path: [], operator: '<', literal: { kind: 'number', value: 20 } })
  const combineAll = predicate('combine_all', { kind: 'compare', source: 'data', path: ['n'], operator: '>', literal: { kind: 'number', value: 3 } })
  const untilDone = predicate('until_done', { kind: 'compare', source: 'text', path: [], operator: '!=', literal: { kind: 'string', value: 'done' } })
  const refine: LoopStatement = {
    kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'body_a', exit: 'body_b',
    body: [
      node(python('body_a')),
      node(python('body_b', { arity: 2, body: 'def body_b(value, ctx):\n    return value.text' })),
      edge('body_a', 'body_b', whenTrue),
    ],
    until: untilDone, maxIterations: 3, onExhausted: 'continue',
  }
  return {
    title: 'Comprehensive Wiring',
    description: 'Covers every wiring form the reader and generator share',
    statements: [
      node(python('p1')),
      node(python('p2', { arity: 2, timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 1.5 }, body: 'def p2(value, ctx):\n    return value.text' })),
      node(python('p3', { isAsync: true, timeoutSeconds: null, body: 'async def p3(value):\n    return value.text' })),
      node(python('p4', { arity: 2, body: 'def p4(value, ctx):\n    return value.text' })),
      node(agent('a1', { model: 'Corpus Mock', instructionsSuffix: 'be terse', timeoutSeconds: 90, retry: { maxAttempts: 2, backoff: 2.5 } })),
      node(python('merge')),
      node(python('render')),
      refine,
      edge('p1', 'p2'),
      edge('p1', 'p3', whenTrue),
      { kind: 'switch', src: 'p2', cases: [{ when: isHot, dst: 'p4' }, { when: isCold, dst: 'a1' }], default: 'p3' },
      { kind: 'join', sources: ['p4', 'a1', 'p3'], dst: 'merge', combine: combineAll },
      { kind: 'chain', nodes: ['merge', 'refine', 'render'] },
      start('p1'),
      output('render'),
      output('merge'),
    ],
  }
}


caseTest('every positive corpus script round-trips through generate and parse with a stable re-generation', { category: 'unit', reason: 'The reader and generator share one contract: a model read from a script must regenerate the exact same bytes, and that regenerated script must read back to the same model (python bodies included).' }, () => {
  for (const name of ['linear', 'branching', 'looping', 'agentic', 'staging']) {
    const text = readCorpus(name)
    const first = parseScript(text, name)
    assert.equal(first.state, 'parsed', `${name}: 正例语料必须可解析：${JSON.stringify(first.diagnostics)}`)
    assert.equal(first.meta.state, 'absent', `${name}: 手写语料没有注解块`)
    const model = first.model
    assert.ok(model, `${name}: 解析成功后必须有模型`)
    assert.deepEqual(validateModel(model).errors, [], `${name}: 正例不应有校验错误`)

    const text2 = generateScript({ model, workflowId: name })
    const second = parseScript(text2, name)
    assert.equal(second.state, 'parsed', `${name}: 生成物必须可解析：${JSON.stringify(second.diagnostics)}`)
    assert.deepEqual(second.model, model, `${name}: 模型语义往返不一致（含 python 体逐字节）`)
    assert.equal(second.meta.state, 'valid', `${name}: 生成物带有效注解块`)
    assert.equal(generateScript({ model: second.model!, workflowId: name }), text2, `${name}: 生成不幂等`)
  }
})

caseTest('a comprehensive inline model generates, parses and generates again byte-for-byte', { category: 'unit', reason: 'Every wiring form the popup can produce (python arities, async bodies, agent, conditional edge, switch, join, loop, chain, multiple outputs) must survive a full generate/parse pass so the editor never drifts a graph it wrote.' }, () => {
  const model = comprehensiveModel()
  assert.deepEqual(validateModel(model).errors, [], '综合模型应为合法图')

  const text = generateScript({ model, workflowId: 'comprehensive' })
  const reparsed = parseScript(text, 'comprehensive')
  assert.equal(reparsed.state, 'parsed', JSON.stringify(reparsed.diagnostics))
  assert.ok(reparsed.model)

  assert.equal(generateScript({ model: reparsed.model!, workflowId: 'comprehensive' }), text)
  assert.deepEqual(toManifest(reparsed.model!), toManifest(model))
})
