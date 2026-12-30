// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { open, rename, rm, link, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import type { ClientPluginCaller, ClientPluginLauncher } from '@icode-teams/plugin-sdk/host'
import type { NativeHookRegistration, NativeHookRequest, NativeHookTarget, HookExecutionPriority, OrphanHookEntry } from '../../contract.js'
import { checkedDeliveryDeclaration, hookExecutionPriorities } from '../../contract.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { effectiveHandlerWaitMs, installLocalHandler, uninstallLocalHandler, type LocalHandlerRecord } from './local-handler.js'
import { composedNativeHookDefinition, type HookExecutionMode } from './run.js'
import { sameConfigRoot } from './targets.js'

export interface NativeHookFile {
  path: string; content: string | undefined
  mode?: number
  assertHeld?(): void
  entries(content: string): Array<{ id: string; definition: Record<string, unknown> }>
  verify?(content: string): Promise<Array<{ id: string; definition: Record<string, unknown> }>>
  patch(content: string | undefined, id: string, definition: Record<string, unknown> | null): string | Promise<string>
  enabled?(definition: Record<string, unknown>, enabled: boolean): Record<string, unknown> | Promise<Record<string, unknown>>
}
export interface OwnedEntry { enabled?: boolean; featureId?: string; owner: string; registrationId: string; nativeId: string; definition: Record<string, unknown>; fingerprint: string; delivery?: { action: string }; requiresAuth?: boolean; priority?: HookExecutionPriority; handler?: LocalHandlerRecord }
export interface Ledger { version: 1; target: NativeHookTarget; source: string; entries: OwnedEntry[]; pending?: { before: string; after: string; transactionId?: string } }
const handlerInterpreters = ['node', 'shell', 'powershell'] as const
const handlerFields = ['path', 'sha256', 'interpreter', 'argv', 'timeoutMs', 'maxWaitMs', 'contextEnvironment']
const absoluteHandlerPath = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
const checkOwnedHandler = (value: unknown): value is LocalHandlerRecord => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const handler = value as Record<string, unknown>
  if (Object.keys(handler).some(key => !handlerFields.includes(key))) return false
  if (typeof handler.path !== 'string' || !absoluteHandlerPath(handler.path)) return false
  if (typeof handler.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(handler.sha256)) return false
  if (typeof handler.interpreter !== 'string' || !(handlerInterpreters as readonly string[]).includes(handler.interpreter)) return false
  if (handler.argv !== undefined && (!Array.isArray(handler.argv) || handler.argv.length > 32 || handler.argv.some(item => typeof item !== 'string' || item.length > 4096 || item.includes('\0')))) return false
  if (handler.contextEnvironment !== undefined && (typeof handler.contextEnvironment !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(handler.contextEnvironment))) return false
  if (handler.maxWaitMs !== undefined && (!Number.isSafeInteger(handler.maxWaitMs) || (handler.maxWaitMs as number) <= 0 || (handler.maxWaitMs as number) > 600_000)) return false
  return Number.isSafeInteger(handler.timeoutMs) && (handler.timeoutMs as number) > 0 && (handler.timeoutMs as number) <= 600_000
}
const checkOwnedEntry = (item: unknown): item is OwnedEntry => {
  if (!item || typeof item !== 'object') return false
  const entry = item as Partial<OwnedEntry>
  if (typeof entry.owner !== 'string' || typeof entry.nativeId !== 'string' || typeof entry.fingerprint !== 'string' || !entry.definition || typeof entry.definition !== 'object') return false
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean' || entry.featureId !== undefined && (typeof entry.featureId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.featureId))) return false
  if (entry.requiresAuth !== undefined && typeof entry.requiresAuth !== 'boolean') return false
  if (entry.priority !== undefined && !(hookExecutionPriorities as readonly unknown[]).includes(entry.priority)) return false
  if (entry.handler !== undefined && !checkOwnedHandler(entry.handler)) return false
  return entry.delivery === undefined || checkedDeliveryDeclaration(entry.delivery)
}
const checkOwnedEntries = (entries: unknown): entries is OwnedEntry[] => Array.isArray(entries) && entries.every(checkOwnedEntry) && new Set(entries.map(item => item.nativeId)).size === entries.length
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])) : item)
const teamsNativeIdPattern = /^teams\.([a-z0-9][a-z0-9-]{0,127})\.([a-z0-9][a-z0-9-]{0,63})$/
export function parseTeamsNativeId(id: string): { claimedOwner: string; registrationId: string } | undefined {
  const match = teamsNativeIdPattern.exec(id)
  return match ? { claimedOwner: match[1]!, registrationId: match[2]! } : undefined
}
export function canonicalNativeEntries(entries: ReadonlyArray<{ id: string; definition: Record<string, unknown> }>): string {
  return canonical(entries)
}
const requireClientDataDir = (value: string | undefined): string => {
  if (!value) throw new Error('The client data directory is required to manage a local Hook handler')
  return value
}
export const hookDigest = (content: string | undefined) => createHash('sha256').update(content === undefined ? 'absent' : 'file:' + content).digest('hex')
export const entryFingerprint = (definition: Record<string, unknown>): string => hookDigest(canonical(definition))
const scope = (target: NativeHookTarget) => target.tool === 'git'
  ? { tool: 'git', repo: target.repo, kind: target.kind }
  : { tool: target.tool, configRoot: target.configRoot }
