// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface AcmeConnectorStatus {
  connectorId: string
  instance: string
  configured: boolean
  checkpointCount: number
  checkedAt: string
}

export type AcmeClientRequest = {
  action: 'acme.status'
}

export function isAcmeClientRequest(value: unknown): value is AcmeClientRequest {
  return Boolean(value && typeof value === 'object' && (value as { action?: unknown }).action === 'acme.status')
}
