// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { toWindowsExtendedPath, windowsFileLockHelper } from '../file-lock/file-lock.js'

export const agentEnvironmentKeys = ['PATH', 'PATHEXT', 'ICODE_CODEX_COMMAND', 'ICODE_OPENCODE_COMMAND', 'ICODE_PI_COMMAND', 'ICODE_PI_SCRIPT', 'ICODE_DSH_COMMAND', 'DSH_HOME', 'ICODE_CLAUDE_COMMAND', 'CLAUDE_CONFIG_DIR', 'ICODE_AGY_COMMAND', 'GEMINI_DIR', 'AGY_APP_DATA_DIR', 'ICODE_AGY_CONFIG_ROOT'] as const
export type AgentEnvironmentKey = typeof agentEnvironmentKeys[number]
export type WindowsAgentEnvironment = Partial<Record<AgentEnvironmentKey, string>>

export const windowsNetworkEnvironmentKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
] as const
export type WindowsNetworkEnvironmentKey = typeof windowsNetworkEnvironmentKeys[number]

const execute = promisify(execFile)
const validEnvironmentKey = /^[A-Za-z_][A-Za-z0-9_]*$/

export type WindowsRegValueKind = 'REG_SZ' | 'REG_EXPAND_SZ'

export interface WindowsRegEnvEntry {
  name: string
  value: string
  kind?: WindowsRegValueKind
}

export interface WindowsNativeEnvironmentSnapshot {
  machine: WindowsRegEnvEntry[]
  user: WindowsRegEnvEntry[]
  volatile: WindowsRegEnvEntry[]
}

