// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const preparationApproval = {
  default: 'require',
  overrides: { 'mcp.read_fixed_context': 'auto' },
  user_can_override: false,
} as const

export function assertPreparationApproval(value: unknown, role: string): void {
  const record = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item)
  if (!record(value) || value.name !== role || !record(value.approval)) throw new Error('iCode preparation approval policy is unverified')
  const policy = value.approval, overrides = policy.overrides
  if (policy.default !== preparationApproval.default || policy.user_can_override !== false || !record(overrides)
    || Object.keys(overrides).length !== 1 || overrides['mcp.read_fixed_context'] !== 'auto') {
    throw new Error('iCode preparation approval policy is unverified')
  }
}
