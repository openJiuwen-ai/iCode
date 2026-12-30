// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedPluginCliBinding } from '@icode-teams/plugin-sdk/host'
import { TEAMS_ENV_VAR_PATTERN, type AuthCommand, type ResolveEnvResult } from '@icode-teams/plugin-sdk/foundation/auth'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { claudeCodeAdapterId } from '../contract.js'
import type { ClaudeCodeRuntimeInspection } from './runtime.js'

export type ClaudeSessionInvocation = Record<string, string>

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
  if (code === 'UNDECLARED_DEPENDENCY') return false
  if (code === 'INCOMPATIBLE_DEPENDENCY') return true
  const message = error instanceof Error ? error.message : String(error)
  if (/did not declare dependency/i.test(message)) return false
  return /^bundle auth-management is not loaded$|auth-management is unavailable|requires auth-management|unsupported auth command/i.test(message)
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

export function checkedClaudeSessionInvocation(raw: unknown): ClaudeSessionInvocation {
  if (!object(raw)) throw new Error('Invalid exact Claude Code session invocation context')
  const value = raw as ClaudeSessionInvocation
  if (
    !isAbsolute(value.ICODE_TEAMS_CLI ?? '')
    || Object.keys(value).some(key => !ALLOWED_INVOCATION_KEYS.includes(key))
    || Object.values(value).some(item => typeof item !== 'string' || Buffer.byteLength(item) > 16_384 || item.includes('\0'))
    || Boolean(value.ICODE_TEAMS_WORK_CONTEXT) === Boolean(value.ICODE_TEAMS_CONTEXT_PACKAGE)
  ) {
    throw new Error('Invalid exact Claude Code session invocation context')
  }
  const locator = JSON.parse(value.ICODE_TEAMS_WORK_CONTEXT || value.ICODE_TEAMS_CONTEXT_PACKAGE)
  if (
    !object(locator)
    || Object.keys(locator).sort().join(',') !== 'componentId,requestId'
    || ['requestId', 'componentId'].some(key => typeof locator[key] !== 'string' || !locator[key] || (locator[key] as string).length > 256)
  ) {
    throw new Error('Invalid Claude Code session launch locator')
  }
  if (value.ICODE_TEAMS_INVOCATION_CONTEXT) {
    const context = checkedBusinessInvocationContext(value.ICODE_TEAMS_INVOCATION_CONTEXT)
    if (context.locator.requestId !== locator.requestId || context.locator.componentId !== locator.componentId) {
      throw new Error('Claude Code session locator conflicts with its bound work context')
    }
    if (value.ICODE_PLUGIN_CLI_BINDING) {
      const binding = checkedPluginCliBinding(value.ICODE_PLUGIN_CLI_BINDING)
      const reference = binding.reference as { invocation?: unknown }
      if (binding.componentId !== context.componentId || JSON.stringify(reference.invocation) !== JSON.stringify(context)) {
        throw new Error('CLI capability binding differs from its original Claude Code invocation')
      }
    }
  } else if (value.ICODE_PLUGIN_CLI_BINDING) {
    throw new Error('CLI capability binding requires its original Claude Code invocation')
  }
  return { ...value }
}

const runtimeKey = (runtime: Pick<ClaudeCodeRuntimeInspection, 'entry' | 'target' | 'configRoot'>) =>
  JSON.stringify([claudeCodeAdapterId, runtime.entry, runtime.target, runtime.configRoot])

function invocationFileFor(dataDir: string, configRoot: string, sessionId: string): string {
  return join(
    dataDir,
    'claude-code-session-invocations',
    createHash('sha256').update(JSON.stringify([configRoot, sessionId])).digest('hex') + '.json',
  )
}

function assertClaudeSource(native: { sessionId: string; cwd: string }, invocation: ClaudeSessionInvocation): void {
  const context = invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  if (
    context
    && (context.source.sessionId !== native.sessionId
      || context.source.cwd !== native.cwd
      || context.source.owner.instanceId !== claudeCodeAdapterId
      || context.source.owner.adapterId !== claudeCodeAdapterId)
  ) {
    throw new Error('Work invocation belongs to a different Claude Code native session')
  }
}

