// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedPluginCliBinding } from '@icode-teams/plugin-sdk/host'
import { TEAMS_ENV_VAR_PATTERN, type AuthCommand, type ResolveEnvResult } from '@icode-teams/plugin-sdk/foundation/auth'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

export type CodexSessionInvocation = Record<string, string>

const ALLOWED_INVOCATION_KEYS = [
  'ICODE_TEAMS_CLI',
  'ICODE_TEAMS_WORK_CONTEXT',
  'ICODE_TEAMS_CONTEXT_PACKAGE',
  'ICODE_TEAMS_INVOCATION_CONTEXT',
  'ICODE_PLUGIN_CLI_BINDING',
]

const bindingTurns = new Map<string, Promise<void>>()

const isOptionalAuthUnavailable = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | undefined)?.code
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'UNDECLARED_DEPENDENCY') return false
  if (code === 'INCOMPATIBLE_DEPENDENCY') return !message || /auth-management/i.test(message)
  if (/did not declare dependency/i.test(message)) return false
  return /bundle auth-management is not loaded|bundle auth-management is unavailable|auth-management is unavailable|requires auth-management|unsupported auth command/i.test(message)
}

export async function resolveTeamsAuthEnvironment(callPlugin?: CallClientPlugin): Promise<Record<string, string>> {
  if (!callPlugin) return {}
  let resolved: ResolveEnvResult
  try {
    resolved = await callPlugin('auth-management', { action: 'resolve-env' } satisfies AuthCommand) as ResolveEnvResult
  } catch (error) {
    if (isOptionalAuthUnavailable(error)) return {}
    throw error
  }
  if (!resolved || typeof resolved !== 'object' || !resolved.env || typeof resolved.env !== 'object' || Array.isArray(resolved.env)) {
    throw new Error('auth-management returned invalid runtime environment')
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(resolved.env)) {
    if (!TEAMS_ENV_VAR_PATTERN.test(key)) throw new Error(`auth-management returned non-ICODE_TEAMS_ env key: ${key}`)
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) throw new Error(`auth-management returned invalid env value for ${key}`)
    env[key] = value
  }
  return env
}

export function checkedCodexSessionInvocation(raw: unknown): CodexSessionInvocation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid exact Codex session invocation context')
  const v = raw as CodexSessionInvocation
  if (!isAbsolute(v.ICODE_TEAMS_CLI ?? '') || Object.keys(v).some(key => !ALLOWED_INVOCATION_KEYS.includes(key))
    || Object.values(v).some(value => typeof value !== 'string' || Buffer.byteLength(value) > 16_384 || value.includes('\0'))
    || !!v.ICODE_TEAMS_WORK_CONTEXT === !!v.ICODE_TEAMS_CONTEXT_PACKAGE) {
    throw new Error('Invalid exact Codex session invocation context')
  }
  const locator = JSON.parse(v.ICODE_TEAMS_WORK_CONTEXT || v.ICODE_TEAMS_CONTEXT_PACKAGE)
  if (!locator || Object.keys(locator).sort().join(',') !== 'componentId,requestId'
    || ['requestId', 'componentId'].some(key => typeof locator[key] !== 'string' || !locator[key] || locator[key].length > 256)) {
    throw new Error('Invalid Codex session launch locator')
  }
  if (v.ICODE_TEAMS_INVOCATION_CONTEXT) {
    const context = checkedBusinessInvocationContext(v.ICODE_TEAMS_INVOCATION_CONTEXT)
    if (context.locator.requestId !== locator.requestId || context.locator.componentId !== locator.componentId) {
      throw new Error('Codex session locator conflicts with its bound work context')
    }
    if (v.ICODE_PLUGIN_CLI_BINDING) {
      const binding = checkedPluginCliBinding(v.ICODE_PLUGIN_CLI_BINDING)
      const reference = binding.reference as { invocation?: unknown }
      if (binding.componentId !== context.componentId || JSON.stringify(reference.invocation) !== JSON.stringify(context)) {
        throw new Error('CLI capability binding differs from its original Codex invocation')
      }
    }
  } else if (v.ICODE_PLUGIN_CLI_BINDING) {
    throw new Error('CLI capability binding requires its original Codex invocation')
  }
  return { ...v }
}

const installationKey = (installation: CodexInstallation) =>
  JSON.stringify([installation.id, installation.entry, installation.target, installation.configRoot ?? null])

const fileFor = (dataDir: string, installation: CodexInstallation, native: { sessionId: string; cwd?: string }) => {
  if (!installation.configRoot || !native.sessionId || (native.cwd !== undefined && !isAbsolute(native.cwd))) {
    throw new Error('Exact Codex invocation identity is unavailable')
  }
  return join(
    dataDir,
    'codex-session-invocations',
    createHash('sha256').update(JSON.stringify([installation.configRoot, native.sessionId])).digest('hex') + '.json',
  )
}

function assertCodexSource(installation: CodexInstallation, native: { sessionId: string; cwd: string }, invocation: CodexSessionInvocation) {
  const context = invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  if (context && (context.source.sessionId !== native.sessionId || context.source.cwd !== native.cwd || context.source.owner.instanceId !== installation.id || context.source.owner.adapterId !== 'codex')) {
    throw new Error('Work invocation belongs to a different Codex native session')
  }
}

