// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const hookWriterRepositoryAction = 'hook-writer.repositories'
export const hookWriterRepositoryInspectAction = 'hook-writer.repositories.inspect'
export const hookWriterActions = ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries', hookWriterRepositoryAction, hookWriterRepositoryInspectAction] as const

export interface HookWriterDescription {
  tool: string
  label: string
  uiBundleId: string
  capabilities: {
    list: boolean; register: boolean; update: boolean; setEnabled: boolean; remove: boolean
    editable?: boolean
    kinds: string[]; events: string[]; payload: string; reason?: string
  }
}
export interface HookWriterTarget { tool: string; kind: string; label: string; version: string; writable: boolean; binding: Record<string, string> }
export interface HookWriterEntry { id: string; definition: Record<string, unknown>; action?: string }
export interface HookWriterReading { path: string; content?: string; entries: HookWriterEntry[]; diagnostics?: string[]; mode?: number }
export interface HookWriterPatch { target: HookWriterTarget; content?: string; id: string; definition: Record<string, unknown> | null }
export interface HookWriterEntriesRequest { target: HookWriterTarget; content: string }
export interface HookWriterEntries { entries: HookWriterEntry[]; diagnostics?: string[] }

const toolName = /^[a-z][a-z0-9-]{0,63}$/
const componentName = /^[a-z0-9][a-z0-9-]{0,127}$/
const bindingKey = /^[a-z][a-zA-Z0-9-]{0,63}$/
const contentLimit = 1024 * 1024
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
const isContent = (value: unknown): value is string => typeof value === 'string' && value.length <= contentLimit && !value.includes('\0')
const isStringList = (value: unknown, max: number, itemMax: number): value is string[] =>
  Array.isArray(value) && value.length <= max && value.every(item => isText(item, itemMax))
const capabilityKeys = ['list', 'register', 'update', 'setEnabled', 'remove']

export function checkedHookWriterDescription(value: unknown, componentId: string): HookWriterDescription {
  if (!isRecord(value) || Object.keys(value).some(key => !['tool', 'label', 'uiBundleId', 'capabilities'].includes(key))) throw new Error('Invalid Hook writer description')
  if (typeof value.tool !== 'string' || !toolName.test(value.tool)) throw new Error('Invalid Hook writer tool')
  if (!isText(value.label, 256)) throw new Error('Invalid Hook writer label')
  if (typeof value.uiBundleId !== 'string' || value.uiBundleId !== componentId || !componentName.test(componentId)) throw new Error('Invalid Hook writer bundle')
  const capabilities = value.capabilities
  if (!isRecord(capabilities) || Object.keys(capabilities).some(key => ![...capabilityKeys, 'editable', 'kinds', 'events', 'payload', 'reason'].includes(key))) throw new Error('Invalid Hook writer capabilities')
  if (capabilityKeys.some(key => typeof capabilities[key] !== 'boolean') || capabilities.editable !== undefined && typeof capabilities.editable !== 'boolean') throw new Error('Invalid Hook writer capability')
  if (!isStringList(capabilities.kinds, 64, 128)) throw new Error('Invalid Hook writer kinds')
  if (!isStringList(capabilities.events, 256, 128)) throw new Error('Invalid Hook writer events')
  if (typeof capabilities.payload !== 'string' || capabilities.payload.length > 4096 || capabilities.payload.includes('\0')) throw new Error('Invalid Hook writer payload')
  if (capabilities.reason !== undefined && !isText(capabilities.reason, 4096)) throw new Error('Invalid Hook writer reason')
  return value as unknown as HookWriterDescription
}

function checkBinding(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length > 32) throw new Error('Invalid Hook writer target binding')
  for (const [key, item] of Object.entries(value)) if (!bindingKey.test(key) || !isText(item, 4096)) throw new Error('Invalid Hook writer target binding')
}
export function checkedHookWriterTarget(value: unknown): HookWriterTarget {
  if (!isRecord(value) || Object.keys(value).some(key => !['tool', 'kind', 'label', 'version', 'writable', 'binding'].includes(key))) throw new Error('Invalid Hook writer target')
  if (typeof value.tool !== 'string' || !toolName.test(value.tool)) throw new Error('Invalid Hook writer target tool')
  if (!isText(value.kind, 128)) throw new Error('Invalid Hook writer target kind')
  if (!isText(value.label, 256)) throw new Error('Invalid Hook writer target label')
  if (!isText(value.version, 256)) throw new Error('Invalid Hook writer target version')
  if (typeof value.writable !== 'boolean') throw new Error('Invalid Hook writer target writability')
  checkBinding(value.binding)
  return value as unknown as HookWriterTarget
}

const isEntry = (value: unknown): value is HookWriterEntry =>
  isRecord(value) && Object.keys(value).every(key => ['id', 'definition', 'action'].includes(key)) && isText(value.id, 256) && isRecord(value.definition) && (value.action === undefined || isContent(value.action))