function validateRegistryEntries(value: unknown, layer: string): WindowsRegEnvEntry[] {
  if (!Array.isArray(value)) throw new Error(`Windows native environment helper returned invalid ${layer} entries`)
  const entries: WindowsRegEnvEntry[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Windows native environment helper returned invalid ${layer} entry`)
    }
    const row = item as Record<string, unknown>
    if (typeof row.name !== 'string' || !row.name || row.name.includes('\0')
      || typeof row.value !== 'string' || row.value.includes('\0')
      || (row.kind !== undefined && row.kind !== 'REG_SZ' && row.kind !== 'REG_EXPAND_SZ')) {
      throw new Error(`Windows native environment helper returned invalid ${layer} entry`)
    }
    entries.push({
      name: row.name,
      value: row.value,
      ...(row.kind ? { kind: row.kind } : {}),
    })
  }
  return entries
}

export function parseWindowsNativeEnvironmentOutput(raw: string): WindowsNativeEnvironmentSnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, '').trim())
  } catch (error) {
    throw new Error('Windows native environment helper returned invalid JSON', { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Windows native environment helper returned an invalid payload')
  }
  const record = parsed as Record<string, unknown>
  return {
    machine: validateRegistryEntries(record.machine, 'machine'),
    user: validateRegistryEntries(record.user, 'user'),
    volatile: validateRegistryEntries(record.volatile, 'volatile'),
  }
}

export function expandWindowsEnvironmentValues(
  layers: {
    intrinsics: Readonly<Record<string, string>>
    machine: readonly WindowsRegEnvEntry[]
    user: readonly WindowsRegEnvEntry[]
    volatile: readonly WindowsRegEnvEntry[]
  },
  allowedUpperKeys: readonly string[],
): Record<string, string> {
  const map = new Map<string, string>()
  const setCaseInsensitive = (name: string, value: string, concatPath: boolean) => {
    const lower = name.toLowerCase()
    if (concatPath && lower === 'path') {
      const existing = map.get('path')
      if (existing && value) {
        map.set('path', existing.endsWith(';') ? `${existing}${value}` : `${existing};${value}`)
      } else if (value) {
        map.set('path', value)
      }
      return
    }
    map.set(lower, value)
  }

  for (const [name, value] of Object.entries(layers.intrinsics)) {
    if (value) setCaseInsensitive(name, value, false)
  }
  for (const entry of layers.machine) setCaseInsensitive(entry.name, entry.value, false)
  for (const entry of layers.user) setCaseInsensitive(entry.name, entry.value, true)
  for (const entry of layers.volatile) setCaseInsensitive(entry.name, entry.value, true)

  const expand = (text: string, seen: Set<string>): string => {
    if (!text || !text.includes('%') || seen.size >= 16) return text
    return text.replace(/%([^%]+)%/g, (match, refName: string) => {
      const lower = refName.toLowerCase()
      if (seen.has(lower)) return match
      const refVal = map.get(lower)
      if (refVal === undefined) return match
      seen.add(lower)
      try {
        return expand(refVal, seen)
      } finally {
        seen.delete(lower)
      }
    })
  }

  const values: Record<string, string> = {}
  for (const upperName of allowedUpperKeys) {
    const raw = map.get(upperName.toLowerCase())
    if (raw === undefined) continue
    const seen = new Set<string>([upperName.toLowerCase()])
    values[upperName] = expand(raw, seen)
  }
  return values
}

function buildWindowsIntrinsics(systemRoot: string): Record<string, string> {
  const normalizedRoot = systemRoot.replace(/[\\/]+$/, '')
  const driveMatch = /^([A-Za-z]:)/.exec(normalizedRoot)
  const systemDrive = driveMatch ? driveMatch[1]! : ''
  const profileDir = homedir()
  const intrinsics: Record<string, string> = {
    SystemRoot: normalizedRoot,
    windir: normalizedRoot,
    ...(systemDrive ? {
      SystemDrive: systemDrive,
      ProgramFiles: `${systemDrive}\\Program Files`,
      'ProgramFiles(x86)': `${systemDrive}\\Program Files (x86)`,
      CommonProgramFiles: `${systemDrive}\\Program Files\\Common Files`,
      'CommonProgramFiles(x86)': `${systemDrive}\\Program Files (x86)\\Common Files`,
      ProgramData: `${systemDrive}\\ProgramData`,
    } : {}),
    ...(profileDir ? {
      USERPROFILE: profileDir,
      APPDATA: join(profileDir, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(profileDir, 'AppData', 'Local'),
    } : {}),
    COMPUTERNAME: hostname(),
    USERNAME: userInfo().username,
  }
  return intrinsics
}

const WINDOWS_ENV_READ_RETRY_DELAYS_MS = [150, 350] as const

type NativeEnvExec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; encoding?: BufferEncoding },
) => Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>

export interface ReadWindowsEnvironmentOptions {
  execFile?: NativeEnvExec
  retryDelaysMs?: readonly number[]
  platform?: NodeJS.Platform
  helper?: string
}

function singleInstallRoot(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const entries = Object.entries(environment)
    .filter(([name]) => name.toLowerCase() === 'icode_install_root')
    .map(([, value]) => value?.trim() ?? '')
    .filter(Boolean)
  if (!entries.length) return undefined
  if (new Set(entries).size !== 1) throw new Error('conflicting ICODE_INSTALL_ROOT environment entries')
  const root = entries[0]!
  if (!(platform === 'win32' ? win32.isAbsolute(root) : (win32.isAbsolute(root) || isAbsolute(root)))) {
    throw new Error('ICODE_INSTALL_ROOT must be an absolute path')
  }
  return root
}

function activeInstallerDigest(installRoot: string, platform: NodeJS.Platform): string | undefined {
  const inventoryPath = platform === 'win32'
    ? win32.join(installRoot, 'state', 'platform-components.json')
    : join(installRoot, 'state', 'platform-components.json')
  let raw: string
  try {
    raw = readFileSync(inventoryPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid platform component inventory: ${inventoryPath}`, { cause: error })
  }
  const inventory = parsed as { schema?: unknown; components?: unknown } | null
  if (!inventory || inventory.schema !== 1 || !Array.isArray(inventory.components)) {
    throw new Error(`Invalid platform component inventory: ${inventoryPath}`)
  }
  const installer = inventory.components.find(item => item && typeof item === 'object' && (item as { componentId?: unknown }).componentId === 'client-installer') as { sha256?: unknown } | undefined
  if (!installer || typeof installer.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(installer.sha256)) {
    throw new Error(`Invalid client-installer entry in platform component inventory: ${inventoryPath}`)
  }
  return installer.sha256
}

export function resolveWindowsEnvironmentHelper(
  inherited: NodeJS.ProcessEnv = process.env,
  options: { helper?: string; platform?: NodeJS.Platform } = {},
): string {
  const platform = options.platform ?? process.platform
  const explicit = options.helper !== undefined ? options.helper.trim() : windowsFileLockHelper(inherited)
  if (explicit !== undefined) {
    if (!explicit || !win32.isAbsolute(explicit)) throw new Error('Windows environment helper must be an absolute path')
    return platform === 'win32' ? toWindowsExtendedPath(explicit) : explicit
  }
  const installRoot = singleInstallRoot(inherited, platform)
  if (installRoot) {
    const digest = activeInstallerDigest(installRoot, platform)
    const joinPath = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(installRoot) || installRoot.startsWith('\\\\') ? win32.join : join
    const installed = digest
      ? joinPath(installRoot, 'state', 'platform-artifacts', 'client-installer', digest, 'deploy', 'win32-x64', 'control-pipe.exe')
      : joinPath(installRoot, 'app', 'dist', 'deploy', 'win32-x64', 'control-pipe.exe')
    return platform === 'win32' ? toWindowsExtendedPath(installed) : installed
  }
  const sourceHelper = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist', 'deploy', 'win32-x64', 'control-pipe.exe')
  return platform === 'win32' ? toWindowsExtendedPath(sourceHelper) : sourceHelper
}

