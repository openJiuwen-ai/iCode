// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions, ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, open, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { checkedSessionImportCommand, type SessionImportCommand, type SessionImportEvidence, type SessionImportPlan, type SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { checkedSessionImportProvenance, type SessionImportInheritedBaseline, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { importDigest as sha, readImportRecord, saveImportRecord } from './import-record.js'
import { isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
import type { OpenCodeNativeSessions } from './native-sessions.js'
import { deleteOpenCodeImportProvenance, writeOpenCodeImportProvenance } from './session-capture.js'
import type { OpenCodeWorkInstallation } from './session-invocation.js'
import {
  countOpenCodeTurns,
  extractOpenCodeDirectory,
  extractOpenCodeMessageTokens,
  OPENCODE_SESSION_MAX_BYTES,
  readBoundedRegularFile,
  unwrapOpenCodeExportPayload,
} from './session-snapshot.js'
import { readOpenCodeConfigDefaults, startLocalTerminal, type StartTerminalFn } from './work-launch.js'

export interface OpenCodeNativeImportJob {
  key: string
  authority: SessionImportReceipt['authority']
  command: Exclude<SessionImportCommand, { action: 'session.import.capabilities' }>
}

interface SavedOpenCodeImport {
  digest: string
  binding: string
  proof: string
  preparedSha256: string
  messageCount: number
  plan: SessionImportPlan
  workingDirs: string[]
  inherited: SessionImportInheritedBaseline
  receipt: SessionImportReceipt
}

interface StagedOpenCodeImportPayload {
  info: Record<string, unknown>
  messages: Record<string, unknown>[]
  location: { directory: string }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const newOpenCodeSessionId = (): string =>
  `ses_${Date.now().toString(16).padStart(12, '0')}${randomBytes(10).toString('hex')}`

const createMonotonicIdGenerator = (prefix: 'msg' | 'prt') => {
  const timestampHex = Date.now().toString(16).padStart(12, '0')
  const nonceHex = randomBytes(4).toString('hex')
  let counter = 0
  return (avoid?: string): string => {
    for (;;) {
      counter += 1
      const candidate = `${prefix}_${timestampHex}${counter.toString(16).padStart(8, '0')}${nonceHex}`
      if (candidate !== avoid) return candidate
    }
  }
}

async function ownedDirectory(path: string, privateOnly = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error('unsafe-path: directory must be absolute')
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('unsafe-path: directory must be a regular directory')
  }
  const canonical = await realpath(path)
  await assertOwnedPathPermissions(canonical, privateOnly)
  return canonical
}

function sourcePathApi(value: string) {
  if (!value || value.includes('\0') || value.length > 4096) return undefined
  const api = /^[A-Za-z]:[\\/]/.test(value) ? win32 : posix
  return api.isAbsolute(value) ? api : undefined
}

function mapPath(sourcePath: string, mapping: SessionImportPlan['mapping']): string {
  const api = sourcePathApi(sourcePath)
  if (api) {
    const srcNormalized = api.resolve(sourcePath)
    for (const rule of mapping) {
      if (sourcePathApi(rule.sourceRoot) !== api) continue
      const srcRoot = api.resolve(rule.sourceRoot)
      const dstRoot = resolve(rule.targetRoot)
      const rel = api.relative(srcRoot, srcNormalized)
      if (!rel) return dstRoot
      if (!api.isAbsolute(rel) && rel.split(api.sep)[0] !== '..') {
        const segments = rel.split(api.sep).filter(Boolean)
        const target = join(dstRoot, ...segments)
        const check = relative(dstRoot, target)
        if (!isAbsolute(check) && check.split(sep)[0] !== '..') return target
      }
    }
  }
  return resolve(mapping[0]!.targetRoot)
}

async function mappedDirectory(sourceCwd: string, mapping: SessionImportPlan['mapping']): Promise<string> {
  if (!mapping.length) throw new Error('Invalid session import mapping')
  const target = mapPath(sourceCwd, mapping)
  return await ownedDirectory(target)
}

async function stageOpenCodeSessionSnapshot(
  plan: SessionImportPlan,
  newSessionId: string,
  tempPath: string,
): Promise<{
  cwd: string
  workingDirs: string[]
  messageCount: number
  preparedSha256: string
  inherited: SessionImportInheritedBaseline
}> {
  if (plan.snapshot.metadata.format !== 'opencode-session-json' || plan.snapshot.metadata.schemaVersion !== 1) {
    throw new Error('unsupported-format: OpenCode importer only supports opencode-session-json v1')
  }
  if (plan.snapshot.metadata.bytes > OPENCODE_SESSION_MAX_BYTES) {
    throw new Error(`capacity-exceeded: OpenCode snapshot exceeds ${OPENCODE_SESSION_MAX_BYTES} byte limit`)
  }
  const { raw, sha256: actualSha, bytes: actualBytes } = await readBoundedRegularFile(
    plan.snapshot.path,
    OPENCODE_SESSION_MAX_BYTES,
  )
  if (actualBytes !== plan.snapshot.metadata.bytes || actualSha !== plan.snapshot.metadata.sha256) {
    throw new Error('snapshot-integrity: materialized OpenCode snapshot digest or size differs')
  }
  const targetCwd = await mappedDirectory(plan.source.cwd, plan.mapping)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new Error('unsupported-format: invalid OpenCode session JSON')
  }
  const unwrapped = unwrapOpenCodeExportPayload(parsed)

  const nextMsgId = createMonotonicIdGenerator('msg')
  const nextPartId = createMonotonicIdGenerator('prt')

  const msgIdMap = new Map<string, string>()
  const assignedMsgIds: string[] = []
  const allocatedMsgIds = new Set<string>()
  for (const msg of unwrapped.messages) {
    const msgInfo = isObject(msg.info) ? msg.info : undefined
    const oldId = stringField(msg.id) ?? stringField(msgInfo?.id)
    let freshId = nextMsgId(oldId)
    while (allocatedMsgIds.has(freshId)) freshId = nextMsgId(oldId)
    allocatedMsgIds.add(freshId)
    assignedMsgIds.push(freshId)
    if (oldId) msgIdMap.set(oldId, freshId)
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheHitTokens = 0
  let sawUsage = false
  const rewrittenMessages: Record<string, unknown>[] = []
  const partIdMap = new Map<string, string>()
  const allocatedPartIds = new Set<string>()

  for (let i = 0; i < unwrapped.messages.length; i++) {
    const original = unwrapped.messages[i]!
    const freshMsgId = assignedMsgIds[i]!
    const cloned: Record<string, unknown> = structuredClone(original)

    const usage = extractOpenCodeMessageTokens(original)
    if (usage.hasUsage) {
      sawUsage = true
      inputTokens += usage.inputTokens
      outputTokens += usage.outputTokens
      cacheHitTokens += usage.cacheHitTokens
    }

    if (Object.hasOwn(cloned, 'id') || !isObject(cloned.info)) {
      cloned.id = freshMsgId
    }
    if (isObject(cloned.info)) {
      cloned.info.id = freshMsgId
      cloned.info.sessionID = newSessionId
      const oldParent = stringField(cloned.info.parentID)
      if (oldParent) {
        const mappedParent = msgIdMap.get(oldParent)
        if (mappedParent) cloned.info.parentID = mappedParent
        else delete cloned.info.parentID
      }
    } else {
      if (cloned.sessionID !== undefined) cloned.sessionID = newSessionId
      const oldParent = stringField(cloned.parentID)
      if (oldParent) {
        const mappedParent = msgIdMap.get(oldParent)
        if (mappedParent) cloned.parentID = mappedParent
        else delete cloned.parentID
      }
    }

    if (Array.isArray(cloned.parts)) {
      for (const part of cloned.parts) {
        if (!isObject(part)) continue
        part.sessionID = newSessionId
        part.messageID = freshMsgId
        if (typeof part.id === 'string' && part.id) {
          const oldPartId = part.id
          let freshPartId = nextPartId(oldPartId)
          while (allocatedPartIds.has(freshPartId)) freshPartId = nextPartId(oldPartId)
          allocatedPartIds.add(freshPartId)
          part.id = freshPartId
          partIdMap.set(oldPartId, freshPartId)
        }
      }
    }

    rewrittenMessages.push(cloned)
  }

  const rewrittenInfo: Record<string, unknown> = structuredClone(unwrapped.info)
  rewrittenInfo.id = newSessionId
  rewrittenInfo.directory = targetCwd
  if (isObject(rewrittenInfo.location)) {
    rewrittenInfo.location.directory = targetCwd
  }
  delete rewrittenInfo.parentID
  if (isObject(rewrittenInfo.revert)) {
    const revertMsgId = stringField(rewrittenInfo.revert.messageID)
    if (revertMsgId && msgIdMap.has(revertMsgId)) {
      rewrittenInfo.revert.messageID = msgIdMap.get(revertMsgId)
      if (Object.hasOwn(rewrittenInfo.revert, 'partID')) {
        const revertPartId = stringField(rewrittenInfo.revert.partID)
        if (revertPartId && partIdMap.has(revertPartId)) {
          rewrittenInfo.revert.partID = partIdMap.get(revertPartId)
        } else {
          delete rewrittenInfo.revert.partID
        }
      }
    } else {
      delete rewrittenInfo.revert
    }
  }

  const stagedPayload: StagedOpenCodeImportPayload = {
    info: rewrittenInfo,
    messages: rewrittenMessages,
    location: { directory: targetCwd },
  }
  const stagedBytes = Buffer.from(JSON.stringify(stagedPayload), 'utf8')
  if (stagedBytes.byteLength > OPENCODE_SESSION_MAX_BYTES) {
    throw new Error(`capacity-exceeded: staged OpenCode snapshot exceeds ${OPENCODE_SESSION_MAX_BYTES} byte limit`)
  }
  const preparedSha256 = createHash('sha256').update(stagedBytes).digest('hex')
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(stagedBytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await protectPrivatePath(tempPath)

  const effectiveTurns = plan.snapshot.metadata.turnCounter
  const turnCount = Math.min(countOpenCodeTurns(rewrittenMessages), effectiveTurns)
  return {
    cwd: targetCwd,
    workingDirs: [targetCwd],
    messageCount: rewrittenMessages.length,
    preparedSha256,
    inherited: {
      turnCounter: effectiveTurns,
      usage: {
        totalTokens: inputTokens + outputTokens,
        inputTokens,
        outputTokens,
        cacheHitTokens: sawUsage ? cacheHitTokens : null,
      },
      trajectory: {
        turnCount,
        maxTurnNumber: turnCount,
        maxStartedSequence: null,
        eventsCopied: false,
      },
    },
  }
}

function openCodeImportProvenance(saved: SavedOpenCodeImport): SessionImportProvenance {
  return checkedSessionImportProvenance({
    contractVersion: 1,
    kind: 'opencode-session-import',
    nativeSessionId: saved.receipt.native.sessionId,
    source: {
      snapshotId: saved.receipt.source.snapshotId,
      streamId: saved.receipt.source.streamId,
      contributorId: saved.receipt.source.contributorId,
      deviceId: saved.receipt.source.deviceId,
    },
    snapshot: saved.receipt.snapshot,
    recipient: {
      subject: saved.receipt.authority.subject,
      deviceId: saved.receipt.authority.deviceId,
      serviceBindingId: 'sha256:' + createHash('sha256').update(saved.receipt.authority.serviceBinding).digest('hex'),
    },
    inherited: saved.inherited,
  }, saved.receipt.native.sessionId)
}

async function countRemoteSessionMessages(service: OpenCodeNativeSessions, sessionId: string): Promise<number> {
  const seenIds = new Set<string>()
  let countWithoutId = 0
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: '100' })
    if (cursor) query.set('cursor', cursor)
    const response = await service.httpJson(`/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`)
    const data = isObject(response) && Array.isArray(response.data)
      ? response.data
      : Array.isArray(response)
        ? response
        : undefined
    if (!data) throw new Error('OpenCode native import verification received invalid message list')
    for (const item of data) {
      const id = isObject(item) ? (stringField(item.id) ?? (isObject(item.info) ? stringField(item.info.id) : undefined)) : undefined
      if (id) seenIds.add(id)
      else countWithoutId += 1
    }
    const next = isObject(response) && isObject(response.cursor) && typeof response.cursor.next === 'string' && response.cursor.next
      ? response.cursor.next
      : undefined
    if (!next || next === cursor) break
    cursor = next
  }
  return seenIds.size + countWithoutId
}

