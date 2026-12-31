// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { settleUnusedMcpWrite, type McpWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export const revokeMcpWrite = (dataDir: string, write: McpWrite, release: () => Promise<void>, prepared: boolean) =>
  settleUnusedMcpWrite(dataDir, write.binding, write.operationId, acquireFileLock, prepared, release)
export { inspectMcpOwnership, planMcpOwnership, issueMcpPermit, type McpObservation, type McpWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export async function withMcpOperation<T>(dataDir: string, operationId: string, work: () => Promise<T>) {
  if (!/^[a-f0-9]{32}$/.test(operationId)) throw new Error('MCP 操作编号无效')
  const slot = parseInt(operationId.slice(0, 2), 16) % 64
  const release = await acquireFileLock(join(dataDir, 'mcp-operation-' + slot + '.lock'), { waitMs: 8000 })
  try { return await work() } finally { await release() }
}
