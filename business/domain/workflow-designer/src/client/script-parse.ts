// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OnExhausted } from '../contract.js'
import {
  DEFAULT_AGENT_MAX_ATTEMPTS,
  DEFAULT_PYTHON_MAX_ATTEMPTS,
  DEFAULT_PYTHON_TIMEOUT_SECONDS,
  REGION_CLOSE_PREFIX,
  REGION_HELPERS,
  REGION_NODE,
  REGION_OPEN_PREFIX,
  REGION_WIRING,
  checkEngineNodeName,
  type BodyStatement,
  type Literal,
  type ParsedScript,
  type PredicateForm,
  type PredicateSpec,
  type RegionName,
  type RetrySpec,
  type ScriptDiagnostic,
  type ScriptModel,
  type ScriptPart,
  type Statement,
} from './script-model.js'
import { readMeta } from './script-meta.js'


type TokenKind = 'name' | 'number' | 'string' | 'op' | 'newline' | 'indent' | 'dedent' | 'eof'

interface Token {
  kind: TokenKind
  value: string
  line: number
  fstring?: boolean
}

const MULTI_OPS = [
  '**=', '//=', '>>=', '<<=', '...', '!=', '==', '<=', '>=', '->', ':=', '**', '//',
  '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@=',
]
const SINGLE_OPS = ['.', '(', ')', '[', ']', '{', '}', ',', ':', ';', '=', '+', '-', '*', '/', '%', '@', '&', '|', '^', '~', '<', '>']

function readOperator(src: string, i: number): string | null {
  for (const op of MULTI_OPS) if (src.startsWith(op, i)) return op
  for (const op of SINGLE_OPS) if (src[i] === op) return op
  return null
}

const NUMBER_RE = /^(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[oO][0-7][0-7_]*|0[bB][01][01_]*|(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?\d[\d_]*)?)/

function numberValue(text: string): number {
  const clean = text.replace(/_/g, '')
  if (/^0[xX]/.test(clean)) return parseInt(clean.slice(2), 16)
  if (/^0[oO]/.test(clean)) return parseInt(clean.slice(2), 8)
  if (/^0[bB]/.test(clean)) return parseInt(clean.slice(2), 2)
  return Number(clean)
}

function readString(src: string, i: number, line: number): { token: Token; next: number; line: number; closed: boolean } | null {
  const isPrefix = (c: string | undefined): boolean => !!c && 'rRbBfFuU'.includes(c)
  let p = i
  let prefix = ''
  while (p < src.length && prefix.length < 2 && isPrefix(src[p])) {
    prefix += src[p]
    p += 1
  }
  const quote = src[p]
  if (quote !== '"' && quote !== "'") return null
  const triple = src[p + 1] === quote && src[p + 2] === quote
  const raw = prefix.toLowerCase().includes('r')
  const fstring = prefix.toLowerCase().includes('f')
  const startLine = line
  let j = p + (triple ? 3 : 1)
  let value = ''
  let closed = false
  while (j < src.length) {
    const c = src[j]
    if (c === '\\') {
      if (raw) {
        value += c + (src[j + 1] ?? '')
        j += 2
        continue
      }
      const next = src[j + 1]
      if (next === '\n') { j += 2; line += 1; continue }
      if (next === '\r' && src[j + 2] === '\n') { j += 3; line += 1; continue }
      const decoded = decodeEscape(src, j)
      value += decoded.value
      j = decoded.next
      continue
    }
    if (triple) {
      if (c === quote) {
        if (src[j + 1] === quote && src[j + 2] === quote) { j += 3; closed = true; break }
        value += c
        j += 1
        continue
      }
      if (c === '\n') { value += '\n'; line += 1; j += 1; continue }
      if (c === '\r' && src[j + 1] === '\n') { value += '\n'; line += 1; j += 2; continue }
      value += c
      j += 1
      continue
    }
    if (c === quote) { j += 1; closed = true; break }
    if (c === '\n' || c === '\r') break
    value += c
    j += 1
  }
  return { token: { kind: 'string', value, line: startLine, fstring }, next: j, line, closed }
}

function decodeEscape(src: string, j: number): { value: string; next: number } {
  const c = src[j + 1]
  if (c !== undefined && /[0-7]/.test(c)) {
    const octal = /^[0-7]{1,3}/.exec(src.slice(j + 1))
    if (octal) return { value: String.fromCharCode(parseInt(octal[0], 8)), next: j + 1 + octal[0].length }
  }
  const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', b: '\b', f: '\f', v: '\v', a: '\x07' }
  if (c !== undefined && c in simple) return { value: simple[c], next: j + 2 }
  if (c === 'x') {
    const hex = src.slice(j + 2, j + 4)
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: j + 4 }
  }
  if (c === 'u') {
    const hex = src.slice(j + 2, j + 6)
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCodePoint(parseInt(hex, 16)), next: j + 6 }
  }
  if (c === 'U') {
    const hex = src.slice(j + 2, j + 10)
    if (/^[0-9a-fA-F]{8}$/.test(hex)) return { value: String.fromCodePoint(parseInt(hex, 16)), next: j + 10 }
  }
  return { value: c === undefined ? '\\' : '\\' + c, next: j + 2 }
}

function tokenize(src: string, diagnostics: ScriptDiagnostic[]): Token[] {
  const toks: Token[] = []
  const n = src.length
  const indents = [0]
  let i = 0
  let line = 1
  let atLineStart = true
  let parenDepth = 0
  const openBrackets: { ch: string; line: number }[] = []

  const applyIndent = (indent: number, at: number): void => {
    const top = indents[indents.length - 1]
    if (indent > top) {
      indents.push(indent)
      toks.push({ kind: 'indent', value: '', line: at })
      return
    }
    while (indents.length > 1 && indents[indents.length - 1] > indent) {
      indents.pop()
      toks.push({ kind: 'dedent', value: '', line: at })
    }
    if (indents[indents.length - 1] !== indent) {
      diagnostics.push({ code: 'syntax', message: '缩进层级不一致', line: at })
      indents[indents.length - 1] = indent
    }
  }

  while (i < n) {
    if (atLineStart && parenDepth === 0) {
      let j = i
      while (j < n && (src[j] === ' ' || src[j] === '\t')) j += 1
      if (j >= n || src[j] === '\n' || src[j] === '\r' || src[j] === '#') {
        while (i < n && src[i] !== '\n') i += 1
        if (i < n) { i += 1; line += 1 }
        continue
      }
      applyIndent(j - i, line)
      i = j
      atLineStart = false
      continue
    }
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\f') { i += 1; continue }
    if (ch === '#') { while (i < n && src[i] !== '\n') i += 1; continue }
    if (ch === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      if (src[i + 1] === '\r') i += 1
      i += 2
      line += 1
      continue
    }
    if (ch === '\n' || ch === '\r') {
      const emittedLine = line
      if (ch === '\r' && src[i + 1] === '\n') i += 1
      i += 1
      line += 1
      if (parenDepth === 0) {
        toks.push({ kind: 'newline', value: '\n', line: emittedLine })
        atLineStart = true
      }
      continue
    }
    const str = readString(src, i, line)
    if (str) {
      if (!str.closed) diagnostics.push({ code: 'syntax', message: '字符串未闭合', line: str.token.line })
      toks.push(str.token)
      i = str.next
      line = str.line
      continue
    }
    const number = NUMBER_RE.exec(src.slice(i))
    if (number) { toks.push({ kind: 'number', value: number[0], line }); i += number[0].length; continue }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j += 1
      toks.push({ kind: 'name', value: src.slice(i, j), line })
      i = j
      continue
    }
    const op = readOperator(src, i)
    if (op) {
      if ('([{'.includes(op)) { parenDepth += 1; openBrackets.push({ ch: op, line }) }
      else if (')]}'.includes(op)) {
        if (parenDepth > 0) { parenDepth -= 1; openBrackets.pop() }
        else diagnostics.push({ code: 'syntax', message: `多余的 '${op}'`, line })
      }
      toks.push({ kind: 'op', value: op, line })
      i += op.length
      continue
    }
    diagnostics.push({ code: 'syntax', message: `无法识别的字符 '${ch}'`, line })
    i += 1
  }

  if (toks.length > 0 && toks[toks.length - 1].kind !== 'newline') toks.push({ kind: 'newline', value: '\n', line })
  while (indents.length > 1) { indents.pop(); toks.push({ kind: 'dedent', value: '', line }) }
  if (parenDepth > 0 && openBrackets.length > 0) {
    const open = openBrackets[openBrackets.length - 1]
    diagnostics.push({ code: 'syntax', message: `括号 '${open.ch}' 未闭合`, line: open.line })
  }
  toks.push({ kind: 'eof', value: '', line })
  return toks
}


