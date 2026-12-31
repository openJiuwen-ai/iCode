// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import {
  SharedSessionError,
  type PersonalSessionScope,
  type ProjectSessionTextPage,
  type SessionSourceIdentity,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import type { SharedSessionTransferGrant } from '../contract.js'

export type SessionPeer = CallBusinessPlugin & { hasPeerPlugin?: (componentId: string) => boolean }

async function callArchive(
  callPlugin: SessionPeer | undefined,
  payload: Record<string, unknown>,
  label: string,
): Promise<Record<string, unknown>> {
  if (!callPlugin || callPlugin.hasPeerPlugin?.('data-platform-server') === false) {
    throw new SharedSessionError('permission-denied', 'data-platform archive service required', 403)
  }
  return asObject(await callPlugin('data-platform-server', payload), label)
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SharedSessionError('invalid-input', `${label} must return an object`, 502)
  }
  return value as Record<string, unknown>
}

export interface ArchiveSourceResult {
  found: boolean
  streamId?: string
  ownerId?: string
  ownerPeer?: string
  identity?: SessionSourceIdentity
  title?: string | null
  createdAt?: string | null
  bindingId?: string | null
  scope?: PersonalSessionScope | null
  scopeRevision?: number | null
  latestSourceRevision?: number | null
  latestSnapshot?: SharedSnapshotRef | null
  syncedAt?: string | null
  textVersion?: string | null
  textRevision?: number | null
  syncedMs?: number | null
  turnCount?: number | null
  cwd?: string | null
  latestPreview?: string | null
  touchedFiles?: string[] | null
  meaningful?: boolean | null
}

export async function archiveSourceGet(
  callPlugin: SessionPeer | undefined,
  input: { streamId: string } | { ownerId: string; idOrNative: string },
): Promise<ArchiveSourceResult> {
  const raw = await callArchive(callPlugin, { action: 'archive.source.get', ...input }, 'archive.source.get')
  if (raw.found !== true) return { found: false }
  const pb = raw.personalBinding && typeof raw.personalBinding === 'object' && !Array.isArray(raw.personalBinding)
    ? raw.personalBinding as Record<string, unknown>
    : undefined
  const ti = raw.textIndex && typeof raw.textIndex === 'object' && !Array.isArray(raw.textIndex)
    ? raw.textIndex as Record<string, unknown>
    : undefined
  return {
    found: true,
    streamId: raw.streamId as string | undefined,
    ownerId: raw.ownerId as string | undefined,
    ownerPeer: raw.ownerPeer as string | undefined,
    identity: raw.identity as SessionSourceIdentity | undefined,
    title: (raw.title as string | null | undefined) ?? null,
    createdAt: (raw.createdAt as string | null | undefined) ?? null,
    bindingId: (pb?.bindingId as string | null | undefined) ?? null,
    scope: (pb?.scope as PersonalSessionScope | null | undefined) ?? null,
    scopeRevision: pb?.scopeRevision != null ? Number(pb.scopeRevision) : null,
    latestSourceRevision: pb?.latestSourceRevision != null ? Number(pb.latestSourceRevision) : null,
    latestSnapshot: (raw.latestSnapshot as SharedSnapshotRef | null | undefined) ?? null,
    syncedAt: (raw.syncedAt as string | null | undefined) ?? null,
    textVersion: (ti?.textVersion as string | null | undefined) ?? null,
    textRevision: ti?.textRevision != null ? Number(ti.textRevision) : null,
    syncedMs: ti?.syncedMs != null ? Number(ti.syncedMs) : null,
    turnCount: ti?.turnCount != null ? Number(ti.turnCount) : null,
    cwd: (ti?.cwd as string | null | undefined) ?? null,
    latestPreview: (ti?.latestPreview as string | null | undefined) ?? null,
    touchedFiles: (ti?.touchedFiles as string[] | null | undefined) ?? null,
    meaningful: ti?.meaningful != null ? Boolean(ti.meaningful) : null,
  }
}

export interface ArchiveSnapshotResult {
  found: boolean
  ownerId?: string
  scope?: unknown
  snapshot?: SharedSnapshotRef
  createdAt?: string | null
  sourceRevision?: number
  rootSha?: string
}

export async function archiveSnapshotGet(
  callPlugin: SessionPeer | undefined,
  input: { snapshotId: string; bindingId?: string; scopeRevision?: number } | { streamId: string },
): Promise<ArchiveSnapshotResult> {
  const raw = await callArchive(callPlugin, { action: 'archive.snapshot.get', ...input }, 'archive.snapshot.get')
  return raw as unknown as ArchiveSnapshotResult
}

