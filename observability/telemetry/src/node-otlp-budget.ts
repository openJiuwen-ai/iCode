// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const nodeOtlpWindow = { limit: 120, windowMs: 60_000 } as const

export function createNodeOtlpBudget(now = () => performance.now()) {
  const sent: Array<{ at: number; entry: boolean }> = []
  const generalLimit = nodeOtlpWindow.limit - 12
  let general = 0
  let blockedUntil = 0
  let rejection = ''
  const recent = () => {
    const cutoff = now() - nodeOtlpWindow.windowMs
    while (sent.length && sent[0]!.at <= cutoff) {
      if (!sent.shift()!.entry) general--
    }
    return sent.length
  }
  return {
    collectionMs: () => recent() >= nodeOtlpWindow.limit / 3 ? 1250 : 25,
    admit(entry = false): string | undefined {
      if (now() < blockedUntil) return `Control OTLP paused after ${rejection}`
      if (recent() >= nodeOtlpWindow.limit) return 'Control OTLP node request budget exhausted'
      if (!entry && general >= generalLimit) return 'Control OTLP general request budget exhausted'
      sent.push({ at: now(), entry })
      if (!entry) general++
    },
    rejected(status: unknown, retryAfter?: string | null) {
      const retryable = status instanceof Error && status.name === 'OTLPExporterError'
        && status.message === 'Export failed with retryable status'
      if (!retryable && status !== 401 && status !== 429) return
      const delay = status === 429 && retryAfter && /^\d+$/.test(retryAfter)
        ? Math.min(300_000, Math.max(1000, Number(retryAfter) * 1000)) : nodeOtlpWindow.windowMs
      if (now() + delay >= blockedUntil) {
        rejection = retryable ? 'retryable OTLP response' : `HTTP ${status}`
        blockedUntil = now() + delay
      }
    },
  }
}
