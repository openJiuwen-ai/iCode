// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface SourceLocation {
  line: number
  column: number
}

export class ParseSyntaxError extends Error {
  constructor(readonly start: number, message: string) {
    super(message)
  }
}

export class ParseLimitError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface ProgramNode {
  kind: 'Program'
  start: number
  statements: StatementNode[]
}

export type StatementNode = ConstStatementNode | ExportDefaultStatementNode

export interface ConstDeclarationNode {
  kind: 'ConstDeclaration'
  start: number
  name: string
  init: ExpressionNode
}

export interface ConstStatementNode {
  kind: 'ConstStatement'
  start: number
  declarations: ConstDeclarationNode[]
}

export interface ExportDefaultStatementNode {
  kind: 'ExportDefaultStatement'
  start: number
  expression: ExpressionNode
}

export type ExpressionNode =
  | StringLiteralNode
  | NumberLiteralNode
  | BooleanLiteralNode
  | NullLiteralNode
  | IdentifierNode
  | ArrowFunctionNode
  | CallExpressionNode
  | UnaryExpressionNode
  | ConditionalExpressionNode
  | BinaryExpressionNode
  | PropertyAccessNode
  | ElementAccessNode
  | TemplateExpressionNode
  | ArrayExpressionNode
  | ObjectExpressionNode

export interface StringLiteralNode { kind: 'StringLiteral'; start: number; value: string }
export interface NumberLiteralNode { kind: 'NumberLiteral'; start: number; raw: string }
export interface BooleanLiteralNode { kind: 'BooleanLiteral'; start: number; value: boolean }
export interface NullLiteralNode { kind: 'NullLiteral'; start: number }
export interface IdentifierNode { kind: 'Identifier'; start: number; name: string }
export interface ArrowFunctionNode { kind: 'ArrowFunction'; start: number; params: string[]; body: ExpressionNode }
export interface CallExpressionNode { kind: 'CallExpression'; start: number; callee: ExpressionNode; args: ExpressionNode[] }
export interface UnaryExpressionNode { kind: 'UnaryExpression'; start: number; operator: '!' | '-'; argument: ExpressionNode }
export interface ConditionalExpressionNode { kind: 'ConditionalExpression'; start: number; test: ExpressionNode; consequent: ExpressionNode; alternate: ExpressionNode }
export interface BinaryExpressionNode { kind: 'BinaryExpression'; start: number; operator: '&&' | '||' | '===' | '!==' | '+'; left: ExpressionNode; right: ExpressionNode }
export interface PropertyAccessNode { kind: 'PropertyAccess'; start: number; object: ExpressionNode; property: string }
export interface ElementAccessNode { kind: 'ElementAccess'; start: number; object: ExpressionNode; index: ExpressionNode }
export interface TemplateSpanNode { start: number; expression: ExpressionNode; tail: string }
export interface TemplateExpressionNode { kind: 'TemplateExpression'; start: number; head: string; spans: TemplateSpanNode[] }
export interface SpreadElementNode { kind: 'SpreadElement'; start: number; argument: ExpressionNode }
export interface ArrayExpressionNode { kind: 'ArrayExpression'; start: number; elements: (ExpressionNode | SpreadElementNode)[] }
export type ObjectPropertyNode =
  | { kind: 'SpreadProperty'; start: number; argument: ExpressionNode }
  | { kind: 'ShorthandProperty'; start: number; name: string }
  | { kind: 'KeyValueProperty'; start: number; key: string; value: ExpressionNode }
export interface ObjectExpressionNode { kind: 'ObjectExpression'; start: number; properties: ObjectPropertyNode[] }

const MAX_PARSE_DEPTH = 256

const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package',
  'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
])

const ID_START = /[\p{ID_Start}$_]/u
const ID_CONTINUE = /[\p{ID_Continue}$\u200C\u200D]/u

type TokenKind =
  | 'eof'
  | 'ident'
  | 'keyword'
  | 'string'
  | 'number'
  | 'template_nosub'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'punct'

