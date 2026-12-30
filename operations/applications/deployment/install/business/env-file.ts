// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function stackValues(source: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of source.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (!match || Object.hasOwn(values, match[1]) || /[\0\r\n]/.test(match[2])) throw new Error('invalid or duplicate business stack entry')
    values[match[1]] = match[2]
  }
  return values
}
