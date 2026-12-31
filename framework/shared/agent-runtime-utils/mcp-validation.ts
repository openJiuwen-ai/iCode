// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { validRange } from 'semver'
import type { McpDistribution } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution-contract'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedMcpFiles, type McpContentMetadata } from './mcp-manifest.js'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key))

export function checkedMcpDistribution(value: unknown): McpDistribution {
  if (!record(value)) throw new Error('MCP 分发信息无效')
  if (value.type === 'npm') {
    if (!exact(value, ['type', 'name', 'version']) || typeof value.name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value.name)
      || typeof value.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value.version)) throw new Error('npm 需要包名和固定版本，例如 @example/mcp、1.2.3')
  } else if (value.type === 'pypi') {
    if (!exact(value, ['type', 'name', 'version', 'entry']) || typeof value.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.name)
      || typeof value.version !== 'string' || !/^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/.test(value.version)
      || typeof value.entry !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(value.entry)) throw new Error('PyPI 需要包名、固定版本和启动命令')
  } else if (value.type === 'bundle') {
    if (!exact(value, ['type', 'format', 'runtime', 'entry', 'digest'], ['platform', 'arch', 'platforms', 'runtimeVersion', 'version']) || !['mcpb', 'zip', 'file'].includes(String(value.format)) || !['node', 'python', 'binary'].includes(String(value.runtime))
      || typeof value.entry !== 'string' || !portableMcpPath(value.entry) || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)
      || value.platform !== undefined && !['win32', 'linux', 'darwin'].includes(String(value.platform)) || value.arch !== undefined && !['x64', 'arm64'].includes(String(value.arch))
      || value.platforms !== undefined && (!Array.isArray(value.platforms) || !value.platforms.length || value.platforms.some(item => !['win32', 'linux', 'darwin'].includes(String(item))))
      || value.runtimeVersion !== undefined && (typeof value.runtimeVersion !== 'string' || !validRange(value.runtimeVersion))
      || value.version !== undefined && (typeof value.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.version))
      || value.runtime === 'binary' && (value.platform === undefined || value.arch === undefined)) throw new Error('程序包需要有效入口；可执行文件还需要操作系统和处理器类型')
  } else throw new Error('首版仅支持 npm、PyPI 和 Node/Python/可执行程序包')
  return value as unknown as McpDistribution
}

export function checkedMcpPublicArgument(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || /(?:^|[=\s])(?:[A-Za-z]:[\\/]|\/|~[\\/])/.test(value)
    || /\$\{(?!(?:parameter|credential):[A-Za-z][A-Za-z0-9_]*\}|bundle:[^}]+\})/.test(value)) throw new Error('启动参数不能包含本机路径或未支持的变量；请使用 ${parameter:名称}')
}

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