const sameScope = (a: NativeHookTarget, b: NativeHookTarget): boolean => {
  if (a.tool !== b.tool) return false
  if (a.tool === 'git') return (b as { repo: string }).repo === a.repo && (b as { kind: string }).kind === a.kind
  return sameConfigRoot((a as { configRoot: string }).configRoot, (b as { configRoot: string }).configRoot)
}
const ledgerFile = (dataDir: string, target: NativeHookTarget) => join(dataDir, 'hook-ownership', hookDigest(canonical(scope(target))) + '.json')
const ledgerTransactionFile = (path: string, transactionId: string) => `${path}.${transactionId}.txn`
async function resolveLedgerPath(dataDir: string, target: NativeHookTarget): Promise<string> {
  const direct = ledgerFile(dataDir, target)
  if (target.tool === 'git' || await readBoundedFile(direct) !== undefined) return direct
  const directory = join(dataDir, 'hook-ownership')
  let names: string[]
  try { names = await readdir(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return direct
    throw error
  }
  for (const name of names.filter(item => item.endsWith('.json')).sort()) {
    const raw = await readBoundedFile(join(directory, name))
    if (raw === undefined) continue
    let stored: Ledger
    try { stored = JSON.parse(raw) } catch { throw new Error('Hook ownership ledger is malformed or its binding changed') }
    if (stored && typeof stored === 'object' && stored.target && sameScope(stored.target, target)) return join(directory, name)
  }
  return direct
}
async function atomic(path: string, next: string, previous: string | undefined, mode = 0o600) {
  await checkedDirectory(dirname(path), true)
  if (Buffer.byteLength(next) > 256 * 1024) throw new Error('Hook management document exceeds the size limit')
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    const fd = await open(temp, 'wx', mode)
    try { await fd.writeFile(next, 'utf8'); await fd.sync() } finally { await fd.close() }
    if (await readBoundedFile(path) !== previous) throw new Error('Hook configuration changed during atomic write')
    if (previous === undefined) { await link(temp, path); await rm(temp) }
    else {
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0 && await readBoundedFile(path) !== previous) throw new Error('Hook configuration changed during atomic write')
        try { await rename(temp, path); break }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EPERM' || attempt >= 3) throw error
          await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)))
        }
      }
    }
  } finally { await rm(temp, {force:true}) }
}
function inspectEntries(parsed: Array<{id:string;definition:Record<string,unknown>}>, entries: OwnedEntry[]) {
  return entries.map(item => {
    const found = parsed.filter(entry => entry.id === item.nativeId)
    const state: NativeHookRegistration['state'] = found.length === 0 ? 'missing' : found.length > 1 ? 'conflict'
      : hookDigest(canonical(found[0].definition)) === item.fingerprint ? 'configured' : 'drifted'
    return { item, state, ...(state === 'configured' ? {} : { conflict: state === 'missing' ? 'Native Hook is missing' : state === 'drifted' ? 'Native Hook differs from its registration' : 'Native Hook id is duplicated' }) }
  })
}
export const hookEntryEnabled = (entry: OwnedEntry): boolean => entry.enabled ?? entry.definition.enabled !== false
async function readLedger(dataDir: string, target: NativeHookTarget, source?: string, recoverPending = true): Promise<{path:string; raw:string|undefined; value:Ledger}> {
  await checkedDirectory(dataDir, true)
  await checkedDirectory(join(dataDir,'hook-ownership'), true)
  const path = await resolveLedgerPath(dataDir,target), raw = await readBoundedFile(path)
  let value: Ledger = raw === undefined ? {version:1,target,source:source ?? '',entries:[]} : JSON.parse(raw)
  if (value.version !== 1 || !sameScope(value.target, target) || (source !== undefined && value.source !== source) || !checkOwnedEntries(value.entries)) throw new Error('Hook ownership ledger is malformed or its binding changed')
  if (value.pending) {
    const pending = value.pending
    const validDigest = (digest: unknown): digest is string => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
    if (!validDigest(pending.before) || !validDigest(pending.after)
      || pending.transactionId !== undefined && (typeof pending.transactionId !== 'string' || !/^[a-f0-9-]{36}$/.test(pending.transactionId))) {
      throw new Error('An interrupted Hook transaction requires explicit resolution; no configuration was silently replaced')
    }
    if (!recoverPending) throw new Error('Hook transaction in progress; retry after management completes')
    const nativeContent = value.source ? await readBoundedFile(value.source) : undefined
    const nativeDigest = hookDigest(nativeContent)
    const transactionPath = pending.transactionId === undefined ? undefined : ledgerTransactionFile(path, pending.transactionId)
    if (transactionPath !== undefined && nativeDigest === pending.after) {
      const transaction = await readBoundedFile(transactionPath)
      if (transaction === undefined) throw new Error('An interrupted Hook transaction lost its recovery record; native configuration was left untouched')
      let desired: unknown
      try { desired = JSON.parse(transaction) } catch { throw new Error('An interrupted Hook transaction has an invalid recovery record; native configuration was left untouched') }
      if (!desired || typeof desired !== 'object' || Array.isArray(desired)) throw new Error('An interrupted Hook transaction has an invalid recovery record; native configuration was left untouched')
      const record = desired as Record<string, unknown>
      if (record.version !== 1 || !record.target || typeof record.target !== 'object' || !sameScope(record.target as NativeHookTarget, target)) {
        throw new Error('An interrupted Hook transaction recovery record does not match its binding')
      }
      if (record.deleteLedger === true) {
        if (await readBoundedFile(path) !== raw) throw new Error('Hook ledger changed during interrupted transaction recovery')
        await rm(path)
        await rm(transactionPath, { force: true })
        const empty = { version: 1 as const, target, source: value.source, entries: [] }
        return { path, raw: undefined, value: empty }
      }
      const recovered = desired as Ledger
      if (typeof recovered.source !== 'string' || recovered.source !== value.source || recovered.pending !== undefined || !checkOwnedEntries(recovered.entries)) {
        throw new Error('An interrupted Hook transaction recovery record is malformed')
      }
      const recoveredRaw = JSON.stringify(recovered)
      await atomic(path, recoveredRaw, raw)
      await rm(transactionPath, { force: true })
      return { path, raw: recoveredRaw, value: recovered }
    }
    if (nativeDigest === pending.before) {
      const restored = { ...value }
      delete restored.pending
      const restoredRaw = JSON.stringify(restored)
      await atomic(path, restoredRaw, raw)
      if (transactionPath !== undefined) await rm(transactionPath, { force: true })
      value = restored
      return { path, raw: restoredRaw, value }
    }
    throw new Error('An interrupted Hook transaction requires explicit resolution; the native document changed after interruption')
  }
  return {path,raw,value}
}
type OwnershipSnapshot = Awaited<ReturnType<typeof readLedger>>
type DeliveryConflict = {
  registrationId: string
  nativeId: string
  reason: 'unowned' | 'duplicate' | 'foreign' | 'drifted'
  fields: string[]
}

