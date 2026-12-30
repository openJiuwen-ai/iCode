// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'
import { isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { AgentFilesRuntime } from '@icode-teams/plugin-sdk/node/configuration-files'
import { openCodeVersionDialect } from './configuration-contract.js'
import { executeOpenCode, openCodeEnvironmentValue, OpenCodeLaunchError, resolveOpenCodeEntry as resolveEntry, resolveOpenCodeLaunch, type OpenCodeLaunch } from './launch.js'

export const openCodeCommand = (environment: NodeJS.ProcessEnv = process.env) => openCodeEnvironmentValue(environment, 'ICODE_OPENCODE_COMMAND') ?? 'opencode'
export function resolveOpenCodeEntry(command = openCodeCommand(), environment: NodeJS.ProcessEnv = process.env) {
  return resolveEntry(command, environment)
}
export function openCodeDefaultConfigRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const explicit = openCodeEnvironmentValue(environment, 'OPENCODE_CONFIG_DIR')?.trim()
  if (explicit && isAbsolute(explicit)) return explicit
  const xdg = openCodeEnvironmentValue(environment, 'XDG_CONFIG_HOME')?.trim()
  if (xdg && isAbsolute(xdg)) return join(xdg, 'opencode')
  const home = (process.platform === 'win32' ? openCodeEnvironmentValue(environment, 'USERPROFILE') : openCodeEnvironmentValue(environment, 'HOME')) || homedir()
  return join(home, '.config', 'opencode')
}
const environmentRetry = () => process.platform === 'win32' ? '修改后重新查找。' : '修改后重启 Teams，再重新查找。'

function launchFailure(entry: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') return `无法访问 OpenCode 启动入口：${entry}。请检查文件访问和执行权限。`
  if (error instanceof OpenCodeLaunchError) {
    if (error.reason === 'missing-node') return `OpenCode 入口需要 Node.js，但未找到 node.exe：${entry}。未安装请先安装 Node.js；已安装请将 Node 安装目录加入 PATH。${environmentRetry()}`
    if (error.reason === 'unsupported-shim') return `OpenCode 启动脚本格式不受支持：${entry}。请使用标准 npm 安装生成的 .cmd 入口或原生可执行文件。`
    return `OpenCode 启动入口与安装包信息不一致：${entry}。请通过原安装渠道修复安装。`
  }
  if (code === 'ENOENT') return `OpenCode 安装文件缺失：${entry}。请通过原安装渠道修复安装。`
  if (error instanceof SyntaxError) return `OpenCode 安装包信息格式无效：${entry}。请通过原安装渠道修复安装。`
  return `OpenCode 启动入口校验失败：${entry}。`
}