interface Token {
  kind: TokenKind
  value: string
  start: number
  end: number
  hadLineTerminator: boolean
}

export function positionOf(source: string, offset: number): SourceLocation {
  const limit = Math.min(Math.max(0, offset), source.length)
  let line = 1
  let lineStart = 0
  for (let i = 0; i < limit; i++) {
    const ch = source.charCodeAt(i)
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      line++
      lineStart = i + 1
    } else if (ch === 13) {
      if (i + 1 < limit && source.charCodeAt(i + 1) === 10) i++
      line++
      lineStart = i + 1
    }
  }
  return { line, column: limit - lineStart + 1 }
}

const isLineTerminator = (ch: number) => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029
const isHex = (ch: number) => (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102)
const isDigit = (ch: number) => ch >= 48 && ch <= 57
const isAsciiIdStart = (ch: number) => (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36
const isAsciiIdContinue = (ch: number) => isAsciiIdStart(ch) || isDigit(ch)

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 11 || ch === 12 || ch === 0x00a0 || ch === 0xfeff || (ch >= 0x2000 && ch <= 0x200a) || ch === 0x202f || ch === 0x205f || ch === 0x3000
}

class Lexer {
  pos = 0
  peeked: Token | null = null

  constructor(readonly source: string) {}

  save(): { pos: number; peeked: Token | null } {
    return { pos: this.pos, peeked: this.peeked }
  }

  restore(state: { pos: number; peeked: Token | null }): void {
    this.pos = state.pos
    this.peeked = state.peeked
  }

  peek(): Token {
    if (!this.peeked) this.peeked = this.readToken()
    return this.peeked
  }

  next(): Token {
    if (this.peeked) {
      const token = this.peeked
      this.peeked = null
      return token
    }
    return this.readToken()
  }

  private skipTrivia(): boolean {
    const src = this.source
    const len = src.length
    let hadLineTerminator = false
    while (this.pos < len) {
      const ch = src.charCodeAt(this.pos)
      if (isLineTerminator(ch)) {
        hadLineTerminator = true
        this.pos++
        continue
      }
      if (isWhitespace(ch)) {
        this.pos++
        continue
      }
      if (ch === 47 && this.pos + 1 < len) {
        const next = src.charCodeAt(this.pos + 1)
        if (next === 47) {
          this.pos += 2
          while (this.pos < len && !isLineTerminator(src.charCodeAt(this.pos))) this.pos++
          continue
        }
        if (next === 42) {
          const commentStart = this.pos
          this.pos += 2
          let closed = false
          while (this.pos < len) {
            const c = src.charCodeAt(this.pos)
            if (isLineTerminator(c)) hadLineTerminator = true
            if (c === 42 && this.pos + 1 < len && src.charCodeAt(this.pos + 1) === 47) {
              this.pos += 2
              closed = true
              break
            }
            this.pos++
          }
          if (!closed) throw new ParseSyntaxError(commentStart, 'unterminated block comment')
          continue
        }
      }
      break
    }
    return hadLineTerminator
  }