function formatHelperFailure(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error)
  const err = error as NodeJS.ErrnoException & {
    code?: string | number
    signal?: string | null
    killed?: boolean
    stderr?: string | Buffer
  }
  const parts: string[] = []
  if (err.code !== undefined) parts.push(`code=${String(err.code)}`)
  if (err.signal) parts.push(`signal=${err.signal}`)
  if (err.killed) parts.push('killed=true')
  const stderr = typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : ''
  const detail = stderr.replace(/\s+/g, ' ').trim().slice(0, 300)
  if (detail) parts.push(`stderr=${detail}`)
  else if (err.message) parts.push(err.message.replace(/\s+/g, ' ').trim().slice(0, 300))
  return parts.join(', ')
}

function extractHelperStderr(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const stderr = (error as { stderr?: string | Buffer }).stderr
  if (typeof stderr === 'string') return stderr
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8')
  return ''
}

function isNonRetryableHelperError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'EACCES') return true
  const stderr = extractHelperStderr(error)
  return stderr.includes('Current account profile is not loaded')
}

async function readNativeWindowsEnvironment(
  helper: string,
  execHelper: NativeEnvExec,
  retryDelaysMs: readonly number[],
): Promise<WindowsNativeEnvironmentSnapshot> {
  const maxAttempts = Math.max(1, retryDelaysMs.length + 1)
  let lastError: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const result = await execHelper(helper, ['read-env'], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      })
      const stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8')
      return parseWindowsNativeEnvironmentOutput(stdout)
    } catch (error) {
      lastError = error
      if (attempt + 1 >= maxAttempts || isNonRetryableHelperError(error)) {
        const stderr = extractHelperStderr(error)
        const detail = formatHelperFailure(error)
        if (stderr.includes('Current account profile is not loaded')) {
          throw new Error(
            detail
              ? `Current account profile is not loaded; cannot read user environment (${detail})`
              : 'Current account profile is not loaded; cannot read user environment',
            { cause: error },
          )
        }
        throw new Error(
          detail
            ? `Cannot read Windows persisted environment via native helper: ${helper} (${detail})`
            : `Cannot read Windows persisted environment via native helper: ${helper}`,
          { cause: error },
        )
      }
      const waitMs = Math.max(0, retryDelaysMs[attempt] ?? 0)
      if (waitMs > 0) await delay(waitMs)
    }
  }
  const detail = formatHelperFailure(lastError)
  throw new Error(
    detail
      ? `Cannot read Windows persisted environment via native helper: ${helper} (${detail})`
      : `Cannot read Windows persisted environment via native helper: ${helper}`,
    { cause: lastError },
  )
}

export async function readWindowsPersistedEnvironment(
  keys: readonly string[],
  inherited: NodeJS.ProcessEnv = process.env,
  options: ReadWindowsEnvironmentOptions = {},
): Promise<Record<string, string>> {
  const normalized = [...new Set(keys.map(key => {
    if (typeof key !== 'string' || !validEnvironmentKey.test(key)) throw new Error('Invalid Windows environment variable name')
    return key.toUpperCase()
  }))]
  if (!normalized.length) return {}
  if (normalized.length > 128) throw new Error('Too many Windows environment variable keys requested')
  const roots = Object.entries(inherited).filter(([name]) => name.toUpperCase() === 'SYSTEMROOT').map(([, value]) => value)
  if (!roots.length || roots.some(value => !value) || new Set(roots).size !== 1) throw new Error('A single nonempty SystemRoot is required to read Windows environment')
  const systemRoot = roots[0]!
  const helper = resolveWindowsEnvironmentHelper(inherited, { helper: options.helper, platform: options.platform })
  const execHelper: NativeEnvExec = options.execFile ?? ((file, args, execOptions) => execute(file, args, execOptions))
  const retryDelaysMs = options.retryDelaysMs ?? WINDOWS_ENV_READ_RETRY_DELAYS_MS
  const snapshot = await readNativeWindowsEnvironment(helper, execHelper, retryDelaysMs)
  const expanded = expandWindowsEnvironmentValues({
    intrinsics: buildWindowsIntrinsics(systemRoot),
    machine: snapshot.machine,
    user: snapshot.user,
    volatile: snapshot.volatile,
  }, normalized)
  const allowed = new Set(normalized)
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(expanded)) {
    if (!allowed.has(name) || typeof value !== 'string' || value.includes('\0')) throw new Error('Windows Agent environment returned an invalid entry')
    result[name] = value
  }
  return result
}

export async function readWindowsAgentEnvironment(): Promise<WindowsAgentEnvironment> {
  return await readWindowsPersistedEnvironment(agentEnvironmentKeys) as WindowsAgentEnvironment
}
