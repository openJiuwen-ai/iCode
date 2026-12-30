// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { HookWriter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-registry'
import type { HookWriterDescription, HookWriterEntry, HookWriterReading, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import type { NativeHookCapabilities, NativeHookTarget, NativeHookTargetView } from '../../contract.js'
import type { NativeHookFile } from './owned-hooks.js'
import { codexHookCapabilities, codexNativeHooks } from './codex.js'
import { dshHookCapabilities, dshNativeHooks } from './dsh.js'
import { agyHookCapabilities, agyNativeHooks } from './agy.js'
import { claudeCodeHookCapabilities, claudeCodeNativeHooks } from './claude-code.js'
import { openCodeHookCapabilities, openCodeNativeHooks } from './opencode.js'
import { piHookCapabilities, piNativeHooks } from './pi.js'
import { agyTargets, claudeCodeTargets, codexTargets, dshTargets, hookWriterKind, hookWriterLabel, opencodeTargets, piTargets, toNativeTarget, toWriterTarget } from './targets.js'

const uiBundleId = 'hook-management'

const entriesOf = (items: readonly { id: string }[]): HookWriterEntry[] =>
  items.map(item => ({ id: item.id, definition: item as unknown as Record<string, unknown> }))

const targetList = async (call: CallClientPlugin | undefined, resolve: (call: CallClientPlugin) => Promise<NativeHookTargetView[]>): Promise<HookWriterTarget[]> => {
  if (!call) throw new Error('A client plugin channel is required to resolve native Hook targets')
  return (await resolve(call)).map(toWriterTarget)
}

const unsupported = (reason: string | undefined): never => { throw new Error(reason ?? 'This Hook writer is read-only') }
const readOnlyEntries = (reason: string | undefined) => async (): Promise<never> => unsupported(reason)

function codexWriter(call?: CallClientPlugin): HookWriter {
  return {
    async describe(target): Promise<HookWriterDescription> {
      const value = codexHookCapabilities(target?.version ?? '')
      return { tool: 'codex', label: hookWriterLabel('codex'), uiBundleId, capabilities: {
        list: value.operations.list, register: value.operations.register, update: value.operations.update, setEnabled: value.operations.setEnabled, remove: value.operations.remove,
        kinds: [hookWriterKind('codex')], events: [...value.events], payload: value.payload, ...(value.reason === undefined ? {} : { reason: value.reason }),
      } }
    },
    targets: () => targetList(call, codexTargets),
    async read(target): Promise<HookWriterReading> {
      const native = toNativeTarget(target)
      if (native.tool !== 'codex') throw new Error('The Codex Hook writer owns only the Codex target')
      const value = await codexNativeHooks({ action: 'hooks.list', target: native }) as { native: Array<{ id: string }> }
      return { path: join(native.configRoot, 'hooks.json'), entries: entriesOf(value.native), diagnostics: [] }
    },
    async patch(): Promise<string> { return unsupported(codexHookCapabilities('').reason) },
    entries: readOnlyEntries(codexHookCapabilities('').reason),
  }
}

interface CodeWriterOptions {
  tool: 'opencode' | 'pi' | 'dsh' | 'claude-code' | 'agy'
  label: string
  kind: string
  capabilities: NativeHookCapabilities
  targets: (call: CallClientPlugin) => Promise<NativeHookTargetView[]>
  list: (target: NativeHookTarget) => Promise<{ native: Array<{ id: string }>; diagnostics?: string[] }>
}

function codeWriter(call: CallClientPlugin | undefined, options: CodeWriterOptions): HookWriter {
  return {
    async describe(): Promise<HookWriterDescription> {
      return { tool: options.tool, label: options.label, uiBundleId, capabilities: {
        ...options.capabilities.operations, kinds: [options.kind], events: [...options.capabilities.events], payload: options.capabilities.payload, ...(options.capabilities.reason === undefined ? {} : { reason: options.capabilities.reason }),
      } }
    },
    targets: () => targetList(call, options.targets),
    async read(target): Promise<HookWriterReading> {
      const native = toNativeTarget(target)
      if (native.tool === 'git') throw new Error('This Hook writer owns only adapter targets')
      const value = await options.list(native)
      return { path: join(native.configRoot, options.kind), entries: entriesOf(value.native), ...(value.diagnostics === undefined ? {} : { diagnostics: value.diagnostics }) }
    },
    async patch(): Promise<string> { return unsupported(options.capabilities.reason) },
    entries: readOnlyEntries(options.capabilities.reason),
  }
}

export function builtInWriters(call?: CallClientPlugin, activeAdapterComponents?: ReadonlySet<string>): HookWriter[] {
  const entries: Array<[string, () => HookWriter]> = [
    ['agent-adapter-codex', () => codexWriter(call)],
    ['agent-adapter-opencode', () => codeWriter(call, { tool: 'opencode', label: hookWriterLabel('opencode'), kind: hookWriterKind('opencode'), capabilities: openCodeHookCapabilities, targets: opencodeTargets, list: async target => await openCodeNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ id: string }> } })],
    ['agent-adapter-pi', () => codeWriter(call, { tool: 'pi', label: hookWriterLabel('pi'), kind: hookWriterKind('pi'), capabilities: piHookCapabilities, targets: piTargets, list: async target => await piNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ id: string }> } })],
    ['agent-adapter-dsh', () => codeWriter(call, { tool: 'dsh', label: hookWriterLabel('dsh'), kind: hookWriterKind('dsh'), capabilities: dshHookCapabilities, targets: dshTargets, list: async target => await dshNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ id: string }>; diagnostics?: string[] } })],
    ['agent-adapter-claude-code', () => codeWriter(call, { tool: 'claude-code', label: hookWriterLabel('claude-code'), kind: hookWriterKind('claude-code'), capabilities: claudeCodeHookCapabilities, targets: claudeCodeTargets, list: async target => await claudeCodeNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ id: string }>; diagnostics?: string[] } })],
    ['agent-adapter-agy', () => codeWriter(call, { tool: 'agy', label: hookWriterLabel('agy'), kind: hookWriterKind('agy'), capabilities: agyHookCapabilities, targets: agyTargets, list: async target => await agyNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ id: string }>; diagnostics?: string[] } })],
  ]
  return entries
    .filter(([componentId]) => activeAdapterComponents === undefined || activeAdapterComponents.has(componentId))
    .map(([, factory]) => factory())
}

export function nativeHookFile(writer: HookWriter, target: HookWriterTarget, reading: HookWriterReading): NativeHookFile {
  return {
    path: reading.path,
    content: reading.content,
    entries: () => reading.entries,
    verify: async content => (await writer.entries({ target, content })).entries,
    ...(reading.mode === undefined ? {} : { mode: reading.mode }),
    patch: (content, id, definition) => writer.patch({ target, content, id, definition }),
    ...(writer.enabled ? { enabled: (definition, enabled) => writer.enabled!(definition, enabled) } : {}),
  }
}
