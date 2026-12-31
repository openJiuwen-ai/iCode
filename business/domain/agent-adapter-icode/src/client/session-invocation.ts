// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { withProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { checkedPluginCliBinding } from '@icode-teams/plugin-sdk/host'
import type { ChrysInstallation } from './discovery.js'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'

export type SessionInvocation = Record<string, string>
const keys = ['ICODE_TEAMS_CLI', 'ICODE_TEAMS_WORK_CONTEXT', 'ICODE_TEAMS_CONTEXT_PACKAGE', 'ICODE_TEAMS_INVOCATION_CONTEXT', 'ICODE_PLUGIN_CLI_BINDING']
export function checkedSessionInvocation(raw: unknown): SessionInvocation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid exact session invocation context')
  const v = raw as SessionInvocation
  if (!isAbsolute(v.ICODE_TEAMS_CLI ?? '') || Object.keys(v).some(key => !keys.includes(key))
    || Object.values(v).some(value => typeof value !== 'string' || Buffer.byteLength(value) > 16_384 || value.includes('\0'))
    || !!v.ICODE_TEAMS_WORK_CONTEXT === !!v.ICODE_TEAMS_CONTEXT_PACKAGE) throw new Error('Invalid exact session invocation context')
  const locator = JSON.parse(v.ICODE_TEAMS_WORK_CONTEXT || v.ICODE_TEAMS_CONTEXT_PACKAGE)
  if (!locator || Object.keys(locator).sort().join(',') !== 'componentId,requestId' || ['requestId', 'componentId'].some(key => typeof locator[key] !== 'string' || !locator[key] || locator[key].length > 256)) throw new Error('Invalid session launch locator')
  if (v.ICODE_TEAMS_INVOCATION_CONTEXT) {
    const context = checkedBusinessInvocationContext(v.ICODE_TEAMS_INVOCATION_CONTEXT)
    if (context.locator.requestId !== locator.requestId || context.locator.componentId !== locator.componentId) throw new Error('Session locator conflicts with its bound work context')
    if (v.ICODE_PLUGIN_CLI_BINDING) {
      const binding = checkedPluginCliBinding(v.ICODE_PLUGIN_CLI_BINDING), reference = binding.reference as { invocation?: unknown }
      if (binding.componentId !== context.componentId || JSON.stringify(reference.invocation) !== JSON.stringify(context)) throw new Error('CLI capability binding differs from its original native invocation')
    }
  }
  else if (v.ICODE_PLUGIN_CLI_BINDING) throw new Error('CLI capability binding requires its original native invocation')
  return { ...v }
}
const installationKey = (installation: ChrysInstallation) => JSON.stringify([installation.entry, installation.target, installation.paths.config.path, installation.paths.sessionRoot.path, installation.runtimeBindingDigest ?? null])
const fileFor = (dataDir: string, installation: ChrysInstallation, native: { sessionId: string; cwd?: string }) => {
  if (!installation.paths.sessionRoot.path || !native.sessionId || native.cwd !== undefined && !isAbsolute(native.cwd)) throw new Error('Exact native invocation identity is unavailable')
  return join(dataDir, 'session-invocations', createHash('sha256').update(JSON.stringify([installation.paths.sessionRoot.path, native.sessionId])).digest('hex') + '.json')
}
export async function readSessionBinding(dataDir: string, installation: ChrysInstallation, native: { sessionId: string; cwd?: string }): Promise<{sessionId:string;cwd:string;invocation:SessionInvocation} | undefined> {
  let handle
  try { handle = await open(fileFor(dataDir, installation, native), constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  try {
    const info = await handle.stat()
    const entry = await lstat(fileFor(dataDir, installation, native))
    if (entry.isSymbolicLink() || entry.dev !== info.dev || entry.ino !== info.ino) throw new Error('unsafe-path: saved session invocation is linked or changed')
    if (!info.isFile() || info.size > 131_072) throw new Error('Invalid saved session invocation')
    const v = JSON.parse(await handle.readFile('utf8'))
    if (Object.keys(v).sort().join(',') !== 'cwd,installation,invocation,schemaVersion,sessionId' || v.schemaVersion !== 1 || v.installation !== installationKey(installation) || v.sessionId !== native.sessionId || typeof v.cwd !== 'string' || !isAbsolute(v.cwd) || native.cwd !== undefined && v.cwd !== native.cwd) throw new Error('Saved session invocation identity changed')
    const invocation=checkedSessionInvocation(v.invocation)
    assertNativeSource(installation, {sessionId:v.sessionId,cwd:v.cwd},invocation)
    return {sessionId:v.sessionId,cwd:v.cwd,invocation}
  } finally { await handle.close() }
}
export async function readSessionInvocation(dataDir: string, installation: ChrysInstallation, native: {sessionId:string;cwd:string}) {
  return (await readSessionBinding(dataDir,installation,native))?.invocation
}
function assertNativeSource(installation:ChrysInstallation,native:{sessionId:string;cwd:string},invocation:SessionInvocation) {
  const context=invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  if(context && (context.source.sessionId!==native.sessionId || context.source.cwd!==native.cwd || context.source.owner.instanceId!==installation.entry || context.source.owner.adapterId!=='chrys'))throw new Error('Work invocation belongs to a different native session')
}
function verifyExistingInvocation(
  existing: SessionInvocation,
  invocation: SessionInvocation,
  context: ReturnType<typeof checkedBusinessInvocationContext> | '' | undefined,
  exactOriginal: boolean,
): SessionInvocation {
  const fixed = existing.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(existing.ICODE_TEAMS_INVOCATION_CONTEXT)
  const basis = (v: typeof context) => v && JSON.stringify([v.componentId, v.scope, v.authority, v.source, 'workId' in v ? v.workId : null], (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
  if (existing.ICODE_TEAMS_CLI !== invocation.ICODE_TEAMS_CLI || (fixed && context ? basis(fixed) !== basis(context) : JSON.stringify(existing) !== JSON.stringify(invocation))) throw new Error('This native session retains a different original work scope; no rebinding was performed')
  if (exactOriginal) {
    const normalize = (value: SessionInvocation) => JSON.stringify([value.ICODE_TEAMS_CLI, value.ICODE_TEAMS_WORK_CONTEXT ? JSON.parse(value.ICODE_TEAMS_WORK_CONTEXT) : null, value.ICODE_TEAMS_CONTEXT_PACKAGE ? JSON.parse(value.ICODE_TEAMS_CONTEXT_PACKAGE) : null, value.ICODE_TEAMS_INVOCATION_CONTEXT ? JSON.parse(value.ICODE_TEAMS_INVOCATION_CONTEXT) : null], (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
    if (normalize(existing) !== normalize(invocation)) throw new Error('Existing invocation does not retain this exact original locator; no binding was changed')
  }
  return existing
}
export async function bindSessionInvocation(dataDir: string, installation: ChrysInstallation, native: { sessionId: string; cwd: string }, requested: SessionInvocation, exactOriginal = false): Promise<SessionInvocation> {
  const invocation = checkedSessionInvocation(requested), context = invocation.ICODE_TEAMS_INVOCATION_CONTEXT && checkedBusinessInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  assertNativeSource(installation,native,invocation)
  const file = fileFor(dataDir, installation, native)
  const preExisting = await readSessionInvocation(dataDir, installation, native)
  if (preExisting) return verifyExistingInvocation(preExisting, invocation, context, exactOriginal)
  await ensurePrivateDirectory(join(dataDir, 'session-invocations'))
  return await withProcessLock(file + '.lock', async () => {
    const existing = await readSessionInvocation(dataDir, installation, native)
    if (existing) return verifyExistingInvocation(existing, invocation, context, exactOriginal)
    const temp = file + '.' + randomUUID()
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        const value = JSON.stringify({ schemaVersion: 1, installation: installationKey(installation), sessionId: native.sessionId, cwd: native.cwd, invocation })
        if (Buffer.byteLength(value) > 131_072) throw new Error('Saved session invocation exceeds its explicit limit')
        await handle.writeFile(value); await handle.sync()
      } finally { await handle.close() }
      await protectPrivatePath(temp)
      await rename(temp, file)
    } finally { await rm(temp, { force: true }) }
    return invocation
  })
}