const dispatcherMatches = (target: NativeHookTarget, existing: Record<string, unknown>, proposed: Record<string, unknown>) =>
  (target.tool === 'chrys' || target.tool === 'git' && target.kind === 'post-commit') && canonical(existing) === canonical(proposed)

function deliveryGroup(request: NativeHookRequest, owner: string, launcher: ClientPluginLauncher, ledger: OwnershipSnapshot, file: NativeHookFile) {
  const parsed = file.content === undefined ? [] : file.entries(file.content)
  const conflicts: DeliveryConflict[] = []
  const changes: OwnedEntry[] = []
  const entries = [...ledger.value.entries]
  for (const item of request.deliveries!) {
    const { registrationId, delivery, priority } = item
    const nativeId = `teams.${owner}.${registrationId}`
    const existing = ledger.value.entries.find(entry => entry.nativeId === nativeId)
    const current = parsed.filter(entry => entry.id === nativeId)
    const definition = composedNativeHookDefinition(request.target, item.definition, launcher, nativeId, 'delivery', String(item.definition.event))
    const fingerprint = entryFingerprint(definition)
    const observed = current[0]?.definition
    const fields = observed === undefined ? [] : ['description', 'enabled', 'event', 'execution', 'match', 'run'].filter(key =>
      canonical(observed[key]) !== canonical(definition[key]))
    if (current.length > 1) {
      conflicts.push({ registrationId, nativeId, reason: 'duplicate', fields: [] })
    } else if (existing && (existing.owner !== owner || existing.registrationId !== registrationId || !existing.delivery || existing.handler)) {
      conflicts.push({ registrationId, nativeId, reason: 'foreign', fields: [] })
    } else if (observed && !existing && !dispatcherMatches(request.target, observed, definition)) {
      conflicts.push({ registrationId, nativeId, reason: 'unowned', fields })
    } else if (observed && existing && entryFingerprint(observed) !== existing.fingerprint && entryFingerprint(observed) !== fingerprint) {
      const sameDispatcher = existing.definition.run !== undefined && canonical(observed.run) === canonical(existing.definition.run)
      conflicts.push({ registrationId, nativeId, reason: sameDispatcher ? 'drifted' : 'foreign', fields })
    }
    const entry: OwnedEntry = {
      ...existing, owner, registrationId, nativeId, delivery, definition, fingerprint,
      enabled: item.definition.enabled !== false, ...(priority === undefined ? {} : { priority }),
    }
    if (!observed || entryFingerprint(observed) !== fingerprint) changes.push(entry)
    if (existing) entries[entries.indexOf(existing)] = entry
    else entries.push(entry)
  }
  const revision = hookDigest(canonical({
    source: file.path, target: request.target, owner, entries, document: hookDigest(file.content), ledger: hookDigest(ledger.raw),
  }))
  return { entries, changes, conflicts, revision, source: file.path }
}

