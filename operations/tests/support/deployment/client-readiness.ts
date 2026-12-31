// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function coreReadinessResponse(status: number, body: unknown): { components: Array<{ id: string; health: string }> } | undefined {
  if (status === 503 && body !== null && typeof body === 'object'
    && Object.keys(body).sort().join(',') === 'code,error'
    && (body as { code?: unknown }).code === 'core-starting'
    && (body as { error?: unknown }).error === 'Core is starting and initializing plugins') return undefined
  if (status !== 200) throw new Error(`Core readiness HTTP ${status}: ${JSON.stringify(body)}`)
  if (!body || typeof body !== 'object' || !('businessReady' in body) || typeof body.businessReady !== 'boolean'
    || !('components' in body) || !Array.isArray(body.components)
    || body.components.some(component => !component || typeof component.id !== 'string' || typeof component.health !== 'string')) {
    throw new Error('invalid Core readiness response')
  }
  if (!body.businessReady) return undefined
  return body as { components: Array<{ id: string; health: string }> }
}
