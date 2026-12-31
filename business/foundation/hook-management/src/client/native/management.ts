// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import type { HookBindingReasonCode, HookBindingView, HookManagementRequest, NativeHookRegistration, NativeHookTarget, OrphanHookEntry } from '../../contract.js'
import type { HookWriterRepositoryInspection } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import type { HookWriter } from './hook-writer-registry.js'
import { bindingRevision, discardOwnedEntries, hookDigest, hookEntryEnabled, ownedHooks, readOwnedScopes, type DiscardedEntry } from './owned-hooks.js'
import { declaredIcodeAvailability, declaredIcodeTarget, readDeclaredIcode, retireDeclaredIcodeBlocks } from './declared-icode.js'
import { sameConfigRoot } from './targets.js'
import { assertNativeHookTarget, bindingTarget, gitBindingState, gitRepositoryState } from './targets.js'
import { nativeHookFile } from './writers.js'

const describeText = (error: unknown): string => error instanceof Error ? error.message : String(error)

async function icodeBindingState(configRoot: string, dataDir: string, resolve: (tool: string) => Promise<HookWriter>): Promise<{ state: 'healthy' | 'vanished' | 'unknown'; reason?: string }> {
  try {
    const declared = await readDeclaredIcode(dataDir)
    if (declared !== undefined && sameConfigRoot(declared.configRoot, configRoot)) {
      const availability = await declaredIcodeAvailability(configRoot)
      return availability.state === 'unreadable'
        ? { state: 'unknown', reason: availability.reason }
        : { state: availability.state, ...(availability.reason === undefined ? {} : { reason: availability.reason }) }
    }
    const probed = await (await resolve('chrys')).targets()
    return probed.some(item => item.tool === 'chrys' && sameConfigRoot(item.binding.configRoot, configRoot))
      ? { state: 'healthy' }
      : { state: 'vanished', reason: `iCode 配置目录已不再被 adapter 探测或声明：${configRoot}` }
  } catch (error) {
    return { state: 'unknown', reason: describeText(error) }
  }
}

async function bindingReasonCode(target: NativeHookTarget, writer: HookWriter | undefined, dataDir: string, resolve: (tool: string) => Promise<HookWriter>): Promise<HookBindingReasonCode> {
  if (writer === undefined) return 'provider-unavailable'
  if (target.tool !== 'git') {
    if (target.tool !== 'chrys') return 'binding-changed'
    const availability = await icodeBindingState(target.configRoot, dataDir, resolve)
    return availability.state === 'vanished' ? 'repository-vanished' : availability.state === 'unknown' ? 'provider-unavailable' : 'binding-changed'
  }
  const judged = await gitBindingState(writer, target.repo)
  return judged.state === 'undeclared' ? 'repository-undeclared' : judged.state === 'vanished' ? 'repository-vanished' : 'provider-unavailable'
}

export interface OrphanScanResult {
  orphans: OrphanHookEntry[]
  errors: Array<{ tool?: string; target?: NativeHookTarget; message: string }>
}

export async function manageHooks(request: HookManagementRequest, dataDir: string, call: CallClientPlugin | undefined,
  caller: ClientPluginCaller | undefined, resolve: (tool: string) => Promise<HookWriter>,
  scanOrphans?: () => Promise<OrphanScanResult>) {
  if (request.action === 'hooks.restore' && !caller) throw new Error('Hook recovery requires its owning business plugin')
  const registrations: Array<Record<string, unknown>> = []
  for (const ledger of await readOwnedScopes(dataDir)) {
    const selected = ledger.entries.filter(entry => (!caller || entry.owner === caller.componentId) && (!request.featureId || entry.featureId === request.featureId))
    if (!selected.length) continue
    if (request.action === 'hooks.query') {
      registrations.push(...selected.map(entry => ({ nativeId: entry.nativeId, registrationId: entry.registrationId, owner: entry.owner, featureId: entry.featureId,
        target: ledger.target, source: ledger.source, enabled: hookEntryEnabled(entry), state: 'unchecked', sync: entry.handler !== undefined })))
      continue
    }
    let writer: HookWriter | undefined
    try {
      writer = await resolve(ledger.target.tool)
      const target = bindingTarget(ledger.target)
      await assertNativeHookTarget(call, ledger.target, writer)
      const reading = await writer.read(target), file = nativeHookFile(writer,target,reading)
      let result = await ownedHooks(request.action === 'hooks.restore'
        ? { action: 'hooks.repair', target: ledger.target, expectedRevision: hookDigest(reading.content), featureId: request.featureId }
        : { action: 'hooks.list', target: ledger.target }, dataDir,file,caller) as { registrations: NativeHookRegistration[]; repaired: boolean }
      if (request.action === 'hooks.restore') {
        const repaired = result.repaired, after = await writer.read(target)
        result = { ...await ownedHooks({action:'hooks.list',target:ledger.target},dataDir,nativeHookFile(writer,target,after),caller),repaired } as typeof result
      }
      registrations.push(...result.registrations.filter(entry => selected.some(item => item.nativeId === entry.nativeId)).map(entry => ({...entry,target:ledger.target,repaired:result.repaired})))
    } catch (error) {
      const reasonCode = await bindingReasonCode(ledger.target, writer, dataDir, resolve)
      registrations.push(...selected.map(entry => ({ nativeId: entry.nativeId, registrationId: entry.registrationId, owner: entry.owner, featureId: entry.featureId,
        target: ledger.target, source: ledger.source, enabled: hookEntryEnabled(entry), state: 'conflict', conflict: describeText(error), reasonCode })))
    }
  }
  if (request.action === 'hooks.query') return { registrations }
  if (request.action === 'hooks.check' && !caller && scanOrphans !== undefined) {
    const scanned = await scanOrphans()
    return {
      registrations,
      orphans: scanned.orphans,
      ...(scanned.errors.length ? { orphanScanErrors: scanned.errors } : {}),
      healthy: registrations.every(entry => entry.state === 'configured') && scanned.orphans.length === 0 && scanned.errors.length === 0,
    }
  }
  return { registrations, healthy: registrations.every(entry => entry.state === 'configured') }
}

