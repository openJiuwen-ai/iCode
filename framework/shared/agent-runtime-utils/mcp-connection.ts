// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { satisfies } from 'semver'
import { delimiter, join } from 'node:path'
import type { ConfigurationDefinition, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { McpContentMetadata, mcpContentStore } from './mcp-content.js'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'

async function requireProgram(command: string): Promise<string> {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const root of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) for (const extension of extensions) {
    const path = join(root, command + extension.toLowerCase())
    try { if ((await stat(path)).isFile()) { await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return path } }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue; throw error }
  }
  throw new Error(`本机未发现 ${command}。请先由管理员准备运行环境，再应用此 MCP；本平台不会自动安装 Node.js、Python 或 uv 等运行环境`)
}

export async function materializeMcp(resource: SharedConfigurationResource, content: ReturnType<typeof mcpContentStore>, checkEnvironment = true, installedFiles?: McpContentMetadata[]): Promise<SharedConfigurationResource> {
  if (resource.payload.kind !== 'mcp' || !resource.payload.distribution) return resource
  const distribution = resource.payload.distribution
  const payload = resource.payload
  let command: string, args: string[] = [], env = { ...payload.env }
  if (distribution.type === 'npm') { command = 'npx'; args = ['--yes', `${distribution.name}@${distribution.version}`] }
  else if (distribution.type === 'pypi') { command = 'uvx'; args = ['--from', `${distribution.name}==${distribution.version}`, distribution.entry] }
  else {
    if (distribution.platform && distribution.platform !== process.platform || distribution.arch && distribution.arch !== process.arch || distribution.platforms && !distribution.platforms.includes(process.platform as 'win32' | 'linux' | 'darwin')) throw new Error(`此 MCP 需要 ${distribution.platforms?.join('/') ?? distribution.platform ?? '任意系统'} / ${distribution.arch ?? '任意处理器'}，与本机不匹配`)
    const files = installedFiles ?? await content.readOriginal(resource)
    const entry = files.find(file => file.path === distribution.entry)
    if (!entry) throw new Error('MCP 程序入口缺失')
    const absolute = (path: string) => { if (!portableMcpPath(path) || !files.some(file => file.path === path || file.path.startsWith(path + '/'))) throw new Error('MCP 引用的包内路径不存在'); return join(content.runtimeDirectory(resource), ...path.split('/')) }
    const expand = (value: string) => value.replace(/\$\{bundle:([^}]+)\}/g, (_, path: string) => absolute(path))
    command = distribution.runtime === 'binary' ? absolute(distribution.entry) : distribution.runtime === 'python' && process.platform === 'win32' ? 'python' : distribution.runtime === 'python' ? 'python3' : 'node'
    if (distribution.runtime === 'binary') {
      if (process.platform !== 'win32') await access(join(installedFiles ? content.runtimeDirectory(resource) : content.originalDirectory(resource), distribution.entry), constants.X_OK)
    } else args.push(absolute(distribution.entry))
    args.push(...(payload.args ?? []).map(expand)); env = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expand(value)]))
    if (distribution.runtime === 'python') env.PYTHONDONTWRITEBYTECODE = '1'
    if (checkEnvironment && distribution.runtime !== 'binary') {
      const interpreter = await requireProgram(command)
      if (distribution.runtimeVersion) {
        const result = await promisify(execFile)(interpreter, ['--version'], { timeout: 5000, maxBuffer: 4096, windowsHide: true })
        const version = /(?:^|\s)v?(\d+\.\d+\.\d+)\b/.exec(result.stdout + result.stderr)?.[1]
        if (!version || !satisfies(version, distribution.runtimeVersion)) throw new Error(`本机 ${command} 版本不符合 ${distribution.runtimeVersion}，请由管理员准备运行环境`)
      }
    }
    return { ...resource, payload: { kind: 'mcp', transport: 'stdio', command, args, env } }
  }
  args.push(...payload.args ?? [])
  if (checkEnvironment) await requireProgram(command)
  const connection: Extract<ConfigurationDefinition['payload'], { kind: 'mcp' }> = { kind: 'mcp', transport: 'stdio', command, args, env }
  return { ...resource, payload: connection }
}
