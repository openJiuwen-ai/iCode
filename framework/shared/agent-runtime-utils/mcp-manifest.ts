// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { mcpMaximumFiles } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import { readSkillFile } from './skill-file-snapshot.js'

export interface McpContentFile { path: string; sha256: string; executable?: boolean; content: string }
export type McpContentMetadata = Pick<McpContentFile, 'path' | 'sha256' | 'executable'>
export const mcpFileMetadataMaximumBytes = 2 * 1024 * 1024
export const mcpContentDigest = (files: McpContentMetadata[]) => createHash('sha256').update(JSON.stringify(files.map(file => ({ path: file.path, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0))).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/

export function checkedMcpFiles(files: McpContentMetadata[], expectedDigest: string): void {
  if (!Array.isArray(files) || !files.length || files.length > mcpMaximumFiles) throw new Error('MCP 程序包文件数量无效')
  const paths = new Set<string>()
  for (const file of files) {
    if (!file || Object.keys(file).some(key => !['path', 'sha256', 'executable', 'content'].includes(key)) || !portableMcpPath(file.path) || !digestPattern.test(file.sha256) || file.executable !== undefined && typeof file.executable !== 'boolean' || paths.has(file.path.toLowerCase())) throw new Error('MCP 文件路径、大小写或摘要冲突')
    paths.add(file.path.toLowerCase())
  }
  if (Buffer.byteLength(JSON.stringify(files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable === undefined ? {} : { executable }) })))) > mcpFileMetadataMaximumBytes) throw new Error('MCP 文件清单超过共享上限，请减少文件或缩短路径')
  for (const path of paths) {
    const parts = path.split('/')
    for (let index = 1; index < parts.length; index++) if (paths.has(parts.slice(0, index).join('/'))) throw new Error('MCP 文件与目录冲突')
  }
  if (mcpContentDigest(files) !== expectedDigest) throw new Error('MCP 程序包摘要不一致')
}

export async function slotManifest(slot: string, digest: string) {
  const { bytes } = await readSkillFile(join(slot, 'manifest.json'), mcpFileMetadataMaximumBytes + 1024)
  const value = JSON.parse(bytes.toString('utf8'))
  if (!value || value.version !== 2 || value.historyComplete !== true || Object.keys(value).sort().join(',') !== 'digest,files,historyComplete,version'
    || value.digest !== digest || !Array.isArray(value.files) || value.files.some((file: McpContentMetadata) => !file || Object.keys(file).some(key => !['path', 'sha256', 'executable'].includes(key)))) throw new Error('MCP 文件清单归属不符')
  checkedMcpFiles(value.files, digest)
  return value as { version: 2; historyComplete: true; digest: string; files: McpContentMetadata[] }
}