function isOp(t: Token | undefined, value: string): boolean { return !!t && t.kind === 'op' && t.value === value }
function isName(t: Token | undefined, value: string): boolean { return !!t && t.kind === 'name' && t.value === value }

function matchBracket(toks: Token[], open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const close = pairs[toks[open].value]
  if (!close) return -1
  let depth = 0
  for (let i = open; i < toks.length; i += 1) {
    const t = toks[i]
    if (t.kind !== 'op') continue
    if (t.value === toks[open].value) depth += 1
    else if (t.value === close) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevel(toks: Token[], separator: string): Token[][] {
  const out: Token[][] = []
  let cur: Token[] = []
  let depth = 0
  for (const t of toks) {
    if (t.kind === 'op') {
      if ('([{'.includes(t.value)) depth += 1
      else if (')]}'.includes(t.value)) depth -= 1
      else if (depth === 0 && t.value === separator) { out.push(cur); cur = []; continue }
    }
    cur.push(t)
  }
  out.push(cur)
  return out
}

function topLevelOpIndex(toks: Token[], values: readonly string[]): number {
  let depth = 0
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i]
    if (t.kind !== 'op') continue
    if ('([{'.includes(t.value)) depth += 1
    else if (')]}'.includes(t.value)) depth -= 1
    else if (depth === 0 && values.includes(t.value)) return i
  }
  return -1
}

function annotatedVariable(sig: Token[]): { variable: string; rhs: Token[] } | null {
  if (sig.length < 5 || sig[0].kind !== 'name' || !isOp(sig[1], ':')) return null
  let depth = 0
  for (let i = 2; i < sig.length; i += 1) {
    const token = sig[i]
    if (token.kind !== 'op') continue
    if ('([{'.includes(token.value)) depth += 1
    else if (')]}'.includes(token.value)) depth -= 1
    else if (depth === 0 && token.value === '=') return { variable: sig[0].value, rhs: sig.slice(i + 1) }
  }
  return null
}


interface RawStatement { sig: Token[]; body: Token[] | null; startLine: number; endLine: number }

function collectTopStatements(toks: Token[]): RawStatement[] {
  const out: RawStatement[] = []
  let i = 0
  while (i < toks.length) {
    const t = toks[i]
    if (t.kind === 'newline' || t.kind === 'indent' || t.kind === 'dedent' || t.kind === 'eof') { i += 1; continue }
    const sig: Token[] = []
    let j = i
    while (j < toks.length && toks[j].kind !== 'newline' && toks[j].kind !== 'indent' && toks[j].kind !== 'dedent' && toks[j].kind !== 'eof') {
      sig.push(toks[j])
      j += 1
    }
    let body: Token[] | null = null
    let endLine = sig.length > 0 ? sig[sig.length - 1].line : t.line
    if (toks[j] && toks[j].kind === 'newline') {
      j += 1
      if (toks[j] && toks[j].kind === 'indent') {
        const start = j + 1
        let depth = 1
        let k = start
        while (k < toks.length && depth > 0) {
          if (toks[k].kind === 'indent') depth += 1
          else if (toks[k].kind === 'dedent') depth -= 1
          k += 1
        }
        body = toks.slice(start, k - 1)
        if (body.length > 0) endLine = body[body.length - 1].line
        j = k
      }
    }
    out.push({ sig, body, startLine: t.line, endLine })
    i = j
  }
  return out
}

function splitStatements(toks: Token[]): { toks: Token[]; startLine: number }[] {
  const out: { toks: Token[]; startLine: number }[] = []
  let depth = 0
  let cur: Token[] = []
  let curStart = 0
  for (const t of toks) {
    if (t.kind === 'indent') { depth += 1; continue }
    if (t.kind === 'dedent') { depth -= 1; continue }
    if (depth > 0) continue
    if (t.kind === 'newline' || t.kind === 'eof') {
      if (cur.length > 0) { out.push({ toks: cur, startLine: curStart }); cur = [] }
      continue
    }
    if (cur.length === 0) curStart = t.line
    cur.push(t)
  }
  if (cur.length > 0) out.push({ toks: cur, startLine: curStart })
  return out
}


interface VArg { name: string | null; value: VNode }
type VNode =
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'bool'; v: boolean }
  | { t: 'none' }
  | { t: 'name'; v: string }
  | { t: 'list'; items: VNode[] }
  | { t: 'tuple'; items: VNode[] }
  | { t: 'dict'; entries: [VNode, VNode][] }
  | { t: 'call'; name: string; args: VArg[] }
  | { t: 'lambda' }
  | { t: 'dynamic' }

