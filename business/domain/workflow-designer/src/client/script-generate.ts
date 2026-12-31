// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  DEFAULT_AGENT_MAX_ATTEMPTS, DEFAULT_PYTHON_MAX_ATTEMPTS, DEFAULT_PYTHON_TIMEOUT_SECONDS,
  REGION_CLOSE_PREFIX, REGION_HELPERS, REGION_NODE, REGION_OPEN_PREFIX, REGION_WIRING,
  checkClientNodeId, isDefaultRetry,
  type AgentNodeSpec, type ChainStatement, type EdgeStatement,
  type JoinStatement, type Literal, type LoopStatement, type NodeSpec, type PredicateSpec,
  type PythonNodeSpec, type RetrySpec, type ScriptModel, type Statement, type SwitchStatement,
} from './script-model.js'
import { annotate, collectPredicates } from './script-meta.js'

const PEP723_BLOCK = ['# /// script', '# requires-python = ">=3.9"', '# ///'].join('\n')

const IMPORT_LINE = 'from chrys.workflows import NodeContext, Retry, SourceValue, WorkflowBuilder, WorkflowValue'

type Receiver = 'wf' | 'scope'

export class ScriptGenerationError extends Error {}

const PYTHON_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

function identifier(value: string, what: string): string {
  if (!PYTHON_IDENTIFIER.test(value)) {
    throw new ScriptGenerationError(`${what} 不是合法的 Python 标识符：${JSON.stringify(value)}`)
  }
  return value
}

function assertGeneratable(model: ScriptModel): void {
  const check = (statements: readonly Statement[]): void => {
    for (const statement of statements) {
      if (statement.kind === 'node') {
        const issue = checkClientNodeId(statement.node.id)
        if (issue) throw new ScriptGenerationError(`${issue.message}：${JSON.stringify(statement.node.id)}`)
      } else if (statement.kind === 'loop') {
        identifier(statement.bodyFn, `循环 ${statement.id} 的循环体函数名`)
        check(statement.body)
      }
    }
  }
  check(model.statements)
}

function handle(id: string): string {
  return `n_${id}`
}

function pythonNumber(value: number): string {
  return String(value)
}

function pythonString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}

function emitLiteral(literal: Literal): string {
  switch (literal.kind) {
    case 'string': return pythonString(literal.value)
    case 'number': return pythonNumber(literal.value)
    case 'boolean': return literal.value ? 'True' : 'False'
    case 'null': return 'None'
  }
}

function bodySource(source: string): string {
  return source.replace(/[\r\n]+$/, '')
}


function compareBase(source: 'data' | 'text', path: readonly string[]): string {
  if (source === 'text') return 'value.text'
  return `value.data${path.map(step => `[${pythonString(step)}]`).join('')}`
}

function emitPredicate(spec: PredicateSpec): string {
  identifier(spec.name, '谓词函数名')
  const form = spec.form
  switch (form.kind) {
    case 'custom': return bodySource(spec.body)
    case 'always': return `def ${spec.name}(value):\n    return ${form.value ? 'True' : 'False'}`
    case 'compare':
      return `def ${spec.name}(value):\n    return ${compareBase(form.source, form.path)} ${form.operator} ${emitLiteral(form.literal)}`
  }
}

export function emitPredicateSource(spec: PredicateSpec): string {
  return emitPredicate(spec)
}

export function emitHelpersRegion(predicates: PredicateSpec[]): string {
  return predicates.map(emitPredicate).join('\n\n')
}


export function emitNodeRegion(node: PythonNodeSpec): string {
  return bodySource(node.body)
}


function emitRetry(retry: RetrySpec): string {
  return `Retry(max_attempts=${retry.maxAttempts}, backoff=${pythonNumber(retry.backoff)})`
}

function emitPythonNode(node: PythonNodeSpec, receiver: Receiver): string {
  const args = [pythonString(node.id), identifier(node.fn, `python 节点 ${node.id} 的实现函数名`)]
  if (node.timeoutSeconds === null) args.push('timeout=None')
  else if (node.timeoutSeconds !== DEFAULT_PYTHON_TIMEOUT_SECONDS) args.push(`timeout=${pythonNumber(node.timeoutSeconds)}`)
  if (!isDefaultRetry(node.retry, DEFAULT_PYTHON_MAX_ATTEMPTS)) args.push(`retry=${emitRetry(node.retry)}`)
  return `${handle(node.id)} = ${receiver}.python(${args.join(', ')})`
}

function emitAgentNode(node: AgentNodeSpec, receiver: Receiver): string {
  const args = [pythonString(node.id), `profile=${pythonString(node.profile)}`]
  if (node.model !== null) args.push(`model=${pythonString(node.model)}`)
  if (node.instructionsSuffix !== null) args.push(`instructions_suffix=${pythonString(node.instructionsSuffix)}`)
  if (node.timeoutSeconds !== null) args.push(`timeout=${pythonNumber(node.timeoutSeconds)}`)
  if (!isDefaultRetry(node.retry, DEFAULT_AGENT_MAX_ATTEMPTS)) args.push(`retry=${emitRetry(node.retry)}`)
  return `${handle(node.id)} = ${receiver}.agent(${args.join(', ')})`
}

function emitNode(node: NodeSpec, receiver: Receiver): string {
  return node.kind === 'python' ? emitPythonNode(node, receiver) : emitAgentNode(node, receiver)
}