export async function readCodexSessionBinding(
  dataDir: string,
  installation: CodexInstallation,
  native: { sessionId: string; cwd?: string },
): Promise<{ sessionId: string; cwd: string; invocation: CodexSessionInvocation } | undefined> {
  let handle
  try { handle = await open(fileFor(dataDir, installation, native), constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 131_072) throw new Error('Invalid saved Codex session invocation')
    const v = JSON.parse(await handle.readFile('utf8'))
    if (Object.keys(v).sort().join(',') !== 'cwd,installation,invocation,schemaVersion,sessionId'
      || v.schemaVersion !== 1 || v.installation !== installationKey(installation)
      || v.sessionId !== native.sessionId || typeof v.cwd !== 'string' || !isAbsolute(v.cwd)
      || (native.cwd !== undefined && v.cwd !== native.cwd)) {
      throw new Error('Saved Codex session invocation identity changed')
    }
    const invocation = checkedCodexSessionInvocation(v.invocation)
    assertCodexSource(installation, { sessionId: v.sessionId, cwd: v.cwd }, invocation)
    return { sessionId: v.sessionId, cwd: v.cwd, invocation }
  } finally { await handle.close() }
}

function verifyExistingCodexInvocation(
  existing: CodexSessionInvocation,
  invocation: CodexSessionInvocation,
  context: ReturnType<typeof checkedBusinessInvocationContext> | '' | undefined,
  exactOriginal: boolean,
): CodexSessionInvocation {
  const fixed = existing.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(existing.ICODE_TEAMS_INVOCATION_CONTEXT)
  const sortKeys = (_key: string, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item
  const basis = (v: typeof context) =>
    v && JSON.stringify([v.componentId, v.scope, v.authority, v.source, 'workId' in v ? v.workId : null], sortKeys)
  if (fixed && context) {
    if (existing.ICODE_TEAMS_CLI !== invocation.ICODE_TEAMS_CLI || basis(fixed) !== basis(context)) {
      throw new Error('This native session retains a different original work scope; no rebinding was performed')
    }
  } else if (exactOriginal) {
    if (existing.ICODE_TEAMS_CLI !== invocation.ICODE_TEAMS_CLI || JSON.stringify(existing, sortKeys) !== JSON.stringify(invocation, sortKeys)) {
      throw new Error('This native session retains a different original work scope; no rebinding was performed')
    }
  }
  if (exactOriginal) {
    const normalize = (value: CodexSessionInvocation) => JSON.stringify(
      [
        value.ICODE_TEAMS_CLI,
        value.ICODE_TEAMS_WORK_CONTEXT ? JSON.parse(value.ICODE_TEAMS_WORK_CONTEXT) : null,
        value.ICODE_TEAMS_CONTEXT_PACKAGE ? JSON.parse(value.ICODE_TEAMS_CONTEXT_PACKAGE) : null,
        value.ICODE_TEAMS_INVOCATION_CONTEXT ? JSON.parse(value.ICODE_TEAMS_INVOCATION_CONTEXT) : null,
      ],
      sortKeys,
    )
    if (normalize(existing) !== normalize(invocation)) {
      throw new Error('Existing invocation does not retain this exact original locator; no binding was changed')
    }
  }
  return existing
}

export async function bindCodexSessionInvocation(
  dataDir: string,
  installation: CodexInstallation,
  native: { sessionId: string; cwd: string },
  requested: CodexSessionInvocation,
  exactOriginal = false,
): Promise<CodexSessionInvocation> {
  const invocation = checkedCodexSessionInvocation(requested)
  const context = invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  assertCodexSource(installation, native, invocation)
  const file = fileFor(dataDir, installation, native)
  const preExisting = await readCodexSessionBinding(dataDir, installation, native)
  if (preExisting) return verifyExistingCodexInvocation(preExisting.invocation, invocation, context, exactOriginal)
  await ensurePrivateDirectory(join(dataDir, 'codex-session-invocations'))
  const previous = bindingTurns.get(file)
  let finish!: () => void
  const turn = new Promise<void>(resolve => { finish = resolve })
  bindingTurns.set(file, turn)
  await previous
  let release: (() => Promise<void>) | undefined
  try {
    release = await acquireFileLock(file + '.lock')
    const existing = await readCodexSessionBinding(dataDir, installation, native)
    if (existing) return verifyExistingCodexInvocation(existing.invocation, invocation, context, exactOriginal)
    const temp = file + '.' + randomUUID()
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        const value = JSON.stringify({
          schemaVersion: 1,
          installation: installationKey(installation),
          sessionId: native.sessionId,
          cwd: native.cwd,
          invocation,
        })
        if (Buffer.byteLength(value) > 131_072) throw new Error('Saved Codex session invocation exceeds its explicit limit')
        await handle.writeFile(value)
        await handle.sync()
      } finally { await handle.close() }
      await protectPrivatePath(temp)
      await rename(temp, file)
    } finally { await rm(temp, { force: true }) }
    return invocation
  } finally {
    try { await release?.() } finally {
      finish()
      if (bindingTurns.get(file) === turn) bindingTurns.delete(file)
    }
  }
}
