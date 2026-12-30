// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { McpTargetIdentity } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedMcpTargetIdentity } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export async function mcpTargetIdentity(item: SessionInstance, invoke: (command: Record<string, unknown>) => Promise<unknown>): Promise<McpTargetIdentity> {
  const scope = await invoke({ action: 'configuration.application', operation: 'reference-scope', referenceVersion: 2 }) as { referenceVersion?: unknown; source?: unknown; root?: unknown }
  if (scope?.referenceVersion !== 2 || !['configRoot', 'mcpFile'].includes(String(scope.source))) throw new Error('MCP 目标核对需要升级配套适配器，不能借用当前安装目录推断')
  return checkedMcpTargetIdentity({ adapterId: item.owner.adapterId, instanceId: item.owner.instanceId, source: scope.source, root: scope.root })
}
