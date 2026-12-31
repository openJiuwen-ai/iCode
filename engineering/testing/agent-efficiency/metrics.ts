// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function estimatedTokens(text: string): number {
  const han = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  return Math.round(han * .6 + (text.length - han) * .25)
}
export function sessionMessageMetrics(messages: Array<{ role: string; contents?: Array<{ type: string; name?: string; text?: string; result?: unknown }> }>) {
  const content = messages.flatMap(message => message.contents ?? [])
  const calls = content.filter(item => item.type === 'function_call')
  const outputs = content.filter(item => item.type === 'function_result').map(item => typeof item.result === 'string' ? item.result : JSON.stringify(item.result))
  const missingToolResults = outputs.filter(output => output === undefined).length
  const assistant = messages.filter(message => message.role === 'assistant').flatMap(message => message.contents ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n')
  return { modelFunctionCalls: calls.length, modelToolNames: calls.map(call => call.name ?? null),
    missingToolResults, toolOutputBytes: missingToolResults ? null : outputs.reduce((sum, output) => sum + Buffer.byteLength(output!), 0),
    toolOutputEstimatedTokens: missingToolResults ? null : estimatedTokens(outputs.join('\n')), replyEstimatedTokens: estimatedTokens(assistant), assistant }
}
export interface MeasurementEvent { event_type: string; turn_id?: string; payload?: { usage?: { normalized?: Record<string, unknown> }; model_visible_bytes?: number } }
export function traceMetrics(events: MeasurementEvent[]) {
  const started = events.filter(event => event.event_type === 'model.exchange.started').length
  const finished = events.filter(event => event.event_type === 'model.exchange.finished')
  const unfinished = Math.max(0, started - finished.length)
  const keys = ['input_total', 'cache_read', 'output_total', 'reasoning', 'output_visible'] as const
  const usage = Object.fromEntries(keys.map(key => {
    const values = finished.map(event => event.payload?.usage?.normalized?.[key])
    return [key, finished.length && unfinished === 0 && values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0) ? values.reduce<number>((sum, value) => sum + Number(value), 0) : null]
  })) as Record<typeof keys[number], number | null>
  const inconsistentCache = usage.input_total !== null && usage.cache_read !== null && usage.cache_read > usage.input_total
  return { modelRequests: started, unfinishedModelRequests: unfinished,
    modelToolOperations: events.filter(event => event.event_type === 'tool.operation.started').length,
    exchangesWithoutUsage: unfinished + finished.filter(event => !event.payload?.usage?.normalized).length,
    providerUsage: { status: !inconsistentCache && unfinished === 0 && finished.length && usage.input_total !== null && usage.output_total !== null && usage.cache_read !== null ? 'available' : 'missing', ...usage,
      uncachedInput: !inconsistentCache && usage.input_total !== null && usage.cache_read !== null ? usage.input_total - usage.cache_read : null },
    modelVisibleToolBytes: events.filter(event => event.event_type === 'tool.payload.observed').reduce((sum, event) => sum + (event.payload?.model_visible_bytes ?? 0), 0) }
}