  private readEscape(escStart: number): string {
    const src = this.source
    const len = src.length
    if (this.pos >= len) throw new ParseSyntaxError(escStart, 'unterminated escape sequence')
    const ch = src.charCodeAt(this.pos++)
    if (ch === 13) {
      if (this.pos < len && src.charCodeAt(this.pos) === 10) this.pos++
      return ''
    }
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) return ''
    switch (ch) {
      case 110: return '\n'
      case 114: return '\r'
      case 116: return '\t'
      case 98: return '\b'
      case 102: return '\f'
      case 118: return '\v'
      case 92: return '\\'
      case 39: return '\''
      case 34: return '"'
      case 96: return '`'
      case 48:
        if (this.pos < len && isDigit(src.charCodeAt(this.pos))) throw new ParseSyntaxError(escStart, 'octal escape sequences are not allowed')
        return '\0'
      case 120: {
        if (this.pos + 2 > len || !isHex(src.charCodeAt(this.pos)) || !isHex(src.charCodeAt(this.pos + 1))) {
          throw new ParseSyntaxError(escStart, 'invalid hexadecimal escape sequence')
        }
        const code = parseInt(src.slice(this.pos, this.pos + 2), 16)
        this.pos += 2
        return String.fromCharCode(code)
      }
      case 117: {
        if (this.pos < len && src.charCodeAt(this.pos) === 123) {
          this.pos++
          const hexStart = this.pos
          while (this.pos < len && isHex(src.charCodeAt(this.pos))) this.pos++
          if (this.pos === hexStart || this.pos >= len || src.charCodeAt(this.pos) !== 125) {
            throw new ParseSyntaxError(escStart, 'invalid unicode escape sequence')
          }
          const codePoint = parseInt(src.slice(hexStart, this.pos), 16)
          if (codePoint > 0x10ffff) throw new ParseSyntaxError(escStart, 'unicode escape out of range')
          this.pos++
          return String.fromCodePoint(codePoint)
        }
        if (this.pos + 4 > len) throw new ParseSyntaxError(escStart, 'invalid unicode escape sequence')
        for (let i = 0; i < 4; i++) {
          if (!isHex(src.charCodeAt(this.pos + i))) throw new ParseSyntaxError(escStart, 'invalid unicode escape sequence')
        }
        const code = parseInt(src.slice(this.pos, this.pos + 4), 16)
        this.pos += 4
        return String.fromCharCode(code)
      }
      default:
        if (ch >= 49 && ch <= 55) throw new ParseSyntaxError(escStart, 'octal escape sequences are not allowed')
        return String.fromCharCode(ch)
    }
  }

  private readString(quote: number, start: number, hadLineTerminator: boolean): Token {
    const src = this.source
    const len = src.length
    this.pos++
    let out = ''
    let chunkStart = this.pos
    while (this.pos < len) {
      const ch = src.charCodeAt(this.pos)
      if (ch === quote) {
        out += src.slice(chunkStart, this.pos)
        this.pos++
        return { kind: 'string', value: out, start, end: this.pos, hadLineTerminator }
      }
      if (ch === 10 || ch === 13) throw new ParseSyntaxError(start, 'unterminated string literal')
      if (ch === 92) {
        out += src.slice(chunkStart, this.pos)
        const escStart = this.pos
        this.pos++
        out += this.readEscape(escStart)
        chunkStart = this.pos
        continue
      }
      this.pos++
    }
    throw new ParseSyntaxError(start, 'unterminated string literal')
  }

  readTemplateChunk(start: number, isHead: boolean, hadLineTerminator: boolean): Token {
    const src = this.source
    const len = src.length
    let out = ''
    let chunkStart = this.pos
    while (this.pos < len) {
      const ch = src.charCodeAt(this.pos)
      if (ch === 96) {
        out += src.slice(chunkStart, this.pos)
        this.pos++
        return { kind: isHead ? 'template_nosub' : 'template_tail', value: out, start, end: this.pos, hadLineTerminator }
      }
      if (ch === 36 && this.pos + 1 < len && src.charCodeAt(this.pos + 1) === 123) {
        out += src.slice(chunkStart, this.pos)
        this.pos += 2
        return { kind: isHead ? 'template_head' : 'template_middle', value: out, start, end: this.pos, hadLineTerminator }
      }
      if (ch === 92) {
        out += src.slice(chunkStart, this.pos)
        const escStart = this.pos
        this.pos++
        out += this.readEscape(escStart)
        chunkStart = this.pos
        continue
      }
      if (ch === 13) {
        out += src.slice(chunkStart, this.pos) + '\n'
        this.pos++
        if (this.pos < len && src.charCodeAt(this.pos) === 10) this.pos++
        chunkStart = this.pos
        continue
      }
      this.pos++
    }
    throw new ParseSyntaxError(start, 'unterminated template literal')
  }

  private readNumber(start: number, hadLineTerminator: boolean): Token {
    const src = this.source
    const len = src.length
    const first = src.charCodeAt(this.pos)
    if (first === 48 && this.pos + 1 < len) {
      const next = src.charCodeAt(this.pos + 1)
      if (next === 120 || next === 88) {
        this.pos += 2
        const digitStart = this.pos
        while (this.pos < len && isHex(src.charCodeAt(this.pos))) this.pos++
        if (this.pos === digitStart) throw new ParseSyntaxError(start, 'invalid hexadecimal literal')
        this.assertNumberBoundary(start)
        return { kind: 'number', value: src.slice(start, this.pos), start, end: this.pos, hadLineTerminator }
      }
      if (next === 98 || next === 66) {
        this.pos += 2
        const digitStart = this.pos
        while (this.pos < len && (src.charCodeAt(this.pos) === 48 || src.charCodeAt(this.pos) === 49)) this.pos++
        if (this.pos === digitStart) throw new ParseSyntaxError(start, 'invalid binary literal')
        this.assertNumberBoundary(start)
        return { kind: 'number', value: src.slice(start, this.pos), start, end: this.pos, hadLineTerminator }
      }
      if (next === 111 || next === 79) {
        this.pos += 2
        const digitStart = this.pos
        while (this.pos < len && src.charCodeAt(this.pos) >= 48 && src.charCodeAt(this.pos) <= 55) this.pos++
        if (this.pos === digitStart) throw new ParseSyntaxError(start, 'invalid octal literal')
        this.assertNumberBoundary(start)
        return { kind: 'number', value: src.slice(start, this.pos), start, end: this.pos, hadLineTerminator }
      }
      if (isDigit(next)) throw new ParseSyntaxError(start, 'legacy octal literals are not allowed')
    }
    if (first === 46) {
      this.pos++
      while (this.pos < len && isDigit(src.charCodeAt(this.pos))) this.pos++
    } else {
      while (this.pos < len && isDigit(src.charCodeAt(this.pos))) this.pos++
      if (this.pos < len && src.charCodeAt(this.pos) === 46) {
        this.pos++
        while (this.pos < len && isDigit(src.charCodeAt(this.pos))) this.pos++
      }
    }
    if (this.pos < len && (src.charCodeAt(this.pos) === 101 || src.charCodeAt(this.pos) === 69)) {
      this.pos++
      if (this.pos < len && (src.charCodeAt(this.pos) === 43 || src.charCodeAt(this.pos) === 45)) this.pos++
      const expStart = this.pos
      while (this.pos < len && isDigit(src.charCodeAt(this.pos))) this.pos++
      if (this.pos === expStart) throw new ParseSyntaxError(start, 'invalid numeric exponent')
    }
    this.assertNumberBoundary(start)
    return { kind: 'number', value: src.slice(start, this.pos), start, end: this.pos, hadLineTerminator }
  }

  private assertNumberBoundary(start: number): void {
    if (this.pos >= this.source.length) return
    const ch = this.source.charCodeAt(this.pos)
    if (isDigit(ch) || isAsciiIdStart(ch) || (ch >= 0x80 && ID_START.test(String.fromCodePoint(this.source.codePointAt(this.pos)!)))) {
      throw new ParseSyntaxError(start, 'invalid numeric literal')
    }
  }

  private readIdentifier(start: number, hadLineTerminator: boolean): Token {
    const src = this.source
    const len = src.length
    while (this.pos < len) {
      const ch = src.charCodeAt(this.pos)
      if (isAsciiIdContinue(ch)) {
        this.pos++
        continue
      }
      if (ch >= 0x80) {
        const cp = src.codePointAt(this.pos)!
        const str = String.fromCodePoint(cp)
        if (ID_CONTINUE.test(str)) {
          this.pos += str.length
          continue
        }
      }
      break
    }
    const value = src.slice(start, this.pos)
    return { kind: KEYWORDS.has(value) ? 'keyword' : 'ident', value, start, end: this.pos, hadLineTerminator }
  }

  private readToken(): Token {
    const hadLineTerminator = this.skipTrivia()
    const src = this.source
    const len = src.length
    const start = this.pos
    if (start >= len) return { kind: 'eof', value: '', start, end: start, hadLineTerminator }

    const ch = src.charCodeAt(start)
    if (ch === 39 || ch === 34) return this.readString(ch, start, hadLineTerminator)
    if (ch === 96) {
      this.pos++
      return this.readTemplateChunk(start, true, hadLineTerminator)
    }
    if (isDigit(ch) || (ch === 46 && start + 1 < len && isDigit(src.charCodeAt(start + 1)))) {
      return this.readNumber(start, hadLineTerminator)
    }
    if (isAsciiIdStart(ch)) return this.readIdentifier(start, hadLineTerminator)
    if (ch >= 0x80) {
      const cp = src.codePointAt(start)!
      if (ID_START.test(String.fromCodePoint(cp))) return this.readIdentifier(start, hadLineTerminator)
    }

    const s3 = src.slice(start, start + 3)
    if (s3 === '===' || s3 === '!==' || s3 === '...') {
      this.pos += 3
      return { kind: 'punct', value: s3, start, end: this.pos, hadLineTerminator }
    }
    const s2 = src.slice(start, start + 2)
    if (s2 === '=>' || s2 === '&&' || s2 === '||' || s2 === '==' || s2 === '!=' || s2 === '<=' || s2 === '>=' || s2 === '?.' || s2 === '??' || s2 === '++' || s2 === '--') {
      this.pos += 2
      return { kind: 'punct', value: s2, start, end: this.pos, hadLineTerminator }
    }
    const c = src[start]!
    if ('{}[]():;,.?!-+=<>*/%&|^~'.includes(c)) {
      this.pos++
      return { kind: 'punct', value: c, start, end: this.pos, hadLineTerminator }
    }
    throw new ParseSyntaxError(start, `unexpected character ${JSON.stringify(c)}`)
  }
}

