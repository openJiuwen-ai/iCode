// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  REGION_HELPERS, REGION_WIRING, regionLabel,
  type RegionName, type ScriptModel, type ScriptPart, type Statement,
} from './script-model.js'
import type { ScriptEdit } from '../contract.js'
import { annotate, collectPredicates } from './script-meta.js'
import { collectPredicateSpecs, emitPredicateSource, emitStatementText } from './script-generate.js'
import { parseScript } from './script-parse.js'
import { spliceRegions } from './script-save.js'

export interface RegionChange {
  region: RegionName
  name: string | null
  text: string
}

type Receiver = 'wf' | 'scope'

type LocatedEdit = Exclude<ScriptEdit, { kind: 'predicate' }>

function locateStatement(statements: readonly Statement[], edit: LocatedEdit): { statement: Statement; receiver: Receiver } | null {
  if (edit.kind === 'loop') {
    const statement = statements.find(candidate => candidate.kind === 'loop' && candidate.id === edit.nodeId)
    return statement ? { statement, receiver: 'wf' } : null
  }
  for (const statement of statements) {
    if (statement.kind === 'node' && statement.node.id === edit.nodeId) return { statement, receiver: 'wf' }
    if (statement.kind === 'loop') {
      for (const body of statement.body) {
        if (body.kind === 'node' && body.node.id === edit.nodeId) return { statement: body, receiver: 'scope' }
      }
    }
  }
  return null
}

function unitChange(previous: ScriptModel, model: ScriptModel, edit: ScriptEdit): { region: RegionName; what: string; oldText: string; newText: string } {
  if (edit.kind === 'predicate') {
    const before = collectPredicateSpecs(previous).find(spec => spec.name === edit.name)
    const after = collectPredicateSpecs(model).find(spec => spec.name === edit.name)
    if (!before || !after) throw new Error(`脚本里找不到谓词 ${edit.name}：它可能刚被会话改掉，请重新读取后再编辑`)
    return { region: REGION_HELPERS, what: `谓词 ${edit.name}`, oldText: emitPredicateSource(before), newText: emitPredicateSource(after) }
  }
  const before = locateStatement(previous.statements, edit)
  const after = locateStatement(model.statements, edit)
  if (!before || !after) throw new Error(`脚本里找不到 ${edit.kind} 节点 ${edit.nodeId}：它可能刚被会话改掉，请重新读取后再编辑`)
  return {
    region: REGION_WIRING,
    what: `${edit.kind} 节点 ${edit.nodeId}`,
    oldText: emitStatementText(before.statement, before.receiver),
    newText: emitStatementText(after.statement, after.receiver),
  }
}

function regionTextOf(document: ScriptPart[], region: RegionName): string {
  const parts = document.filter(part => part.kind === 'region' && part.region === region && part.name === null)
  const part = parts.length === 1 ? parts[0] : undefined
  if (!part || part.kind !== 'region') {
    throw new Error(`脚本里没有唯一的 ${region} 标记区（共 ${parts.length} 个）：弹窗只重写标记区内，不整文件重写`)
  }
  return part.text.replace(/\r\n/g, '\n')
}

function spliceUnit(text: string, oldText: string, newText: string, what: string): string {
  const lines = text.split('\n')
  const target = oldText.split('\n')
  const hits: number[] = []
  for (let index = 0; index + target.length <= lines.length; index += 1) {
    if (target.every((line, offset) => lines[index + offset] === line)) hits.push(index)
  }
  if (hits.length !== 1) {
    throw new Error(`${what}在标记区里找到 ${hits.length} 处（需要恰好 1 处）：脚本可能刚被会话改过，弹窗不能安全重写，请在会话里修改脚本`)
  }
  const at = hits[0]!
  return [...lines.slice(0, at), ...newText.split('\n'), ...lines.slice(at + target.length)].join('\n')
}

export function changesForEdit(input: { document: ScriptPart[]; previous: ScriptModel; model: ScriptModel; edit: ScriptEdit }): RegionChange[] {
  const unit = unitChange(input.previous, input.model, input.edit)
  return [{ region: unit.region, name: null, text: spliceUnit(regionTextOf(input.document, unit.region), unit.oldText, unit.newText, unit.what) }]
}

export function rewriteScriptText(input: { document: ScriptPart[]; previous: ScriptModel; model: ScriptModel; edit: ScriptEdit; workflowId: string }): string {
  const spliced = spliceRegions(input.document, changesForEdit(input))
  return annotate(spliced, { workflowId: input.workflowId, title: input.model.title, predicates: collectPredicates(input.model) })
}

export function refreshScriptText(text: string, workflowId: string): string | null {
  const parsed = parseScript(text, workflowId)
  if (parsed.state !== 'parsed' || parsed.model === null) return null
  if (!parsed.document.some(part => part.kind === 'region')) return null
  const refreshed = annotate(text, { workflowId, title: parsed.model.title, predicates: collectPredicates(parsed.model) })
  return refreshed
}

export function regionLabels(document: readonly ScriptPart[]): string[] {
  return document.flatMap(part => (part.kind === 'region' ? [regionLabel(part.region, part.name)] : []))
}
