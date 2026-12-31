// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extractMutations, locateSessionFile, normalizeTitle, trimmedTitle, type SessionIndex, type SourceCaptureInput } from '@icode-teams/internal-data-tools/icode-session'
import { IcodeJsonProjection, type IcodeJsonObserver } from './icode-projection.js'
import { localSourceFile, recordMetadataScan } from './shared-session/file-export.js'
import type { CaptureInspector } from './shared-session/queue.js'

export async function readLatestTurnMutationPaths(sessionsRoot: string, sessionId: string): Promise<string[] | undefined> {
  const file = await locateSessionFile(sessionsRoot, sessionId)
  if (!file) return undefined
  const parsed = await projectLocalSession(file)
  const mutations = extractMutations(parsed, sessionId)
  if (!mutations.length) return []
  const latest = Math.max(...mutations.map(item => item.turnNumber))
  return mutations.filter(item => item.turnNumber === latest).map(item => item.path)
}

const fileStamp = (s: Stats) => createHash('sha256').update(JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs])).digest('hex')

export async function projectLocalSession(file: string): Promise<Record<string, unknown>> {
  const source = await localSourceFile(await realpath(file)), input = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW), parser = new IcodeJsonProjection([], false, false), decoder = new TextDecoder('utf-8', { fatal: true }), bytes = Buffer.alloc(256 * 1024)
  let totalRead = 0
  try {
    for (let offset = 0; offset < source.size;) { const read = await input.read(bytes, 0, Math.min(bytes.length, source.size - offset), offset); if (!read.bytesRead) throw new Error('Source metadata was truncated'); totalRead += read.bytesRead; parser.write(decoder.decode(bytes.subarray(0, read.bytesRead), { stream: true })); offset += read.bytesRead }
    recordMetadataScan(totalRead)
    if (fileStamp(await input.stat()) !== source.stamp) throw new Error('Source metadata changed during projection')
    parser.write(decoder.decode()); return parser.finish()
  } finally { await input.close() }
}

export async function readIcodeProjection(bytes: AsyncIterable<Uint8Array>, requireNative = false) {
  let activeMessage: { compressed: boolean; role?: string; firstText?: string; activeContent?: { type?: string; text?: string } } | undefined
  let firstCompressedUserTitle: string | undefined
  let firstLiveUserTitle: string | undefined
  const observer: IcodeJsonObserver = {
    scalarLimit(path) {
      if (!activeMessage?.activeContent) return undefined
      const msgDepth = activeMessage.compressed ? 5 : 3
      return path.length === msgDepth + 3 && path.at(-1) === 'text' ? 4096 : undefined
    },
    containerStart(path, kind) {
      if (kind !== 'object') return
      if (!activeMessage) {
        if (path.length === 3 && path[0] === 'state' && path[1] === 'messages' && !firstLiveUserTitle) {
          activeMessage = { compressed: false }
        } else if (path.length === 5 && path[0] === 'state' && path[1] === 'compressed_msgs' && path[3] === 'messages' && !firstCompressedUserTitle) {
          activeMessage = { compressed: true }
        }
      } else if (!activeMessage.firstText && !activeMessage.activeContent) {
        const contentDepth = activeMessage.compressed ? 7 : 5
        if (path.length === contentDepth && path.at(-2) === 'contents') activeMessage.activeContent = {}
      }
    },
    scalar(path, value) {
      if (!activeMessage) return
      const msgDepth = activeMessage.compressed ? 5 : 3
      if (path.length === msgDepth + 1 && path.at(-1) === 'role' && typeof value === 'string') {
        activeMessage.role = value
      } else if (activeMessage.activeContent && path.length === msgDepth + 3) {
        if (path.at(-1) === 'type' && typeof value === 'string') activeMessage.activeContent.type = value
        else if (path.at(-1) === 'text') activeMessage.activeContent.text = normalizeTitle(value)
      }
    },
    containerEnd(path, kind) {
      if (kind !== 'object' || !activeMessage) return
      const msgDepth = activeMessage.compressed ? 5 : 3
      if (activeMessage.activeContent && path.length === msgDepth + 2) {
        if (activeMessage.activeContent.type === 'text' && activeMessage.activeContent.text && !activeMessage.firstText) {
          activeMessage.firstText = activeMessage.activeContent.text
        }
        activeMessage.activeContent = undefined
      } else if (path.length === msgDepth) {
        if (activeMessage.role === 'user' && activeMessage.firstText) {
          if (activeMessage.compressed) firstCompressedUserTitle = activeMessage.firstText
          else firstLiveUserTitle = activeMessage.firstText
        }
        activeMessage = undefined
      }
    },
  }
  const parser = new IcodeJsonProjection([], false, requireNative, observer)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of bytes) parser.write(decoder.decode(chunk, { stream: true }))
  parser.write(decoder.decode())
  const firstUserTitle = firstCompressedUserTitle ?? firstLiveUserTitle
  return { projection: parser.finish(), earliest: parser.earliest, nativeCompatible: parser.nativeCompatible(), ...(firstUserTitle ? { firstUserTitle } : {}) }
}

