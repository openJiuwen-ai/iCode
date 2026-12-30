// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { validRange } from 'semver'
import { portableMcpPath } from './mcp-path.js'

import type { McpDistribution } from './mcp-distribution-contract.js'
export type { McpDistribution } from './mcp-distribution-contract.js'

export const mcpContentMaximumBytes = 128 * 1024 * 1024
export const mcpArchiveMaximumBytes = 96 * 1024 * 1024
export const mcpMaximumFiles = 20_000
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

export function mcpDistributionRequirement(value: McpDistribution): string {
  if (value.type === 'npm') return '需要本机 Node.js / npx；Agent 首次运行时可能联网下载 npm 包及其依赖'
  if (value.type === 'pypi') return '需要本机 uv / uvx；Agent 首次运行时可能联网下载 PyPI 包及其依赖'
  const version = value.runtimeVersion ? ' ' + value.runtimeVersion : ''
  const platforms = value.platforms ? '；适用系统：' + value.platforms.join(' / ') : value.platform ? '；适用系统：' + value.platform : ''
  return (value.runtime === 'node' ? `需要本机 Node.js${version}；程序依赖须已包含在包中` : value.runtime === 'python' ? `需要本机 Python${version}；程序依赖须已包含在包中或由管理员准备` : `需要 ${value.platform} / ${value.arch}`) + platforms
}