function parseValue(toks: Token[]): VNode {
  if (toks.some((t) => t.kind === 'name' && t.value === 'lambda')) return { t: 'lambda' }
  if (toks.length === 0) return { t: 'dynamic' }
  if (toks.length === 1) {
    const t = toks[0]
    if (t.kind === 'string') return t.fstring ? { t: 'dynamic' } : { t: 'str', v: t.value }
    if (t.kind === 'number') return { t: 'num', v: numberValue(t.value) }
    if (t.kind === 'name') {
      if (t.value === 'True') return { t: 'bool', v: true }
      if (t.value === 'False') return { t: 'bool', v: false }
      if (t.value === 'None') return { t: 'none' }
      return { t: 'name', v: t.value }
    }
    return { t: 'dynamic' }
  }
  if (toks.length === 2 && isOp(toks[0], '-') && toks[1].kind === 'number') return { t: 'num', v: -numberValue(toks[1].value) }
  const open = toks[0]
  if (open.kind === 'op' && '([{'.includes(open.value) && matchBracket(toks, 0) === toks.length - 1) {
    const inner = toks.slice(1, toks.length - 1)
    if (open.value === '[') {
      const items = splitTopLevel(inner, ',').filter((part) => part.length > 0).map(parseValue)
      return { t: 'list', items }
    }
    if (open.value === '{') {
      const entries: [VNode, VNode][] = []
      for (const part of splitTopLevel(inner, ',')) {
        if (part.length === 0) continue
        const colon = topLevelOpIndex(part, [':'])
        if (colon < 0) return { t: 'dynamic' }
        entries.push([parseValue(part.slice(0, colon)), parseValue(part.slice(colon + 1))])
      }
      return { t: 'dict', entries }
    }
    const parts = splitTopLevel(inner, ',')
    const trailingComma = parts.length > 1 && parts[parts.length - 1].length === 0
    const items = parts.filter((part) => part.length > 0)
    if (items.length === 1 && !trailingComma) return parseValue(items[0])
    return { t: 'tuple', items: items.map(parseValue) }
  }
  if (open.kind === 'name' && toks.length >= 3 && isOp(toks[1], '(') && matchBracket(toks, 1) === toks.length - 1) {
    return { t: 'call', name: open.value, args: parseArgs(toks.slice(2, toks.length - 1)) }
  }
  return { t: 'dynamic' }
}

function parseArgs(inner: Token[]): VArg[] {
  const args: VArg[] = []
  for (const part of splitTopLevel(inner, ',')) {
    if (part.length === 0) continue
    const eq = topLevelOpIndex(part, ['='])
    if (eq === 1 && part[0].kind === 'name') {
      args.push({ name: part[0].value, value: parseValue(part.slice(2)) })
    } else if (eq >= 0) {
      args.push({ name: null, value: { t: 'dynamic' } })
    } else {
      args.push({ name: null, value: parseValue(part) })
    }
  }
  return args
}


function toLiteral(toks: Token[]): Literal | null {
  if (toks.length === 1) {
    const t = toks[0]
    if (t.kind === 'string') return t.fstring ? null : { kind: 'string', value: t.value }
    if (t.kind === 'number') return { kind: 'number', value: numberValue(t.value) }
    if (isName(t, 'True')) return { kind: 'boolean', value: true }
    if (isName(t, 'False')) return { kind: 'boolean', value: false }
    if (isName(t, 'None')) return { kind: 'null' }
  }
  if (toks.length === 2 && isOp(toks[0], '-') && toks[1].kind === 'number') return { kind: 'number', value: -numberValue(toks[1].value) }
  return null
}

function parseCompareBase(toks: Token[]): { source: 'data' | 'text'; path: string[] } | null {
  if (toks.length < 3 || !isName(toks[0], 'value') || !isOp(toks[1], '.')) return null
  if (isName(toks[2], 'text')) return toks.length === 3 ? { source: 'text', path: [] } : null
  if (!isName(toks[2], 'data')) return null
  const path: string[] = []
  let i = 3
  while (i < toks.length) {
    if (!isOp(toks[i], '[') || matchBracket(toks, i) !== i + 2) return null
    if (toks[i + 1].kind !== 'string') return null
    path.push(toks[i + 1].value)
    i += 3
  }
  return { source: 'data', path }
}

const COMPARE_OPS = ['==', '!=', '>', '<'] as const

function predicateForm(bodyTokens: Token[]): PredicateForm {
  const statements = splitStatements(bodyTokens)
  if (statements.length !== 1) return { kind: 'custom' }
  const toks = statements[0].toks
  if (!isName(toks[0], 'return')) return { kind: 'custom' }
  const expr = toks.slice(1)
  if (expr.length === 1 && isName(expr[0], 'True')) return { kind: 'always', value: true }
  if (expr.length === 1 && isName(expr[0], 'False')) return { kind: 'always', value: false }
  const opIndex = topLevelOpIndex(expr, COMPARE_OPS)
  if (opIndex < 0) return { kind: 'custom' }
  const base = parseCompareBase(expr.slice(0, opIndex))
  const literal = toLiteral(expr.slice(opIndex + 1))
  if (!base || !literal) return { kind: 'custom' }
  const operator = expr[opIndex].value
  if (operator !== '==' && operator !== '!=' && operator !== '>' && operator !== '<') return { kind: 'custom' }
  return { kind: 'compare', source: base.source, path: base.path, operator, literal }
}


interface DefInfo {
  name: string
  source: string
  arity: number
  isAsync: boolean
  invalid: boolean
  paramNames: string[]
  bodyTokens: Token[]
}

function parseParams(paramTokens: Token[]): { arity: number; invalid: boolean; names: string[] } {
  let arity = 0
  let invalid = false
  let keywordOnly = false
  const names: string[] = []
  for (const part of splitTopLevel(paramTokens, ',')) {
    if (part.length === 0) continue
    if (part.length === 1 && isOp(part[0], '*')) { keywordOnly = true; continue }
    if (part.length === 1 && isOp(part[0], '/')) continue
    if (isOp(part[0], '**')) { invalid = true; continue }
    if (isOp(part[0], '*')) { invalid = true; continue }
    const eq = topLevelOpIndex(part, ['='])
    const head = eq >= 0 ? part.slice(0, eq) : part
    const name = head[0]
    if (name && name.kind === 'name') names.push(name.value)
    if (eq >= 0) { invalid = true; continue }
    if (keywordOnly) continue
    arity += 1
  }
  return { arity, invalid, names }
}

function parseDef(sig: Token[]): { name: string; isAsync: boolean; arity: number; invalid: boolean; paramNames: string[] } | null {
  let idx = 0
  const isAsync = isName(sig[0], 'async')
  if (isAsync) idx += 1
  if (!isName(sig[idx], 'def')) return null
  idx += 1
  const nameToken = sig[idx]
  if (!nameToken || nameToken.kind !== 'name') return null
  idx += 1
  if (!isOp(sig[idx], '(')) return null
  const close = matchBracket(sig, idx)
  if (close < 0) return null
  const params = parseParams(sig.slice(idx + 1, close))
  return { name: nameToken.value, isAsync, arity: params.arity, invalid: params.invalid, paramNames: params.names }
}

function statementEndLine(lines: string[], startLine: number): number {
  let end = startLine
  for (let index = startLine + 1; index <= lines.length; index += 1) {
    const raw = lines[index - 1]
    if (raw.trim() === '') continue
    if (raw[0] === ' ' || raw[0] === '\t') { end = index; continue }
    break
  }
  return end
}

function functionSource(lines: string[], startLine: number): string {
  return lines.slice(startLine - 1, statementEndLine(lines, startLine)).join('\n')
}


