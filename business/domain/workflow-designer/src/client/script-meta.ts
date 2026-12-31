// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { isExpressiblePredicateForm } from '../contract.js'
import {
  META_LINE_PREFIX, META_VERSION,
  type ExpressiblePredicateForm, type MetaReport, type PredicateForm, type ScriptMeta, type ScriptModel, type Statement,
} from './script-model.js'

const PEP723_OPEN = '# /// script'
const PEP723_CLOSE = '# ///'

export function isMetaLine(line: string): boolean {
  return line.startsWith(META_LINE_PREFIX)
}

export function stripMetaLines(text: string): string {
  return text
    .split(/\r\n|\n/)
    .filter((line) => !isMetaLine(line))
    .join('\n')
}

export function digestOf(text: string): string {
  const hash = createHash('sha256').update(stripMetaLines(text), 'utf8').digest('hex')
  return `sha256:${hash}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMetaPayload(value: unknown): ScriptMeta | null {
  if (!isRecord(value)) return null
  if (value.v !== META_VERSION) return null
  if (typeof value.workflow_id !== 'string' || !value.workflow_id) return null
  if (typeof value.title !== 'string') return null
  if (typeof value.digest !== 'string' || !value.digest) return null
  if (!isRecord(value.predicates)) return null
  const predicates: Record<string, ExpressiblePredicateForm> = {}
  for (const [name, form] of Object.entries(value.predicates)) {
    if (!isExpressiblePredicateForm(form)) return null
    predicates[name] = form
  }
  return { v: value.v, workflowId: value.workflow_id, title: value.title, digest: value.digest, predicates }
}

export function formatMetaLine(meta: ScriptMeta): string {
  const predicates: Record<string, ExpressiblePredicateForm> = {}
  for (const name of Object.keys(meta.predicates).sort()) predicates[name] = meta.predicates[name]
  const payload = {
    v: meta.v,
    workflow_id: meta.workflowId,
    title: meta.title,
    digest: meta.digest,
    predicates,
  }
  return `${META_LINE_PREFIX} ${JSON.stringify(payload)}`
}

export function readMeta(text: string, workflowId: string | null): MetaReport {
  const lines = text.split(/\r\n|\n/).filter(isMetaLine)
  if (lines.length === 0) {
    return { state: 'absent', meta: null, reason: '脚本里没有 @icode-teams:meta 注解块（手写或第三方脚本），python 节点的实现细节不可信' }
  }
  if (lines.length > 1) {
    return { state: 'stale', meta: null, reason: '脚本里有多个 @icode-teams:meta 注解块，无法确定哪一份有效' }
  }
  const raw = lines[0].slice(META_LINE_PREFIX.length).trim()
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch {
    return { state: 'stale', meta: null, reason: '@icode-teams:meta 注解块不是合法 JSON' }
  }
  const meta = parseMetaPayload(payload)
  if (!meta) {
    return { state: 'stale', meta: null, reason: '@icode-teams:meta 注解块的字段不符合协议（v／workflow_id／title／digest／predicates）' }
  }
  if (workflowId !== null && meta.workflowId !== workflowId) {
    return { state: 'stale', meta, reason: `注解块的 workflow_id（${meta.workflowId}）与文件名（${workflowId}）不一致，脚本可能被改过名` }
  }
  const digest = digestOf(text)
  if (meta.digest !== digest) {
    return { state: 'stale', meta, reason: '脚本内容与注解块记录的摘要不一致（被外部改过）' }
  }
  return { state: 'valid', meta, reason: null }
}

function splitKeepingLineEndings(text: string): string[] {
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lines.push(text.slice(start, index + 1))
      start = index + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

function lineBody(line: string): string {
  return line.endsWith('\r\n') ? line.slice(0, -2) : line.endsWith('\n') ? line.slice(0, -1) : line
}

function fileLineEnding(lines: readonly string[]): string {
  for (const line of lines) {
    if (line.endsWith('\r\n')) return '\r\n'
    if (line.endsWith('\n')) return '\n'
  }
  return '\n'
}

export function annotate(text: string, input: { workflowId: string; title: string; predicates: Record<string, ExpressiblePredicateForm> }): string {
  const meta: ScriptMeta = {
    v: META_VERSION,
    workflowId: input.workflowId,
    title: input.title,
    digest: digestOf(text),
    predicates: input.predicates,
  }
  const line = formatMetaLine(meta)
  const lines = splitKeepingLineEndings(text).filter((entry) => !isMetaLine(lineBody(entry)))
  const ending = fileLineEnding(lines)
  let insertAt = 0
  if (lineBody(lines[0] ?? '').startsWith('#!')) insertAt = 1
  if (lineBody(lines[insertAt] ?? '').trim() === PEP723_OPEN) {
    let close = insertAt
    for (let index = insertAt + 1; index < lines.length; index += 1) {
      if (lineBody(lines[index]).trim() === PEP723_CLOSE) {
        close = index
        break
      }
    }
    insertAt = close + 1
  }
  const previous = insertAt > 0 ? lines[insertAt - 1] : undefined
  if (previous !== undefined && lineBody(previous) === previous) lines[insertAt - 1] = previous + ending
  lines.splice(insertAt, 0, line + ending)
  return lines.join('')
}

export function collectPredicates(model: ScriptModel): Record<string, ExpressiblePredicateForm> {
  const found: Record<string, ExpressiblePredicateForm> = {}
  const visit = (statements: readonly Statement[]): void => {
    for (const statement of statements) {
      const record = (form: PredicateForm, name: string): void => {
        if (form.kind === 'custom') return
        found[name] = form
      }
      switch (statement.kind) {
        case 'edge':
          if (statement.when) record(statement.when.form, statement.when.name)
          break
        case 'switch':
          for (const item of statement.cases) record(item.when.form, item.when.name)
          break
        case 'join':
          if (statement.combine) record(statement.combine.form, statement.combine.name)
          break
        case 'loop':
          record(statement.until.form, statement.until.name)
          visit(statement.body)
          break
        default:
          break
      }
    }
  }
  visit(model.statements)
  return found
}
