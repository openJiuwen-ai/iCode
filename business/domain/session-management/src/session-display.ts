// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function normalizeAdapterId(raw?: string | null): string {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return 'unknown'
  if (value === 'data-platform' || value === 'chrys') return 'icode'
  if (value === 'claude') return 'claude-code'
  return value.replace(/^agent-adapter-/, '')
}

const ADAPTER_LABELS = new Map([
  ['icode', 'iCode'],
  ['codex', 'Codex'],
  ['claude-code', 'Claude'],
  ['opencode', 'OpenCode'],
  ['agy', 'AGY'],
  ['dsh', 'DSH'],
  ['pi', 'Pi'],
  ['unknown', 'Agent'],
])

export function adapterDisplayLabel(adapterId?: string | null): string {
  const norm = normalizeAdapterId(adapterId)
  return ADAPTER_LABELS.get(norm) ?? norm
}
