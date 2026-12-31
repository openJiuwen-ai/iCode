// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { access, chmod, link, lstat, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { windowsSystemRoot } from '@icode-teams/plugin-sdk/node/file-lock'
import { execute, type ExecuteOptions, type ExecuteResult } from './process.js'
import {
  MAX_SOURCE_BYTES, REGION_CLOSE_PREFIX, REGION_OPEN_PREFIX, regionLabel,
  type RegionName, type ScriptPart,
} from './script-model.js'
import { resolvePlatformConfigDir, type SessionsRootOptions } from './sessions.js'


export function resolveGlobalWorkflowsDir(options: SessionsRootOptions = {}): string {
  return join(resolvePlatformConfigDir(options), 'workflows')
}


async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}


export interface AdmissionIssue {
  code: string
  message: string
}

export type AdmissionResult = { ok: true; notes: string[] } | { ok: false; issues: AdmissionIssue[] }

export async function checkAdmission(path: string): Promise<AdmissionResult> {
  if (!isAbsolute(path)) {
    return { ok: false, issues: [{ code: 'not-absolute', message: `目标路径必须是绝对路径：${path}` }] }
  }

  const info = await lstatOrNull(path)
  if (info) {
    const issues: AdmissionIssue[] = []
    if (info.isSymbolicLink()) {
      issues.push({ code: 'symlink', message: `目标是符号链接，引擎会直接跳过：${path}` })
    } else if (!info.isFile()) {
      issues.push({ code: 'not-regular-file', message: `目标不是普通文件（目录／设备等），引擎会直接跳过：${path}` })
    }
    const uid = process.getuid?.()
    if (uid !== undefined && info.uid !== uid) {
      issues.push({ code: 'foreign-owner', message: `目标属于其它系统用户（uid ${info.uid}），当前用户是 uid ${uid}` })
    }
    if (info.size > MAX_SOURCE_BYTES) {
      issues.push({ code: 'too-large', message: `目标 ${info.size} 字节，超过 ${MAX_SOURCE_BYTES} 字节上限，引擎会直接跳过：${path}` })
    }
    if (issues.length) return { ok: false, issues }
    return { ok: true, notes: [`目标已通过准入：普通文件、属主为当前用户、${info.size} 字节（≤ ${MAX_SOURCE_BYTES}）`] }
  }

  const parent = dirname(path)
  let parentInfo: Stats
  try {
    parentInfo = await stat(parent)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, issues: [{ code: 'parent-missing', message: `父目录不存在：${parent}` }] }
    }
    throw error
  }
  if (!parentInfo.isDirectory()) {
    return { ok: false, issues: [{ code: 'parent-not-directory', message: `父目录不是目录：${parent}` }] }
  }
  try {
    await access(parent, constants.W_OK)
  } catch {
    return { ok: false, issues: [{ code: 'parent-not-writable', message: `父目录不可写：${parent}` }] }
  }
  return { ok: true, notes: [`目标不存在；父目录 ${parent} 存在且可写`] }
}


function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function removeTemporaryOrReport(temporary: string, message: string): Promise<never> {
  try {
    await rm(temporary, { force: true })
  } catch (error) {
    throw new Error(`${message}；另外清理临时文件 ${temporary} 失败：${problemOf(error)}`)
  }
  throw new Error(message)
}

export class TargetExistsError extends Error {
  constructor(readonly path: string, cleanupNote = '') {
    super(`目标文件已存在：${path}${cleanupNote}`)
    this.name = 'TargetExistsError'
  }
}

export class TemporaryCleanupError extends Error {
  constructor(readonly path: string, readonly temporary: string, reason: string) {
    super(`目标已写入 ${path}，但临时文件清理失败（${reason}）：${temporary}`)
    this.name = 'TemporaryCleanupError'
  }
}


const WINDOWS_OWNER_TIMEOUT_MS = 15_000
const WHOAMI_SID_PATTERN = /^"(?:""|[^"])*","(S-1-[0-9-]+)"$/
const WINDOWS_SID_PATTERN = /^(S-1-[0-9-]+)$/

export type WindowsCommandRunner = (binary: string, options?: ExecuteOptions) => Promise<ExecuteResult>