class Parser {
  private depth = 0
  private readonly lexer: Lexer

  constructor(source: string) {
    this.lexer = new Lexer(source)
  }

  private enterDepth(): void {
    if (++this.depth > MAX_PARSE_DEPTH) throw new ParseLimitError('source exceeds parser nesting limits')
  }

  private exitDepth(): void {
    this.depth--
  }

  private peek(): Token { return this.lexer.peek() }
  private next(): Token { return this.lexer.next() }

  private matchPunct(value: string): boolean {
    const t = this.peek()
    if (t.kind === 'punct' && t.value === value) {
      this.next()
      return true
    }
    return false
  }

  private expectPunct(value: string, message?: string): Token {
    const t = this.peek()
    if (t.kind !== 'punct' || t.value !== value) {
      throw new ParseSyntaxError(t.start, message ?? `expected '${value}'`)
    }
    return this.next()
  }

  parseProgram(): ProgramNode {
    const statements: StatementNode[] = []
    while (this.peek().kind !== 'eof') {
      statements.push(this.parseStatement())
    }
    return { kind: 'Program', start: 0, statements }
  }

  private consumeStatementTerminator(): void {
    if (this.matchPunct(';')) return
    const next = this.peek()
    if (next.kind === 'eof' || next.hadLineTerminator) return
    throw new ParseSyntaxError(next.start, 'expected statement terminator')
  }