export class OpenCodeSessionImports {
  private readonly running = new Map<string, { task: Promise<void>; controller: AbortController }>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly failures = new Map<string, unknown>()
  private stopped = false

  constructor(
    private readonly dataDir: string,
    private readonly terminalDataDir: string,
    private readonly startTerminal: StartTerminalFn = startLocalTerminal,
  ) {}

  private binding(installation: OpenCodeWorkInstallation): string {
    return sha([
      installation.id,
      installation.kind,
      installation.entry,
      installation.target,
      installation.version ?? null,
      installation.configRoot ?? null,
      installation.runtimeBindingDigest ?? null,
    ])
  }

  private async verifyConfiguration(installation: OpenCodeWorkInstallation, plan: SessionImportPlan): Promise<string> {
    if (installation.kind !== 'cli' || !isVerifiedOpenCodeVersion(installation.version)) {
      throw new Error('unsupported-capability: this OpenCode CLI installation has no verified import runtime')
    }
    let configRevision = 'none'
    if (installation.configRoot) {
      const defaults = await readOpenCodeConfigDefaults(installation.configRoot)
      configRevision = defaults.configRevision
    }
    return sha([configRevision, plan.configuration.role, plan.configuration.model])
  }

  hasActiveImports(): boolean {
    return this.running.size > 0 || this.pending.size > 0
  }

