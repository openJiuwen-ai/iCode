// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'

export async function requireMcpLifecycle(call: CallClientPlugin | undefined) {
  if (!call) throw new Error('Agent 管理不可用，请先升级后再写入程序型 MCP')
  const capability = await call('agent-management', { action: 'resource.mcp.capability' }) as { mcpDistributionContractVersion?: unknown }
  if (capability?.mcpDistributionContractVersion !== 3) throw new Error('请先升级 Agent 管理至 MCP 生命周期合同 3，再写入程序型 MCP')
}
