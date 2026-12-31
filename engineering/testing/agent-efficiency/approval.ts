// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface SessionRequest {
  id: string
  kind: 'approval' | 'input'
  title?: string
  toolCall?: { id: string; kind: string; name?: string; rawInput: Record<string, unknown> }
}

export function approvedMeasurementRequest(request: SessionRequest, preparation: boolean, variables: Record<string, string>, allowedPaths: string[][]): boolean {
  const tool = request.toolCall
  if (request.kind !== 'approval' || !request.id || !tool?.id || !tool.rawInput) return false
  if (preparation) return !!tool.name && approvedPreparationTool(tool.name) && Object.keys(tool.rawInput).join(',') === 'operation' && tool.rawInput.operation === 'bind'
  return tool.kind === 'execute' && typeof tool.rawInput.command === 'string' && approvedFixtureCommand(tool.rawInput.command, variables, allowedPaths)
}
export function approvedPreparationTool(title: string): boolean {
  return ['read_fixed_context', 'teams_fixed_context.read_fixed_context', 'mcp__teams_fixed_context__read_fixed_context'].includes(title)
}
export function approvedFixtureCommand(command: string, variables: Record<string, string>, allowedPaths: string[][]): boolean {
  if (!command || command.includes('\r') || command.includes('`')) return false
  let logical = '', quoting = ''
  for (let i = 0; i < command.length; i++) {
    const char = command[i], next = command[i + 1]
    if (quoting === "'") { logical += char; if (char === "'") quoting = ''; continue }
    if (char === '\\') {
      if (next === '\n') { i++; continue }
      logical += char
      if (next !== undefined) { logical += next; i++ }
      continue
    }
    if (!quoting && char === '#') return false
    if (char === '"') quoting = quoting === '"' ? '' : '"'
    else if (!quoting && char === "'") quoting = "'"
    logical += char
  }
  command = logical
  const words: string[] = []; let word = '', quote = '', active = false
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (char === '\n' && !quote) return false
    if (quote === "'") { if (char === "'") quote = ''; else word += char; continue }
    if (char === '"') { quote = quote === '"' ? '' : '"'; active = true; continue }
    if (!quote && char === "'") { quote = "'"; active = true; continue }
    if (char === '$') {
      const match = /^\$(ICODE_TEAMS_CLI|ICODE_TEAMS_INVOCATION_CONTEXT)(?![A-Za-z0-9_])/.exec(command.slice(i))
      if (!match || !quote && match[1] !== 'ICODE_TEAMS_CLI' || !Object.hasOwn(variables, match[1])) return false
      word += variables[match[1]]; active = true; i += match[0].length - 1; continue
    }
    if (char === '\\') {
      const next = command[++i]
      if (next === undefined || !['"', '\\', '$', "'", ' '].includes(next)) return false
      word += next; active = true; continue
    }
    if (!quote && /[;&|<>()[\]{}*?!~#]/.test(char)) return false
    if (!quote && /\s/.test(char)) { if (active) { words.push(word); word = ''; active = false }; continue }
    word += char; active = true
  }
  if (quote) return false
  if (active) words.push(word)
  return words[0] === variables.ICODE_TEAMS_CLI && allowedPaths.some(path => path.length > 0 && path.every((part, i) => words[i + 1] === part) && words.slice(path.length + 1).every((part, i, rest) => !part.startsWith('--') || /^--[a-z][a-z-]*(?:=.*)?$/.test(part)))
}