  private parseStatement(): StatementNode {
    const t = this.peek()
    if (t.kind === 'keyword' && t.value === 'const') {
      return this.parseConstStatement()
    }
    if (t.kind === 'keyword' && t.value === 'export') {
      return this.parseExportDefaultStatement()
    }
    throw new ParseSyntaxError(t.start, 'only const bindings and export default defineWorkflow(...) are allowed')
  }

  private parseConstStatement(): ConstStatementNode {
    const startTok = this.next()
    const declarations: ConstDeclarationNode[] = []
    while (true) {
      const nameTok = this.peek()
      if (nameTok.kind !== 'ident') {
        throw new ParseSyntaxError(nameTok.start, 'expected unique const binding with initializer')
      }
      this.next()
      if (!this.matchPunct('=')) {
        throw new ParseSyntaxError(nameTok.start, 'expected unique const binding with initializer')
      }
      const init = this.parseExpression()
      declarations.push({ kind: 'ConstDeclaration', start: nameTok.start, name: nameTok.value, init })
      if (!this.matchPunct(',')) break
    }
    this.consumeStatementTerminator()
    return { kind: 'ConstStatement', start: startTok.start, declarations }
  }

  private parseExportDefaultStatement(): ExportDefaultStatementNode {
    const startTok = this.next()
    const nextTok = this.peek()
    if (nextTok.kind !== 'keyword' || nextTok.value !== 'default') {
      throw new ParseSyntaxError(startTok.start, 'only const bindings and export default defineWorkflow(...) are allowed')
    }
    this.next()
    const expression = this.parseExpression()
    this.consumeStatementTerminator()
    return { kind: 'ExportDefaultStatement', start: startTok.start, expression }
  }