async function applyDeliveryGroup(request: NativeHookRequest, owner: string, launcher: ClientPluginLauncher, ledger: OwnershipSnapshot, file: NativeHookFile) {
  const { revision, conflicts, source, entries, changes } = deliveryGroup(request, owner, launcher, ledger, file)
  if (request.action === 'hooks.plan-deliveries') return { revision, source, conflicts }
  if (revision !== request.expectedRevision) throw new Error('Hook group revision conflict; inspect the configuration again')
  if (conflicts.some(item => item.reason !== 'drifted') || conflicts.length && !request.confirmed) {
    throw new Error('Hook group contains unresolved conflicts; inspect the configuration again')
  }
  if (request.confirmed && !conflicts.length) throw new Error('The confirmed Hook repair is no longer applicable')
  let next = file.content
  for (const entry of changes) next = await file.patch(next, entry.nativeId, entry.definition)
  if (next === undefined) throw new Error('The Hook group produced no native definition')
  const projected = file.verify ? await file.verify(next) : file.entries(next)
  const expected = new Set(request.deliveries!.map(item => `teams.${owner}.${item.registrationId}`))
  const managed = entries.filter(item => expected.has(item.nativeId))
  if (managed.length !== expected.size || inspectEntries(projected, managed).some(item => item.state !== 'configured')) {
    throw new Error('Native Hook group projection failed verification')
  }
  const unchanged = (values: typeof projected) => values.filter(item => !expected.has(item.id))
  const original = file.content === undefined ? [] : file.entries(file.content)
  if (canonical(unchanged(original)) !== canonical(unchanged(projected))) throw new Error('The Hook group modified unrelated entries')
  file.assertHeld?.()
  const backup = conflicts.length ? `${file.path}.${randomUUID()}.bak` : undefined
  if (backup) await atomic(backup, file.content!, undefined)
  if (file.content !== next || canonical(ledger.value.entries) !== canonical(entries)) {
    await commitRegistrationChanges(ledger, file, next, entries)
  }
  return { source, revision: hookDigest(next), registered: managed.map(item => item.registrationId), ...(backup ? { backup } : {}) }
}