function emitEdge(statement: EdgeStatement, receiver: Receiver): string {
  const when = statement.when ? `, when=${statement.when.name}` : ''
  return `${receiver}.edge(${handle(statement.src)}, ${handle(statement.dst)}${when})`
}

function emitSwitch(statement: SwitchStatement, receiver: Receiver): string {
  const cases = statement.cases.map(item => `(${item.when.name}, ${handle(item.dst)})`).join(', ')
  return `${receiver}.switch(${handle(statement.src)}, [${cases}], ${handle(statement.default)})`
}

function emitJoin(statement: JoinStatement, receiver: Receiver): string {
  const sources = statement.sources.map(handle).join(', ')
  const combine = statement.combine ? `, combine=${statement.combine.name}` : ''
  return `${receiver}.join([${sources}], ${handle(statement.dst)}${combine})`
}

function emitChain(statement: ChainStatement, receiver: Receiver): string {
  return `${receiver}.chain(${statement.nodes.map(handle).join(', ')})`
}

function emitLoop(statement: LoopStatement): string[] {
  const lines = [`def ${statement.bodyFn}(scope):`]
  for (const body of statement.body) {
    for (const line of emitStatement(body, 'scope')) lines.push(`    ${line}`)
  }
  lines.push(`    return ${handle(statement.entry)}, ${handle(statement.exit)}`)
  lines.push('')
  lines.push(`${handle(statement.id)} = wf.loop(${pythonString(statement.id)}, ${statement.bodyFn}, ${statement.until.name}, max_iterations=${pythonNumber(statement.maxIterations)}, on_exhausted=${pythonString(statement.onExhausted)})`)
  return lines
}

function emitStatement(statement: Statement, receiver: Receiver): string[] {
  switch (statement.kind) {
    case 'node': return [emitNode(statement.node, receiver)]
    case 'edge': return [emitEdge(statement, receiver)]
    case 'switch': return [emitSwitch(statement, receiver)]
    case 'join': return [emitJoin(statement, receiver)]
    case 'chain': return [emitChain(statement, receiver)]
    case 'start': return [`wf.start(${handle(statement.node)})`]
    case 'output': return [`wf.output(${handle(statement.node)})`]
    case 'loop': return emitLoop(statement)
  }
}

export function emitStatementText(statement: Statement, receiver: Receiver): string {
  const indent = receiver === 'scope' ? '    ' : ''
  return emitStatement(statement, receiver).map(line => (line ? indent + line : line)).join('\n')
}

export function emitWiringRegion(model: ScriptModel): string {
  assertGeneratable(model)
  const builder = model.description === null
    ? `wf = WorkflowBuilder(${pythonString(model.title)})`
    : `wf = WorkflowBuilder(${pythonString(model.title)}, description=${pythonString(model.description)})`
  const lines = [builder, '']
  for (const statement of model.statements) lines.push(...emitStatement(statement, 'wf'))
  lines.push('', 'workflow = wf.build()')
  return lines.join('\n')
}


function wrapRegion(kind: string, name: string | null, interior: string): string {
  const label = name === null ? kind : `${kind}:${name}`
  return `${REGION_OPEN_PREFIX}${label}\n${interior}\n${REGION_CLOSE_PREFIX}${label}`
}

function collectPythonNodes(model: ScriptModel): PythonNodeSpec[] {
  const nodes: PythonNodeSpec[] = []
  const seen = new Set<string>()
  const visit = (statements: readonly Statement[]): void => {
    for (const statement of statements) {
      if (statement.kind === 'node' && statement.node.kind === 'python') {
        if (seen.has(statement.node.id)) continue
        seen.add(statement.node.id)
        nodes.push(statement.node)
      } else if (statement.kind === 'loop') {
        visit(statement.body)
      }
    }
  }
  visit(model.statements)
  return nodes
}

export function collectPredicateSpecs(model: ScriptModel): PredicateSpec[] {
  const specs: PredicateSpec[] = []
  const seen = new Set<string>()
  const record = (spec: PredicateSpec | null): void => {
    if (!spec || seen.has(spec.name)) return
    seen.add(spec.name)
    specs.push(spec)
  }
  const visit = (statements: readonly Statement[]): void => {
    for (const statement of statements) {
      switch (statement.kind) {
        case 'edge': record(statement.when); break
        case 'switch': for (const item of statement.cases) record(item.when); break
        case 'join': record(statement.combine); break
        case 'loop': record(statement.until); visit(statement.body); break
        default: break
      }
    }
  }
  visit(model.statements)
  return specs
}

export function generateScript(input: { model: ScriptModel; workflowId: string }): string {
  const { model, workflowId } = input
  const blocks: string[] = []
  const predicates = collectPredicateSpecs(model)
  if (predicates.length > 0) blocks.push(wrapRegion(REGION_HELPERS, null, emitHelpersRegion(predicates)))
  for (const node of collectPythonNodes(model)) blocks.push(wrapRegion(REGION_NODE, node.id, emitNodeRegion(node)))
  blocks.push(wrapRegion(REGION_WIRING, null, emitWiringRegion(model)))
  const text = [PEP723_BLOCK, IMPORT_LINE, ...blocks].join('\n\n')
  return annotate(`${text}\n`, { workflowId, title: model.title, predicates: collectPredicates(model) })
}
