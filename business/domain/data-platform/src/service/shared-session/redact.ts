// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export { redactSessionText } from '../../session-redaction.js'

export function normalizeCanonicalAdapterId(raw?: string | null): string {
  const cleaned = (raw ?? '').trim().toLowerCase()
  if (!cleaned) return 'unknown'
  const stripped = cleaned.startsWith('agent-adapter-') ? cleaned.slice('agent-adapter-'.length) : cleaned
  return stripped || 'unknown'
}
