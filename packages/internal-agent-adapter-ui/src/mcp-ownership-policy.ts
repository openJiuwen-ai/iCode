// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function mcpTargetPolicy(previous: Record<string, unknown> | undefined, connection: Record<string, unknown>, keep: string[], replace: string[]) {
  const known = new Set([...keep, ...replace])
  const obsolete = new Set(['trust', 'autoApprove', 'alwaysAllow', 'auto_approve', 'auto_approve_tools', 'always_allow', 'approval_mode'])
  if (Object.keys(previous ?? {}).some(key => !known.has(key) && !obsolete.has(key)) || Object.keys(connection).some(key => !known.has(key))) {
    throw new Error('此连接含无法安全替换的原生扩展，请在 Agent 原生配置中核对')
  }
  return Object.fromEntries(Object.entries(previous ?? {}).filter(([key]) => keep.includes(key)))
}
