// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isOwnerCli, executeOwnerCli, createCliOperationCache } from './cli.js'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig, ClientPluginLauncher } from '@icode-teams/plugin-sdk/host'
import type { PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import { checkedHookManagementRequest, managementActions, checkedHookDeliveryRequest, checkedNativeHookDeclarationRequest, checkedNativeHookEditorRequest, checkedNativeHookRequest, hookDeliveryActions, nativeHookDeclarationActions, nativeHookEditorActions, type HookManagementRequest, type HookDeliveryRequest, type NativeHookCapabilities, type NativeHookDeclarationRequest, type NativeHookEditorRequest, type NativeHookRequest } from '../contract.js'
import { AGENT_ADAPTER_EXTENSION_POINT, AGENT_ADAPTER_SPI_VERSION, HOOK_WRITER_EXTENSION_POINT, HOOK_WRITER_SPI_VERSION } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { HookWriterRegistry, remoteHookWriter, type HookWriter } from './native/hook-writer-registry.js'
import type { HookWriterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import { createHookRuntime } from './native/runtime.js'
import { compositeIcodeWriter, declareIcodeConfigRoot, previewIcodeRotation, probeIcodeConfigRoot } from './native/declared-icode.js'
import { discardBinding, inspectBindings, manageHooks } from './native/management.js'
import { builtInWriters, nativeHookFile } from './native/writers.js'
import { assertNativeHookTarget, bindingTarget, toNativeTarget, toNativeView } from './native/targets.js'
import { readNativeHooks, removeNativeHooks, removeOrphanNativeHook, saveNativeHooks } from './native/human.js'
import { findOrphanEntries, ownedHooks } from './native/owned-hooks.js'
import { clientDataDirectory } from './native/local-handler.js'
import type { OrphanHookEntry } from '../contract.js'
import type { OrphanScanResult } from './native/management.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const nativeCapabilities = (description: HookWriterDescription): NativeHookCapabilities => ({
  tool: description.tool as NativeHookCapabilities['tool'], scope: 'user', events: description.capabilities.events,
  operations: { list: description.capabilities.list, register: description.capabilities.register, update: description.capabilities.update, setEnabled: description.capabilities.register || description.capabilities.setEnabled, remove: description.capabilities.remove },
  payload: description.capabilities.payload,
  ...(description.capabilities.reason === undefined ? {} : { reason: description.capabilities.reason }),
})
const decodeEntry = (entry: { id: string; definition: Record<string, unknown> }) => ({ id: entry.id, ...entry.definition })

const channel = (callPlugin?: CallClientPlugin): CallClientPlugin => {
  if (!callPlugin) throw new Error('A client plugin channel is required to resolve native Hook targets')
  return callPlugin
}
const externalHookWriters = (
  callPlugin: CallClientPlugin | undefined,
  dataDir: string,
  extensions?: PluginExtensionRegistry,
): HookWriter[] => {
  const writerEntries = extensions?.list(HOOK_WRITER_EXTENSION_POINT, { version: HOOK_WRITER_SPI_VERSION }) ?? []
  const seenWriterIds = new Map<string, string>()
  const writerComponentIds = new Set<string>()
  const externalWriters: HookWriter[] = []
  for (const entry of writerEntries) {
    if (entry.id !== undefined) {
      const existing = seenWriterIds.get(entry.id)
      if (existing !== undefined && existing !== entry.componentId) {
        throw new Error(`Multiple active Hook writers claim extension id "${entry.id}": ${existing} and ${entry.componentId}`)
      }
      seenWriterIds.set(entry.id, entry.componentId)
    }
    if (writerComponentIds.has(entry.componentId)) continue
    writerComponentIds.add(entry.componentId)
    const remote = remoteHookWriter(channel(callPlugin), entry.componentId)
    externalWriters.push(entry.componentId === 'agent-adapter-icode' ? compositeIcodeWriter(remote, dataDir) : remote)
  }
  return externalWriters
}

