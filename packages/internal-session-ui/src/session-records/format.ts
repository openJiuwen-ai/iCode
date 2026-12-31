// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { triggerUiDownload } from '@icode-teams/plugin-sdk/ui'

export const composingKey = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229

export const pad2 = (value: number): string => String(value).padStart(2, '0')
export const formatDate = (value: string): string => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}
export const formatTime = (value: string): string => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : `${formatDate(value)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export const download = (name: string, mime: string, text: string): void => {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  try {
    triggerUiDownload(url, name)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export const formatTokens = (tokens?: number): string => {
  if (tokens === undefined) return '—'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return tokens.toLocaleString('en-US')
}
