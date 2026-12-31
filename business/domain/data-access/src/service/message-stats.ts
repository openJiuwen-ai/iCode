// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { extractCodexFirstUserInput, extractCodexRolloutEntries, extractCodexTokenUsage, isCodexRolloutContent } from '@icode-teams/internal-session-ui/codex-rollout'
import type { MessageStats } from '../contract.js'

export interface SessionTokenUsage {
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
}

export const PREVIEW_CHARS = 120
const PREVIEW_TEXT_MAX_CHARS = 512

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export const normalizePreviewText = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined
  const normalized = raw.trim().replace(/\s+/g, ' ')
  return normalized ? normalized.slice(0, PREVIEW_TEXT_MAX_CHARS) : undefined
}

export const extractFirstUserInput = (content: unknown): string | undefined => {
  if (isCodexRolloutContent(content)) {
    return normalizePreviewText(extractCodexFirstUserInput(content))
  }
  const messages = Array.isArray(asRecord(asRecord(content)?.state)?.messages)
    ? asRecord(asRecord(content)?.state)?.messages as unknown[]
    : []
  for (const rawMessage of messages) {
    const message = asRecord(rawMessage)
    if (message?.role !== 'user' || !Array.isArray(message.contents)) continue
    const text = message.contents.map(asRecord).find(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
    if (text) return normalizePreviewText(String(text.text))
  }
  return undefined
}

const nonNegativeSafeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export const extractTokenUsage = (content: unknown): SessionTokenUsage | undefined => {
  if (isCodexRolloutContent(content)) {
    return extractCodexTokenUsage(content)
  }
  const root = asRecord(content)
  if (!root) return undefined
  const state = asRecord(root.state)
  const meta = asRecord(root.meta)
  const topTotal = nonNegativeSafeInt(state?.total_session_tokens) ?? nonNegativeSafeInt(meta?.total_tokens)
  const metaInput = nonNegativeSafeInt(meta?.input_tokens)
  const metaOutput = nonNegativeSafeInt(meta?.output_tokens)
  const metaCacheRead = nonNegativeSafeInt(meta?.cache_read_tokens) ?? nonNegativeSafeInt(meta?.cached_input_tokens)

  let sumInput = 0
  let sumOutput = 0
  let sumCacheRead = 0
  let sumTotal = 0
  let hasInput = false
  let hasOutput = false
  let hasCacheRead = false
  let hasTotal = false

  if (Array.isArray(state?.messages)) {
    for (const rawMessage of state.messages) {
      const usage = asRecord(asRecord(rawMessage)?.usage)
      if (!usage) continue
      const inp = nonNegativeSafeInt(usage.prompt_tokens) ?? nonNegativeSafeInt(usage.input_tokens)
      const out = nonNegativeSafeInt(usage.completion_tokens) ?? nonNegativeSafeInt(usage.output_tokens)
      const cache = nonNegativeSafeInt(usage.prompt_cache_hit_tokens)
        ?? nonNegativeSafeInt(usage.cache_read_input_tokens)
        ?? nonNegativeSafeInt(usage.cached_input_tokens)
        ?? nonNegativeSafeInt(usage.cache_read_tokens)
      const msgTotal = nonNegativeSafeInt(usage.total_tokens)
      if (inp !== undefined) {
        sumInput += inp
        hasInput = true
      }
      if (out !== undefined) {
        sumOutput += out
        hasOutput = true
      }
      if (cache !== undefined) {
        sumCacheRead += cache
        hasCacheRead = true
      }
      if (msgTotal !== undefined) {
        sumTotal += msgTotal
        hasTotal = true
      }
    }
  }

  const inputTokens = metaInput ?? (hasInput ? sumInput : undefined)
  const outputTokens = metaOutput ?? (hasOutput ? sumOutput : undefined)
  const cacheReadTokens = metaCacheRead ?? (hasCacheRead ? sumCacheRead : undefined)
  const totalTokens = topTotal
    ?? (hasTotal ? sumTotal : (inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined))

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

export const extractTotalTokens = (content: unknown): number | undefined => extractTokenUsage(content)?.totalTokens

const unquoteJsonString = (text: string): string => {
  if (!text.startsWith('"')) return text
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'string' ? parsed : text
  } catch {
    return text
  }
}

export const classifySessionContent = (content: unknown): MessageStats | undefined => {
  if (isCodexRolloutContent(content)) {
    const entries = extractCodexRolloutEntries(content)
    if (entries === undefined) return undefined
    const stats: MessageStats = { total: 0, input: 0, thinking: 0, output: 0, tool_call: 0, tool_result: 0, other: 0, turns: 0 }
    for (const entry of entries) {
      stats[entry.kind] += 1
      stats.total += 1
    }
    stats.turns = stats.input
    return stats
  }
  const state = asRecord(asRecord(content)?.state)
  if (!Array.isArray(state?.messages)) return undefined
  const stats: MessageStats = { total: 0, input: 0, thinking: 0, output: 0, tool_call: 0, tool_result: 0, other: 0, turns: 0 }
  const count = (kind: 'input' | 'thinking' | 'output' | 'tool_call' | 'tool_result' | 'other', text: string): void => {
    if (!text.trim()) return
    stats[kind] += 1
    stats.total += 1
  }
  for (const rawMessage of state.messages) {
    const message = asRecord(rawMessage)
    if (!message) continue
    const parts = Array.isArray(message.contents) ? message.contents : []
    for (const rawPart of parts) {
      const part = asRecord(rawPart)
      if (!part) continue
      if (part.type === 'text') {
        count(message.role === 'user' ? 'input' : 'output', String(part.text ?? ''))
      } else if (part.type === 'text_reasoning') {
        count('thinking', unquoteJsonString(String(part.protected_data ?? part.text ?? '')))
      } else if (part.type === 'function_call') {
        count('tool_call', typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? null, null, 2))
      } else if (part.type === 'function_result') {
        const items = Array.isArray(part.items) ? part.items : []
        const firstText = items.map(item => asRecord(item)).find(item => item?.type === 'text')
        count('tool_result', String(firstText?.text ?? part.result ?? ''))
      } else {
        count('other', JSON.stringify(part, null, 2))
      }
    }
  }
  stats.turns = stats.input
  return stats
}
