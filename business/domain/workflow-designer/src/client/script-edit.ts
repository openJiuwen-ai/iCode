// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExpressiblePredicateForm, ScriptEdit } from '../contract.js'
import type { AgentNodeSpec, BodyStatement, LoopStatement, NodeSpec, PredicateSpec, PythonNodeSpec, ScriptModel, Statement } from './script-model.js'

export class ScriptEditError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

function fail(message: string, status = 400): never {
  throw new ScriptEditError(message, status)
}

function findNode(statements: readonly Statement[], nodeId: string): NodeSpec | null {
  for (const statement of statements) {
    if (statement.kind === 'node' && statement.node.id === nodeId) return statement.node
    if (statement.kind === 'loop') {
      const found = findNode(statement.body, nodeId)
      if (found) return found
    }
  }
  return null
}

function findLoop(statements: readonly Statement[], loopId: string): LoopStatement | null {
  for (const statement of statements) {
    if (statement.kind === 'loop') {
      if (statement.id === loopId) return statement
      const nested = findLoop(statement.body, loopId)
      if (nested) return nested
    }
  }
  return null
}

function findPredicates(statements: readonly Statement[], name: string, found: PredicateSpec[] = []): PredicateSpec[] {
  for (const statement of statements) {
    switch (statement.kind) {
      case 'edge':
        if (statement.when?.name === name) found.push(statement.when)
        break
      case 'switch':
        for (const item of statement.cases) if (item.when.name === name) found.push(item.when)
        break
      case 'join':
        if (statement.combine?.name === name) found.push(statement.combine)
        break
      case 'loop':
        if (statement.until.name === name) found.push(statement.until)
        findPredicates(statement.body, name, found)
        break
      default:
        break
    }
  }
  return found
}

function replacePredicates(
  statements: readonly Statement[],
  name: string,
  found: readonly PredicateSpec[],
  form: ExpressiblePredicateForm,
  cursor: { index: number },
): Statement[] {
  const next = (): PredicateSpec => {
    const spec = found[cursor.index]!
    cursor.index += 1
    return { ...spec, form }
  }
  return statements.map(statement => {
    switch (statement.kind) {
      case 'edge':
        return statement.when?.name === name ? { ...statement, when: next() } : statement
      case 'switch':
        return statement.cases.some(item => item.when.name === name)
          ? { ...statement, cases: statement.cases.map(item => (item.when.name === name ? { ...item, when: next() } : item)) }
          : statement
      case 'join':
        return statement.combine?.name === name ? { ...statement, combine: next() } : statement
      case 'loop': {
        const until = statement.until.name === name ? next() : statement.until
        const body = replacePredicates(statement.body, name, found, form, cursor) as BodyStatement[]
        return { ...statement, until, body }
      }
      default:
        return statement
    }
  })
}

function replaceNode(statements: readonly Statement[], nodeId: string, next: NodeSpec): Statement[] {
  return statements.map(statement => {
    if (statement.kind === 'node' && statement.node.id === nodeId) return { kind: 'node' as const, node: next }
    if (statement.kind === 'loop') return { ...statement, body: replaceNode(statement.body, nodeId, next) as BodyStatement[] }
    return statement
  })
}

function replaceLoop(statements: readonly Statement[], loopId: string, mutate: (loop: LoopStatement) => LoopStatement): Statement[] {
  return statements.map(statement => {
    if (statement.kind !== 'loop') return statement
    if (statement.id === loopId) return mutate(statement)
    return { ...statement, body: replaceLoop(statement.body, loopId, mutate) as BodyStatement[] }
  })
}

function agentFields(edit: Extract<ScriptEdit, { kind: 'agent' }>): AgentNodeSpec {
  return {
    kind: 'agent', id: edit.nodeId, profile: edit.profile, model: edit.model,
    instructionsSuffix: edit.instructionsSuffix, timeoutSeconds: edit.timeoutSeconds, retry: edit.retry,
  }
}

function pythonFields(edit: Extract<ScriptEdit, { kind: 'python' }>, node: PythonNodeSpec): PythonNodeSpec {
  return { ...node, timeoutSeconds: edit.timeoutSeconds, retry: edit.retry }
}

export function applyScriptEdit(model: ScriptModel, edit: ScriptEdit): ScriptModel {
  switch (edit.kind) {
    case 'agent': {
      const node = findNode(model.statements, edit.nodeId)
      if (!node) fail(`脚本里找不到节点 ${edit.nodeId}：它可能刚被会话改掉，请重新读取后再编辑`, 404)
      if (node.kind !== 'agent') fail(`节点 ${edit.nodeId} 不是 agent 节点（当前类型：${node.kind}）`, 400)
      return { ...model, statements: replaceNode(model.statements, edit.nodeId, agentFields(edit)) }
    }

    case 'python': {
      const node = findNode(model.statements, edit.nodeId)
      if (!node) fail(`脚本里找不到节点 ${edit.nodeId}：它可能刚被会话改掉，请重新读取后再编辑`, 404)
      if (node.kind !== 'python') fail(`节点 ${edit.nodeId} 不是 python 节点（当前类型：${node.kind}）`, 400)
      return { ...model, statements: replaceNode(model.statements, edit.nodeId, pythonFields(edit, node)) }
    }

    case 'loop': {
      const loop = findLoop(model.statements, edit.nodeId)
      if (!loop) fail(`脚本里找不到循环 ${edit.nodeId}：它可能刚被会话改掉，请重新读取后再编辑`, 404)
      return { ...model, statements: replaceLoop(model.statements, edit.nodeId, found => ({ ...found, maxIterations: edit.maxIterations, onExhausted: edit.onExhausted })) }
    }

    case 'predicate': {
      const found = findPredicates(model.statements, edit.name)
      if (found.length === 0) fail(`脚本里找不到谓词 ${edit.name}：它可能刚被会话改掉，请重新读取后再编辑`, 404)
      return { ...model, statements: replacePredicates(model.statements, edit.name, found, edit.form, { index: 0 }) }
    }
  }
}