export const projectIcodeReportSnapshot: CaptureInspector = async ({ chunks, readObject, sha256, sizeBytes, result, request }) => {
  async function* bytes() { for (const child of chunks) yield await readObject(child) }
  const { projection, earliest, nativeCompatible, firstUserTitle } = await readIcodeProjection(bytes(), !request.reporting)
  const meta = projection.meta as Record<string, unknown> | undefined
  if (typeof meta?.primary_cwd === 'string' && meta.primary_cwd) {
    result.descriptor.source = { cwd: meta.primary_cwd, deviceId: request.identity.instanceId }
  } else if (!request.reporting) {
    throw new Error('unsupported-format: native source directory is missing')
  }
  if (result.local) {
    const state = projection.state as Record<string, unknown> | undefined
    const checkpoint = projection.session_checkpoint_id
    const modern = meta?.schema_version === 1
      && meta.kind === 'chat'
      && typeof meta.session_id === 'string' && !!meta.session_id
      && typeof checkpoint === 'string' && !!checkpoint
      && Number.isSafeInteger(state?.turn_counter) && Number(state?.turn_counter) >= 0
      && typeof meta?.primary_cwd === 'string' && !!meta.primary_cwd
      && nativeCompatible
    if (!modern && !request.reporting) throw new Error('unsupported-format: native saved state metadata is incomplete')
    result.sha256 = sha256
    result.descriptor.content = { sha256, sizeBytes }
    result.descriptor.checkpoint = modern ? checkpoint as string : `sha256:${sha256}`
    result.descriptor.branchId = result.descriptor.checkpoint
    if (request.expectedCheckpoint !== undefined && request.expectedCheckpoint !== result.descriptor.checkpoint) {
      throw new Error('source-checkpoint-unavailable: requested native checkpoint differs')
    }
    if (modern) {
      result.descriptor.format = 'icode-session-json/v1'
      result.descriptor.native = { format: 'icode-session-json', schemaVersion: 1, sessionId: meta!.session_id as string, checkpoint: checkpoint as string, sha256, bytes: sizeBytes, turnCounter: Number(state!.turn_counter), completeness: 'saved-native-state', history: 'current-saved-branch' }
    } else {
      result.descriptor.format = 'session-json/report-v1'
    }
  }
  const title = trimmedTitle(meta?.custom_title) ?? trimmedTitle(meta?.generated_title) ?? trimmedTitle(meta?.title) ?? firstUserTitle
  const nativeSessionId = typeof meta?.session_id === 'string' ? meta.session_id : undefined
  return { projection, ...(earliest ? { earliest } : {}), ...(title ? { title } : {}), ...(nativeSessionId ? { nativeSessionId } : {}) }
}

export type SourceCaptureResult = { identity?: import('@icode-teams/plugin-sdk/host').ClientRequestIdentity; index: SessionIndex; parsed: Record<string, unknown>; sourceSnapshot: { sha256: string; size: number; source: import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator }; raw: () => AsyncIterable<Uint8Array>; release: () => Promise<void> } | { sessionId: string; failure: string } | { sessionId: string; revoked: true } | { sessionId: string; pending: true }
export type SourceCapture = (input: SourceCaptureInput) => Promise<SourceCaptureResult>