export async function inspectBindings(request: HookManagementRequest, dataDir: string, caller: ClientPluginCaller | undefined,
  resolve: (tool: string) => Promise<HookWriter>): Promise<{ bindings: HookBindingView[] }> {
  const bindings: HookBindingView[] = [], inspections = new Map<string, HookWriterRepositoryInspection[] | { error: string }>(), icodeStates = new Map<string, { state: 'healthy' | 'vanished' | 'unknown'; reason?: string }>()
  const judgeIcode = async (configRoot: string): Promise<{ state: HookBindingView['state']; reason?: string }> => {
    const cached = icodeStates.get(configRoot)
    if (cached !== undefined) return cached
    const judged = await icodeBindingState(configRoot, dataDir, resolve)
    icodeStates.set(configRoot, judged)
    return judged
  }
  const judge = async (target: NativeHookTarget): Promise<{ state: HookBindingView['state']; reason?: string }> => {
    if (target.tool === 'chrys') return await judgeIcode(target.configRoot)
    if (target.tool !== 'git') {
      return await resolve(target.tool).then(() => ({ state: 'healthy' as const }), error => ({ state: 'unknown' as const, reason: describeText(error) }))
    }
    let inspected = inspections.get(target.tool)
    if (inspected === undefined) {
      try {
        const writer = await resolve(target.tool)
        inspected = writer.inspectRepositories === undefined
          ? { error: 'The git Hook provider does not report its declared repositories' }
          : await writer.inspectRepositories()
      } catch (error) { inspected = { error: describeText(error) } }
      inspections.set(target.tool, inspected)
    }
    return Array.isArray(inspected) ? gitRepositoryState(inspected, target.repo) : { state: 'unknown', reason: inspected.error }
  }
  for (const ledger of await readOwnedScopes(dataDir)) {
    const target = ledger.target
    if (request.tool !== undefined && target.tool !== request.tool) continue
    if (request.repo !== undefined && (target.tool !== 'git' || target.repo !== request.repo)) continue
    if (request.kind !== undefined && (target.tool !== 'git' || target.kind !== request.kind)) continue
    if (request.configRoot !== undefined && (target.tool !== 'chrys' || !sameConfigRoot(target.configRoot, request.configRoot))) continue
    const selected = ledger.entries.filter(entry => !caller || entry.owner === caller.componentId)
    if (!selected.length) continue
    const judged = await judge(target)
    bindings.push({ tool: target.tool, ...(target.tool === 'git' ? { repo: target.repo, kind: target.kind } : { configRoot: target.configRoot }),
      state: judged.state, ...(judged.reason === undefined ? {} : { reason: judged.reason }), revision: await bindingRevision(dataDir, target) })
  }
  return { bindings }
}

export async function discardBinding(request: HookManagementRequest, dataDir: string, caller: ClientPluginCaller | undefined,
  resolve: (tool: string) => Promise<HookWriter>, clientDataDir: string | undefined): Promise<{ discarded: DiscardedEntry[]; retired: string[]; revision: string }> {
  if (!caller) throw new Error('Discarding a Hook binding requires its owning business plugin')
  const tool = request.tool!
  if (tool !== 'git') {
    if (tool !== 'chrys' || request.configRoot === undefined) throw new Error('Only a git repository binding or a declared iCode configuration root is discarded through hooks.discard')
    const judged = await icodeBindingState(request.configRoot, dataDir, resolve)
    if (judged.state !== 'vanished') throw new Error(`The iCode Hook binding is not unusable (${judged.state}): ${judged.reason ?? 'resolve it through its provider'}`)
    const writer = await resolve('chrys')
    return await discardOwnedEntries(dataDir, declaredIcodeTarget({ configRoot: request.configRoot, declaredAt: '' }), caller,
      { expectedRevision: request.expectedRevision!, registrationIds: request.registrationIds }, clientDataDir,
      entries => retireDeclaredIcodeBlocks(request.configRoot!, entries, writer))
  }
  const repo = request.repo!, kind = request.kind!
  const writer = await resolve(tool)
  const judged = await gitBindingState(writer, repo)
  if (judged.state !== 'undeclared' && judged.state !== 'vanished') throw new Error(`The git Hook binding is not unusable (${judged.state}): ${judged.reason ?? 'resolve it through its provider'}`)
  return await discardOwnedEntries(dataDir, { tool, repo, kind }, caller, { expectedRevision: request.expectedRevision!, registrationIds: request.registrationIds }, clientDataDir)
}