const writerRegistry = (
  callPlugin: CallClientPlugin | undefined,
  dataDir: string,
  extensions?: PluginExtensionRegistry,
) => {
  const externalWriters = externalHookWriters(callPlugin, dataDir, extensions)
  const adapterEntries = extensions?.list(AGENT_ADAPTER_EXTENSION_POINT, { version: AGENT_ADAPTER_SPI_VERSION }) ?? []
  const activeAdapterComponents = new Set(adapterEntries.map(entry => entry.componentId))
  return new HookWriterRegistry([
    ...builtInWriters(callPlugin, activeAdapterComponents),
    ...externalWriters,
  ])
}

async function scanOrphanHooks(
  callPlugin: CallClientPlugin | undefined,
  dataDir: string,
  extensions?: PluginExtensionRegistry,
): Promise<OrphanScanResult> {
  if (!callPlugin) return { orphans: [], errors: [] }
  const writers = externalHookWriters(callPlugin, dataDir, extensions)
  const orphans: OrphanHookEntry[] = []
  const errors: OrphanScanResult['errors'] = []
  const seen = new Set<string>()
  for (const writer of writers) {
    let targets
    try {
      targets = await writer.targets()
    } catch (error) {
      errors.push({ message: error instanceof Error ? error.message : String(error) })
      continue
    }
    for (const writerTarget of targets) {
      const nativeTarget = toNativeTarget(writerTarget)
      try {
        const description = await writer.describe(writerTarget)
        if (!description.capabilities.register) continue
        const reading = await writer.read(writerTarget)
        const found = await findOrphanEntries(dataDir, nativeTarget, reading.path, reading.content, reading.entries, description.capabilities.remove)
        for (const item of found) {
          const dedupeKey = `${item.source}\0${item.nativeId}`
          if (seen.has(dedupeKey)) continue
          seen.add(dedupeKey)
          orphans.push(item)
        }
      } catch (error) {
        errors.push({ tool: nativeTarget.tool, target: nativeTarget, message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return { orphans, errors }
}
const resolveWriter = async (
  callPlugin: CallClientPlugin | undefined,
  tool: string,
  dataDir: string,
  extensions?: PluginExtensionRegistry,
): Promise<HookWriter> => {
  const writer = await writerRegistry(callPlugin, dataDir, extensions).resolve(tool)
  if (!writer) throw new Error('Native Hook tool is not registered in this installation')
  return writer
}
const dispatch = async (request: NativeHookRequest, dataDir: string, clientDataDir: string, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller, launcher?: ClientPluginLauncher, extensions?: PluginExtensionRegistry): Promise<unknown> => {
  const target = bindingTarget(request.target)
  const writer = await resolveWriter(callPlugin, request.target.tool, dataDir, extensions)
  const capabilities = nativeCapabilities(await writer.describe(target))
  if (request.action === 'hooks.capabilities') return { capabilities }
  if (request.action === 'hooks.list') {
    if (!capabilities.operations.list) throw new Error(capabilities.reason)
    const reading = await writer.read(target)
    return capabilities.operations.register
      ? await ownedHooks(request, dataDir, nativeHookFile(writer, target, reading), caller, clientDataDir)
      : { capabilities, native: reading.entries.map(decodeEntry), ...(reading.diagnostics === undefined ? {} : { diagnostics: reading.diagnostics }), registrations: [] }
  }
  if (!capabilities.operations.register) throw new Error(capabilities.reason)
  if (request.action === 'hooks.plan-deliveries' && caller) {
    const preview = await previewIcodeRotation(request.target, dataDir, writer)
    if (preview) return await ownedHooks(request, dataDir, nativeHookFile(writer, target, preview), caller, clientDataDir, launcher, false)
  }
  await assertNativeHookTarget(callPlugin, request.target, writer)
  const reading = await writer.read(target)
  if (request.action === 'hooks.commit-deliveries') {
    if (!caller || !launcher || !capabilities.operations.update) throw new Error('Hook group update requires the verified immediate caller and a writable provider')
    await checkedDirectory(dirname(reading.path), true)
    const release = await acquireFileLock(reading.path + '.teams.lock', { waitMs: 2000 })
    try {
      const current = await writer.read(target)
      if (reading.path !== current.path || reading.content !== current.content) throw new Error('Hook configuration changed while waiting for lock')
      release.assertHeld()
      return await ownedHooks(request, dataDir, { ...nativeHookFile(writer, target, current), assertHeld: release.assertHeld }, caller, clientDataDir, launcher)
    } finally { await release() }
  }
  return await ownedHooks(request, dataDir, nativeHookFile(writer, target, reading), caller, clientDataDir, launcher)
}
const dispatchEditor = async (request: NativeHookEditorRequest, dataDir: string, callPlugin?: CallClientPlugin, extensions?: PluginExtensionRegistry, caller?: ClientPluginCaller): Promise<unknown> => {
  if (request.action === 'hook.targets.list') {
    const { targets, failures } = await writerRegistry(channel(callPlugin), dataDir, extensions).targetsWithDiagnostics()
    return { targets: targets.map(toNativeView), ...(failures.length ? { failures } : {}) }
  }
  const target = request.target!
  const writer = await resolveWriter(callPlugin, target.tool, dataDir, extensions), writerTarget = bindingTarget(target)
  await assertNativeHookTarget(callPlugin, target, writer)
  if (request.action === 'hook.native.read') return await readNativeHooks(request, dataDir, writer, writerTarget)
  if (request.action === 'hook.native.save') return await saveNativeHooks(request, dataDir, writer, writerTarget)
  if (request.action === 'hook.orphan.remove') {
    if (caller !== undefined) throw Object.assign(new Error('Orphan Hook cleanup is an explicit diagnostic action and cannot be triggered silently by a business plugin'), { status: 403 })
    return await removeOrphanNativeHook(request, dataDir, writer, writerTarget)
  }
  return await removeNativeHooks(request, dataDir, writer, writerTarget)
}
const declareHookTargets = async (request: NativeHookDeclarationRequest, callPlugin: CallClientPlugin | undefined, dataDir: string, extensions?: PluginExtensionRegistry): Promise<unknown> => {
  if (request.action === 'hook.targets.declare' && request.tool === 'git') {
    const writer = await resolveWriter(callPlugin, 'git', dataDir, extensions)
    if (!writer.repositories) throw new Error('The git Hook provider has no repository declaration channel')
    return { repositories: await writer.repositories(request.repositories) }
  }
  const icodeProviders = (extensions
    ?.list(HOOK_WRITER_EXTENSION_POINT, { version: HOOK_WRITER_SPI_VERSION }) ?? [])
    .filter(entry => entry.id === 'chrys' || entry.componentId === 'agent-adapter-icode')
  if (icodeProviders.length > 1) {
    throw new Error(`Multiple active Hook writers claim iCode target: ${icodeProviders.map(entry => entry.componentId).join(', ')}`)
  }
  const icodeProvider = icodeProviders[0]
  if (!icodeProvider) throw new Error('Native Hook tool is not registered in this installation')
  const remote = remoteHookWriter(channel(callPlugin), icodeProvider.componentId)
  if (request.action === 'hook.targets.probe') return await probeIcodeConfigRoot(request.configRoot, remote)
  return await declareIcodeConfigRoot(request, dataDir, remote)
}
export default async function hookManagement(ctx: Context, config: ClientPluginConfig) {
  if (!config?.dataDir) throw new Error('Hook management storage is unavailable')
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  const clientDataDir = clientDataDirectory(config.dataDir)
  const extensions = config.extensions ?? (ctx && typeof ctx === 'object' && !('root' in ctx) ? (ctx as { extensions?: PluginExtensionRegistry }).extensions : undefined)
  let pending: Promise<unknown> = Promise.resolve()
  const validateExecution = (callPlugin: CallClientPlugin | undefined) => async (entry: Parameters<import('./native/delivery.js').ValidateHookExecution>[0]) => {
    const writer = await resolveWriter(callPlugin, entry.target.tool, config.dataDir, extensions)
    await assertNativeHookTarget(callPlugin, entry.target, writer)
    const target = bindingTarget(entry.target), reading = await writer.read(target)
    const result = await ownedHooks({ action: 'hooks.list', target: entry.target }, config.dataDir, nativeHookFile(writer, target, reading), undefined, undefined, undefined, false) as { registrations: Array<{ nativeId: string; state: string }> }
    if (result.registrations.find(item => item.nativeId === entry.nativeId)?.state !== 'configured') throw new Error('Hook projection changed; ask the owning business to restore its feature')
  }
  const runtime = createHookRuntime(config.dataDir, config.dispatch, ctx.observe, ctx.logger('hook-management'))
  const cliOperations = createCliOperationCache()
  ctx.effect(() => () => runtime.close())
  ctx.provide('hook-management', {
    version, health: () => true,
    call: async function ownerCall(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> {
      if (isOwnerCli(input)) return executeOwnerCli(input, command => ownerCall(command, callPlugin, caller), cliOperations)
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid native Hook request')
      if ('command' in (input as Record<string, unknown>)) throw new Error('Native Hook peer operations require a direct request')
      const action = (input as Record<string, unknown>).action
      const delivery = typeof action === 'string' && (hookDeliveryActions as readonly string[]).includes(action)
      const management = typeof action === 'string' && (managementActions as readonly string[]).includes(action)
      const editor = typeof action === 'string' && (nativeHookEditorActions as readonly string[]).includes(action)
      const declaration = typeof action === 'string' && (nativeHookDeclarationActions as readonly string[]).includes(action)
      const request = management ? checkedHookManagementRequest(input) : delivery ? checkedHookDeliveryRequest(input) : declaration ? checkedNativeHookDeclarationRequest(input) : editor ? checkedNativeHookEditorRequest(input) : checkedNativeHookRequest(input)
      if (delivery) return runtime.run(request as HookDeliveryRequest,validateExecution(callPlugin))
      if (management && action === 'hooks.executions') return { executions: runtime.list(caller?.componentId) }
      if (management && action === 'hooks.cancel') return runtime.cancel((request as HookManagementRequest).executionId!, caller?.componentId)
      const run = pending.then(() => {
        if (management) return ctx.observe.run('hook.manage', { componentId: 'hook-management', 'hook.action': String(action), 'hook.owner': caller?.componentId }, async operation => {
          const managed = request as HookManagementRequest
          const result = managed.action === 'hooks.bindings'
            ? await inspectBindings(managed, config.dataDir, caller, tool => resolveWriter(callPlugin, tool, config.dataDir, extensions))
            : managed.action === 'hooks.discard'
              ? await discardBinding(managed, config.dataDir, caller, tool => resolveWriter(callPlugin, tool, config.dataDir, extensions), clientDataDir)
              : await manageHooks(managed, config.dataDir, callPlugin, caller, tool => resolveWriter(callPlugin, tool, config.dataDir, extensions),
                managed.action === 'hooks.check' && !caller ? () => scanOrphanHooks(callPlugin, config.dataDir, extensions) : undefined)
          operation.result({
            outcome: managed.action === 'hooks.query' ? 'queried' : managed.action === 'hooks.bindings' ? 'inspected' : managed.action === 'hooks.discard' ? 'discarded'
              : 'healthy' in result && result.healthy ? 'healthy' : 'attention',
            ...('registrations' in result ? { registrations: result.registrations.length } : {}),
            ...('bindings' in result ? { bindings: result.bindings.length } : {}),
            ...('discarded' in result ? { discarded: result.discarded.length } : {}),
            ...('retired' in result ? { retired: result.retired.length } : {}),
          })
          return result
        })
        if (declaration) {
          const value = request as NativeHookDeclarationRequest
          return ctx.observe.run('hook.targets.declare', { componentId: 'hook-management', version, 'hook.action': value.action, 'hook.owner': caller?.componentId },
            () => declareHookTargets(value, callPlugin, config.dataDir, extensions))
        }
        const managed = request as NativeHookRequest
        return ctx.observe.run('agent.hooks.manage', {componentId:'hook-management',version,'hook.action':managed.action,'hook.tool':managed.target?.tool,'hook.owner':caller?.componentId,'hook.registration':managed.registrationId}, async operation => {
          const result = await (editor ? dispatchEditor(request as NativeHookEditorRequest, config.dataDir, callPlugin, extensions, caller) : dispatch(managed, config.dataDir, clientDataDir, callPlugin, caller, config.launcher, extensions))
          const revision = (result as { revision?: unknown } | null | undefined)?.revision
          operation.result({outcome:managed.action, ...((typeof revision === 'string' || typeof revision === 'number' || typeof revision === 'boolean') ? {revision} : {})})
          return result
        })
      })
      pending = run.then(() => undefined, () => undefined)
      return await run
    },
  })
}
hookManagement.inject = ['observe']
