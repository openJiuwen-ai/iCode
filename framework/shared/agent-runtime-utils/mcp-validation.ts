// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedMcpDistribution, checkedMcpPublicArgument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedMcpFiles, type McpContentMetadata } from './mcp-manifest.js'

export function validateMcpPayload(payload: Extract<ConfigurationDefinition['payload'], { kind: 'mcp' }>, files?: McpContentMetadata[]): void {
  if (!payload.distribution) return
  const distribution = checkedMcpDistribution(payload.distribution)
  if ((payload.args?.length ?? 0) > 256 || Object.keys(payload.env ?? {}).length > 128 || Buffer.byteLength(JSON.stringify(payload)) > 256 * 1024) throw new Error('MCP 连接描述超过大小限制')
  if (payload.transport !== 'stdio' || payload.url !== undefined || payload.headers !== undefined) throw new Error('程序型 MCP 必须使用 stdio')
  const command = distribution.type === 'npm' ? 'npx' : distribution.type === 'pypi' ? 'uvx' : distribution.runtime === 'binary' ? 'bundle' : distribution.runtime
  if (payload.command !== command) throw new Error('MCP 启动命令与分发形式不一致')
  for (const arg of payload.args ?? []) checkedMcpPublicArgument(arg)
  for (const value of [...payload.args ?? [], ...Object.values(payload.env ?? {})]) for (const match of value.matchAll(/\$\{bundle:([^}]+)\}/g)) {
    if (distribution.type !== 'bundle' || !portableMcpPath(match[1]!) || files && !files.some(file => file.path === match[1] || file.path.startsWith(match[1]! + '/'))) throw new Error('MCP 引用的包内路径不存在')
  }
  if (distribution.type === 'bundle') {
    if (files) { checkedMcpFiles(files, distribution.digest); if (!files.some(file => file.path === distribution.entry)) throw new Error('MCP 程序入口不在包内') }
  } else if (files?.length) throw new Error('包仓库引用不能附带程序文件')
}
