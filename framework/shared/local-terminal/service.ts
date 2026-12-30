// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { macTerminals, terminalPreference, chooseMacDirectory } from './mac.js'
import { chooseLinuxDirectory, chooseWindowsDirectory } from './directory-picker.js'
import { discoverDesktopTerminals, otherTerminalIds } from './platform.js'
import { readTerminalPreference, writeTerminalPreference } from './preferences.js'
import { launchCliTerminal, checkedUnsetEnvironment } from './launch.js'
import { resolveClientEnvironment } from './windows-environment.js'
import { remoteLaunchEnvironment } from './remote-tools.js'
import type { AgentInvocation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { headlessLinuxLaunchMessage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import { getActiveRemoteDesktop, type RemoteDesktopCapabilities } from '../plugin-contracts/remote-delegation.js'

async function terminalDiscoveryEnvironment(
  platform: NodeJS.Platform,
  resolveEnvironment: typeof resolveClientEnvironment = resolveClientEnvironment,
): Promise<NodeJS.ProcessEnv> {
  return platform === 'win32' && process.platform === 'win32'
    ? await resolveEnvironment()
    : process.env
}

export async function localTerminalContext(dataDir: string, platform: NodeJS.Platform = process.platform, remoteDesktop: RemoteDesktopCapabilities | undefined = getActiveRemoteDesktop(), resolveEnvironment?: typeof resolveClientEnvironment, captureDesktopTerminals?: (terminals: Awaited<ReturnType<typeof discoverDesktopTerminals>>) => void): Promise<{
  cwd: string
  hostname: string
  user: string
  platform: NodeJS.Platform
  filePickerAvailable: boolean
  mode: 'terminal' | 'instructions'
  terminals: Array<{ id: string; name: string }>
  selectedTerminal?: string
  terminalError?: string
  directoryPickerAvailable: boolean
  desktopAttached?: boolean
  endpointId?: string
}> {
  if (remoteDesktop) {
    const desktop = await remoteDesktop.listTerminals()
    const terminals = desktop.terminals.map(({ id, name }) => ({
      id,
      name: name.endsWith(' (SSH)') ? name : `${name} (SSH)`,
    }))
    const terminalError = desktop.terminalError
      ?? (terminals.length === 0 ? '本地桌面端未检测到可用图形终端，请按启动指引手动运行。' : undefined)
    return {
      cwd: homedir(),
      hostname: hostname(),
      user: userInfo().username,
      platform,
      filePickerAvailable: false,
      mode: terminals.length > 0 ? 'terminal' as const : 'instructions' as const,
      terminals,
      ...(desktop.selectedTerminal ? { selectedTerminal: desktop.selectedTerminal } : {}),
      ...(terminalError ? { terminalError } : {}),
      directoryPickerAvailable: true,
      desktopAttached: true,
      endpointId: remoteDesktop.endpointId,
    }
  }
  let terminals: Array<{ id: string; name: string }>
  let selectedTerminal: string | undefined, terminalError: string | undefined
  if (platform === 'darwin') {
    terminals = (await macTerminals()).map(({ id, name }) => ({ id, name }))
    try { selectedTerminal = await terminalPreference(dataDir) }
    catch (error) { terminalError = `终端偏好读取失败，请重新选择：${error instanceof Error ? error.message : String(error)}` }
    if (!terminalError && !terminals.some(item => item.id === selectedTerminal)) terminalError = '所选终端不可用，请重新选择终端。'
  } else {
    try {
      const environment = await terminalDiscoveryEnvironment(platform, resolveEnvironment)
      const discovered = await discoverDesktopTerminals(platform, environment)
      captureDesktopTerminals?.(discovered)
      terminals = discovered.map(({ id, name }) => ({ id, name }))
    }
    catch (error) { terminals = []; terminalError = `终端发现失败，请按启动指引手动运行：${error instanceof Error ? error.message : String(error)}` }
    try { selectedTerminal = await readTerminalPreference(dataDir, terminals[0]?.id, otherTerminalIds) }
    catch (error) { terminalError ??= `终端偏好读取失败，请重新选择：${error instanceof Error ? error.message : String(error)}` }
    if (!terminalError && selectedTerminal && !terminals.some(item => item.id === selectedTerminal)) terminalError = '所选终端不可用，请重新选择终端。'
  }
  return { cwd: homedir(), hostname: hostname(), user: userInfo().username, platform, filePickerAvailable:platform==='win32'||platform==='darwin', mode: terminals.length ? 'terminal' as const : 'instructions' as const, terminals, selectedTerminal, ...(terminalError ? { terminalError } : {}), directoryPickerAvailable: platform === 'darwin' || platform === 'win32' }
}
export async function selectLocalTerminal(dataDir: string, id: string, platform: NodeJS.Platform = process.platform, remoteDesktop: RemoteDesktopCapabilities | undefined = getActiveRemoteDesktop(), resolveEnvironment?: typeof resolveClientEnvironment) {
  if (remoteDesktop) {
    await remoteDesktop.selectTerminal(id)
    return
  }
  const terminals = platform === 'darwin' ? await macTerminals() : await discoverDesktopTerminals(platform, await terminalDiscoveryEnvironment(platform, resolveEnvironment))
  if (!terminals.some(item => item.id === id)) throw new Error('Selected terminal is unavailable')
  await writeTerminalPreference(dataDir, id)
}
export async function chooseLocalDirectory(cwd: string, remoteDesktop: RemoteDesktopCapabilities | undefined = getActiveRemoteDesktop()) {
  if (remoteDesktop) {
    const selected = await remoteDesktop.chooseDirectory(cwd)
    if (selected === undefined) return { cancelled: true }
    if (!isAbsolute(selected) || !(await stat(selected)).isDirectory()) {
      throw new Error('远端目录选择器未返回有效目录')
    }
    return { cancelled: false, cwd: selected }
  }
  if (process.platform === 'darwin') return await chooseMacDirectory(cwd)
  if (process.platform === 'win32') return await chooseWindowsDirectory(cwd)
  if (process.platform === 'linux') return await chooseLinuxDirectory(cwd)
  throw new Error('当前系统的目录选择器尚未适配，可直接填写绝对路径')
}
function filterVisibleEnvironment(environment: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment ?? {}).filter(([key]) => !(key.startsWith('ICODE_TEAMS_') && /(?:TOKEN|SECRET|PASSWORD|KEY)/i.test(key))),
  )
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const REMOTE_RECEIPT_WRITER = `const fs=require('node:fs');const p=process.argv[1];const t=p+'.'+process.pid;const f=fs.openSync(t,'wx',0o600);try{fs.writeFileSync(f,JSON.stringify({pid:Number(process.argv[2]),state:process.argv[3],...(process.argv[4]===undefined?{}:{exitCode:Number(process.argv[4])})}));fs.fsyncSync(f)}finally{fs.closeSync(f)}fs.renameSync(t,p)`

export async function startLocalTerminal(invocation: AgentInvocation, options: { dataDir: string; cwd: string; terminal?: string; receiptPath?: string; toolName?: string; remoteDesktop?: RemoteDesktopCapabilities; resolveEnvironment?: typeof resolveClientEnvironment }, platform: NodeJS.Platform = process.platform): Promise<{ message: string } | { message: string; instructions: string }> {
  const unset = checkedUnsetEnvironment(invocation.unsetEnvironment)
  if (!isAbsolute(options.cwd) || !(await stat(options.cwd)).isDirectory()) throw new Error('工作目录必须是有效的绝对路径')
  const remoteDesktop = options.remoteDesktop ?? getActiveRemoteDesktop()
  if (remoteDesktop) {
    if (typeof invocation.command !== 'string' || !invocation.command.trim() || invocation.command.includes('\0')) throw new Error('Agent command is invalid')
    if (invocation.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Agent argument is invalid')
    if (options.receiptPath && (!isAbsolute(options.receiptPath) || options.receiptPath.includes('\0'))) throw new Error('Terminal receipt path must be absolute')
    const scripts = join(options.dataDir, 'launch')
    await mkdir(scripts, { recursive: true, mode: 0o700 })
    const script = join(scripts, `remote-agent-${randomUUID()}.sh`)
    const environment = Object.entries(remoteLaunchEnvironment(invocation.environment, unset)).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Agent environment name is invalid')
      if (typeof value !== 'string' || value.includes('\0')) throw new Error('Agent environment value is invalid')
      return `export ${key}=${shQuote(value)}`
    }).join('\n')
    const receipt = options.receiptPath
      ? [process.execPath, '-e', REMOTE_RECEIPT_WRITER, options.receiptPath].map(shQuote).join(' ') + ' "$$"'
      : undefined
    const body = [
      '#!/bin/sh',
      `rm -f ${shQuote(script)}`,
      'unset NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE',
      ...(unset.length ? [`unset ${unset.join(' ')}`] : []),
      ...(environment ? [environment] : []),
      `cd ${shQuote(options.cwd)} || exit 1`,
      ...(receipt
        ? [
            `${receipt} started || exit 1`,
            [invocation.command, ...invocation.args].map(shQuote).join(' '),
            'agentExitCode=$?',
            `${receipt} exited "$agentExitCode"`,
            'exit $agentExitCode',
          ]
        : [
            `exec ${[invocation.command, ...invocation.args].map(shQuote).join(' ')}`,
          ]),
      '',
    ].join('\n')
    await writeFile(script, body, { mode: 0o700, flag: 'wx' })
    const selectedTerminal = options.terminal?.trim() || undefined
    let result: { launched: boolean; commandLine?: string; message?: string }
    try {
      result = await remoteDesktop.launchTerminal({
        cwd: options.cwd,
        command: '/bin/sh',
        args: [script],
        ...(options.toolName ? { toolName: options.toolName } : {}),
        ...(selectedTerminal ? { terminal: selectedTerminal } : {}),
      })
    } catch (error) {
      await rm(script, { force: true })
      throw error
    }
    if (!result.launched) {
      await rm(script, { force: true })
      throw new Error(result.message ?? '本地桌面端未能拉起远端终端')
    }
    const message = result.message ?? '已请求在本地桌面端终端启动当前 Agent。'
    if (result.commandLine) return { message, instructions: result.commandLine }
    return { message }
  }
  const refreshWindows = platform === 'win32' && process.platform === 'win32'
  let resolvedWindowsEnvironment: Promise<Record<string, string>> | undefined
  const sharedResolveEnvironment: typeof resolveClientEnvironment | undefined = refreshWindows
    ? () => (resolvedWindowsEnvironment ??= (options.resolveEnvironment ?? resolveClientEnvironment)())
    : options.resolveEnvironment
  let discoveredDesktopTerminals: Awaited<ReturnType<typeof discoverDesktopTerminals>> | undefined
  const context = await localTerminalContext(options.dataDir, platform, undefined, sharedResolveEnvironment, terminals => { discoveredDesktopTerminals = terminals })
  if (context.terminalError) throw new Error(context.terminalError)
  const terminal = options.terminal ?? context.selectedTerminal
  if (context.mode === 'instructions') {
    const visibleEnvironment = filterVisibleEnvironment(invocation.environment)
    const guide = (message: string, instructions: string): { message: string; instructions: string } => ({ message, instructions })
    if (platform === 'win32') {
      const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
      const assignments = [...unset.map(key => `$env:${key}=$null`), ...Object.entries(visibleEnvironment).map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid Agent environment name')
        return `$env:${key}=${quote(value!)}`
      })]
      return guide(`请在 ${context.hostname} 上以 ${context.user} 打开 PowerShell 运行以下命令。`, `Set-Location -LiteralPath ${quote(options.cwd)}\n${assignments.join('\n')}${assignments.length ? '\n' : ''}& ${[invocation.command, ...invocation.args].map(quote).join(' ')}`)
    }
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const assignments = Object.entries(visibleEnvironment).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid Agent environment name')
      return `${key}=${quote(value)}`
    })
    const environment = [...unset.map(key => `-u ${key}`), ...assignments]
    return guide(
      platform === 'linux'
        ? headlessLinuxLaunchMessage(context.hostname, context.user, options.toolName)
        : `请在 ${context.hostname} 上以 ${context.user} 打开终端运行以下命令。`,
      `cd ${quote(options.cwd)} && ${environment.length ? 'env ' + environment.join(' ') + ' ' : ''}${[invocation.command, ...invocation.args].map(quote).join(' ')}`,
    )
  }
  if (!context.terminals.some(item => item.id === terminal)) throw new Error('所选终端不可用，请重新选择')
  await launchCliTerminal({ entry: invocation.command, args: invocation.args, environment: invocation.environment, unsetEnvironment:unset, cwd: options.cwd, terminal, dataDir: options.dataDir, receiptPath: options.receiptPath, platform, ...(sharedResolveEnvironment ? { resolveEnvironment: sharedResolveEnvironment } : {}), ...(discoveredDesktopTerminals ? { desktopTerminals: async () => discoveredDesktopTerminals! } : {}) })
  return { message: '已请求在所选终端启动当前 Agent。' }
}
