// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
export type { CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

const openCodeEvents = new Set(['event', 'chat.message', 'chat.params', 'chat.headers', 'permission.ask', 'command.execute.before', 'tool.execute.before', 'shell.env', 'tool.execute.after', 'experimental.chat.messages.transform', 'experimental.chat.system.transform', 'experimental.provider.small_model', 'experimental.session.compacting', 'experimental.compaction.autocontinue', 'experimental.text.complete', 'tool.definition'])
export function codeHookCandidates(source: string, path: string, kind: 'pi' | 'opencode'): CodeHook[] {
  const tokens = [...source.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g)].filter(token => !token[0].startsWith('//') && !token[0].startsWith('/*'))
  const result: CodeHook[] = []
  const literal = (token: string | undefined) => token && /^(?:"[^"\\]*"|'[^'\\]*')$/.test(token) ? token.slice(1, -1) : undefined
  for (let index = 0; index < tokens.length; index++) {
    const value = tokens[index][0], event = literal(value)
    let found: string | undefined
    if (kind === 'pi' && value === 'pi' && tokens[index + 1]?.[0] === '.' && tokens[index + 2]?.[0] === 'on' && tokens[index + 3]?.[0] === '(' && tokens[index + 5]?.[0] === ',') found = literal(tokens[index + 4]?.[0])
    if (kind === 'opencode' && event && openCodeEvents.has(event) && tokens[index + 1]?.[0] === ':') found = event
    if (kind === 'opencode' && value === 'ctx' && tokens[index + 1]?.[0] === '.' && tokens[index + 3]?.[0] === '.' && tokens[index + 4]?.[0] === 'hook' && tokens[index + 5]?.[0] === '(' && tokens[index + 7]?.[0] === ',') { const name = literal(tokens[index + 6]?.[0]); if (name) found = `${tokens[index + 2][0]}.${name}` }
    if (!found) continue
    const line = source.slice(0, tokens[index].index).split('\n').length
    result.push({ id: `${path}:${line}:${index}`, name: found, event: found, action: '代码回调 · 查看来源', source: path, state: '静态线索 · 未确认加载', details: { line, code: source.split('\n').slice(Math.max(0, line - 2), line + 10).join('\n') } })
  }
  return result
}