  private parseExpression(): ExpressionNode {
    this.enterDepth()
    try {
      return this.parseAssignment()
    } finally {
      this.exitDepth()
    }
  }

  private tryParseArrowParams(): { start: number; params: string[] } | null {
    const first = this.peek()
    if (first.kind === 'ident') {
      const saved = this.lexer.save()
      this.next()
      const arrow = this.peek()
      if (arrow.kind === 'punct' && arrow.value === '=>' && !arrow.hadLineTerminator) {
        this.next()
        return { start: first.start, params: [first.value] }
      }
      this.lexer.restore(saved)
      return null
    }
    if (first.kind === 'punct' && first.value === '(') {
      const saved = this.lexer.save()
      this.next()
      const params: string[] = []
      const seen = new Set<string>()
      let valid = true
      if (!this.matchPunct(')')) {
        while (true) {
          const p = this.peek()
          if (p.kind !== 'ident') { valid = false; break }
          if (seen.has(p.value)) {
            this.lexer.restore(saved)
            throw new ParseSyntaxError(p.start, `duplicate parameter name ${p.value}`)
          }
          seen.add(p.value)
          params.push(p.value)
          this.next()
          if (this.matchPunct(',')) {
            if (this.matchPunct(')')) break
            continue
          }
          if (this.matchPunct(')')) break
          valid = false
          break
        }
      }
      if (valid) {
        const arrow = this.peek()
        if (arrow.kind === 'punct' && arrow.value === '=>' && !arrow.hadLineTerminator) {
          this.next()
          return { start: first.start, params }
        }
      }
      this.lexer.restore(saved)
    }
    return null
  }

  private parseAssignment(): ExpressionNode {
    const arrow = this.tryParseArrowParams()
    if (arrow) {
      const bodyStart = this.peek()
      if (bodyStart.kind === 'punct' && bodyStart.value === '{') {
        throw new ParseSyntaxError(arrow.start, 'pure helpers require simple parameters and an expression body')
      }
      const body = this.parseExpression()
      return { kind: 'ArrowFunction', start: arrow.start, params: arrow.params, body }
    }
    return this.parseConditional()
  }

  private parseConditional(): ExpressionNode {
    const test = this.parseLogicalOr()
    if (!this.matchPunct('?')) return test
    const consequent = this.parseExpression()
    this.expectPunct(':', "expected ':' in conditional expression")
    const alternate = this.parseExpression()
    return { kind: 'ConditionalExpression', start: test.start, test, consequent, alternate }
  }

  private parseLogicalOr(): ExpressionNode {
    let left = this.parseLogicalAnd()
    while (this.matchPunct('||')) {
      const right = this.parseLogicalAnd()
      left = { kind: 'BinaryExpression', start: left.start, operator: '||', left, right }
    }
    return left
  }

  private parseLogicalAnd(): ExpressionNode {
    let left = this.parseEquality()
    while (this.matchPunct('&&')) {
      const right = this.parseEquality()
      left = { kind: 'BinaryExpression', start: left.start, operator: '&&', left, right }
    }
    return left
  }