export function parseWindowsUserSid(output: string): string {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  const match = WHOAMI_SID_PATTERN.exec(last)
  if (!match?.[1]) {
    throw new Error(`无法从 whoami 输出解析当前 Windows 用户 SID：${last.slice(0, 120) || '(空输出)'}`)
  }
  return match[1]
}

export function parseWindowsOwnerSid(output: string): string {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  const match = WINDOWS_SID_PATTERN.exec(last)
  if (!match?.[1]) {
    throw new Error(`无法解析 Windows 文件属主 SID：${last.slice(0, 120) || '(空输出)'}`)
  }
  return match[1]
}

let cachedWindowsUserSid: Promise<string> | undefined

async function resolveWindowsUserSid(runner: WindowsCommandRunner = execute, systemRoot = windowsSystemRoot()): Promise<string> {
  const query = async (): Promise<string> => {
    const result = await runner(join(systemRoot, 'System32', 'whoami.exe'), {
      args: ['/user', '/fo', 'csv', '/nh'],
      timeoutMs: WINDOWS_OWNER_TIMEOUT_MS,
    })
    if (result.timedOut) throw new Error('查询当前 Windows 用户 SID 超时（whoami.exe）')
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim()
      throw new Error(`查询当前 Windows 用户 SID 失败（退出码 ${String(result.code)}）${detail ? `：${detail.slice(0, 200)}` : ''}`)
    }
    return parseWindowsUserSid(result.stdout)
  }
  if (runner !== execute) return await query()
  if (!cachedWindowsUserSid) {
    cachedWindowsUserSid = query().catch(error => {
      cachedWindowsUserSid = undefined
      throw error
    })
  }
  return await cachedWindowsUserSid
}

async function resolveWindowsFileOwnerSid(
  filePath: string,
  runner: WindowsCommandRunner = execute,
  systemRoot = windowsSystemRoot(),
): Promise<string> {
  const result = await runner(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), {
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-Acl -LiteralPath $env:ICODE_WORKFLOW_OWNER_PATH).GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    ],
    env: { ...process.env, ICODE_WORKFLOW_OWNER_PATH: filePath },
    timeoutMs: WINDOWS_OWNER_TIMEOUT_MS,
  })
  if (result.timedOut) throw new Error(`查询 Windows 脚本属主超时（powershell.exe）：${filePath}`)
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    throw new Error(`查询 Windows 脚本属主失败（退出码 ${String(result.code)}，${filePath}）${detail ? `：${detail.slice(0, 200)}` : ''}`)
  }
  return parseWindowsOwnerSid(result.stdout)
}

export async function ensureWindowsCurrentUserOwner(
  filePath: string,
  options: { runner?: WindowsCommandRunner; systemRoot?: string } = {},
): Promise<void> {
  const runner = options.runner ?? execute
  const systemRoot = options.systemRoot ?? windowsSystemRoot()
  const [userSid, ownerSid] = await Promise.all([
    resolveWindowsUserSid(runner, systemRoot),
    resolveWindowsFileOwnerSid(filePath, runner, systemRoot),
  ])
  if (ownerSid === userSid) return
  const result = await runner(join(systemRoot, 'System32', 'icacls.exe'), {
    args: [filePath, '/setowner', `*${userSid}`, '/Q'],
    timeoutMs: WINDOWS_OWNER_TIMEOUT_MS,
  })
  if (result.timedOut) throw new Error(`设置 Windows 脚本属主超时（icacls.exe）：${filePath}`)
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    throw new Error(`设置 Windows 脚本属主失败（退出码 ${String(result.code)}，${filePath}）${detail ? `：${detail.slice(0, 200)}` : ''}`)
  }
}