  async capabilities(installation: OpenCodeWorkInstallation) {
    const supported = installation.kind === 'cli'
      && installation.status === 'ready'
      && isVerifiedOpenCodeVersion(installation.version)
    return {
      contractVersion: 1,
      supported,
      format: 'opencode-session-json',
      schemaVersions: [1],
      maxBytes: OPENCODE_SESSION_MAX_BYTES,
      maxConcurrentJobs: 2,
      history: 'current-saved-branch',
      verification: 'opencode-http-session-read',
    }
  }

  async call(
    installation: OpenCodeWorkInstallation,
    job: OpenCodeNativeImportJob,
    options: {
      withService?: <T>(work: (service: OpenCodeNativeSessions) => Promise<T>) => Promise<T>
      getService?: () => OpenCodeNativeSessions
      runtimeEnv?: Record<string, string>
      unsetEnvironment?: string[]
    },
  ): Promise<SessionImportReceipt | undefined> {
    if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
    if (
      !job
      || !/^[a-f0-9]{64}$/.test(job.key)
      || !job.authority
      || Object.keys(job.authority).sort().join(',') !== 'deviceId,serviceBinding,subject'
    ) {
      throw new Error('Invalid OpenCode native import job')
    }
    const command = checkedSessionImportCommand(job.command)
    if (
      command.action === 'session.import.capabilities'
      || command.expectedAuthority.subject !== job.authority.subject
      || command.expectedAuthority.serviceBinding !== job.authority.serviceBinding
    ) {
      throw new Error('OpenCode native import authority changed')
    }
    if (this.failures.has(job.key)) throw new Error('OpenCode native import receipt persistence failed')

    const directory = join(this.dataDir, 'opencode-native-imports')
    await ensurePrivateDirectory(directory)
    await ownedDirectory(directory, true)
    const path = join(directory, `${job.key}.json`)
    const staged = join(directory, `${job.key}.snapshot`)

    const read = async () => {
      const saved = await readImportRecord<SavedOpenCodeImport>(path)
      if (
        saved
        && (saved.binding !== this.binding(installation)
          || saved.receipt.requestId !== command.requestId
          || JSON.stringify(saved.receipt.authority) !== JSON.stringify(job.authority))
      ) {
        throw new Error('OpenCode native import receipt owner or installation changed')
      }
      return saved
    }

    if (command.action === 'session.import.get') return (await read())?.receipt
    if (
      !this.pending.has(job.key)
      && !this.running.has(job.key)
      && new Set([...this.pending.keys(), ...this.running.keys()]).size >= 2
    ) {
      throw new Error('capacity-exceeded: OpenCode native import job limit')
    }

    const previous = this.pending.get(job.key)
    const task = (async () => {
      if (previous) await Promise.allSettled([previous])
      if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
      if (this.failures.has(job.key)) throw new Error('OpenCode native import receipt persistence failed')

      const running = this.running.get(job.key)
      if (running) {
        const saved = await read()
        if (command.action === 'session.import.prepare' && saved?.digest !== sha(command)) {
          throw new Error('idempotency-conflict: import request input changed')
        }
        const advances = (command.action === 'session.import.load' && saved?.receipt.stage === 'prepared')
          || (command.action === 'session.import.open' && saved?.receipt.stage === 'loaded')
        if (!advances) return saved?.receipt
        await running.task
        if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('OpenCode native import receipt persistence failed')
      }

      const release = await acquireFileLock(`${path}.lock`)
      let background = false
      try {
        const saved = await read()
        if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('OpenCode native import receipt persistence failed')

        if (command.action === 'session.import.prepare') {
          const digest = sha(command)
          if (saved) {
            if (saved.digest !== digest) throw new Error('idempotency-conflict: import request input changed')
            if (saved.preparedSha256) return saved.receipt
          }
          if (command.owner.adapterId !== 'opencode') {
            throw new Error('OpenCode native import owner mismatch')
          }
          let newSessionId = saved?.receipt.native.sessionId ?? newOpenCodeSessionId()
          while (newSessionId === command.plan.snapshot.metadata.sessionId) {
            newSessionId = newOpenCodeSessionId()
          }
          const cwd = await mappedDirectory(command.plan.source.cwd, command.plan.mapping)
          const receipt: SessionImportReceipt = {
            contractVersion: 1,
            requestId: command.requestId,
            authority: job.authority,
            owner: command.owner,
            source: command.plan.source,
            snapshot: command.plan.snapshot.metadata,
            mapping: command.plan.mapping,
            configuration: command.plan.configuration,
            native: { sessionId: newSessionId, cwd },
            stage: 'preparing',
            updatedAt: new Date().toISOString(),
          }
          const record: SavedOpenCodeImport = {
            digest,
            binding: this.binding(installation),
            proof: '',
            preparedSha256: '',
            messageCount: 0,
            plan: command.plan,
            workingDirs: [],
            inherited: {
              turnCounter: 0,
              usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null },
              trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: null, eventsCopied: false },
            },
            receipt,
          }
          await saveImportRecord(path, record)

          const controller = new AbortController()
          const temp = `${staged}.${randomUUID()}`
          const preparing = (async () => {
            try {
              record.proof = await this.verifyConfiguration(installation, command.plan)
              if (controller.signal.aborted) throw new Error('OpenCode import preparation stopped')
              const prepared = await stageOpenCodeSessionSnapshot(command.plan, newSessionId, temp)
              record.preparedSha256 = prepared.preparedSha256
              await rename(temp, staged)
              record.workingDirs = prepared.workingDirs
              record.messageCount = prepared.messageCount
              record.inherited = prepared.inherited
              if (prepared.cwd !== cwd) throw new Error('OpenCode import workspace changed')
              record.receipt.stage = 'prepared'
            } catch (error) {
              controller.abort()
              record.preparedSha256 = ''
              record.workingDirs = []
              record.receipt.stage = 'failed'
              record.receipt.diagnostic = error instanceof Error ? error.message : 'OpenCode 快照完整性或目录映射校验失败'
            } finally {
              record.receipt.updatedAt = new Date().toISOString()
              try {
                await rm(temp, { force: true })
                await saveImportRecord(path, record)
              } finally {
                try {
                  await release()
                } finally {
                  this.running.delete(job.key)
                }
              }
            }
          })()
          this.running.set(job.key, {
            task: preparing.catch(error => { this.failures.set(job.key, error) }),
            controller,
          })
          background = true
          return receipt
        }

        if (!saved) throw new Error('OpenCode import request does not exist; prepare the exact snapshot first')
        if (!saved.preparedSha256 || !saved.proof) throw new Error('OpenCode import preparation has not completed')
        if (command.action === 'session.import.load' && ['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) {
          return saved.receipt
        }

        if (command.action === 'session.import.open') {
          if (saved.receipt.stage === 'opened') return saved.receipt
          if (saved.receipt.stage !== 'loaded' || !saved.receipt.loadedEvidence) {
            throw new Error('OpenCode native import has not verified loaded history')
          }
          saved.receipt.stage = 'open-unknown'
          saved.receipt.updatedAt = new Date().toISOString()
          await saveImportRecord(path, saved)
          try {
            if (await this.verifyConfiguration(installation, saved.plan) !== saved.proof) {
              throw new Error('Recipient OpenCode configuration changed')
            }
            for (const dir of new Set([saved.receipt.native.cwd, ...saved.workingDirs])) {
              await ownedDirectory(dir)
            }
            const args = [
              ...(installation.launchArgs ?? []),
              '--session', saved.receipt.native.sessionId,
            ]
            const terminalResult = await this.startTerminal(
              {
                kind: 'cli',
                command: installation.launchCommand ?? installation.entry,
                args,
                ...(options.runtimeEnv && Object.keys(options.runtimeEnv).length ? { environment: options.runtimeEnv } : {}),
                ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
              },
              {
                dataDir: this.terminalDataDir,
                cwd: saved.receipt.native.cwd,
                toolName: 'OpenCode',
              },
            )
            if ('instructions' in terminalResult && terminalResult.instructions) {
              saved.receipt.stage = 'loaded'
              saved.receipt.terminal = {
                status: 'manual-required',
                message: terminalResult.message,
                instructions: terminalResult.instructions,
              }
              saved.receipt.diagnostic = undefined
            } else {
              saved.receipt.stage = 'opened'
              saved.receipt.terminal = { status: 'resumed' }
              saved.receipt.diagnostic = undefined
            }
          } catch (error) {
            saved.receipt.stage = 'loaded'
            saved.receipt.diagnostic = error instanceof Error ? error.message : '无法在终端打开已导入的 OpenCode 会话'
          } finally {
            saved.receipt.updatedAt = new Date().toISOString()
            await saveImportRecord(path, saved)
          }
          return saved.receipt
        }

        saved.receipt.stage = 'load-unknown'
        saved.receipt.diagnostic = undefined
        saved.receipt.updatedAt = new Date().toISOString()
        await saveImportRecord(path, saved)
        if (this.stopped) {
          throw new Error('OpenCode native import adapter is stopping')
        }
        const record = saved
        const controller = new AbortController()
        const loading = (async () => {
          try {
            if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
            if (await this.verifyConfiguration(installation, record.plan) !== record.proof) {
              throw new Error('Recipient OpenCode configuration changed')
            }
            controller.signal.throwIfAborted()
            if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
            for (const dir of new Set([record.receipt.native.cwd, ...record.workingDirs])) {
              await ownedDirectory(dir)
            }
            const stagedRead = await readBoundedRegularFile(staged, OPENCODE_SESSION_MAX_BYTES)
            if (stagedRead.sha256 !== record.preparedSha256) {
              throw new Error('Prepared OpenCode snapshot changed')
            }
            const stagedPayload = JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(stagedRead.raw),
            ) as StagedOpenCodeImportPayload
            const newSessionId = record.receipt.native.sessionId
            const targetCwd = record.receipt.native.cwd
            const provenance = openCodeImportProvenance(record)
            const runWithService = options.withService
              ?? (async <T>(work: (service: OpenCodeNativeSessions) => Promise<T>) => {
                if (!options.getService) {
                  throw new Error('OpenCode native server is unavailable for session import')
                }
                return await work(options.getService())
              })

            const { remoteMessageCount } = await runWithService(async service => {
              controller.signal.throwIfAborted()
              if (this.stopped) throw new Error('OpenCode native import adapter is stopping')
              await writeOpenCodeImportProvenance(this.dataDir, provenance, null)

              let mayHaveCreatedSession = false
              try {
                try {
                  await service.httpJson('/api/experimental/session/import', {
                    method: 'POST',
                    body: {
                      info: stagedPayload.info,
                      messages: stagedPayload.messages,
                      location: { directory: targetCwd },
                    },
                  })
                  mayHaveCreatedSession = true
                } catch (error) {
                  const status = (error as { status?: number }).status
                  if (status === 409) {
                    throw new Error('session-import-conflict: OpenCode rejected import with 409 Conflict')
                  }
                  if (status === undefined || status >= 500) {
                    mayHaveCreatedSession = true
                  }
                  throw error
                }

                controller.signal.throwIfAborted()

                const sessionResponse = await service.httpJson(`/api/session/${encodeURIComponent(newSessionId)}`)
                const sessionData = isObject(sessionResponse) && isObject(sessionResponse.data)
                  ? sessionResponse.data
                  : sessionResponse
                if (!isObject(sessionData) || sessionData.id !== newSessionId) {
                  throw new Error('OpenCode native import verification failed: imported session identity mismatch')
                }
                const actualDirectory = extractOpenCodeDirectory(sessionData)
                if (actualDirectory !== targetCwd) {
                  throw new Error(`OpenCode native import verification failed: directory mismatch (${actualDirectory})`)
                }

                const messageCount = await countRemoteSessionMessages(service, newSessionId)
                if (messageCount !== stagedPayload.messages.length) {
                  throw new Error(`OpenCode native import verification failed: message count mismatch (${messageCount} !== ${stagedPayload.messages.length})`)
                }

                const timeObj = isObject(sessionData.time) ? sessionData.time : undefined
                const returnedUpdatedAt = typeof timeObj?.updated === 'number' && Number.isFinite(timeObj.updated)
                  ? Math.trunc(timeObj.updated)
                  : null
                controller.signal.throwIfAborted()
                await writeOpenCodeImportProvenance(this.dataDir, provenance, returnedUpdatedAt)
                return { remoteMessageCount: messageCount }
              } catch (error) {
                if (mayHaveCreatedSession) {
                  try {
                    await service.httpJson(`/api/session/${encodeURIComponent(newSessionId)}`, {
                      method: 'DELETE',
                    })
                    await deleteOpenCodeImportProvenance(this.dataDir, newSessionId)
                  } catch (rollbackError) {
                    const rollbackStatus = (rollbackError as { status?: number }).status
                    if (rollbackStatus === 404) {
                      await deleteOpenCodeImportProvenance(this.dataDir, newSessionId)
                    } else {
                      const primary = error instanceof Error ? error.message : String(error)
                      const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
                      throw new Error(`${primary}; warning: rollback DELETE /api/session/${newSessionId} failed (${rollbackDetail})`)
                    }
                  }
                } else {
                  const status = (error as { status?: number }).status
                  if (status !== undefined && status !== 409 && status >= 400 && status < 500) {
                    await deleteOpenCodeImportProvenance(this.dataDir, newSessionId)
                  }
                }
                throw error
              }
            })

            const evidence: SessionImportEvidence = {
              kind: 'opencode-http-session-read',
              ...(installation.version ? { nativeVersion: installation.version } : {}),
              sourceHistorySha256: record.receipt.snapshot.sha256,
              liveMessages: remoteMessageCount,
              compressedBlocks: 0,
              compressedMessages: 0,
              historySha256: record.preparedSha256,
              cwd: targetCwd,
              role: record.receipt.configuration.role,
              model: record.receipt.configuration.model,
              baseline: 'receiver-captured',
              nativePeakRssBytes: process.memoryUsage().rss,
              verifiedAt: new Date().toISOString(),
            }
            record.receipt.loadedEvidence = evidence
            record.receipt.stage = 'loaded'
          } catch (error) {
            controller.abort()
            record.receipt.stage = 'failed'
            record.receipt.diagnostic = error instanceof Error ? error.message : 'OpenCode 会话导入校验失败'
          } finally {
            record.receipt.updatedAt = new Date().toISOString()
            try {
              await saveImportRecord(path, record)
            } finally {
              try {
                await release()
              } finally {
                this.running.delete(job.key)
              }
            }
          }
        })()
        this.running.set(job.key, {
          task: loading.catch(error => { this.failures.set(job.key, error) }),
          controller,
        })
        background = true
        return record.receipt
      } finally {
        if (!background) await release()
      }
    })()

    this.pending.set(job.key, task)
    try {
      return await task
    } finally {
      if (this.pending.get(job.key) === task) this.pending.delete(job.key)
    }
  }

  async dispose(): Promise<void> {
    this.stopped = true
    while (this.pending.size > 0 || this.running.size > 0) {
      for (const item of this.running.values()) item.controller.abort()
      await Promise.allSettled([
        ...this.pending.values(),
        ...[...this.running.values()].map(item => item.task),
      ])
    }
  }
}