async function commitRegistrationChanges(ledger: OwnershipSnapshot, file: NativeHookFile, next: string | undefined, entries: OwnedEntry[]) {
  const observed = hookDigest(file.content)
  if (await readBoundedFile(file.path) !== file.content) throw new Error('Hook configuration changed before commit')
  const committed=JSON.stringify({...ledger.value,entries})
  if((next===undefined?0:Buffer.byteLength(next))>256*1024||Buffer.byteLength(committed)>256*1024-1024) throw new Error('Native Hook or ownership ledger exceeds the size limit')
  const transactionId = randomUUID()
  const transactionPath = ledgerTransactionFile(ledger.path, transactionId)
  const transaction = entries.length === 0
    ? JSON.stringify({ version: 1, target: ledger.value.target, deleteLedger: true })
    : committed
  file.assertHeld?.()
  await atomic(transactionPath, transaction, undefined)
  const pending=JSON.stringify({...ledger.value,pending:{before:observed,after:hookDigest(next),transactionId}})
  try {
    file.assertHeld?.()
    await atomic(ledger.path,pending,ledger.raw)
  }
  catch (error) { await rm(transactionPath, { force: true }); throw error }
  file.assertHeld?.()
  if(next!==file.content) await atomic(file.path,next!,file.content,file.mode)
  if(await readBoundedFile(file.path)!==next) throw new Error('Native Hook write could not be verified; interrupted transaction retained')
  file.assertHeld?.()
  if(entries.length===0) {
    if(await readBoundedFile(ledger.path)!==pending) throw new Error('Interrupted Hook transaction requires explicit resolution; no configuration was silently replaced')
    await rm(ledger.path)
  } else await atomic(ledger.path,committed,pending)
  await rm(transactionPath, { force: true })
}