export interface ArchiveTextPublishInput {
  streamId: string
  ownerId: string
  tool: string
  adapterId: string
  indexedRevision: number
  title?: string
  cwd?: string
  repoIdentity?: string
  touchedFiles?: string[]
  text?: unknown
  expectedVersion?: unknown
  projectId: string | null
  writerId: string
}

export interface ArchiveTextPublishResult {
  streamId: string
  tool?: string
  indexedRevision?: number
  version?: string | null
  textVersion?: string | null
  textRevision?: number | null
  syncedMs?: number | null
  published?: boolean
  replay?: boolean
  recoverable?: boolean
  turnCount?: number
  redactedTurns?: number
  latestPreview?: string
  meaningful?: boolean
  title?: string
  cwd?: string | null
  repoIdentity?: string | null
  touchedFiles?: string[]
}

export async function archiveTextPublish(
  callPlugin: SessionPeer | undefined,
  input: ArchiveTextPublishInput,
): Promise<ArchiveTextPublishResult> {
  const raw = await callArchive(callPlugin, { action: 'archive.text.publish', ...input }, 'archive.text.publish')
  return raw as unknown as ArchiveTextPublishResult
}

export function confirmedTextIndex(result: ArchiveTextPublishResult, streamId: string, version: unknown) {
  const { textVersion, textRevision, syncedMs, indexedRevision, tool, title, cwd, repoIdentity, touchedFiles, turnCount, latestPreview, meaningful } = result
  if (result.published !== true || result.streamId !== streamId || result.version !== version ||
    typeof textVersion !== 'string' || textVersion !== version ||
    typeof textRevision !== 'number' || !Number.isSafeInteger(textRevision) || textRevision < 1 ||
    typeof syncedMs !== 'number' || !Number.isSafeInteger(syncedMs) ||
    typeof indexedRevision !== 'number' || !Number.isSafeInteger(indexedRevision) ||
    typeof tool !== 'string' || typeof title !== 'string' || (cwd !== null && typeof cwd !== 'string') ||
    (repoIdentity !== null && typeof repoIdentity !== 'string') || !Array.isArray(touchedFiles) ||
    touchedFiles.length > 200 || touchedFiles.some(file => typeof file !== 'string' || !file.trim() || file.length > 512) ||
    typeof turnCount !== 'number' || !Number.isSafeInteger(turnCount) || turnCount < 0 ||
    typeof latestPreview !== 'string' || typeof meaningful !== 'boolean') {
    throw new SharedSessionError('invalid-input', 'archive.text.publish returned an incomplete text index', 502)
  }
  return { textVersion, textRevision, syncedMs, indexedRevision, tool, title, cwd, repoIdentity, touchedFiles, turnCount, latestPreview, meaningful }
}

export interface ArchiveTextReadInput {
  streamId: string
  scope: string
  query: Record<string, unknown>
}

export interface ArchiveTextReadResult {
  page: ProjectSessionTextPage
  compact: boolean
}

export async function archiveTextRead(
  callPlugin: SessionPeer | undefined,
  input: ArchiveTextReadInput,
): Promise<ArchiveTextReadResult> {
  const raw = await callArchive(callPlugin, {
    action: 'archive.text.read', streamId: input.streamId, scopeKey: input.scope, query: input.query,
  }, 'archive.text.read')
  const page = asObject(raw.page, 'archive.text.read.page') as unknown as ProjectSessionTextPage
  return { page, compact: raw.compact === true }
}

export interface ArchiveTextVersionResolveInput {
  streamId: string
  version: string
}

export async function archiveTextVersionResolve(
  callPlugin: SessionPeer | undefined,
  input: ArchiveTextVersionResolveInput,
): Promise<number> {
  const raw = await callArchive(callPlugin, {
    action: 'archive.text-version.resolve', streamId: input.streamId, textVersion: input.version,
  }, 'archive.text-version.resolve')
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) {
    throw new SharedSessionError('invalid-input', 'archive.text-version.resolve returned invalid revision', 502)
  }
  return raw.revision
}

export async function archiveTransferGrant(
  callPlugin: SessionPeer | undefined,
  input: { subject: string; streamId: string; snapshotId: string },
): Promise<SharedSessionTransferGrant> {
  const raw = await callArchive(
    callPlugin,
    { action: 'archive.transfer.grant', ...input },
    'archive.transfer.grant',
  )
  if (
    typeof raw.grantId !== 'string' || !raw.grantId
    || typeof raw.snapshotId !== 'string' || !raw.snapshotId
    || typeof raw.streamId !== 'string' || !raw.streamId
    || typeof raw.expiresAt !== 'string' || !raw.expiresAt
  ) {
    throw new SharedSessionError('invalid-input', 'archive.transfer.grant returned incomplete grant', 502)
  }
  return {
    grantId: raw.grantId,
    snapshotId: raw.snapshotId,
    streamId: raw.streamId,
    expiresAt: raw.expiresAt,
  }
}
