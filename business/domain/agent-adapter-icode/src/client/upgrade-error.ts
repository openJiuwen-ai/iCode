// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function upgradeErrorMessage(error: unknown, host?: string, seen = new Set<unknown>()): string {
  const parts: string[] = []
  let value = error
  for (let depth = 0; value !== undefined && depth < 5 && !seen.has(value); depth++) {
    seen.add(value)
    if (!value || typeof value !== 'object') { parts.push(String(value)); break }
    const current = value as Error & { code?: unknown; hostname?: unknown; address?: unknown; port?: unknown; errors?: unknown[] }
    parts.push([current.message || current.name || String(value), ...['code','hostname','address','port'].flatMap(key => {
      const field = current[key as keyof typeof current]; return typeof field === 'string' || typeof field === 'number' ? [`${key}=${field}`] : []
    })].join('; '))
    if (Array.isArray(current.errors)) for (const child of current.errors.slice(0, 3)) { if (seen.size >= 16) break; parts.push(upgradeErrorMessage(child, undefined, seen).slice(0, 200)) }
    value = current.cause
  }
  return `${host ? `host=${host}; ` : ''}${parts.join('; cause: ')}`.slice(0, 2048)
}