export async function ownedHooks(request: NativeHookRequest, dataDir: string, file: NativeHookFile, caller?: ClientPluginCaller, clientDataDir?: string, launcher?: ClientPluginLauncher, recoverPending = true) {
  const ledger = await readLedger(dataDir,request.target,file.path,recoverPending)
  const parsed = file.content === undefined ? [] : file.entries(file.content)
  const observed = hookDigest(file.content)
  const registration = (item: OwnedEntry, state: NativeHookRegistration['state'], conflict: string|undefined, revision: string): NativeHookRegistration => ({registrationId:item.registrationId,nativeId:item.nativeId,owner:item.owner,definition:item.definition,source:file.path,revision,state,enabled:hookEntryEnabled(item),...(item.featureId===undefined?{}:{featureId:item.featureId}),...(conflict===undefined?{}:{conflict}),...(item.requiresAuth===undefined?{}:{requiresAuth:item.requiresAuth}),...(item.priority===undefined?{}:{priority:item.priority}),...(item.handler===undefined?{}:{sync:true})})
  const selected = ledger.value.entries.filter(item => (!caller || item.owner === caller.componentId) && (!request.featureId || item.featureId === request.featureId) && (!request.registrationId || item.registrationId === request.registrationId))
  if (request.action === 'hooks.list') return { registrations: inspectEntries(parsed, selected).map(({item,state,conflict}) => registration(item,state,conflict,observed)), revision: observed, source: file.path, repaired: false }
  if (!caller || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(caller.componentId)) throw new Error('Hook registration mutations require a verified immediate calling plugin; manual editing manages user entries only')
  if (request.action === 'hooks.plan-deliveries' || request.action === 'hooks.commit-deliveries') {
    if (!launcher || !request.deliveries?.length) throw new Error('A Hook delivery group requires a launcher and definitions')
    return await applyDeliveryGroup(request, caller.componentId, launcher, ledger, file)
  }
  if (request.action === 'hooks.repair') {
    if (request.expectedRevision !== observed) throw new Error('Hook revision conflict; re-read before repairing')
    let next = file.content
    const owned = selected.filter(item => item.owner === caller.componentId)
    for (const {item,state} of inspectEntries(parsed, owned)) {
      if (state === 'conflict') throw new Error('Native Hook id is duplicated; repair cannot determine ownership')
      if (state !== 'configured') next = await file.patch(next,item.nativeId,item.definition)
    }
    const restored = next === undefined ? [] : file.verify ? await file.verify(next) : file.entries(next)
    if (inspectEntries(restored, owned).some(entry => entry.state !== 'configured')) throw new Error('Hook repair could not be verified; native projection still differs from its registration')
    const repaired = next !== file.content
    if (repaired) await commitNativeHookFile(file.path,next!,file.content,file.mode)
    return { registrations: owned.map(item => registration(item,'configured',undefined,hookDigest(next))), revision: hookDigest(next), source: file.path, repaired }
  }
  const owner=caller.componentId, registrationId=request.registrationId!, nativeId=`teams.${owner}.${registrationId}`
  const existing=ledger.value.entries.find(item=>item.nativeId===nativeId)
  if (request.definition && Object.hasOwn(request.definition,'id')) throw new Error('Native Hook id is host-derived; definitions must not supply id')
  if (request.handler !== undefined && request.delivery !== undefined) throw new Error('A Hook registration declares either a synchronous handler or an asynchronous delivery, not both')
  const mode: HookExecutionMode | undefined = request.handler !== undefined ? 'handler' : request.delivery !== undefined ? 'delivery' : existing?.handler !== undefined ? 'handler' : existing?.delivery !== undefined ? 'delivery' : undefined
  const handlerWaitMs = request.handler !== undefined ? effectiveHandlerWaitMs(request.handler) : existing?.handler?.maxWaitMs
  let definition: Record<string, unknown> | undefined
  if (request.action === 'hooks.set-enabled') {
    if (!existing) throw new Error('Native enabled operation is unavailable')
    if (request.target.tool === 'git') {
      if (!launcher || !mode) throw new Error('The installation launcher or execution mode is unavailable')
      definition = request.enabled ? composedNativeHookDefinition(request.target, {}, launcher, nativeId, mode, request.target.kind, handlerWaitMs, request.handler?.contextEnvironment ?? existing?.handler?.contextEnvironment)
        : { script: '#!/bin/sh\n# Hook disabled by hook-management\n:\n' }
    } else definition = file.enabled ? await file.enabled(existing.definition, request.enabled!) : existing.definition
  } else if (request.action !== 'hooks.remove') {
    if (!mode) throw new Error('A Hook registration must declare an owner handler or delivery action')
    if (!launcher) throw new Error('The installation launcher is unavailable; the native Hook run cannot be generated')
    const intent = request.definition ?? {}
    const preservedIntent = request.action === 'hooks.update' && request.target.tool === 'chrys' && existing && intent.enabled === undefined
      ? { ...intent, enabled: hookEntryEnabled(existing) } : intent
    definition = composedNativeHookDefinition(request.target, preservedIntent, launcher, nativeId, mode, request.target.tool === 'git' ? request.target.kind : String(intent.event ?? ''), handlerWaitMs, request.handler?.contextEnvironment ?? existing?.handler?.contextEnvironment)
  }
  const current=parsed.filter(item=>item.id===nativeId)
  if (existing && existing.owner!==owner) throw new Error('Registered Hook belongs to another plugin; change it through its owning plugin')
  if (existing && current.length>1) throw new Error('Native Hook id is duplicated outside its owner; resolve the duplicate entries first')
  const recoverDispatcher = !existing && request.action === 'hooks.register' && mode === 'delivery'
    && current.length === 1 && dispatcherMatches(request.target, current[0]!.definition, definition!)
  if (!existing && current.length && !recoverDispatcher) {
    throw new Error(`原生 Hook 配置文件 ${file.path} 已有同名条目 ${nativeId}，未覆盖。请备份配置，在「Hook 诊断」页核对该条目的归属或清理孤儿条目后再重装。`)
  }
  if (request.action==='hooks.register' && existing) {
    if (canonical(definition)!==canonical(existing.definition)) throw new Error('Registration already exists with a different native definition; update with revision')
    if (request.featureId !== undefined && request.featureId !== existing.featureId
      || request.requiresAuth !== undefined && request.requiresAuth !== existing.requiresAuth
      || request.priority !== undefined && request.priority !== existing.priority
      || request.delivery !== undefined && canonical(request.delivery) !== canonical(existing.delivery)) throw new Error('Registration already exists with different metadata; update with revision')
  }
  if (request.action!=='hooks.register' && !existing) throw new Error('Calling plugin does not own this registration')
  if (request.action!=='hooks.register' && request.expectedRevision!==observed || request.action==='hooks.register'&&request.expectedRevision!==undefined&&request.expectedRevision!==observed) throw new Error('Hook revision conflict; re-read before changing configuration')
  const intact = existing !== undefined && current.length===1 && hookDigest(canonical(current[0].definition))===existing.fingerprint
  if (request.action==='hooks.register' && existing && intact
    && hookDigest(canonical(definition!))===existing.fingerprint && request.handler===undefined && (request.featureId===undefined || request.featureId===existing.featureId) && (request.requiresAuth===undefined || request.requiresAuth===existing.requiresAuth) && (request.priority===undefined || request.priority===existing.priority) && (request.delivery===undefined || canonical(request.delivery)===canonical(existing.delivery))) return {registration:registration(existing,'configured',undefined,observed),revision:observed}
  const removing=request.action==='hooks.remove'
  const next=recoverDispatcher || removing && current.length===0 ? file.content : await file.patch(file.content,nativeId,removing?null:definition!)
  const entries=ledger.value.entries.filter(item=>item.nativeId!==nativeId)
  const delivery=mode === 'handler' ? undefined : request.delivery ?? existing?.delivery
  const requiresAuth=request.requiresAuth ?? existing?.requiresAuth
  const priority=mode === 'handler' ? undefined : request.priority ?? existing?.priority
  const handler = request.action === 'hooks.remove' || mode !== 'handler' ? undefined
    : request.handler !== undefined ? await installLocalHandler(requireClientDataDir(clientDataDir), nativeId, request.handler)
    : existing?.handler
  const enabled = request.action === 'hooks.set-enabled' ? request.enabled! : request.definition?.enabled === undefined ? (existing ? hookEntryEnabled(existing) : true) : request.definition.enabled !== false
  const featureId = request.featureId ?? existing?.featureId
  if(request.action!=='hooks.remove') entries.push({owner,registrationId,nativeId,enabled,...(featureId===undefined?{}:{featureId}),definition:definition!,fingerprint:hookDigest(canonical(definition)),...(delivery===undefined?{}:{delivery}),...(requiresAuth===undefined?{}:{requiresAuth}),...(priority===undefined?{}:{priority}),...(handler===undefined?{}:{handler})})
  await commitRegistrationChanges(ledger, file, next, entries)
  if(existing?.handler!==undefined && handler===undefined) await uninstallLocalHandler(requireClientDataDir(clientDataDir),nativeId)
  return {revision:hookDigest(next), registration:request.action==='hooks.remove'?undefined:{registrationId,nativeId,owner,definition,source:file.path,revision:hookDigest(next),state:'configured',enabled,...(featureId===undefined?{}:{featureId}),...(requiresAuth===undefined?{}:{requiresAuth}),...(handler===undefined?{}:{sync:true})}}
}
export async function assertUnchangedOwnedHooks(dataDir:string,target:NativeHookTarget,path:string,entries:Array<{id:string;definition:Record<string,unknown>}>) {
  const ledger=await readLedger(dataDir,target,path)
  for(const item of ledger.value.entries) if(entries.filter(entry=>entry.id===item.nativeId&&hookDigest(canonical(entry.definition))===item.fingerprint).length!==1) throw Object.assign(new Error(`Hook ${item.nativeId} belongs to ${item.owner}; change it through its owning plugin`), { status: 403 })
}
export async function commitNativeHookFile(path:string,next:string,previous:string|undefined,mode?:number) { await atomic(path,next,previous,mode) }
export async function removeNativeHookFile(path:string,previous:string|undefined) {
  if (previous === undefined || await readBoundedFile(path) !== previous) throw Object.assign(new Error('Hook configuration changed during removal'), { status: 409 })
  await rm(path)
}
export async function bindingRevision(dataDir: string, target: NativeHookTarget): Promise<string> {
  return hookDigest((await readLedger(dataDir, target)).raw)
}

