// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const CODEX_ROLLOUT_SOURCE_FORMAT = 'codex-rollout-jsonl/v1'

export interface CodexRolloutContent {
  format: typeof CODEX_ROLLOUT_SOURCE_FORMAT
  events: Record<string, unknown>[]
}

export type CodexEntryKind = 'input' | 'thinking' | 'output' | 'tool_call' | 'tool_result' | 'other'

export interface CodexMessageEntry {
  kind: CodexEntryKind
  title: string
  text: string
  callId?: string
  at?: string
}

const CODEX_EVENT_TYPES = new Set([
  'session_meta',
  'turn_context',
  'response_item',
  'event_msg',
  'token_usage_record',
  'compacted',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

export function parseCodexRolloutJsonl(text: string): CodexRolloutContent {
  const rawLines = text.split(/\r?\n/)
  const events: Record<string, unknown>[] = []
  for (let index = 0; index < rawLines.length; index++) {
    const trimmed = rawLines[index]!.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Codex rollout JSONL line ${index + 1} is not valid JSON: ${detail}`)
    }
    if (!isRecord(parsed)) {
      throw new Error(`Codex rollout JSONL line ${index + 1} is not a JSON object`)
    }
    events.push(parsed)
  }
  if (events.length === 0) {
    throw new Error('Codex rollout JSONL is empty')
  }
  return { format: CODEX_ROLLOUT_SOURCE_FORMAT, events }
}

export function parseSessionObjectBytes(bytes: Uint8Array, sourceFormat?: string): unknown {
  if (sourceFormat === CODEX_ROLLOUT_SOURCE_FORMAT) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return parseCodexRolloutJsonl(text)
  }
  return JSON.parse(new TextDecoder('utf-8').decode(bytes))
}

export function isCodexRolloutContent(value: unknown): value is CodexRolloutContent {
  return isRecord(value)
    && value.format === CODEX_ROLLOUT_SOURCE_FORMAT
    && Array.isArray(value.events)
}

const CODEX_INJECTED_CONTEXT_PREFIX = /^(?:<(?:environment_context|permissions\s+instructions|collaboration_mode|user_instructions|INSTRUCTIONS|turn_aborted)\b[^>]*>|#\s*AGENTS\.md\s+instructions\b)/i

export function isCodexInjectedUserContext(text: string): boolean {
  return CODEX_INJECTED_CONTEXT_PREFIX.test(text.trim())
}

function extractTextParts(content: unknown, skipInjected = false): string {
  if (typeof content === 'string') {
    return skipInjected && isCodexInjectedUserContext(content) ? '' : content
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (typeof item.text === 'string' && item.text.length > 0) {
      if (skipInjected && isCodexInjectedUserContext(item.text)) continue
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function extractReasoningText(payload: Record<string, unknown>): string {
  const parts: string[] = []
  const summary = extractTextParts(payload.summary)
  if (summary.trim()) parts.push(summary)
  const content = extractTextParts(payload.content)
  if (content.trim()) parts.push(content)
  if (typeof payload.text === 'string' && payload.text.trim()) parts.push(payload.text)
  return parts.join('\n')
}

function extractToolOutputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    const text = extractTextParts(output)
    return text || JSON.stringify(output, null, 2)
  }
  if (output !== undefined) return JSON.stringify(output, null, 2)
  return ''
}

export function extractCodexRolloutEntries(content: CodexRolloutContent): CodexMessageEntry[] | undefined {
  if (!Array.isArray(content.events)) return undefined
  let recognized = false
  for (const item of content.events) {
    if (!isRecord(item)) return undefined
    if (typeof item.type === 'string' && CODEX_EVENT_TYPES.has(item.type)) recognized = true
  }
  if (!recognized) return undefined

  const entries: CodexMessageEntry[] = []
  const push = (entry: CodexMessageEntry): void => {
    if (entry.text.trim()) entries.push(entry)
  }

  for (const event of content.events) {
    if (event.type !== 'response_item') continue
    const payload = isRecord(event.payload) ? event.payload : undefined
    if (!payload) continue
    const at = nonEmptyString(event.timestamp)
    const itemType = nonEmptyString(payload.type)
    if (itemType === 'message') {
      const role = nonEmptyString(payload.role)
      if (role !== 'user' && role !== 'assistant') continue
      const text = extractTextParts(payload.content, role === 'user')
      push({
        kind: role === 'user' ? 'input' : 'output',
        title: role === 'user' ? '用户' : '助手',
        text,
        ...(at ? { at } : {}),
      })
    } else if (itemType === 'reasoning') {
      push({
        kind: 'thinking',
        title: '助手',
        text: extractReasoningText(payload),
        ...(at ? { at } : {}),
      })
    } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const title = nonEmptyString(payload.name) ?? 'tool'
      const callId = nonEmptyString(payload.call_id)
      const rawArgs = itemType === 'custom_tool_call'
        ? (payload.input !== undefined ? payload.input : payload.arguments)
        : (payload.arguments !== undefined ? payload.arguments : payload.input)
      const text = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? null, null, 2)
      push({
        kind: 'tool_call',
        title,
        text,
        ...(callId ? { callId } : {}),
        ...(at ? { at } : {}),
      })
    } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const callId = nonEmptyString(payload.call_id)
      push({
        kind: 'tool_result',
        title: '工具',
        text: extractToolOutputText(payload.output),
        ...(callId ? { callId } : {}),
        ...(at ? { at } : {}),
      })
    } else {
      push({
        kind: 'other',
        title: itemType ?? 'unknown',
        text: JSON.stringify(payload, null, 2),
        ...(at ? { at } : {}),
      })
    }
  }
  return entries
}

export function extractCodexFirstUserInput(content: CodexRolloutContent): string | undefined {
  const entries = extractCodexRolloutEntries(content)
  return entries?.find(entry => entry.kind === 'input')?.text
}

export function extractCodexFirstUserInputFromPrefix(headText: string, complete: boolean): string | undefined {
  if (complete) {
    return extractCodexFirstUserInput(parseCodexRolloutJsonl(headText))
  }
  const lastNewline = headText.lastIndexOf('\n')
  if (lastNewline < 0) return undefined
  const completePrefix = headText.slice(0, lastNewline)
  if (!completePrefix.trim()) return undefined
  return extractCodexFirstUserInput(parseCodexRolloutJsonl(completePrefix))
}

export interface CodexTokenUsage {
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
}

const nonNegativeSafeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export function extractCodexTokenUsage(content: CodexRolloutContent): CodexTokenUsage | undefined {
  if (!Array.isArray(content.events)) return undefined
  let totalTokens: number | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let cacheReadTokens: number | undefined
  const maxOf = (current: number | undefined, next: number | undefined): number | undefined => {
    if (next === undefined) return current
    return current === undefined || next > current ? next : current
  }
  const recordUsage = (usage: Record<string, unknown>): void => {
    const inp = nonNegativeSafeInt(usage.input_tokens)
    const out = nonNegativeSafeInt(usage.output_tokens)
    const cache = nonNegativeSafeInt(usage.cached_input_tokens) ?? nonNegativeSafeInt(usage.cache_read_tokens)
    const explicitTotal = nonNegativeSafeInt(usage.total_tokens)
    const total = explicitTotal ?? (inp !== undefined || out !== undefined ? (inp ?? 0) + (out ?? 0) : undefined)
    totalTokens = maxOf(totalTokens, total)
    inputTokens = maxOf(inputTokens, inp)
    outputTokens = maxOf(outputTokens, out)
    cacheReadTokens = maxOf(cacheReadTokens, cache)
  }
  for (const event of content.events) {
    if (!isRecord(event)) continue
    const payload = isRecord(event.payload) ? event.payload : undefined
    if (!payload) continue
    if (event.type === 'event_msg' && payload.type === 'token_count' && isRecord(payload.info)) {
      const totalUsage = isRecord(payload.info.total_token_usage) ? payload.info.total_token_usage : undefined
      if (totalUsage) recordUsage(totalUsage)
    } else if (event.type === 'token_usage_record' && isRecord(payload.thread_token_usage)) {
      recordUsage(payload.thread_token_usage)
    }
  }
  if (totalTokens === undefined && inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined) {
    return undefined
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  }
}

export function extractCodexTotalTokens(content: CodexRolloutContent): number | undefined {
  return extractCodexTokenUsage(content)?.totalTokens
}