export function checkedHookWriterReading(value: unknown): HookWriterReading {
  if (!isRecord(value) || Object.keys(value).some(key => !['path', 'content', 'entries', 'diagnostics', 'mode'].includes(key))) throw new Error('Invalid Hook writer reading')
  if (!isText(value.path, 4096)) throw new Error('Invalid Hook writer path')
  if (value.content !== undefined && !isContent(value.content)) throw new Error('Invalid Hook writer content')
  if (value.mode !== undefined && (!Number.isSafeInteger(value.mode) || (value.mode as number) < 0 || (value.mode as number) > 0o777)) throw new Error('Invalid Hook writer mode')
  if (!Array.isArray(value.entries) || value.entries.length > 4096 || value.entries.some(entry => !isEntry(entry))) throw new Error('Invalid Hook writer entries')
  if (value.diagnostics !== undefined && !isStringList(value.diagnostics, 256, 4096)) throw new Error('Invalid Hook writer diagnostics')
  return value as unknown as HookWriterReading
}
export function checkedHookWriterPatch(value: unknown): HookWriterPatch {
  if (!isRecord(value) || Object.keys(value).some(key => !['target', 'content', 'id', 'definition'].includes(key))) throw new Error('Invalid Hook writer patch')
  checkedHookWriterTarget(value.target)
  if (value.content !== undefined && !isContent(value.content)) throw new Error('Invalid Hook writer content')
  if (!isText(value.id, 256)) throw new Error('Invalid Hook writer patch id')
  if (value.definition !== null && !isRecord(value.definition)) throw new Error('Invalid Hook writer patch definition')
  return value as unknown as HookWriterPatch
}
export function checkedHookWriterTargets(value: unknown): HookWriterTarget[] {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.targets) || value.targets.length > 256) throw new Error('Invalid Hook writer targets')
  return value.targets.map(item => checkedHookWriterTarget(item))
}
export function checkedHookWriterContent(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !isContent(value.content)) throw new Error('Invalid Hook writer content result')
  return value.content
}
export function checkedHookWriterDefinition(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !isRecord(value.definition)) throw new Error('Invalid Hook writer definition result')
  return value.definition
}
export function checkedHookWriterEntriesRequest(value: unknown): HookWriterEntriesRequest {
  if (!isRecord(value) || Object.keys(value).some(key => !['target', 'content'].includes(key))) throw new Error('Invalid Hook writer entries request')
  checkedHookWriterTarget(value.target)
  if (!isContent(value.content)) throw new Error('Invalid Hook writer content')
  return value as unknown as HookWriterEntriesRequest
}
export function checkedHookWriterEntries(value: unknown): HookWriterEntries {
  if (!isRecord(value) || Object.keys(value).some(key => !['entries', 'diagnostics'].includes(key))) throw new Error('Invalid Hook writer entries')
  if (!Array.isArray(value.entries) || value.entries.length > 4096 || value.entries.some(entry => !isEntry(entry))) throw new Error('Invalid Hook writer entries')
  if (value.diagnostics !== undefined && !isStringList(value.diagnostics, 256, 4096)) throw new Error('Invalid Hook writer diagnostics')
  return value as unknown as HookWriterEntries
}

export interface HookWriterRepositoriesRequest { repositories: string[] }
export function checkedHookWriterRepositoriesRequest(value: unknown): HookWriterRepositoriesRequest {
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'repositories') || !isStringList(value.repositories, 64, 4096)) throw new Error('Invalid Hook writer repositories request')
  return value as unknown as HookWriterRepositoriesRequest
}
export function checkedHookWriterRepositories(value: unknown): string[] {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !isStringList(value.repositories, 64, 4096)) throw new Error('Invalid Hook writer repositories result')
  return value.repositories
}

export const hookWriterRepositoryStates = ['ok', 'missing', 'not-repository', 'unsupported', 'unknown'] as const
export type HookWriterRepositoryState = typeof hookWriterRepositoryStates[number]
export interface HookWriterRepositoryInspection { path: string; state: HookWriterRepositoryState; reason?: string }
export function checkedHookWriterRepositoryInspections(value: unknown): HookWriterRepositoryInspection[] {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.repositories) || value.repositories.length > 64) throw new Error('Invalid Hook writer repository inspection')
  return value.repositories.map(item => {
    if (!isRecord(item) || Object.keys(item).some(key => !['path', 'state', 'reason'].includes(key))) throw new Error('Invalid Hook writer repository inspection entry')
    if (!isText(item.path, 4096)) throw new Error('Invalid Hook writer repository path')
    if (!(hookWriterRepositoryStates as readonly unknown[]).includes(item.state)) throw new Error('Invalid Hook writer repository state')
    if (item.reason !== undefined && !isText(item.reason, 4096)) throw new Error('Invalid Hook writer repository reason')
    return item as unknown as HookWriterRepositoryInspection
  })
}