export async function readClaudeSessionBinding(
  dataDir: string,
  runtime: Pick<ClaudeCodeRuntimeInspection, 'entry' | 'target' | 'configRoot'>,
  native: { sessionId: string; cwd?: string },
): Promise<{ sessionId: string; cwd: string; invocation: ClaudeSessionInvocation } | undefined> {
  if (!dataDir) return undefined
  let handle
  try {
    handle = await open(invocationFileFor(dataDir, runtime.configRoot, native.sessionId), constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 131_072) throw new Error('Invalid saved Claude Code session invocation')
    const v = JSON.parse(await handle.readFile('utf8'))
    if (
      !object(v)
      || Object.keys(v).sort().join(',') !== 'cwd,installation,invocation,schemaVersion,sessionId'
      || v.schemaVersion !== 1
      || v.installation !== runtimeKey(runtime)
      || v.sessionId !== native.sessionId
      || typeof v.cwd !== 'string' || !isAbsolute(v.cwd)
      || (native.cwd !== undefined && v.cwd !== native.cwd)
    ) {
      throw new Error('Saved Claude Code session invocation identity changed')
    }
    const invocation = checkedClaudeSessionInvocation(v.invocation)
    assertClaudeSource({ sessionId: v.sessionId, cwd: v.cwd }, invocation)
    return { sessionId: v.sessionId, cwd: v.cwd, invocation }
  } finally {
    await handle.close()
  }
}

function verifyExistingClaudeInvocation(
  existing: ClaudeSessionInvocation,
  invocation: ClaudeSessionInvocation,
  context: ReturnType<typeof checkedBusinessInvocationContext> | '' | undefined,
  exactOriginal: boolean,
): ClaudeSessionInvocation {
  const fixed = existing.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(existing.ICODE_TEAMS_INVOCATION_CONTEXT)
  const sortKeys = (_key: string, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item
  const basis = (value: typeof context) =>
    value && JSON.stringify([value.componentId, value.scope, value.authority, value.source, 'workId' in value ? value.workId : null], sortKeys)
  if (fixed && context) {
    if (existing.ICODE_TEAMS_CLI !== invocation.ICODE_TEAMS_CLI || basis(fixed) !== basis(context)) {
      throw new Error('This native session retains a different original work scope; no rebinding was performed')
    }
  } else if (exactOriginal) {
    if (existing.ICODE_TEAMS_CLI !== invocation.ICODE_TEAMS_CLI || JSON.stringify(existing) !== JSON.stringify(invocation)) {
      throw new Error('This native session retains a different original work scope; no rebinding was performed')
    }
  }
  if (exactOriginal) {
    const normalize = (value: ClaudeSessionInvocation) => JSON.stringify([
      value.ICODE_TEAMS_CLI,
      value.ICODE_TEAMS_WORK_CONTEXT ? JSON.parse(value.ICODE_TEAMS_WORK_CONTEXT) : null,
      value.ICODE_TEAMS_CONTEXT_PACKAGE ? JSON.parse(value.ICODE_TEAMS_CONTEXT_PACKAGE) : null,
      value.ICODE_TEAMS_INVOCATION_CONTEXT ? JSON.parse(value.ICODE_TEAMS_INVOCATION_CONTEXT) : null,
    ], sortKeys)
    if (normalize(existing) !== normalize(invocation)) {
      throw new Error('Existing invocation does not retain this exact original locator; no binding was changed')
    }
  }
  return existing
}

export async function bindClaudeSessionInvocation(
  dataDir: string,
  runtime: Pick<ClaudeCodeRuntimeInspection, 'entry' | 'target' | 'configRoot'>,
  native: { sessionId: string; cwd: string },
  requested: ClaudeSessionInvocation,
  exactOriginal = false,
): Promise<ClaudeSessionInvocation> {
  const invocation = checkedClaudeSessionInvocation(requested)
  const context = invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  assertClaudeSource(native, invocation)
  const file = invocationFileFor(dataDir, runtime.configRoot, native.sessionId)
  const preExisting = await readClaudeSessionBinding(dataDir, runtime, native)
  if (preExisting) return verifyExistingClaudeInvocation(preExisting.invocation, invocation, context, exactOriginal)
  await ensurePrivateDirectory(join(dataDir, 'claude-code-session-invocations'))
  const previous = bindingTurns.get(file)
  let finish!: () => void
  const turn = new Promise<void>(resolve => { finish = resolve })
  bindingTurns.set(file, turn)
  await previous
  let release: (() => Promise<void>) | undefined
  try {
    release = await acquireFileLock(file + '.lock')
    const existing = await readClaudeSessionBinding(dataDir, runtime, native)
    if (existing) return verifyExistingClaudeInvocation(existing.invocation, invocation, context, exactOriginal)
    const temp = `${file}.${randomUUID()}`
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        const payload = JSON.stringify({
          schemaVersion: 1,
          installation: runtimeKey(runtime),
          sessionId: native.sessionId,
          cwd: native.cwd,
          invocation,
        })
        if (Buffer.byteLength(payload) > 131_072) throw new Error('Saved Claude Code session invocation exceeds limit')
        await handle.writeFile(payload)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await protectPrivatePath(temp)
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
    return invocation
  } finally {
    try {
      await release?.()
    } finally {
      finish()
      if (bindingTurns.get(file) === turn) bindingTurns.delete(file)
    }
  }
}
