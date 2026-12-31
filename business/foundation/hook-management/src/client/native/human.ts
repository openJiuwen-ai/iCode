// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NativeHookEditorRequest, NativeHookEditorView, NativeHookTarget, HookViewEntry, OrphanHookEntry, OrphanHookRemoveResult } from '../../contract.js'
import type { HookWriter } from './hook-writer-registry.js'
import type { HookWriterDescription, HookWriterReading, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import {
  assertOrphanCleanupAllowed, assertUnchangedOwnedHooks, backupNativeHookFile, canonicalNativeEntries,
  commitNativeHookFile, findOrphanEntries, hookDigest, ownedHooks, removeNativeHookFile,
} from './owned-hooks.js'
import { nativeHookFile } from './writers.js'

const keyOf = (path: string) => path.split(/[\\/]/).at(-1)!
interface ManagedReading { registrations: Array<{ nativeId: string; owner: string; state: 'configured' | 'missing' | 'drifted' | 'conflict'; conflict?: string }>; revision: string }
const ownersOf = (managed: ManagedReading): Record<string, string> => Object.fromEntries(managed.registrations.map(item => [item.nativeId, item.owner]))
const conflicts = (managed: ManagedReading): string[] => managed.registrations.filter(item => item.state !== 'configured').map(item => `托管 Hook ${item.nativeId} 配置异常${item.conflict === undefined ? '' : `（${item.conflict}）`}；请通过 ${item.owner} 处理。`)
const orphanDiagnostics = (orphans: readonly OrphanHookEntry[]): string[] =>
  orphans.map(item => `未入账孤儿 Hook ${item.nativeId}（位于 ${item.source}）；可在「Hook 诊断」页确认清理。`)

function readEditable(target: NativeHookTarget, current: HookWriterReading, managed: ManagedReading, orphans: OrphanHookEntry[]): NativeHookEditorView {
  const key = keyOf(current.path), owners = ownersOf(managed)
  const entries: HookViewEntry[] = current.entries.map(({ id, definition, action }) => ({
    id, name: id, event: String(definition.event ?? ''), action: action ?? String(definition.action ?? definition.script ?? ''),
    matcher: definition.match ? JSON.stringify(definition.match) : undefined,
    source: owners[id] ? `${key} · ${owners[id]}` : key,
    state: definition.enabled === false ? '配置停用' : '配置启用', readOnly: Boolean(owners[id]),
  }))
  return {
    tool: target.tool, writable: true, key, entries, owners,
    diagnostics: [...(current.diagnostics ?? []), ...conflicts(managed), ...orphanDiagnostics(orphans)],
    content: current.content ?? '', revision: managed.revision,
    ...(orphans.length ? { orphans } : {}),
  }
}

function readListing(target: NativeHookTarget, current: HookWriterReading, managed: ManagedReading, orphans: OrphanHookEntry[]): NativeHookEditorView {
  const owners = ownersOf(managed)
  const entries: HookViewEntry[] = current.entries.map(({ id, definition, action }) => ({ id, name: String(definition.name ?? id), event: String(definition.event ?? (target.tool === 'git' ? target.kind : '')), action: action ?? String(definition.action ?? definition.script ?? ''), source: `${String(definition.source ?? keyOf(current.path))}${owners[id] ? ` · ${owners[id]}` : ''}`, state: String(definition.state ?? '原生配置'), ...(typeof definition.trust === 'string' ? {trust:definition.trust} : {}), details: definition, readOnly: true }))
  return {
    tool: target.tool, writable: false, key: keyOf(current.path), entries, owners,
    diagnostics: [...(current.diagnostics ?? []), ...conflicts(managed), ...orphanDiagnostics(orphans)],
    ...(orphans.length ? { orphans } : {}),
  }
}

export async function readNativeHooks(request: NativeHookEditorRequest, dataDir: string, writer: HookWriter, writerTarget: HookWriterTarget): Promise<NativeHookEditorView> {
  const target = request.target as NativeHookTarget
  const description = await writer.describe(writerTarget)
  const reading = await writer.read(writerTarget)
  const managed = await ownedHooks({ action: 'hooks.list', target }, dataDir, nativeHookFile(writer, writerTarget, reading)) as ManagedReading
  const orphans = await findOrphanEntries(dataDir, target, reading.path, reading.content, reading.entries, description.capabilities.register && description.capabilities.remove)
  return description.capabilities.editable ? readEditable(target, reading, managed, orphans) : readListing(target, reading, managed, orphans)
}

function assertEditable(description: HookWriterDescription): void {
  if (!description.capabilities.editable) {
    throw Object.assign(new Error(`Native Hook file for ${description.tool} is read-only and cannot be edited in Teams`), { status: 501 })
  }
}

export async function saveNativeHooks(request: NativeHookEditorRequest, dataDir: string, writer: HookWriter, writerTarget: HookWriterTarget): Promise<NativeHookEditorView> {
  const target = request.target as NativeHookTarget
  assertEditable(await writer.describe(writerTarget))
  const reading = await writer.read(writerTarget), key = keyOf(reading.path)
  if (request.key !== key) throw Object.assign(new Error('Hook file changed; read the current file before saving'), { status: 409 })
  const content = request.content as string
  const validated = await writer.entries({ target: writerTarget, content })
  if (hookDigest(reading.content) !== request.expectedRevision) throw Object.assign(new Error('Hook revision conflict; reload before saving'), { status: 409 })
  await assertUnchangedOwnedHooks(dataDir, target, reading.path, validated.entries)
  await commitNativeHookFile(reading.path, content, reading.content)
  return await readNativeHooks(request, dataDir, writer, writerTarget)
}

export async function removeNativeHooks(request: NativeHookEditorRequest, dataDir: string, writer: HookWriter, writerTarget: HookWriterTarget): Promise<NativeHookEditorView> {
  const target = request.target as NativeHookTarget
  assertEditable(await writer.describe(writerTarget))
  const reading = await writer.read(writerTarget), key = keyOf(reading.path)
  if (request.key !== key) throw Object.assign(new Error('Hook file changed; read the current file before removing'), { status: 409 })
  if (reading.content === undefined) throw Object.assign(new Error('Native Hook file is already absent'), { status: 404 })
  if (hookDigest(reading.content) !== request.expectedRevision) throw Object.assign(new Error('Hook revision conflict; reload before removing'), { status: 409 })
  await assertUnchangedOwnedHooks(dataDir, target, reading.path, [])
  await removeNativeHookFile(reading.path, reading.content)
  return { tool: target.tool, writable: true, key, entries: [], owners: {}, diagnostics: [], content: '', revision: hookDigest(undefined) }
}

export async function removeOrphanNativeHook(
  request: NativeHookEditorRequest,
  dataDir: string,
  writer: HookWriter,
  writerTarget: HookWriterTarget,
): Promise<OrphanHookRemoveResult> {
  const target = request.target as NativeHookTarget
  const description = await writer.describe(writerTarget)
  if (!description.capabilities.register || !description.capabilities.remove) {
    throw Object.assign(new Error('This Hook writer is read-only and does not support orphan cleanup'), { status: 501 })
  }
  const reading = await writer.read(writerTarget)
  const key = keyOf(reading.path)
  if (request.key !== key) throw Object.assign(new Error('Hook file changed; reload before removing orphan entry'), { status: 409 })
  if (reading.content === undefined) throw Object.assign(new Error('Native Hook file is already absent'), { status: 404 })
  const currentRevision = hookDigest(reading.content)
  if (currentRevision !== request.expectedRevision) throw Object.assign(new Error('Hook revision conflict; reload before removing orphan entry'), { status: 409 })
  const nativeId = request.nativeId!
  await assertOrphanCleanupAllowed(dataDir, target, reading.path, nativeId)
  if (!reading.entries.some(entry => entry.id === nativeId)) {
    throw Object.assign(new Error(`Orphan Hook ${nativeId} was not found in ${reading.path}`), { status: 404 })
  }
  const next = await writer.patch({ target: writerTarget, content: reading.content, id: nativeId, definition: null })
  const verified = await writer.entries({ target: writerTarget, content: next })
  if (verified.entries.some(entry => entry.id === nativeId)) {
    throw new Error(`Orphan Hook ${nativeId} removal could not be verified`)
  }
  await assertUnchangedOwnedHooks(dataDir, target, reading.path, verified.entries)
  const expectedRemaining = reading.entries.filter(entry => entry.id !== nativeId)
  if (canonicalNativeEntries(verified.entries) !== canonicalNativeEntries(expectedRemaining)) {
    throw new Error(`Orphan Hook ${nativeId} removal altered unrelated Hook entries; aborted without modifying ${reading.path}`)
  }
  const backupPath = await backupNativeHookFile(dataDir, reading.path, reading.content, currentRevision)
  await commitNativeHookFile(reading.path, next, reading.content, reading.mode)
  return { removed: nativeId, source: reading.path, backupPath, revision: hookDigest(next) }
}
