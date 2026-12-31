// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const formatTime = (value: string | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '—'
export const errorMessage = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.includes('observation storage unavailable')
    ? '观测存储不可用；这不是空结果，请稍后重试'
    : text
}