  private parseEquality(): ExpressionNode {
    let left = this.parseAdditive()
    while (true) {
      const t = this.peek()
      if (t.kind === 'punct' && (t.value === '===' || t.value === '!==')) {
        this.next()
        const right = this.parseAdditive()
        left = { kind: 'BinaryExpression', start: left.start, operator: t.value, left, right }
        continue
      }
      if (t.kind === 'punct' && (t.value === '==' || t.value === '!=' || t.value === '<' || t.value === '>' || t.value === '<=' || t.value === '>=' || t.value === '??')) {
        throw new ParseSyntaxError(t.start, 'only scalar equality, boolean logic and string concatenation are supported')
      }
      break
    }
    return left
  }

  private parseAdditive(): ExpressionNode {
    let left = this.parseUnary()
    while (true) {
      const t = this.peek()
      if (t.kind === 'punct' && t.value === '+') {
        this.next()
        const right = this.parseUnary()
        left = { kind: 'BinaryExpression', start: left.start, operator: '+', left, right }
        continue
      }
      if (t.kind === 'punct' && (t.value === '-' || t.value === '*' || t.value === '/' || t.value === '%')) {
        throw new ParseSyntaxError(t.start, 'only scalar equality, boolean logic and string concatenation are supported')
      }
      break
    }
    return left
  }

  private parseUnary(): ExpressionNode {
    const t = this.peek()
    if (t.kind === 'punct' && (t.value === '!' || t.value === '-')) {
      this.enterDepth()
      try {
        this.next()
        const argument = this.parseUnary()
        return { kind: 'UnaryExpression', start: t.start, operator: t.value, argument }
      } finally {
        this.exitDepth()
      }
    }
    if ((t.kind === 'punct' && (t.value === '+' || t.value === '~')) || (t.kind === 'keyword' && (t.value === 'typeof' || t.value === 'void' || t.value === 'delete'))) {
      throw new ParseSyntaxError(t.start, 'unsupported unary expression')
    }
    return this.parsePostfix()
  }

  private parsePostfix(): ExpressionNode {
    let expr = this.parsePrimary()
    while (true) {
      const t = this.peek()
      if (t.kind === 'punct' && t.value === '.') {
        this.next()
        const prop = this.peek()
        if (prop.kind !== 'ident' && prop.kind !== 'keyword') {
          throw new ParseSyntaxError(prop.start, 'expected property name after "."')
        }
        this.next()
        expr = { kind: 'PropertyAccess', start: expr.start, object: expr, property: prop.value }
        continue
      }
      if (t.kind === 'punct' && t.value === '[') {
        this.next()
        const index = this.parseExpression()
        this.expectPunct(']', "expected ']'")
        expr = { kind: 'ElementAccess', start: expr.start, object: expr, index }
        continue
      }
      if (t.kind === 'punct' && t.value === '(') {
        this.next()
        const args: ExpressionNode[] = []
        if (!this.matchPunct(')')) {
          while (true) {
            args.push(this.parseExpression())
            if (this.matchPunct(',')) {
              if (this.matchPunct(')')) break
              continue
            }
            this.expectPunct(')', "expected ')'")
            break
          }
        }
        expr = { kind: 'CallExpression', start: expr.start, callee: expr, args }
        continue
      }
      if (t.kind === 'punct' && t.value === '?.') {
        throw new ParseSyntaxError(t.start, 'optional chaining is unsupported')
      }
      break
    }
    return expr
  }