interface Marker { index: number; kind: 'open' | 'close'; label: string; region: RegionName; name: string | null }

function parseMarker(line: string): Marker | null | 'invalid' {
  const trimmed = line.trimStart()
  let kind: 'open' | 'close'
  let rest: string
  if (trimmed.startsWith(REGION_OPEN_PREFIX)) { kind = 'open'; rest = trimmed.slice(REGION_OPEN_PREFIX.length) }
  else if (trimmed.startsWith(REGION_CLOSE_PREFIX)) { kind = 'close'; rest = trimmed.slice(REGION_CLOSE_PREFIX.length) }
  else return null
  rest = rest.trim()
  if (rest.startsWith('node:')) {
    const name = rest.slice('node:'.length).trim()
    if (!name) return 'invalid'
    return { index: -1, kind, label: rest, region: REGION_NODE, name }
  }
  if (rest === REGION_HELPERS) return { index: -1, kind, label: rest, region: REGION_HELPERS, name: null }
  if (rest === REGION_WIRING) return { index: -1, kind, label: rest, region: REGION_WIRING, name: null }
  return 'invalid'
}

interface LineSlice { start: number; end: number; text: string }

function lineTable(text: string): LineSlice[] {
  const out: LineSlice[] = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      out.push({ start, end: i, text: text.slice(start, i) })
      start = i + 1
    }
  }
  out.push({ start, end: text.length, text: text.slice(start) })
  return out
}

function segmentDocument(text: string): { document: ScriptPart[]; diagnostics: ScriptDiagnostic[] } {
  const fallback: ScriptPart[] = [{ kind: 'raw', text }]
  const diagnostics: ScriptDiagnostic[] = []
  const table = lineTable(text)
  const markers: Marker[] = []
  for (let index = 0; index < table.length; index += 1) {
    const parsed = parseMarker(table[index].text)
    if (parsed === null) continue
    if (parsed === 'invalid') {
      diagnostics.push({ code: 'region-unbalanced', message: `第 ${index + 1} 行的标记区标签不合法`, line: index + 1 })
      return { document: fallback, diagnostics }
    }
    markers.push({ ...parsed, index })
  }
  if (markers.length === 0) return { document: fallback, diagnostics: [] }

  const pairs = new Map<number, number>()
  const stack: Marker[] = []
  const opened = new Set<string>()
  for (const marker of markers) {
    if (marker.kind === 'open') {
      if (stack.length > 0) {
        diagnostics.push({ code: 'region-unbalanced', message: `标记区不能嵌套（第 ${marker.index + 1} 行）`, line: marker.index + 1 })
        return { document: fallback, diagnostics }
      }
      const key = marker.region === REGION_NODE ? `${REGION_NODE}:${marker.name}` : marker.region
      if (opened.has(key)) {
        diagnostics.push({ code: 'region-duplicate', message: `标记区 ${marker.label} 重复出现（第 ${marker.index + 1} 行）`, line: marker.index + 1 })
        return { document: fallback, diagnostics }
      }
      opened.add(key)
      stack.push(marker)
      continue
    }
    const top = stack.pop()
    if (!top || top.label !== marker.label) {
      diagnostics.push({ code: 'region-unbalanced', message: `第 ${marker.index + 1} 行的标记区结束标记没有匹配的开始标记`, line: marker.index + 1 })
      return { document: fallback, diagnostics }
    }
    pairs.set(top.index, marker.index)
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1]
    diagnostics.push({ code: 'region-unbalanced', message: `标记区 ${top.label} 没有结束标记`, line: top.index + 1 })
    return { document: fallback, diagnostics }
  }

  const document: ScriptPart[] = []
  let cursor = 0
  for (const marker of markers) {
    if (marker.kind !== 'open') continue
    const close = pairs.get(marker.index)
    if (close === undefined) continue
    const openLine = table[marker.index]
    const closeLine = table[close]
    if (openLine.start > cursor) document.push({ kind: 'raw', text: text.slice(cursor, openLine.start) })
    const ending = text.slice(closeLine.start - 2, closeLine.start) === '\r\n' ? '\r\n' : '\n'
    document.push({
      kind: 'region', region: marker.region, name: marker.name,
      text: text.slice(openLine.end + 1, closeLine.start - ending.length),
      lineEnding: ending,
    })
    const closeAt = closeLine.text.indexOf(`${REGION_CLOSE_PREFIX}${marker.label}`)
    cursor = closeAt >= 0 ? closeLine.start + closeAt + REGION_CLOSE_PREFIX.length + marker.label.length : closeLine.end + 1
  }
  if (cursor < text.length) document.push({ kind: 'raw', text: text.slice(cursor) })
  return { document, diagnostics }
}


