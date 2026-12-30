// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, readdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { focusWindowsTerminalProcess } from '@icode-teams/plugin-sdk/node/local-terminal'
import { processAlive, readWindowsProcessSnapshot, windowsProcessDescendsFrom } from '../../domain/agent-adapter-icode/src/client/session-terminal.js'

export interface WindowsCrossPrivilegeResult {
  rawKillCode: string
  alive: boolean
  launcherAlive: boolean
  descends: boolean
  focus: 'focused' | 'manual'
}

export interface WindowsTerminalElevatedLaunchResult extends WindowsCrossPrivilegeResult {
  launcherPid: number
  agentPid: number
  wtSession: string
}

export async function probeCrossPrivilegeWindowsTerminal(
  pythonPath: string,
  launcherPid: number,
  childPid: number,
): Promise<WindowsCrossPrivilegeResult> {
  let rawKillCode = 'OK'
  try {
    process.kill(childPid, 0)
  } catch (error) {
    rawKillCode = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
  }
  const alive = processAlive(childPid)
  const launcherAlive = processAlive(launcherPid)
  const snapshot = await readWindowsProcessSnapshot(pythonPath)
  const descends = windowsProcessDescendsFrom(childPid, launcherPid, snapshot)
  const focus = await focusWindowsTerminalProcess(childPid, pythonPath)
  return { rawKillCode, alive, launcherAlive, descends, focus }
}

async function readJsonIfPresent<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function probeWindowsTerminalElevatedLaunch(options: {
  pythonPath: string
  wtExe: string
  shellExe: string
  dataDir: string
  cwd: string
  agentScript: string
  agentReadyPath: string
  receiptPath: string
}): Promise<WindowsTerminalElevatedLaunchResult> {
  await launchCliTerminal({
    entry: process.execPath,
    args: [options.agentScript, options.agentReadyPath],
    cwd: options.cwd,
    dataDir: options.dataDir,
    platform: 'win32',
    terminal: 'windows-terminal-powershell-window',
    receiptPath: options.receiptPath,
    desktopTerminals: async () => [{
      id: 'windows-terminal-powershell-window',
      name: 'Windows Terminal',
      path: options.wtExe,
      shell: options.shellExe,
    }],
  })
  let receipt: { pid: number; state: string } | undefined
  let agent: { pid: number; wtSession: string } | undefined
  for (let attempt = 0; attempt < 400; attempt++) {
    if (!receipt) receipt = await readJsonIfPresent<{ pid: number; state: string }>(options.receiptPath)
    if (!agent) agent = await readJsonIfPresent<{ pid: number; wtSession: string }>(options.agentReadyPath)
    if (receipt && agent) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (!receipt || !agent) {
    const launchFiles = await readdir(join(options.dataDir, 'launch')).catch(() => [])
    throw new Error(`Windows Terminal elevated launch timed out (receipt=${Boolean(receipt)}, agent=${Boolean(agent)}, launchFiles=${JSON.stringify(launchFiles)})`)
  }
  if (receipt.state !== 'started' || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0) {
    throw new Error(`Unexpected launch receipt: ${JSON.stringify(receipt)}`)
  }
  if (!Number.isSafeInteger(agent.pid) || agent.pid <= 0) {
    throw new Error(`Unexpected agent ready payload: ${JSON.stringify(agent)}`)
  }
  const crossPrivilege = await probeCrossPrivilegeWindowsTerminal(options.pythonPath, receipt.pid, agent.pid)
  return {
    launcherPid: receipt.pid,
    agentPid: agent.pid,
    wtSession: agent.wtSession,
    ...crossPrivilege,
  }
}

async function writeAtomicJson(destination: string, payload: unknown): Promise<void> {
  const temporary = destination + '.tmp'
  const handle = await open(temporary, 'wx')
  try { await handle.writeFile(JSON.stringify(payload)); await handle.sync() } finally { await handle.close() }
  await rename(temporary, destination)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--wt-elevate') {
    const destination = process.argv[3]!
    const result = await probeWindowsTerminalElevatedLaunch({
      pythonPath: process.argv[4]!,
      wtExe: process.argv[5]!,
      shellExe: process.argv[6]!,
      dataDir: process.argv[7]!,
      cwd: process.argv[8]!,
      agentScript: process.argv[9]!,
      agentReadyPath: process.argv[10]!,
      receiptPath: process.argv[11]!,
    }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error: error instanceof Error ? error.stack : String(error) }))
    await writeAtomicJson(destination, result)
  } else {
    const destination = process.argv[2]!
    const pythonPath = process.argv[3]!
    const launcherPid = Number(process.argv[4])
    const childPid = Number(process.argv[5])
    const result = await probeCrossPrivilegeWindowsTerminal(pythonPath, launcherPid, childPid)
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error: error instanceof Error ? error.stack : String(error) }))
    await writeAtomicJson(destination, result)
  }
}
