// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute, resolve } from 'node:path'

export const MAX_TOUCHED_FILE_CHARS = 512
const shellWhitespace = /\s/
const SHELL_PREFIX_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!'])

function findHeredocDelimiters(line: string): Array<{ delim: string; stripTabs: boolean }> {
  const found: Array<{ delim: string; stripTabs: boolean }> = []
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inSingle) {
      if (ch === '\'') inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '\\' && i + 1 < line.length) { i++; continue }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(line[i - 1]!))) break
    if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') { i += 2; continue }
      let j = i + 2
      const stripTabs = line[j] === '-'
      if (stripTabs) j++
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++
      let delim = ''
      while (j < line.length && !/[\s;|&<>()#]/.test(line[j]!)) {
        const dch = line[j]!
        if (dch === '\\' && j + 1 < line.length) {
          delim += line[j + 1]!
          j += 2
          continue
        }
        if (dch === '\'' || dch === '"') {
          j++
          continue
        }
        delim += dch
        j++
      }
      if (delim) found.push({ delim, stripTabs })
      i = j - 1
    }
  }
  return found
}

function stripHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  const pending: Array<{ delim: string; stripTabs: boolean }> = []
  for (const line of lines) {
    if (pending.length > 0) {
      const current = pending[0]!
      const candidate = current.stripTabs ? line.replace(/^\t+/, '') : line
      if (candidate === current.delim) pending.shift()
      continue
    }
    kept.push(line)
    pending.push(...findHeredocDelimiters(line))
  }
  return kept.join('\n')
}

type ShellToken =
  | { kind: 'sep' }
  | { kind: 'redir_out' }
  | { kind: 'redir_other' }
  | { kind: 'word'; raw: string; value: string; unterminated: boolean }

function tokenizeShellCommand(command: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let i = 0
  const n = command.length
  while (i < n) {
    const ch = command[i]!
    if (ch === '\n') { tokens.push({ kind: 'sep' }); i++; continue }
    if (shellWhitespace.test(ch)) { i++; continue }
    if (ch === '#') {
      while (i < n && command[i] !== '\n') i++
      continue
    }
    if (ch === '&' && command[i + 1] === '>') {
      tokens.push({ kind: 'redir_other' })
      i += command[i + 2] === '>' ? 3 : 2
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      tokens.push({ kind: 'sep' })
      i += 2
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'sep' })
      i++
      continue
    }
    let fdEnd = i
    while (fdEnd < n && command[fdEnd]! >= '0' && command[fdEnd]! <= '9') fdEnd++
    const opIdx = fdEnd < n && (command[fdEnd] === '>' || command[fdEnd] === '<') ? fdEnd : -1
    if (opIdx >= 0) {
      const fd = command.slice(i, opIdx)
      const op = command[opIdx]!
      if (op === '>') {
        const next = command[opIdx + 1]
        if (next === '&' || next === '(') {
          tokens.push({ kind: 'redir_other' })
          i = opIdx + 2
          continue
        }
        const len = next === '>' || next === '|' ? 2 : 1
        tokens.push({ kind: fd === '' || fd === '1' ? 'redir_out' : 'redir_other' })
        i = opIdx + len
        continue
      }
      const next = command[opIdx + 1]
      if (next === '<' && (command[opIdx + 2] === '<' || command[opIdx + 2] === '-')) {
        tokens.push({ kind: 'redir_other' })
        i = opIdx + 3
        continue
      }
      const len = next === '<' || next === '&' || next === '>' || next === '(' ? 2 : 1
      tokens.push({ kind: 'redir_other' })
      i = opIdx + len
      continue
    }
    const start = i
    let value = ''
    let unterminated = false
    while (i < n) {
      const c = command[i]!
      if (shellWhitespace.test(c) || /[;|&<>()]/.test(c)) break
      if (c === '\'') {
        i++
        const close = command.indexOf('\'', i)
        if (close < 0) { unterminated = true; i = n; break }
        value += command.slice(i, close)
        i = close + 1
        continue
      }
      if (c === '"') {
        i++
        let closed = false
        while (i < n) {
          const dc = command[i]!
          if (dc === '\\' && i + 1 < n && '"\\$`\n'.includes(command[i + 1]!)) {
            value += command[i + 1]!
            i += 2
            continue
          }
          if (dc === '"') { closed = true; i++; break }
          value += dc
          i++
        }
        if (!closed) { unterminated = true; break }
        continue
      }
      if (c === '\\' && i + 1 < n) {
        value += command[i + 1]!
        i += 2
        continue
      }
      value += c
      i++
    }
    if (i === start) throw new Error('Codex 命令分词未前进，请检查分隔符处理')
    tokens.push({ kind: 'word', raw: command.slice(start, i), value, unterminated })
  }
  return tokens
}

function sanitizeShellWriteTarget(tok: Extract<ShellToken, { kind: 'word' }>, baseCwd?: string): string | undefined {
  if (tok.unterminated) return undefined
  const candidate = tok.value.trim()
  if (!candidate || candidate.length > MAX_TOUCHED_FILE_CHARS) return undefined
  if (candidate.startsWith('-')) return undefined
  if (candidate === '.' || candidate === '..' || candidate === '~' || candidate.startsWith('~/')) return undefined
  if (candidate === '/dev' || candidate.startsWith('/dev/')) return undefined
  if (/[$`*?<>|;&()\r\n\0]/.test(candidate) || /[$`*?<>|;&()\r\n\0]/.test(tok.raw)) return undefined
  return isAbsolute(candidate) || !baseCwd ? candidate : resolve(baseCwd, candidate)
}

export function extractShellWriteTargets(command: string, baseCwd?: string): string[] {
  const tokens = tokenizeShellCommand(stripHeredocBodies(command))
  const results: string[] = []
  let commandName: string | undefined
  let inDoubleBracket = false
  let teeOptionsEnded = false
  let expectRedirTarget: 'out' | 'other' | null = null

  for (const tok of tokens) {
    if (tok.kind === 'sep') {
      commandName = undefined
      inDoubleBracket = false
      teeOptionsEnded = false
      expectRedirTarget = null
      continue
    }
    if (inDoubleBracket) {
      if (tok.kind === 'word' && tok.raw === ']]') inDoubleBracket = false
      continue
    }
    if (expectRedirTarget !== null) {
      if (tok.kind === 'word') {
        if (expectRedirTarget === 'out') {
          const target = sanitizeShellWriteTarget(tok, baseCwd)
          if (target && !results.includes(target)) results.push(target)
        }
        expectRedirTarget = null
        continue
      }
      expectRedirTarget = null
    }
    if (tok.kind === 'redir_out') {
      expectRedirTarget = 'out'
      continue
    }
    if (tok.kind === 'redir_other') {
      expectRedirTarget = 'other'
      continue
    }
    if (commandName === undefined) {
      if (tok.raw === '[[') { inDoubleBracket = true; continue }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.raw)) continue
      if (SHELL_PREFIX_KEYWORDS.has(tok.raw)) continue
      commandName = tok.value
      continue
    }
    if (commandName === 'tee' || commandName === '/usr/bin/tee' || commandName === '/bin/tee') {
      if (!teeOptionsEnded) {
        if (tok.value === '--') { teeOptionsEnded = true; continue }
        if (tok.value.startsWith('-')) continue
      }
      const target = sanitizeShellWriteTarget(tok, baseCwd)
      if (target && !results.includes(target)) results.push(target)
    }
  }
  return results
}