export async function writeScriptFile(
  path: string,
  text: string,
  options: { exclusive?: boolean; ensureOwner?: (filePath: string) => Promise<void> } = {},
): Promise<{ replaced: boolean; bytes: number }> {
  const admission = await checkAdmission(path)
  if (!admission.ok) {
    throw new Error(`准入失败，拒绝写入 ${path}：${admission.issues.map(issue => `${issue.code}: ${issue.message}`).join('；')}`)
  }
  const payload = Buffer.from(text, 'utf8')
  if (payload.byteLength > MAX_SOURCE_BYTES) {
    throw new Error(`脚本 ${payload.byteLength} 字节，超过引擎上限 ${MAX_SOURCE_BYTES} 字节，拒绝写入 ${path}`)
  }
  const replaced = (await lstatOrNull(path)) !== null
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const applyOwner = options.ensureOwner ?? (process.platform === 'win32' ? ensureWindowsCurrentUserOwner : undefined)

  if (options.exclusive) {
    try {
      await writeFile(temporary, payload, { flag: 'wx', mode: 0o600 })
      await chmod(temporary, 0o600)
      if (applyOwner) await applyOwner(temporary)
      await link(temporary, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        let cleanupNote = ''
        try {
          await rm(temporary, { force: true })
        } catch (cleanupError) {
          cleanupNote = `；临时文件也没能清理（${problemOf(cleanupError)}）：${temporary}`
        }
        throw new TargetExistsError(path, cleanupNote)
      }
      throw await removeTemporaryOrReport(temporary, `写入脚本失败（${path}）：${problemOf(error)}`)
    }
    try {
      await rm(temporary, { force: true })
    } catch (cleanupError) {
      throw new TemporaryCleanupError(path, temporary, problemOf(cleanupError))
    }
  } else {
    try {
      await writeFile(temporary, payload, { flag: 'wx', mode: 0o600 })
      await chmod(temporary, 0o600)
      if (applyOwner) await applyOwner(temporary)
      await rename(temporary, path)
    } catch (error) {
      await removeTemporaryOrReport(temporary, `写入脚本失败（${path}）：${problemOf(error)}`)
    }
  }

  const info = await stat(path)
  if (process.platform !== 'win32') {
    const mode = info.mode & 0o777
    if (mode !== 0o600) throw new Error(`写入后核对失败：${path} 的权限是 ${mode.toString(8)}，期望 600`)
  }
  if (info.size !== payload.byteLength) throw new Error(`写入后核对失败：${path} 的大小是 ${info.size} 字节，期望 ${payload.byteLength}`)
  return { replaced, bytes: payload.byteLength }
}


type RegionPart = Extract<ScriptPart, { kind: 'region' }>

function renderRegion(region: RegionName, name: string | null, text: string, ending: string): string {
  const label = regionLabel(region, name)
  return `${REGION_OPEN_PREFIX}${label}${ending}${text}${ending}${REGION_CLOSE_PREFIX}${label}`
}

function alignLineEnding(text: string, ending: string): string {
  if (ending === '\n') return text
  return text.replace(/\r\n|\n/g, '\n').replace(/\n/g, ending)
}

export function spliceRegions(
  document: ScriptPart[],
  changes: { region: RegionName; name: string | null; text: string }[],
): string {
  const replacements = new Map<string, string>()
  for (const change of changes) {
    const key = regionLabel(change.region, change.name)
    if (replacements.has(key)) throw new Error(`changes 里对区域 ${key} 给了多次改动，无法确定用哪一份`)
    replacements.set(key, change.text)
  }

  const regions = new Map<string, RegionPart>()
  for (const part of document) {
    if (part.kind !== 'region') continue
    const key = regionLabel(part.region, part.name)
    if (regions.has(key)) throw new Error(`脚本里有重复的标记区 ${key}，无法确定改写哪一段`)
    regions.set(key, part)
  }
  if (regions.size === 0) {
    throw new Error('脚本里没有可改写的标记区（手写脚本）；标记区外内容不重写，先按约定补上标记再接管')
  }
  for (const key of replacements.keys()) {
    if (!regions.has(key)) throw new Error(`changes 指向脚本里不存在的区域：${key}`)
  }

  const parts: string[] = []
  for (const part of document) {
    if (part.kind === 'raw') {
      parts.push(part.text)
      continue
    }
    const key = regionLabel(part.region, part.name)
    const ending = part.lineEnding ?? '\n'
    const replacement = replacements.get(key)
    const text = replacement === undefined ? part.text : alignLineEnding(replacement, ending)
    parts.push(renderRegion(part.region, part.name, text, ending))
  }
  return parts.join('')
}