export interface DiscardedEntry { registrationId: string; nativeId: string; owner: string }
export async function discardOwnedEntries(dataDir: string, target: NativeHookTarget, caller: ClientPluginCaller,
  request: { expectedRevision: string; registrationIds?: string[] }, clientDataDir?: string,
  retire?: (entries: OwnedEntry[]) => Promise<string[]>): Promise<{ discarded: DiscardedEntry[]; retired: string[]; revision: string }> {
  const ledger = await readLedger(dataDir, target), current = hookDigest(ledger.raw)
  if (request.expectedRevision !== current) throw new Error('Hook ledger revision conflict; re-read the binding before discarding')
  const owned = ledger.value.entries.filter(item => item.owner === caller.componentId)
  if (request.registrationIds !== undefined) {
    const foreign = request.registrationIds.filter(id => !owned.some(item => item.registrationId === id))
    if (foreign.length) throw new Error("Hook registration is not owned by the calling plugin; discard only drops the caller's own entries")
  }
  const selected = request.registrationIds === undefined ? owned : owned.filter(item => request.registrationIds!.includes(item.registrationId))
  if (!selected.length) return { discarded: [], retired: [], revision: current }
  const retired = retire === undefined ? [] : await retire(selected)
  const remaining = ledger.value.entries.filter(item => !selected.includes(item))
  const committed = JSON.stringify({ ...ledger.value, entries: remaining })
  if (remaining.length === 0) await rm(ledger.path)
  else await atomic(ledger.path, committed, ledger.raw)
  for (const item of selected) if (item.handler !== undefined) await uninstallLocalHandler(requireClientDataDir(clientDataDir), item.nativeId)
  return { discarded: selected.map(item => ({ registrationId: item.registrationId, nativeId: item.nativeId, owner: item.owner })), retired, revision: remaining.length === 0 ? hookDigest(undefined) : hookDigest(committed) }
}