export async function probeOpenCode(environment: NodeJS.ProcessEnv = process.env): Promise<{provider: AgentToolState; entry?: string; target?: string; launch?: OpenCodeLaunch; configRoot?: string}> {
  const command = openCodeCommand(environment)
  const base = { id: 'opencode', name: 'OpenCode', icon: 'terminal', capabilities: ['agent.run', 'project.edit'] }
  const failure = (phase: string, error: unknown) => `OpenCode ${phase} failed (${(error as NodeJS.ErrnoException)?.code ?? (error instanceof OpenCodeLaunchError ? error.reason : 'invalid entry')}): ${error instanceof Error ? error.message : String(error)}`
  let resolved: Awaited<ReturnType<typeof resolveOpenCodeEntry>>
  try { resolved = await resolveOpenCodeEntry(command, environment) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const hint = openCodeEnvironmentValue(environment, 'ICODE_OPENCODE_COMMAND') !== undefined
        ? `未找到 ICODE_OPENCODE_COMMAND 指定的 OpenCode 入口：${command}。请更正入口完整路径，或移除该变量后通过 PATH 查找。`
        : '未找到 OpenCode。未安装请先安装；已安装可将安装目录加入 PATH，或通过 ICODE_OPENCODE_COMMAND 指定入口完整路径。'
      return {provider:{...base,detected:false,health:'unavailable',lastError:hint + environmentRetry()}}
    }
    return {provider:{...base,detected:true,health:'critical',lastError:`${launchFailure(command, error)}详情：${failure('entry resolution', error)}`}}
  }
  let launch: OpenCodeLaunch
  try { launch = await resolveOpenCodeLaunch(resolved.entry, resolved.target, environment) }
  catch (error) { return {...resolved,provider:{...base,detected:true,health:'critical',lastError:`${launchFailure(resolved.entry, error)}详情：${failure('launcher resolution',error)}`}} }
  const provider = await new CommandAgentToolProvider({ ...base, command: launch.command, args: launch.args, environment, execute: executeOpenCode }).probe()
  if (provider.health !== 'healthy') return { ...resolved, launch, provider: {...provider, detected: true, health: 'critical', lastError: `OpenCode 启动或版本检测失败：${resolved.entry}。请检查下方错误；若选错了安装，可通过 ICODE_OPENCODE_COMMAND 指定正确入口。详情：OpenCode version probe failed: ${provider.lastError}`} }
  if (!provider.version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(provider.version)) return { ...resolved, launch, provider: { ...provider, health: 'critical', lastError: `OpenCode 未返回有效版本：${resolved.entry}。请确认该入口属于 OpenCode 且安装完整。详情：CLI did not report a native version` } }
  if (isVerifiedOpenCodeVersion(provider.version)) provider.capabilities.push('agent.files')
  if ((await resolveOpenCodeLaunch(resolved.entry, await realpath(resolved.entry), environment)).binding !== launch.binding) throw new Error('OpenCode installation changed during version probe')
  return { provider, ...resolved, launch, configRoot: openCodeDefaultConfigRoot(environment) }
}
export interface OpenCodeFileInspection extends Omit<AgentFilesRuntime, 'target'> {
  entry: string
  entryTarget: string
  launch: OpenCodeLaunch
  launchBinding: string
}
export async function inspectOpenCodeFiles(environment: NodeJS.ProcessEnv = process.env, { nativeRoles = true, initial }: { nativeRoles?: boolean; initial?: OpenCodeFileInspection } = {}): Promise<OpenCodeFileInspection> {
  const identity = initial ? { entry: initial.entry, target: initial.entryTarget, launch: initial.launch, provider: { health: 'healthy', version: initial.version, lastError: undefined } } : await probeOpenCode(environment)
  if (identity.provider.health !== 'healthy' || !identity.entry || !identity.launch) throw new Error(identity.provider.lastError ?? 'OpenCode is unavailable')
  const launch = identity.launch
  const version = identity.provider.version
  if (!version) throw new Error('OpenCode did not report a native version')
  const options = { timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true, env: environment }
  const run = async (args: string[], phase: string, cwd?: string, maxBuffer=512*1024) => {
    if ((await resolveOpenCodeLaunch(identity.entry!, await realpath(identity.entry!), environment)).binding !== launch.binding) throw new Error('OpenCode installation changed before configuration query')
    try {return await executeOpenCode(launch.command,[...launch.args,...args],{...options,cwd,maxBuffer})}
    catch(error){const failure=error as NodeJS.ErrnoException & {killed?:boolean;signal?:string};throw new Error(`OpenCode ${version}: ${phase} ${failure.killed?'timed out':`failed (${failure.code??failure.signal??'process error'})`}`)}
  }
  const parsed = (stdout: string, phase: string): unknown => {
    try {return JSON.parse(stdout)} catch{throw new Error(`OpenCode ${version}: ${phase} returned invalid JSON`)}
  }
  const root = initial ? initial.root : (await run(['debug', 'paths'],'configuration paths')).stdout.match(/^config\s+(.+)$/m)?.[1].trim()
  if (!root || !isAbsolute(root) || !identity.provider.version) throw new Error('OpenCode did not report a native version and absolute user configuration path')
  if (!await checkedDirectory(root)) throw new Error('OpenCode user configuration directory is unavailable')
  const configContent = openCodeEnvironmentValue(environment, 'OPENCODE_CONFIG_CONTENT')
  const configDir = openCodeEnvironmentValue(environment, 'OPENCODE_CONFIG_DIR')
  const configFile = openCodeEnvironmentValue(environment, 'OPENCODE_CONFIG')
  if (configContent?.trim()) throw new Error(`OpenCode ${version}: inline configuration is outside the user-file editor scope`)
  if (configDir && (!isAbsolute(configDir) || relative(await realpath(root),await realpath(configDir))!=='')) throw new Error(`OpenCode ${version}: OPENCODE_CONFIG_DIR is outside the user config directory`)
  if (configFile && !['opencode.json','opencode.jsonc'].some(name=>relative(join(root,name),resolve(root,configFile))==='')) throw new Error(`OpenCode ${version}: OPENCODE_CONFIG is not a supported user configuration source`)
  let nativeRoleRows: Array<Record<string, unknown>> | undefined
  const contract=openCodeVersionDialect(version)
  if (nativeRoles && contract==='opencode-v2') {
    const configuration = await run(['debug', 'config'],'native configuration',root)
    const entries = parsed(configuration.stdout,'native configuration')
    if (!Array.isArray(entries) || entries.some(entry=>!object(entry)||typeof entry.path!=='string'||!isAbsolute(entry.path))) throw new Error(`OpenCode ${version}: native configuration does not match the source-list contract`)
    const actualRoot = await realpath(root)
    for(const entry of entries as Array<{path:string}>){
      const path=relative(root,entry.path)
      if(path==='..'||path.startsWith('..'+sep)||isAbsolute(path))throw new Error(`OpenCode ${version}: native inspection includes a source outside the user config directory`)
      const source = await lstat(entry.path)
      const actualPath = await realpath(entry.path)
      const target = source.isSymbolicLink() ? await stat(actualPath) : source
      if (!target.isFile() && !target.isDirectory()) throw new Error(`OpenCode ${version}: native inspection includes an unsupported source type`)
      const actual=relative(actualRoot,actualPath)
      if(actual==='..'||actual.startsWith('..'+sep)||isAbsolute(actual))throw new Error(`OpenCode ${version}: native inspection includes a linked source outside the user config directory`)
    }
    const agents=await run(['debug','agents'],'native Agent query',root,1024*1024),rows=parsed(agents.stdout,'native Agent query')
    if(!Array.isArray(rows)||rows.some(role=>!object(role)||typeof role.id!=='string'||!['primary','subagent','all'].includes(String(role.mode))))throw new Error(`OpenCode ${version}: native Agent query does not match the role-list contract`)
    nativeRoleRows=rows as Array<Record<string,unknown>>
  }
  const latest = await probeOpenCode(environment)
  if (latest.entry !== identity.entry || latest.target !== identity.target || latest.launch?.binding !== launch.binding || latest.provider.version !== identity.provider.version || latest.provider.health !== 'healthy') throw new Error('OpenCode installation changed during inspection')
  return { root, version: identity.provider.version, entry: identity.entry, entryTarget: identity.target!, launch, launchBinding: launch.binding, ...(nativeRoleRows ? { nativeRoles: nativeRoleRows } : {}) }
}
