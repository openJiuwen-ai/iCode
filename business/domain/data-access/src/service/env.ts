// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const positiveInteger = (name: string, fallback: number): number => {
  const value = process.env[name]
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`)
  return parsed
}