function parseModel(
  text: string,
  lines: string[],
  diagnostics: ScriptDiagnostic[],
  functions: Record<string, string>,
  notes: ScriptDiagnostic[],
): ScriptModel {
  const err = (code: string, message: string, line: number): null => {
    diagnostics.push({ code, message, line: Math.max(1, Math.floor(line)) })
    return null
  }
  const note = (code: string, message: string, line: number): null => {
    notes.push({ code, message, line: Math.max(1, Math.floor(line)) })
    return null
  }
  const tokens = tokenize(text, diagnostics)
  const top = collectTopStatements(tokens)

  const defs = new Map<string, DefInfo>()
  const constants = new Map<string, VNode>()
  const bindings = new Map<string, string>()
  const ids = new Set<string>()
  const statements: Statement[] = []
  const deferred: RawStatement[] = []
  let builderVar: string | null = null
  let builderCount = 0
  let builderLine = 1
  let buildSeen = false
  let sawContent = false
  let builderImported = false

  const resolveConst = (node: VNode): VNode => {
    let current = node
    for (let guard = 0; guard < 16; guard += 1) {
      if (current.t !== 'name') return current
      const next = constants.get(current.v)
      if (!next) return current
      current = next
    }
    return current
  }

  const asString = (node: VNode, line: number): string | null => {
    const resolved = resolveConst(node)
    if (resolved.t === 'str') return resolved.v
    return err('dynamic-value', '期望字符串字面量', line)
  }
  const asOptionalString = (node: VNode, line: number): string | null | undefined => {
    const resolved = resolveConst(node)
    if (resolved.t === 'none') return null
    if (resolved.t === 'str') return resolved.v
    return err('dynamic-value', '期望字符串字面量或 None', line)
  }
  const asSoftOptionalString = (node: VNode, line: number): string | null => {
    const saved = diagnostics.length
    const value = asOptionalString(node, line)
    if (diagnostics.length === saved) return value ?? null
    diagnostics.length = saved
    note('opaque-argument', '这处附加说明用了插件读不懂的写法（拼接或顶层常量）', line)
    return null
  }

  const asNumber = (node: VNode, line: number): number | null => {
    const resolved = resolveConst(node)
    if (resolved.t === 'num') return resolved.v
    return err('dynamic-value', '期望数字字面量', line)
  }
  const asTimeout = (node: VNode, line: number): number | null | undefined => {
    const resolved = resolveConst(node)
    if (resolved.t === 'none') return null
    if (resolved.t === 'num') return resolved.v
    return err('dynamic-value', '期望数字字面量或 None', line)
  }

  const nodeRef = (node: VNode, map: Map<string, string>, line: number): string | null => {
    if (node.t === 'lambda') return err('unnamed-callable', 'lambda 没有稳定名字，不能作为节点引用', line)
    const resolved = resolveConst(node)
    if (resolved.t !== 'name') return err('outside-subset', '期望节点变量名', line)
    const id = map.get(resolved.v)
    if (id === undefined) return err('unknown-node', `未知节点变量 ${resolved.v}`, line)
    return id
  }

  const predicateRef = (node: VNode, line: number): PredicateSpec | null => {
    if (node.t === 'lambda') return err('unnamed-callable', 'lambda 谓词没有稳定名字（manifest 只记 __qualname__）', line)
    if (node.t !== 'name') return err('dynamic-value', '谓词必须是顶层函数名', line)
    const info = defs.get(node.v)
    if (!info) return err('unknown-function', `未知函数 ${node.v}`, line)
    if (info.invalid || info.arity !== 1) return err('outside-subset', `谓词 ${node.v} 必须是恰好一个位置参数的同步函数`, line)
    if (info.isAsync) return { name: info.name, form: { kind: 'custom' }, body: info.source, isAsync: true }
    return { name: info.name, form: predicateForm(info.bodyTokens), body: info.source }
  }

  const parseIntValue = (node: VNode, line: number): number | null => {
    const resolved = resolveConst(node)
    if (resolved.t !== 'num' || !Number.isInteger(resolved.v)) return err('outside-subset', '期望整数字面量', line)
    return resolved.v
  }

  const parseRetry = (node: VNode, fallback: number, line: number): RetrySpec => {
    const resolved = resolveConst(node)
    if (resolved.t === 'none') return { maxAttempts: fallback, backoff: 0 }
    if (resolved.t !== 'call' || resolved.name !== 'Retry') {
      err('dynamic-value', 'retry 必须是 Retry(max_attempts=…) 或 None', line)
      return { maxAttempts: fallback, backoff: 0 }
    }
    let maxAttempts: number | null = null
    let backoff = 0
    let positional = 0
    for (const arg of resolved.args) {
      if (arg.name === null) {
        if (positional === 0) maxAttempts = parseIntValue(arg.value, line)
        else if (positional === 1) backoff = asNumber(arg.value, line) ?? 0
        positional += 1
        continue
      }
      if (arg.name === 'max_attempts') maxAttempts = parseIntValue(arg.value, line)
      else if (arg.name === 'backoff') backoff = asNumber(arg.value, line) ?? 0
      else err('outside-subset', `Retry 不认识的参数 ${arg.name}`, line)
    }
    if (maxAttempts === null) { err('outside-subset', 'Retry 缺少 max_attempts', line); maxAttempts = fallback }
    return { maxAttempts, backoff }
  }

  const checkNodeName = (id: string, line: number): boolean => {
    const issue = checkEngineNodeName(id)
    if (issue) { err(issue.code, issue.message, line); return false }
    return true
  }

  for (const statement of top) {
    const sig = statement.sig
    if (sig.length === 0) continue
    const first = sig[0]
    if (first.kind === 'name' && first.value === 'import') { sawContent = true; continue }
    if (first.kind === 'name' && first.value === 'from') {
      sawContent = true
      const importIdx = sig.findIndex((t) => isName(t, 'import'))
      if (importIdx >= 0) {
        const module = sig.slice(1, importIdx).map((t) => t.value).join('')
        const names = sig.slice(importIdx + 1).flatMap((t) => (t.kind === 'name' ? [t.value] : []))
        if (module === 'chrys.workflows' && names.includes('WorkflowBuilder')) builderImported = true
      }
      continue
    }
    if (first.kind === 'name' && first.value === 'def' || (isName(first, 'async') && isName(sig[1], 'def'))) {
      sawContent = true
      const parsed = parseDef(sig)
      if (!parsed) { err('syntax', '函数定义无法解析', statement.startLine); continue }
      if (defs.has(parsed.name)) err('duplicate-binding', `函数 ${parsed.name} 重复定义`, statement.startLine)
      defs.set(parsed.name, {
        name: parsed.name,
        source: functionSource(lines, statement.startLine),
        arity: parsed.arity,
        isAsync: parsed.isAsync,
        invalid: parsed.invalid,
        paramNames: parsed.paramNames,
        bodyTokens: statement.body ?? [],
      })
      functions[parsed.name] = functionSource(lines, statement.startLine)
      continue
    }
    if (sig.length === 1 && first.kind === 'string' && !sawContent && !first.fstring) continue
    deferred.push(statement)
  }

  for (const statement of deferred) {
    const annotated = annotatedVariable(statement.sig)
    const lhs = topLevelOpIndex(statement.sig, ['='])
    if (!annotated && (lhs !== 1 || statement.sig[0].kind !== 'name')) continue
    const variable = annotated ? annotated.variable : statement.sig[0].value
    const rhs = annotated ? annotated.rhs : statement.sig.slice(2)
    if (rhs.length >= 2 && isName(rhs[0], 'WorkflowBuilder') && isOp(rhs[1], '(')) {
      builderCount += 1
      if (builderVar === null) { builderVar = variable; builderLine = statement.startLine }
    }
  }
  if (builderCount === 0) err('missing-builder', '脚本里没有 `X = WorkflowBuilder(...)`', 1)
  if (builderCount > 1) err('duplicate-builder', 'WorkflowBuilder 只能赋值一次', builderLine)
  if (!builderImported) note('unrecognized-import', 'WorkflowBuilder 的导入写法不在插件的识别范围内', 1)

  const classifyCall = (sig: Token[]): { recv: string; method: string; inner: Token[] } | null => {
    if (sig.length < 4 || sig[0].kind !== 'name' || !isOp(sig[1], '.') || sig[2].kind !== 'name' || !isOp(sig[3], '(')) return null
    const close = matchBracket(sig, 3)
    if (close !== sig.length - 1) return null
    return { recv: sig[0].value, method: sig[2].value, inner: sig.slice(4, close) }
  }

  const makePythonNode = (args: VArg[], line: number): { id: string; spec: Extract<Statement, { kind: 'node' }> } | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const id = asString(positional[0] ?? { t: 'dynamic' }, line)
    if (id === null || !checkNodeName(id, line)) return null
    const fnNode = positional[1]
    if (!fnNode || fnNode.t !== 'name') { err('outside-subset', 'python 节点第二个参数必须是顶层函数名', line); return null }
    const info = defs.get(fnNode.v)
    if (!info) { err('unknown-function', `未知函数 ${fnNode.v}`, line); return null }
    if (info.invalid || (info.arity !== 1 && info.arity !== 2)) { err('outside-subset', `python 节点体 ${fnNode.v} 必须是 1 或 2 个位置参数且无默认值/*args`, line); return null }
    const timeout = kwargs.has('timeout') ? asTimeout(kwargs.get('timeout') as VNode, line) : DEFAULT_PYTHON_TIMEOUT_SECONDS
    if (timeout === undefined) return null
    const retry = kwargs.has('retry') ? parseRetry(kwargs.get('retry') as VNode, DEFAULT_PYTHON_MAX_ATTEMPTS, line) : { maxAttempts: DEFAULT_PYTHON_MAX_ATTEMPTS, backoff: 0 }
    for (const key of kwargs.keys()) if (key !== 'timeout' && key !== 'retry') err('outside-subset', `python 节点不认识的参数 ${key}`, line)
    if (positional.length > 2) err('outside-subset', 'python 节点参数过多', line)
    return { id, spec: { kind: 'node', node: { kind: 'python', id, fn: info.name, arity: info.arity as 1 | 2, isAsync: info.isAsync, timeoutSeconds: timeout, retry, body: info.source } } }
  }

  const makeAgentNode = (args: VArg[], line: number): { id: string; spec: Extract<Statement, { kind: 'node' }> } | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const id = asString(positional[0] ?? { t: 'dynamic' }, line)
    if (id === null || !checkNodeName(id, line)) return null
    if (positional.length > 1) { err('outside-subset', 'agent 节点除节点名外都必须是关键字参数', line); return null }
    if (!kwargs.has('profile')) { err('outside-subset', 'agent 节点必须给 profile=', line); return null }
    const profile = asString(kwargs.get('profile') as VNode, line)
    if (profile === null) return null
    const model = kwargs.has('model') ? asOptionalString(kwargs.get('model') as VNode, line) : null
    if (model === undefined) return null
    const suffix = kwargs.has('instructions_suffix') ? asSoftOptionalString(kwargs.get('instructions_suffix') as VNode, line) : null
    const timeout = kwargs.has('timeout') ? asTimeout(kwargs.get('timeout') as VNode, line) : null
    if (timeout === undefined) return null
    const retry = kwargs.has('retry') ? parseRetry(kwargs.get('retry') as VNode, DEFAULT_AGENT_MAX_ATTEMPTS, line) : { maxAttempts: DEFAULT_AGENT_MAX_ATTEMPTS, backoff: 0 }
    for (const key of kwargs.keys()) if (!['profile', 'model', 'instructions_suffix', 'timeout', 'retry'].includes(key)) err('outside-subset', `agent 节点不认识的参数 ${key}`, line)
    return { id, spec: { kind: 'node', node: { kind: 'agent', id, profile, model, instructionsSuffix: suffix, timeoutSeconds: timeout, retry } } }
  }

  const appendNode = (made: { id: string; spec: Extract<Statement, { kind: 'node' }> } | null, variable: string, line: number, map: Map<string, string>, idSet: Set<string>): void => {
    if (!made) return
    if (map.has(variable)) { err('duplicate-binding', `变量 ${variable} 被重复绑定`, line); return }
    if (idSet.has(made.id)) { err('duplicate-binding', `节点 id ${made.id} 重复`, line); return }
    map.set(variable, made.id)
    idSet.add(made.id)
    statements.push(made.spec)
  }

  const makeEdge = (args: VArg[], line: number, map: Map<string, string>): Statement | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const src = positional[0] ? nodeRef(positional[0], map, line) : err('outside-subset', 'edge 缺少源节点', line)
    const dst = positional[1] ? nodeRef(positional[1], map, line) : err('outside-subset', 'edge 缺少目标节点', line)
    const when = kwargs.has('when') ? predicateRef(kwargs.get('when') as VNode, line) : null
    for (const key of kwargs.keys()) if (key !== 'when') err('outside-subset', `edge 不认识的参数 ${key}`, line)
    if (!src || !dst) return null
    return { kind: 'edge', src, dst, when }
  }

  const makeSwitch = (args: VArg[], line: number, map: Map<string, string>): Statement | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const srcNode = positional[0] ?? kwargs.get('src')
    const casesNode = positional[1] ?? kwargs.get('cases')
    const defaultNode = positional[2] ?? kwargs.get('default')
    const src = srcNode ? nodeRef(srcNode, map, line) : err('outside-subset', 'switch 缺少源节点', line)
    const dest = defaultNode ? nodeRef(defaultNode, map, line) : err('outside-subset', 'switch 缺少默认分支', line)
    if (!src || !dest) return null
    if (!casesNode || casesNode.t !== 'list') { err('outside-subset', 'switch 的 cases 必须是列表', line); return null }
    const cases: { when: PredicateSpec; dst: string }[] = []
    for (const item of casesNode.items) {
      if (item.t !== 'tuple' || item.items.length !== 2) { err('outside-subset', 'switch 的每个分支必须是 (谓词, 节点) 二元组', line); continue }
      const when = predicateRef(item.items[0], line)
      const dst = nodeRef(item.items[1], map, line)
      if (when && dst) cases.push({ when, dst })
    }
    for (const key of kwargs.keys()) if (!['src', 'cases', 'default'].includes(key)) err('outside-subset', `switch 不认识的参数 ${key}`, line)
    return { kind: 'switch', src, cases, default: dest }
  }

  const makeJoin = (args: VArg[], line: number, map: Map<string, string>): Statement | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const sourcesNode = positional[0] ?? kwargs.get('sources')
    const dstNode = positional[1] ?? kwargs.get('dst')
    if (!sourcesNode || sourcesNode.t !== 'list') { err('outside-subset', 'join 的 sources 必须是列表', line); return null }
    const sources: string[] = []
    for (const item of sourcesNode.items) {
      const id = nodeRef(item, map, line)
      if (id) sources.push(id)
    }
    const dst = dstNode ? nodeRef(dstNode, map, line) : err('outside-subset', 'join 缺少目标节点', line)
    if (!dst) return null
    const combine = kwargs.has('combine') ? predicateRef(kwargs.get('combine') as VNode, line) : null
    for (const key of kwargs.keys()) if (!['sources', 'dst', 'combine'].includes(key)) err('outside-subset', `join 不认识的参数 ${key}`, line)
    return { kind: 'join', sources, dst, combine }
  }

  const makeChain = (args: VArg[], line: number, map: Map<string, string>): Statement | null => {
    const nodes: string[] = []
    for (const arg of args) {
      if (arg.name !== null) { err('outside-subset', 'chain 只接受位置参数', line); continue }
      const id = nodeRef(arg.value, map, line)
      if (id) nodes.push(id)
    }
    return { kind: 'chain', nodes }
  }

  const makeStartOrOutput = (kind: 'start' | 'output', args: VArg[], line: number, map: Map<string, string>): Statement | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const node = positional[0] ? nodeRef(positional[0], map, line) : err('outside-subset', `${kind} 缺少节点`, line)
    if (!node) return null
    return kind === 'start' ? { kind: 'start', node } : { kind: 'output', node }
  }

  const loopBodyKeys = ['python', 'agent', 'edge', 'switch', 'join', 'chain'] as const

  const processScopeStatement = (
    statement: { toks: Token[]; startLine: number },
    receiver: string,
    map: Map<string, string>,
    idSet: Set<string>,
    out: BodyStatement[],
    sawReturn: { value: boolean },
  ): void => {
    const sig = statement.toks
    const line = statement.startLine
    if (sig.length === 1 && sig[0].kind === 'string') return
    if (isName(sig[0], 'return')) {
      sawReturn.value = true
      return
    }
    if (sawReturn.value) { err('outside-subset', '循环体 return 之后不能再有语句', line); return }
    const lhsIndex = topLevelOpIndex(sig, ['='])
    const annotated = lhsIndex === 1 ? null : annotatedVariable(sig)
    if (lhsIndex >= 0 || annotated) {
      if (!annotated && (lhsIndex !== 1 || sig[0].kind !== 'name')) { err('outside-subset', '循环体赋值目标必须是单个标识符', line); return }
      const call = classifyCall(annotated ? annotated.rhs : sig.slice(2))
      if (!call || call.recv !== receiver) { err('outside-subset', '循环体里只能用 scope 上的装配方法', line); return }
      if (call.method === 'python' || call.method === 'agent') {
        const made = call.method === 'python' ? makePythonNode(parseArgs(call.inner), line) : makeAgentNode(parseArgs(call.inner), line)
        if (made) {
          if (map.has(sig[0].value)) err('duplicate-binding', `变量 ${sig[0].value} 被重复绑定`, line)
          else if (idSet.has(made.id)) err('duplicate-binding', `节点 id ${made.id} 重复`, line)
          else { map.set(sig[0].value, made.id); idSet.add(made.id); out.push(made.spec as BodyStatement) }
        }
        return
      }
      err('outside-subset', `循环体不支持的赋值语句 ${call.method}`, line)
      return
    }
    const call = classifyCall(sig)
    if (!call || call.recv !== receiver) { err('outside-subset', '循环体里只能用 scope 上的装配方法', line); return }
    if (!(loopBodyKeys as readonly string[]).includes(call.method)) { err('outside-subset', `循环体不支持 ${call.method}`, line); return }
    const args = parseArgs(call.inner)
    let made: Statement | null = null
    if (call.method === 'edge') made = makeEdge(args, line, map)
    else if (call.method === 'switch') made = makeSwitch(args, line, map)
    else if (call.method === 'join') made = makeJoin(args, line, map)
    else if (call.method === 'chain') made = makeChain(args, line, map)
    if (made) out.push(made as BodyStatement)
  }

  const returnExpression = (toks: Token[]): [VNode, VNode] | null => {
    let expr = toks.slice(1)
    if (expr.length >= 2 && isOp(expr[0], '(') && matchBracket(expr, 0) === expr.length - 1) expr = expr.slice(1, expr.length - 1)
    const parts = splitTopLevel(expr, ',').filter((part) => part.length > 0)
    if (parts.length !== 2) return null
    return [parseValue(parts[0]), parseValue(parts[1])]
  }

  const makeLoop = (args: VArg[], line: number): Statement | null => {
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const id = positional[0] ? asString(positional[0], line) : err('outside-subset', 'loop 缺少节点名', line)
    if (id === null || !checkNodeName(id, line)) return null
    const bodyNode = kwargs.get('body') ?? positional[1]
    const untilNode = kwargs.get('until') ?? positional[2]
    if (!bodyNode || bodyNode.t !== 'name') { err('outside-subset', 'loop 的 body 必须是顶层函数名', line); return null }
    const bodyDef = defs.get(bodyNode.v)
    if (!bodyDef) { err('unknown-function', `loop 的 body ${bodyNode.v} 不是顶层函数`, line); return null }
    if (bodyDef.invalid || bodyDef.arity !== 1) { err('outside-subset', `loop 的 body ${bodyNode.v} 必须是 (scope) 形状`, line); return null }
    if (bodyDef.isAsync) { err('outside-subset', `loop 的 body ${bodyNode.v} 不能是 async：引擎 build() 会因返回 coroutine 非 (entry, exit) 而拒绝`, line); return null }
    const maxNode = kwargs.get('max_iterations') ?? positional[3]
    const maxIterations = maxNode ? parseIntValue(maxNode, line) : err('outside-subset', 'loop 缺少 max_iterations', line)
    if (maxIterations === null) return null
    const onExhaustedRaw = kwargs.has('on_exhausted') ? asString(kwargs.get('on_exhausted') as VNode, line) : 'continue'
    if (onExhaustedRaw === null) return null
    if (onExhaustedRaw !== 'continue' && onExhaustedRaw !== 'fail') { err('outside-subset', "on_exhausted 只能是 'continue' 或 'fail'", line); return null }
    const until = untilNode ? predicateRef(untilNode, line) : err('outside-subset', 'loop 缺少 until 谓词', line)
    if (!until) return null
    for (const key of kwargs.keys()) if (!['body', 'until', 'max_iterations', 'on_exhausted'].includes(key)) err('outside-subset', `loop 不认识的参数 ${key}`, line)
    const positionalCount = positional.length + (kwargs.has('body') ? 1 : 0) + (kwargs.has('until') ? 1 : 0) + (kwargs.has('max_iterations') ? 1 : 0)
    if (positionalCount > 4) err('outside-subset', 'loop 参数过多', line)

    const receiver = bodyDef.paramNames[0] ?? 'scope'
    const bodyStatements: BodyStatement[] = []
    const localBindings = new Map<string, string>()
    const localIds = new Set<string>()
    const sawReturn = { value: false }
    let returnToks: Token[] | null = null
    for (const sub of splitStatements(bodyDef.bodyTokens)) {
      if (isName(sub.toks[0], 'return')) {
        if (sawReturn.value) { err('outside-subset', '循环体只能有一个 return', sub.startLine); continue }
        sawReturn.value = true
        returnToks = sub.toks
        continue
      }
      processScopeStatement(sub, receiver, localBindings, localIds, bodyStatements, sawReturn)
    }
    if (!returnToks) { err('outside-subset', '循环体必须以 return (entry, exit) 结尾', line); return null }
    const returned = returnExpression(returnToks)
    if (!returned) { err('outside-subset', '循环体的 return 必须是 (entry, exit)', line); return null }
    const [entryNode, exitNode] = returned
    const entry = entryNode.t === 'name' ? localBindings.get(entryNode.v) : undefined
    const exit = exitNode.t === 'name' ? localBindings.get(exitNode.v) : undefined
    if (!entry) { err('unknown-node', '循环体的 entry 不是 body 内节点', line); return null }
    if (!exit) { err('unknown-node', '循环体的 exit 不是 body 内节点', line); return null }

    return {
      kind: 'loop',
      id,
      bodyFn: bodyDef.name,
      entry,
      exit,
      body: bodyStatements,
      until,
      maxIterations,
      onExhausted: onExhaustedRaw as OnExhausted,
    }
  }

  const CONTROL_STATEMENTS = new Set(['if', 'for', 'while', 'try', 'with', 'class', 'match', 'async', 'global', 'nonlocal', 'del', 'assert', 'raise', 'return', 'yield', 'pass', 'break', 'continue'])
  const touchesAssembly = (sig: Token[]): boolean =>
    sig.some(token => token.kind === 'name' && (token.value === builderVar || token.value === 'workflow' || bindings.has(token.value)))

  for (const statement of deferred) {
    const sig = statement.sig
    const line = statement.startLine
    const lhsIndex = topLevelOpIndex(sig, ['='])
    const annotatedAssignment = lhsIndex === 1 ? null : annotatedVariable(sig)
    if (lhsIndex >= 0 || annotatedAssignment) {
      if (!annotatedAssignment && (lhsIndex !== 1 || sig[0].kind !== 'name')) { err('outside-subset', '赋值目标必须是单个标识符', line); continue }
      const variable = annotatedAssignment ? annotatedAssignment.variable : sig[0].value
      const rhs = annotatedAssignment ? annotatedAssignment.rhs : sig.slice(2)
      const call = classifyCall(rhs)
      if (call && call.recv === builderVar) {
        if (call.method === 'build') { buildSeen = true; continue }
        if (call.method === 'python' || call.method === 'agent') {
          const made = call.method === 'python' ? makePythonNode(parseArgs(call.inner), line) : makeAgentNode(parseArgs(call.inner), line)
          appendNode(made, variable, line, bindings, ids)
          continue
        }
        if (call.method === 'loop') {
          const made = makeLoop(parseArgs(call.inner), line)
          if (made && made.kind === 'loop') {
            if (bindings.has(variable)) err('duplicate-binding', `变量 ${variable} 被重复绑定`, line)
            else if (ids.has(made.id)) err('duplicate-binding', `节点 id ${made.id} 重复`, line)
            else { bindings.set(variable, made.id); ids.add(made.id); statements.push(made) }
          }
          continue
        }
        err('outside-subset', `不支持的装配方法 ${call.method}`, line)
        continue
      }
      if (rhs.length >= 2 && isName(rhs[0], 'WorkflowBuilder') && isOp(rhs[1], '(')) continue
      if (touchesAssembly(statement.sig)) {
        err('dynamic-value', `${variable} 这句绑定碰到装配，插件读不出来`, line)
        continue
      }
      const value = parseValue(rhs)
      if (value.t === 'lambda' || value.t === 'dynamic' || value.t === 'call') {
        note('opaque-binding', `${variable} 这个顶层绑定插件读不懂`, line)
        continue
      }
      if (constants.has(variable)) { err('duplicate-binding', `常量 ${variable} 被重复绑定`, line); continue }
      constants.set(variable, value)
      continue
    }
    const call = classifyCall(sig)
    if (call && call.recv === builderVar) {
      const args = parseArgs(call.inner)
      if (call.method === 'build') { buildSeen = true; continue }
      if (call.method === 'edge') { const made = makeEdge(args, line, bindings); if (made) statements.push(made); continue }
      if (call.method === 'switch') { const made = makeSwitch(args, line, bindings); if (made) statements.push(made); continue }
      if (call.method === 'join') { const made = makeJoin(args, line, bindings); if (made) statements.push(made); continue }
      if (call.method === 'chain') { const made = makeChain(args, line, bindings); if (made) statements.push(made); continue }
      if (call.method === 'start' || call.method === 'output') { const made = makeStartOrOutput(call.method, args, line, bindings); if (made) statements.push(made); continue }
      if (call.method === 'python' || call.method === 'agent' || call.method === 'loop') { err('outside-subset', `${call.method} 必须赋值给一个变量`, line); continue }
      err('outside-subset', `不支持的装配方法 ${call.method}`, line)
      continue
    }
    if (call && call.recv !== builderVar) {
      if (touchesAssembly(sig)) { err('outside-subset', `未知的接收者 ${call.recv}`, line); continue }
      note('opaque-statement', `${call.recv}.${call.method}(…) 不是装配语句`, line)
      continue
    }
    const firstToken = sig[0]
    const controlFlow = firstToken.kind === 'name' && CONTROL_STATEMENTS.has(firstToken.value)
    if (!controlFlow && firstToken.kind === 'name' && !touchesAssembly(sig)) {
      note('opaque-statement', '这句顶层写法插件读不懂', line)
      continue
    }
    err('outside-subset', '顶层只允许 import / def / 常量赋值 / 装配调用', line)
  }

  let title = ''
  let description: string | null = null
  for (const statement of deferred) {
    const sig = statement.sig
    const annotated = annotatedVariable(sig)
    const lhs = topLevelOpIndex(sig, ['='])
    if (!annotated && lhs !== 1) continue
    const rhs = annotated ? annotated.rhs : sig.slice(2)
    if (!(rhs.length >= 2 && isName(rhs[0], 'WorkflowBuilder') && isOp(rhs[1], '('))) continue
    const close = matchBracket(rhs, 1)
    if (close !== rhs.length - 1) continue
    const args = parseArgs(rhs.slice(2, close))
    const positional = args.filter((a) => a.name === null).map((a) => a.value)
    const kwargs = new Map(args.filter((a) => a.name !== null).map((a) => [a.name as string, a.value]))
    const titleNode = positional[0] ?? kwargs.get('title')
    if (titleNode) title = asString(titleNode, statement.startLine) ?? ''
    else err('outside-subset', 'WorkflowBuilder 缺少标题', statement.startLine)
    if (kwargs.has('description')) description = asOptionalString(kwargs.get('description') as VNode, statement.startLine) ?? null
    for (const key of kwargs.keys()) if (key !== 'title' && key !== 'description') err('outside-subset', `WorkflowBuilder 不认识的参数 ${key}`, statement.startLine)
  }

  if (!buildSeen) err('missing-build', '脚本末尾缺少 `workflow = wf.build()`', lines.length)

  return { title, description, statements }
}

export function parseScript(text: string, workflowId: string | null): ParsedScript {
  const meta = readMeta(text, workflowId)
  const lines = text.split(/\r\n|\n/)
  const region = segmentDocument(text)
  const parseDiags: ScriptDiagnostic[] = []
  const notes: ScriptDiagnostic[] = []
  const functions: Record<string, string> = {}
  let model: ScriptModel | null = null
  try {
    model = parseModel(text, lines, parseDiags, functions, notes)
  } catch (error) {
    parseDiags.push({ code: 'syntax', message: `解析失败：${(error as Error).message}`, line: 1 })
  }
  const diagnostics = [...region.diagnostics, ...parseDiags].sort((a, b) => a.line - b.line || a.code.localeCompare(b.code))
  const state = parseDiags.length > 0 ? 'unparsed' : 'parsed'
  return { state, model: state === 'parsed' ? model : null, document: region.document, meta, diagnostics, notes, functions }
}