  private parsePrimary(): ExpressionNode {
    const t = this.peek()
    if (t.kind === 'string') {
      this.next()
      return { kind: 'StringLiteral', start: t.start, value: t.value }
    }
    if (t.kind === 'template_nosub') {
      this.next()
      return { kind: 'StringLiteral', start: t.start, value: t.value }
    }
    if (t.kind === 'template_head') {
      return this.parseTemplateExpression()
    }
    if (t.kind === 'number') {
      this.next()
      return { kind: 'NumberLiteral', start: t.start, raw: t.value }
    }
    if (t.kind === 'keyword') {
      if (t.value === 'true') { this.next(); return { kind: 'BooleanLiteral', start: t.start, value: true } }
      if (t.value === 'false') { this.next(); return { kind: 'BooleanLiteral', start: t.start, value: false } }
      if (t.value === 'null') { this.next(); return { kind: 'NullLiteral', start: t.start } }
      throw new ParseSyntaxError(t.start, 'unsupported TS construct; I/O, mutation, modules, loops and arbitrary calls are forbidden')
    }
    if (t.kind === 'ident') {
      this.next()
      return { kind: 'Identifier', start: t.start, name: t.value }
    }
    if (t.kind === 'punct' && t.value === '(') {
      this.next()
      const expr = this.parseExpression()
      this.expectPunct(')', "expected ')'")
      return expr
    }
    if (t.kind === 'punct' && t.value === '[') {
      return this.parseArrayLiteral()
    }
    if (t.kind === 'punct' && t.value === '{') {
      return this.parseObjectLiteral()
    }
    throw new ParseSyntaxError(t.start, `unexpected token ${t.kind === 'eof' ? 'end of input' : JSON.stringify(t.value)}`)
  }

  private parseTemplateExpression(): TemplateExpressionNode {
    const headTok = this.next()
    const spans: TemplateSpanNode[] = []
    while (true) {
      const spanStart = this.peek().start
      const expression = this.parseExpression()
      const closeBrace = this.expectPunct('}', "expected '}' in template expression")
      const nextChunk = this.lexer.readTemplateChunk(closeBrace.end, false, false)
      spans.push({ start: spanStart, expression, tail: nextChunk.value })
      if (nextChunk.kind === 'template_tail') break
    }
    return { kind: 'TemplateExpression', start: headTok.start, head: headTok.value, spans }
  }

  private parseArrayLiteral(): ArrayExpressionNode {
    const open = this.next()
    const elements: (ExpressionNode | SpreadElementNode)[] = []
    if (!this.matchPunct(']')) {
      while (true) {
        const t = this.peek()
        if (t.kind === 'punct' && t.value === '...') {
          this.next()
          const argument = this.parseExpression()
          elements.push({ kind: 'SpreadElement', start: t.start, argument })
        } else {
          elements.push(this.parseExpression())
        }
        if (this.matchPunct(',')) {
          if (this.matchPunct(']')) break
          continue
        }
        this.expectPunct(']', "expected ']'")
        break
      }
    }
    return { kind: 'ArrayExpression', start: open.start, elements }
  }

  private parseObjectLiteral(): ObjectExpressionNode {
    const open = this.next()
    const properties: ObjectPropertyNode[] = []
    if (!this.matchPunct('}')) {
      while (true) {
        const t = this.peek()
        if (t.kind === 'punct' && t.value === '...') {
          this.next()
          const argument = this.parseExpression()
          properties.push({ kind: 'SpreadProperty', start: t.start, argument })
        } else if (t.kind === 'ident') {
          this.next()
          if (this.matchPunct(':')) {
            const value = this.parseExpression()
            properties.push({ kind: 'KeyValueProperty', start: t.start, key: t.value, value })
          } else {
            properties.push({ kind: 'ShorthandProperty', start: t.start, name: t.value })
          }
        } else if (t.kind === 'keyword' || t.kind === 'string') {
          this.next()
          this.expectPunct(':', 'only named data properties and spreads are allowed')
          const value = this.parseExpression()
          properties.push({ kind: 'KeyValueProperty', start: t.start, key: t.value, value })
        } else {
          throw new ParseSyntaxError(t.start, 'only named data properties and spreads are allowed')
        }
        if (this.matchPunct(',')) {
          if (this.matchPunct('}')) break
          continue
        }
        this.expectPunct('}', "expected '}'")
        break
      }
    }
    return { kind: 'ObjectExpression', start: open.start, properties }
  }
}

export function parseWorkflowAst(source: string): ProgramNode {
  return new Parser(source).parseProgram()
}
