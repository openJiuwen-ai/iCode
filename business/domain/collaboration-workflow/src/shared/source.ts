// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { canonical, sha256 } from './canonical.js'
import {
  ParseLimitError,
  ParseSyntaxError,
  parseWorkflowAst,
  positionOf,
  type ArrowFunctionNode,
  type ExpressionNode,
  type ProgramNode,
} from './parser.js'
import { defineWorkflow } from './sdk.js'
import type { Diagnostic, Json, WorkflowDefinition } from '../contract.js'

export { canonical, sha256 }

class PureFunction {
  constructor(readonly node: ArrowFunctionNode, readonly scope: Map<string, Value>) {}
}

type Value = Json | PureFunction
const isFunction = (v: Value): v is PureFunction => v instanceof PureFunction
const isObject = (v: Value): v is { [key: string]: Json } => v !== null && typeof v === 'object' && !Array.isArray(v) && !isFunction(v)
const reserved = new Set(['__proto__', 'constructor', 'prototype'])

export function parseSource(source: string): { definition?: WorkflowDefinition; diagnostics: Diagnostic[] } {
  const trimmed = source.trimStart()
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(source)
    } catch (cause) {
      return { diagnostics: [{ code: 'SOURCE_SYNTAX', path: 'source', message: cause instanceof Error ? cause.message : 'invalid JSON definition' }] }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { diagnostics: [{ code: 'SOURCE_SYNTAX', path: 'source', message: 'JSON workflow definition must be an object' }] }
    }
    let jsonEntries = 0
    const check = (value: unknown, depth: number): boolean => {
      if (depth > 64 || ++jsonEntries > 65536) return false
      if (Array.isArray(value)) return value.length <= 2048 && value.every(item => check(item, depth + 1))
      if (value !== null && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          if (reserved.has(key)) return false
          if (!check(item, depth + 1)) return false
        }
      }
      return true
    }
    if (!check(parsed, 0)) {
      return { diagnostics: [{ code: 'SOURCE_LIMIT', path: 'source', message: 'JSON definition exceeds size, nesting or reserved-key limits' }] }
    }
    try {
      if (Buffer.byteLength(canonical(parsed), 'utf8') > 1048576) {
        return { diagnostics: [{ code: 'SOURCE_LIMIT', path: 'source', message: 'generated definition exceeds limit' }] }
      }
    } catch {
      return { diagnostics: [{ code: 'SOURCE_LIMIT', path: 'source', message: 'generated definition exceeds size or nesting limit' }] }
    }
    return { definition: parsed as WorkflowDefinition, diagnostics: [] }
  }
  let program: ProgramNode
  try {
    program = parseWorkflowAst(source)
  } catch (cause) {
    if (cause instanceof ParseLimitError || cause instanceof RangeError) {
      return { diagnostics: [{ code: 'SOURCE_LIMIT', path: 'source', message: 'source exceeds parser nesting limits' }] }
    }
    if (cause instanceof ParseSyntaxError) {
      const loc = positionOf(source, cause.start)
      return { diagnostics: [{ code: 'SOURCE_SYNTAX', path: 'source', message: cause.message, line: loc.line, column: loc.column }] }
    }
    throw cause
  }
  const diagnostics: Diagnostic[] = []
  let steps = 0, constructedEntries = 0, constructedText = 0
  const error = (start: number, message: string): never => {
    const loc = positionOf(source, start)
    diagnostics.push({ code: 'SOURCE_SYNTAX', path: 'source', message, line: loc.line, column: loc.column })
    throw new Error('source rejected')
  }
  const entries = (count: number, start: number) => {
    constructedEntries += count
    if (constructedEntries > 65536) return error(start, 'cumulative construction entries budget exceeded')
  }
  const text = (count: number, start: number) => {
    constructedText += count
    if (constructedText > 1048576) return error(start, 'cumulative constructed text budget exceeded')
  }
  const data = (v: Value, start: number): Json => {
    if (isFunction(v)) return error(start, 'function values cannot appear in a definition')
    return v
  }
  const evaluate = (node: ExpressionNode, scope: Map<string, Value>, depth = 0): Value => {
    if (++steps > 50000 || depth > 64) return error(node.start, 'pure expression evaluation budget exceeded')
    const ev = (n: ExpressionNode, s = scope) => evaluate(n, s, depth + 1)
    switch (node.kind) {
      case 'StringLiteral': return node.value
      case 'NumberLiteral': {
        const n = Number(node.raw)
        return Number.isFinite(n) ? n : error(node.start, 'number must be finite')
      }
      case 'BooleanLiteral': return node.value
      case 'NullLiteral': return null
      case 'Identifier':
        return scope.has(node.name) ? scope.get(node.name)! : error(node.start, `unknown binding ${node.name}; globals are unavailable`)
      case 'ArrowFunction':
        entries(scope.size, node.start)
        return new PureFunction(node, new Map(scope))
      case 'CallExpression': {
        if (node.callee.kind === 'Identifier' && node.callee.name === 'defineWorkflow') {
          if (node.args.length !== 1) return error(node.start, 'defineWorkflow requires one definition')
          return defineWorkflow(data(ev(node.args[0]!), node.start) as unknown as WorkflowDefinition) as unknown as Json
        }
        const fn = ev(node.callee)
        if (!isFunction(fn) || fn.node.params.length !== node.args.length) {
          return error(node.start, 'only declared pure helpers may be called, with exact arity')
        }
        entries(fn.scope.size + fn.node.params.length, node.start)
        const local = new Map(fn.scope)
        fn.node.params.forEach((param, i) => local.set(param, data(ev(node.args[i]!), node.start)))
        return ev(fn.node.body, local)
      }
      case 'UnaryExpression': {
        const v = ev(node.argument)
        if (node.operator === '!' && typeof v === 'boolean') return !v
        if (node.operator === '-' && typeof v === 'number') return -v
        return error(node.start, 'unsupported unary expression')
      }
      case 'ConditionalExpression': {
        const test = ev(node.test)
        if (typeof test !== 'boolean') return error(node.test.start, 'configuration conditions must be boolean')
        return ev(test ? node.consequent : node.alternate)
      }
      case 'BinaryExpression': {
        const left = ev(node.left)
        if (node.operator === '&&' || node.operator === '||') {
          if (typeof left !== 'boolean') return error(node.start, 'logical operand must be boolean')
          const result = node.operator === '&&' ? left && ev(node.right) : left || ev(node.right)
          return typeof result === 'boolean' ? result : error(node.start, 'logical operand must be boolean')
        }
        const right = ev(node.right)
        if (node.operator === '===' || node.operator === '!==') {
          if (typeof left === 'object' || typeof right === 'object') return error(node.start, 'equality supports scalar values only')
          return node.operator === '===' ? left === right : left !== right
        }
        if (node.operator === '+' && typeof left === 'string' && typeof right === 'string') {
          if (left.length + right.length > 262144) return error(node.start, 'constructed text exceeds limit')
          text(left.length + right.length, node.start)
          return left + right
        }
        return error(node.start, 'only scalar equality, boolean logic and string concatenation are supported')
      }
      case 'PropertyAccess':
      case 'ElementAccess': {
        const object = ev(node.object)
        const key = node.kind === 'PropertyAccess' ? node.property : ev(node.index)
        if (!isObject(object) || typeof key !== 'string' || reserved.has(key) || !Object.hasOwn(object, key)) {
          return error(node.start, 'only existing own data properties are readable')
        }
        return object[key]!
      }
      case 'TemplateExpression': {
        let result = node.head
        for (const span of node.spans) {
          const v = ev(span.expression)
          if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
            return error(span.start, 'template interpolation requires scalar data')
          }
          if (result.length + String(v).length + span.tail.length > 262144) {
            return error(span.start, 'constructed text exceeds limit')
          }
          text(result.length + String(v).length + span.tail.length, span.start)
          result += String(v) + span.tail
        }
        if (result.length > 262144) return error(node.start, 'constructed text exceeds limit')
        return result
      }
      case 'ArrayExpression': {
        const array: Json[] = []
        for (const e of node.elements) {
          if (e.kind === 'SpreadElement') {
            const v = ev(e.argument)
            if (!Array.isArray(v)) return error(e.start, 'array spread requires array data')
            if (array.length + v.length > 2048) return error(e.start, 'constructed array exceeds limit')
            entries(v.length, e.start)
            array.push(...v)
          } else {
            entries(1, e.start)
            array.push(data(ev(e), e.start))
          }
          if (array.length > 2048) return error(node.start, 'constructed array exceeds limit')
        }
        return array
      }
      case 'ObjectExpression': {
        const result: Record<string, Json> = Object.create(null)
        for (const p of node.properties) {
          if (p.kind === 'SpreadProperty') {
            const v = ev(p.argument)
            if (!isObject(v)) return error(p.start, 'object spread requires object data')
            entries(Object.keys(v).length, p.start)
            Object.assign(result, v)
            continue
          }
          if (p.kind === 'ShorthandProperty') {
            if (reserved.has(p.name)) return error(p.start, 'reserved property')
            entries(1, p.start)
            result[p.name] = data(ev({ kind: 'Identifier', start: p.start, name: p.name }), p.start)
            continue
          }
          if (reserved.has(p.key)) return error(p.start, 'reserved property')
          entries(1, p.start)
          result[p.key] = data(ev(p.value), p.start)
        }
        return result
      }
    }
  }
  try {
    const scope = new Map<string, Value>()
    let definition: WorkflowDefinition | undefined
    for (const statement of program.statements) {
      if (definition) return error(statement.start, 'export default must be the final statement')
      if (statement.kind === 'ConstStatement') {
        for (const decl of statement.declarations) {
          if (decl.name === 'defineWorkflow' || scope.has(decl.name)) {
            return error(decl.start, 'expected unique const binding with initializer')
          }
          entries(1, decl.start)
          scope.set(decl.name, evaluate(decl.init, scope))
        }
      } else if (
        statement.expression.kind === 'CallExpression'
        && statement.expression.callee.kind === 'Identifier'
        && statement.expression.callee.name === 'defineWorkflow'
      ) {
        definition = data(evaluate(statement.expression, scope), statement.start) as unknown as WorkflowDefinition
      } else {
        return error(statement.start, 'only const bindings and export default defineWorkflow(...) are allowed')
      }
    }
    if (!definition) return error(program.start, 'export default defineWorkflow(...) is required')
    try {
      if (Buffer.byteLength(canonical(definition), 'utf8') > 1048576) {
        return error(program.start, 'generated definition exceeds limit')
      }
    } catch {
      return error(program.start, 'generated definition exceeds size or nesting limit')
    }
    return { definition, diagnostics }
  } catch (cause) {
    if (!diagnostics.length) throw cause
    return { diagnostics }
  }
}
