// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

type Invoke = (command: Record<string, unknown>) => Promise<unknown>
const incomplete = () => new Error('MCP 原生清单不完整、超过核对上限或提供方版本不符，不能确认条目或程序使用已消失；应用关系及文件保护继续保留')

async function readReceipt(invoke: Invoke) {
  const value = await invoke({ action: 'configuration.application', operation: 'list', category: 'mcp', referenceVersion: 2 }) as { referenceVersion?: unknown; resources?: unknown; complete?: unknown; diagnostics?: unknown }
  const resources = value?.resources
  if (value?.referenceVersion !== 2 || typeof value.complete !== 'boolean' || !Array.isArray(resources) || resources.length > 500 || !Array.isArray(value.diagnostics)
    || resources.some(row => !row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string' || typeof row.scope !== 'string')
    || new Set(resources.map(row => row.id)).size !== resources.length) throw incomplete()
  return { resources: resources as ConfigurationResource[], complete: value.complete && value.diagnostics.length === 0 }
}

export async function findMcpCancellationTarget(invoke: Invoke, nativeId: string): Promise<ConfigurationResource | undefined> {
  const receipt = await readReceipt(invoke), native = receipt.resources.find(row => row.id === nativeId)
  if (!native && !receipt.complete) throw incomplete()
  return native
}