export async function readOwnedScopes(dataDir: string, recoverPending = true): Promise<Ledger[]> {
  const directory = join(dataDir, 'hook-ownership')
  let names: string[]
  try { names = await readdir(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const scopes: Ledger[] = []
  for (const name of names.filter(item => item.endsWith('.json')).sort()) {
    const raw = await readBoundedFile(join(directory,name))
    if (raw === undefined) throw new Error('Hook ownership ledger disappeared during inspection')
    let value = JSON.parse(raw) as Ledger
    if (value.version !== 1 || !value.target || typeof value.source !== 'string' || !checkOwnedEntries(value.entries)) throw new Error('Hook ownership ledger is malformed or its binding changed')
    if (value.pending) {
      const recovered = await readLedger(dataDir, value.target, value.source, recoverPending)
      if (recovered.raw === undefined) continue
      value = recovered.value
    }
    scopes.push(value)
  }
  return scopes
}
export interface OwnedDeliveryEntry extends OwnedEntry { tool: NativeHookTarget['tool']; target: NativeHookTarget; source: string }
export async function findOwnedDeliveryEntry(dataDir: string, nativeId: string): Promise<OwnedDeliveryEntry | undefined> {
  const found = (await readOwnedScopes(dataDir, false)).flatMap(ledger => ledger.entries.filter(entry => entry.nativeId === nativeId).map(entry => ({...entry,tool:ledger.target.tool,target:ledger.target,source:ledger.source})))
  if (found.length > 1) throw new Error('Hook registration id is ambiguous across tool bindings; use a unique id per binding')
  return found[0]
}

export async function findOrphanEntries(
  dataDir: string,
  target: NativeHookTarget,
  path: string,
  content: string | undefined,
  parsed: ReadonlyArray<{ id: string; definition: Record<string, unknown> }>,
  writable: boolean,
): Promise<OrphanHookEntry[]> {
  if (!parsed.length) return []
  const ledger = await readLedger(dataDir, target, path)
  const ownedIds = new Set(ledger.value.entries.map(item => item.nativeId))
  const revision = hookDigest(content)
  const key = path.split(/[\\/]/).at(-1)!
  const seen = new Set<string>()
  const orphans: OrphanHookEntry[] = []
  for (const entry of parsed) {
    const matched = parseTeamsNativeId(entry.id)
    if (!matched || ownedIds.has(entry.id) || seen.has(entry.id)) continue
    seen.add(entry.id)
    const event = typeof entry.definition.event === 'string' && entry.definition.event
      ? entry.definition.event
      : target.tool === 'git' ? target.kind : undefined
    orphans.push({
      nativeId: entry.id,
      claimedOwner: matched.claimedOwner,
      registrationId: matched.registrationId,
      target,
      key,
      source: path,
      revision,
      writable,
      ...(event === undefined ? {} : { event }),
    })
  }
  return orphans
}

export async function assertOrphanCleanupAllowed(
  dataDir: string,
  target: NativeHookTarget,
  path: string,
  nativeId: string,
): Promise<void> {
  if (!parseTeamsNativeId(nativeId)) {
    throw Object.assign(new Error(`Hook ${nativeId} is not a teams.<owner>.<id> orphan entry and cannot be removed through orphan cleanup`), { status: 400 })
  }
  const ledger = await readLedger(dataDir, target, path)
  const localOwned = ledger.value.entries.find(item => item.nativeId === nativeId)
  if (localOwned) {
    throw Object.assign(new Error(`Hook ${nativeId} belongs to ${localOwned.owner}; change it through its owning plugin`), { status: 403 })
  }
  const scopes = await readOwnedScopes(dataDir)
  for (const scopeLedger of scopes) {
    const owned = scopeLedger.entries.find(item => item.nativeId === nativeId)
    if (owned) {
      throw Object.assign(new Error(`Hook ${nativeId} belongs to ${owned.owner}; change it through its owning plugin`), { status: 403 })
    }
  }
}

export async function backupNativeHookFile(
  dataDir: string,
  sourcePath: string,
  content: string,
  revision: string,
): Promise<string> {
  const backupDir = join(dataDir, 'orphan-backups')
  await checkedDirectory(backupDir, true)
  const safeName = (sourcePath.split(/[\\/]/).at(-1) ?? 'hooks').replace(/[^A-Za-z0-9._-]/g, '_')
  const backupPath = join(backupDir, `${Date.now()}-${revision.slice(0, 12)}-${randomUUID().slice(0, 8)}-${safeName}.bak`)
  const fd = await open(backupPath, 'wx', 0o600)
  try {
    await fd.writeFile(content, 'utf8')
    await fd.sync()
  } finally {
    await fd.close()
  }
  return backupPath
}
