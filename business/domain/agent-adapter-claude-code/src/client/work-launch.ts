// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { access, lstat, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchPlan, WorkSharedSkillsCapability, WorkSkillApplication } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { archiveSupersededSkills, inspectBuiltinSkill, installBuiltinSkill, userSharedAgentsRoot, verifyBuiltinSkillPin } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { canonicalSharedSkillRoot, physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedClaudeCodeVersion } from '../shared/verified-version.js'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { claudeCodeAdapterId } from '../contract.js'
import { terminateClaudeProcess } from './launch.js'
import {
  isClaudeSessionUuid,
  locateClaudeSessionFile,
  parseClaudeSessionFile,
} from './native-sessions.js'
import { mergeClaudeEnvironment, probeClaudeCode, type ClaudeCodeRuntimeInspection } from './runtime.js'
import {
  bindClaudeSessionInvocation,
  checkedClaudeSessionInvocation,
  readClaudeSessionBinding,
} from './session-invocation.js'

export { bindClaudeSessionInvocation, readClaudeSessionBinding, startLocalTerminal }
export type StartTerminalFn = typeof startLocalTerminal

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_CLAUDE_MODEL_PATTERN = /^[^\s\p{Cc}-][^\s\p{Cc}]{0,127}$/u

export function isValidClaudeModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && SAFE_CLAUDE_MODEL_PATTERN.test(value)
}

export function resolveAgentManagementDataDir(dataDir: string): string {
  return dataDir && basename(dataDir) === 'data' && basename(dirname(dataDir)) === 'agent-adapter-claude-code'
    ? join(dirname(dirname(dataDir)), 'agent-management', 'data')
    : dataDir
}

const PREPARATION_STAGES = [
  'create-unknown',
  'created',
  'send-unknown',
  'attention',
  'prepared',
  'open-unknown',
  'opened',
] as const
type PreparationStage = (typeof PREPARATION_STAGES)[number]

export interface ClaudePreparationJournalEntry {
  schemaVersion: 1
  requestDigest: string
  stage: PreparationStage
  sessionId?: string
  promptDigest?: string
  diagnostic?: string
}

interface PreparationRequest {
  key: string
  digest: string
  cwd: string
  role: string
  model: string
  sessionId?: string
  proof: { roleFingerprint: string; modelFingerprint: string }
  skills?: BuiltinSkillPin[]
  guidance?: BuiltinSkillPin
  presentation?: unknown
}

interface PreparationReaderEndpoint {
  url: string
  token: string
}

interface ActivePreparation {
  binding: string
  request: PreparationRequest
  sessionId: string
  resumedExisting: boolean
  reader?: PreparationReaderEndpoint
  child?: ChildProcess
  detached?: boolean
  tempDir?: string
}

export type ClaudeWorkPreviewResult =
  | { available: false; reason: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }
  | { available: true; configuration: { role: string; model: string }; roleName: string; modelName: string; configurationRevision: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }

const RESTRICTED_PREPARATION_SYSTEM_PROMPT = [
  '你正在执行受限上下文准备轮，仅用于读取并确认本轮业务固定上下文。',
  '除 mcp__teams_fixed_context__read_fixed_context 外，禁止调用任何其他工具（包括文件、Shell、Web 或其他 MCP 工具）。',
  '请立即调用 mcp__teams_fixed_context__read_fixed_context({"operation":"bind"}) 获取必读材料；',
  '若返回 mode="inline"（已含 pages），严禁调用 read，阅读正文后直接调用一次 mcp__teams_fixed_context__read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认；',
  '若返回 mode="paged"，按清单逐页调用 read 后再调用 confirm。',
  '确认完成后立即停止调用任何工具，并用简短简体中文输出面向用户的回复。',
].join('\n')

export async function readClaudeSettingsDefaults(configRoot: string): Promise<{ model: string; configRevision: string }> {
  const settingsPath = join(configRoot, 'settings.json')
  const raw = await readBoundedFile(settingsPath)
  if (raw === undefined) {
    return { model: 'default', configRevision: hash([settingsPath, null]) }
  }
  const parsed: unknown = JSON.parse(raw)
  if (!object(parsed)) throw new Error('Claude Code settings.json 顶层必须是 JSON 对象')
  const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : 'default'
  return { model, configRevision: hash([settingsPath, raw]) }
}

function preserveLoopbackNoProxy(environment: NodeJS.ProcessEnv): Record<string, string> {
  const existing = environment.NO_PROXY ?? environment.no_proxy ?? ''
  const parts = existing.split(',').map(item => item.trim()).filter(Boolean)
  for (const required of ['127.0.0.1', 'localhost']) {
    if (!parts.some(item => item.toLowerCase() === required)) parts.push(required)
  }
  const joined = parts.join(',')
  return {
    NO_PROXY: joined,
    ...(environment.no_proxy !== undefined ? { no_proxy: joined } : {}),
  }
}

async function verifyClaudeBuiltinSkills(
  sharedAgentsRoot: string,
  pins: BuiltinSkillPin[],
): Promise<Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }>> {
  const verified: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  for (const pin of pins) {
    if (!pin || typeof pin.name !== 'string' || !skillNamePattern.test(pin.name)) {
      throw new Error('内置 Skill 名称无效，无法校验共享目录')
    }
    const expectedDir = join(sharedAgentsRoot, 'skills', pin.name)
    const dirInfo = await lstat(expectedDir)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      throw new Error(`内置 Skill「${pin.name}」目录不是常规目录`)
    }
    const skillMd = join(expectedDir, 'SKILL.md')
    const mdInfo = await lstat(skillMd)
    if (!mdInfo.isFile() || mdInfo.isSymbolicLink()) {
      throw new Error(`内置 Skill「${pin.name}」缺少 SKILL.md`)
    }
    if (pin.directory && await realpath(pin.directory) !== await realpath(expectedDir)) {
      throw new Error(`内置 Skill「${pin.name}」目录与 ~/.agents/skills/${pin.name} 不一致`)
    }
    await verifyBuiltinSkillPin({ ...pin, directory: expectedDir })
    verified.push({ ...pin, discovery: 'verified' as const, reading: 'unverified' as const })
  }
  return verified
}

async function checkClaudeSessionRecovery(configRoot: string, sessionId: string, cwd: string) {
  if (!isClaudeSessionUuid(sessionId)) {
    return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  }
  const file = await locateClaudeSessionFile(configRoot, sessionId, cwd)
  if (!file) return { status: 'missing' as const, sessionId, checkedAt: new Date().toISOString() }
  const parsed = await parseClaudeSessionFile(file, sessionId)
  if (parsed.cwd && parsed.cwd !== cwd) {
    throw new Error('Claude Code 恢复会话的目录与原记录不一致')
  }
  return { status: 'available' as const, sessionId, checkedAt: new Date().toISOString() }
}

async function readPreparationReaderStatus(
  reader: PreparationReaderEndpoint,
): Promise<{ requiresConfirmation: boolean; confirmed: boolean; bound?: boolean }> {
  const endpoint = new URL(reader.url)
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'status', method: 'teams/preparation_status' })
  const raw = await new Promise<string>((resolvePromise, reject) => {
    const req = httpRequest({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: endpoint.pathname,
      method: 'POST',
      headers: {
        authorization: `Bearer ${reader.token}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
      timeout: 5_000,
    }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buf.length
        if (size > 16_384) { req.destroy(new Error('Preparation reader status exceeds limit')); return }
        chunks.push(buf)
      })
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`Preparation reader status failed (${res.statusCode})`)); return }
        resolvePromise(Buffer.concat(chunks).toString('utf8'))
      })
    })
    req.on('timeout', () => req.destroy(new Error('Preparation reader status timed out')))
    req.on('error', reject)
    req.end(payload)
  })
  const reply = JSON.parse(raw) as { result?: { requiresConfirmation?: unknown; confirmed?: unknown; bound?: unknown }; error?: { message?: string } }
  if (reply.error) throw new Error(reply.error.message ?? 'Preparation reader status rejected')
  if (!reply.result || typeof reply.result.requiresConfirmation !== 'boolean' || typeof reply.result.confirmed !== 'boolean') {
    throw new Error('Invalid preparation reader status response')
  }
  return {
    requiresConfirmation: reply.result.requiresConfirmation,
    confirmed: reply.result.confirmed,
    ...(typeof reply.result.bound === 'boolean' ? { bound: reply.result.bound } : {}),
  }
}

async function writeJournalEntry(file: string, entry: ClaudePreparationJournalEntry): Promise<void> {
  const temp = `${file}.${randomUUID()}`
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(entry))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await protectPrivatePath(temp)
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

async function readJournalEntry(file: string): Promise<ClaudePreparationJournalEntry | undefined> {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > 8192) {
      throw new Error('Invalid Claude Code preparation journal')
    }
    const parsed = JSON.parse(await readFile(file, 'utf8')) as ClaudePreparationJournalEntry
    if (
      parsed.schemaVersion !== 1
      || !hex64(parsed.requestDigest)
      || !PREPARATION_STAGES.includes(parsed.stage)
      || (parsed.stage === 'create-unknown' ? parsed.sessionId !== undefined : typeof parsed.sessionId !== 'string' || !parsed.sessionId)
    ) {
      throw new Error('Invalid Claude Code preparation journal')
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function buildHandoff(terminalResult: { message: string; instructions?: string }, fallbackMessage: string) {
  if (terminalResult.instructions) {
    return {
      kind: 'manual-required' as const,
      message: terminalResult.message,
      instructions: terminalResult.instructions,
    }
  }
  return {
    kind: 'terminal-requested' as const,
    message: terminalResult.message || fallbackMessage,
  }
}

export class ClaudeCodePreparations {
  private readonly active = new Map<string, ActivePreparation>()

  constructor(
    private readonly dataDir: string,
    private readonly startTerminal: typeof startLocalTerminal = startLocalTerminal,
  ) {}

  private runtimeBinding(runtime: ClaudeCodeRuntimeInspection): string {
    return JSON.stringify([runtime.entry, runtime.target, runtime.launchBinding, runtime.configRoot, runtime.version])
  }

  private validateRequest(raw: unknown): PreparationRequest {
    if (!object(raw)) throw new Error('Invalid Claude Code preparation request')
    const req = raw as unknown as PreparationRequest
    if (
      !hex64(req.key)
      || !hex64(req.digest)
      || typeof req.cwd !== 'string' || !isAbsolute(req.cwd)
      || typeof req.role !== 'string' || !req.role
      || !isValidClaudeModel(req.model)
      || !object(req.proof) || !hex64(req.proof.roleFingerprint) || !hex64(req.proof.modelFingerprint)
    ) {
      throw new Error('Invalid Claude Code preparation request')
    }
    if (req.sessionId !== undefined && !isClaudeSessionUuid(req.sessionId)) {
      throw new Error('Invalid existing Claude Code preparation session')
    }
    return req
  }

  private validateReader(raw: unknown): PreparationReaderEndpoint | undefined {
    if (raw === undefined) return undefined
    if (!object(raw)) throw new Error('Invalid fixed preparation reader')
    const reader = raw as unknown as PreparationReaderEndpoint
    if (
      !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/context$/.test(reader.url)
      || !hex64(reader.token)
      || Object.keys(raw).sort().join(',') !== 'token,url'
    ) {
      throw new Error('Invalid fixed preparation reader')
    }
    return reader
  }

  private async verifyPinnedConfig(runtime: ClaudeCodeRuntimeInspection, request: PreparationRequest): Promise<void> {
    if (!isVerifiedClaudeCodeVersion(runtime.version)) {
      throw new Error(`Claude Code ${runtime.version} 尚未验证受限准备能力`)
    }
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    const model = request.model || defaults.model
    const expectedRoleFp = hash(['claude-code-role', request.role || 'default'])
    const expectedModelFp = hash(['claude-code-model', defaults.configRevision, model])
    if (request.proof.roleFingerprint !== expectedRoleFp || request.proof.modelFingerprint !== expectedModelFp) {
      throw Object.assign(new Error('Selected Claude Code role or model changed during preparation'), { code: 'basis-changed' as const })
    }
    if (!(await stat(request.cwd)).isDirectory()) {
      throw new Error('Claude Code preparation working directory is unavailable')
    }
  }

  async verifySession(runtime: ClaudeCodeRuntimeInspection, native: { sessionId: string; cwd: string }) {
    if (!isClaudeSessionUuid(native?.sessionId) || typeof native?.cwd !== 'string' || !isAbsolute(native.cwd)) {
      throw new Error('Invalid Claude Code context native session')
    }
    const binding = this.runtimeBinding(runtime)
    const current = [...this.active.values()].find(item => item.sessionId === native.sessionId && item.request.cwd === native.cwd && item.binding === binding)
    if (current) return { verified: true }
    const recovery = await checkClaudeSessionRecovery(runtime.configRoot, native.sessionId, native.cwd)
    if (recovery.status !== 'available') {
      throw new Error('Context reader requires the exact active or saved Claude Code session')
    }
    return { verified: true }
  }

  private async cleanupActive(key: string): Promise<void> {
    const current = this.active.get(key)
    if (!current) return
    this.active.delete(key)
    if (current.child) {
      await terminateClaudeProcess(current.child, process.env, current.detached === true)
    }
    if (current.tempDir) {
      await rm(current.tempDir, { recursive: true, force: true })
    }
  }

  private async openTerminalForSession(
    runtime: ClaudeCodeRuntimeInspection,
    sessionId: string,
    cwd: string,
    model: string | undefined,
    invocation: Record<string, string> | undefined,
    environment: NodeJS.ProcessEnv,
    runtimeEnv?: Record<string, string>,
    unsetEnvironment?: string[],
  ) {
    if (model !== undefined && !isValidClaudeModel(model)) {
      throw new Error('Invalid Claude Code model identifier')
    }
    let effectiveInvocationEnv: Record<string, string> | undefined = invocation
    if (invocation && this.dataDir) {
      effectiveInvocationEnv = await bindClaudeSessionInvocation(this.dataDir, runtime, { sessionId, cwd }, invocation)
    } else if (!invocation && this.dataDir) {
      effectiveInvocationEnv = (await readClaudeSessionBinding(this.dataDir, runtime, { sessionId, cwd }))?.invocation
    }
    const args = [
      ...runtime.launch.args,
      '--resume', sessionId,
      ...(model && model !== 'default' ? ['--model', model] : []),
    ]
    const env: Record<string, string> = {
      ...(runtimeEnv ?? {}),
      CLAUDE_CONFIG_DIR: runtime.configRoot,
      ...(runtime.launch.env ?? {}),
      ...(effectiveInvocationEnv ?? {}),
    }
    const terminalResult = await this.startTerminal(
      {
        kind: 'cli',
        command: runtime.launch.command,
        args,
        environment: env,
        ...(unsetEnvironment?.length ? { unsetEnvironment } : {}),
      },
      { dataDir: resolveAgentManagementDataDir(this.dataDir), cwd, toolName: 'Claude Code' },
    )
    void environment
    return terminalResult
  }

  async call(
    runtime: ClaudeCodeRuntimeInspection,
    action: string,
    command: Record<string, unknown>,
    environment: NodeJS.ProcessEnv,
    runtimeEnv?: Record<string, string>,
    unsetEnvironment?: string[],
  ) {
    const request = this.validateRequest(command.preparation)
    const reader = this.validateReader(command.reader)
    const journalDir = join(this.dataDir, 'claude-code-preparations')
    await ensurePrivateDirectory(journalDir)
    const journalFile = join(journalDir, hash(request.key) + '.json')

    if (action === 'work.bootstrap.abort') {
      await this.cleanupActive(request.key)
      return { status: 'released' as const }
    }

    if (action === 'work.bootstrap.inspect') {
      const release = await acquireFileLock(journalFile + '.lock')
      try {
        const record = await readJournalEntry(journalFile)
        if (!record) return { stage: 'not-created' as const }
        if (record.requestDigest !== request.digest) throw new Error('Claude Code preparation request identity changed')
        await this.verifyPinnedConfig(runtime, request)
        return record
      } finally {
        await release()
      }
    }

    if (action === 'work.bootstrap.direct-open') {
      if (!request.sessionId) throw new Error('Direct open requires an exact existing Claude Code session')
      if (!object(command.invocation)) throw new Error('Direct open requires an exact session invocation context')
      await this.verifyPinnedConfig(runtime, request)
      const recovery = await checkClaudeSessionRecovery(runtime.configRoot, request.sessionId, request.cwd)
      if (recovery.status !== 'available') throw new Error('原 Claude Code 会话不存在或无法恢复')
      const terminalResult = await this.openTerminalForSession(
        runtime,
        request.sessionId,
        request.cwd,
        request.model,
        command.invocation as Record<string, string>,
        environment,
        runtimeEnv,
        unsetEnvironment,
      )
      const handoff = buildHandoff(terminalResult, '已在终端直接打开恢复的 Claude Code 会话。')
      return {
        stage: handoff.kind === 'manual-required' ? ('prepared' as const) : ('opened' as const),
        sessionId: request.sessionId,
        handoff,
      }
    }

    if (action === 'work.bootstrap.review') {
      const release = await acquireFileLock(journalFile + '.lock')
      let record: ClaudePreparationJournalEntry | undefined
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Claude Code preparation request identity changed')
        }
        await this.verifyPinnedConfig(runtime, request)
      } finally {
        await release()
      }
      if (!record.sessionId || !['send-unknown', 'attention', 'prepared'].includes(record.stage)) {
        throw new Error('没有可查看的未完成 Claude Code 会话')
      }
      if (this.active.get(request.key)?.child) {
        throw new Error('Claude Code 准备会话仍在执行中，请稍后核对')
      }
      const terminalResult = await this.openTerminalForSession(
        runtime,
        record.sessionId,
        request.cwd,
        request.model,
        object(command.invocation) ? (command.invocation as Record<string, string>) : undefined,
        environment,
        runtimeEnv,
        unsetEnvironment,
      )
      const handoff = buildHandoff(terminalResult, '已在终端打开原 Claude Code 会话供核对。')
      return {
        ...record,
        review: handoff.kind === 'manual-required' ? ('manual-required' as const) : ('opened' as const),
        handoff,
      }
    }

    if (action === 'work.bootstrap.reconcile') {
      const release = await acquireFileLock(journalFile + '.lock')
      try {
        await this.verifyPinnedConfig(runtime, request)
        const record = await readJournalEntry(journalFile)
        if (!record) return { stage: 'not-created' as const }
        if (record.requestDigest !== request.digest) {
          throw new Error('Claude Code preparation request identity changed')
        }
        return record
      } finally {
        await release()
      }
    }

    if (action === 'work.bootstrap.create') {
      const release = await acquireFileLock(journalFile + '.lock')
      try {
        let record = await readJournalEntry(journalFile)
        if (record) {
          if (record.requestDigest !== request.digest) throw new Error('Claude Code preparation request identity changed')
          await this.verifyPinnedConfig(runtime, request)
          if (record.sessionId) {
            this.active.set(request.key, {
              binding: this.runtimeBinding(runtime),
              request,
              sessionId: record.sessionId,
              resumedExisting: Boolean(request.sessionId),
              ...(reader ? { reader } : {}),
            })
          }
          return record
        }
        await this.verifyPinnedConfig(runtime, request)
        record = { schemaVersion: 1, requestDigest: request.digest, stage: 'create-unknown' }
        await writeJournalEntry(journalFile, record)
        let sessionId: string
        let resumedExisting = false
        if (request.sessionId) {
          const recovery = await checkClaudeSessionRecovery(runtime.configRoot, request.sessionId, request.cwd)
          if (recovery.status !== 'available') {
            const diagnostic = '原 Claude Code 会话不存在，无法继续受限准备'
            await writeJournalEntry(journalFile, { ...record, diagnostic })
            throw new Error(diagnostic)
          }
          sessionId = request.sessionId
          resumedExisting = true
        } else {
          sessionId = randomUUID()
        }
        record = { ...record, sessionId, stage: 'created' }
        await writeJournalEntry(journalFile, record)
        this.active.set(request.key, {
          binding: this.runtimeBinding(runtime),
          request,
          sessionId,
          resumedExisting,
          ...(reader ? { reader } : {}),
        })
        return record
      } finally {
        await release()
      }
    }

    if (action === 'work.bootstrap.send') {
      const prompt = command.prompt
      if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt, 'utf8') > 262_144) {
        throw new Error('Invalid fixed initial preparation prompt')
      }
      const promptDigest = hash(prompt)
      const active = this.active.get(request.key)
      if (!active || active.binding !== this.runtimeBinding(runtime)) {
        throw new Error('Claude Code active preparation state is unavailable; run work.bootstrap.create first')
      }
      const effectiveReader = reader ?? active.reader
      if (!effectiveReader) {
        throw new Error('Claude Code restricted preparation requires a fixed context reader endpoint')
      }

      const release = await acquireFileLock(journalFile + '.lock')
      let record: ClaudePreparationJournalEntry | undefined
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Claude Code preparation request identity changed')
        }
        if (record.promptDigest && record.promptDigest !== promptDigest) {
          throw new Error('Claude Code preparation prompt changed')
        }
        if (record.stage !== 'created') return record
        await this.verifyPinnedConfig(runtime, request)
        record = { ...record, stage: 'send-unknown', promptDigest }
        await writeJournalEntry(journalFile, record)
      } finally {
        await release()
      }

      const sessionId = record.sessionId!
      const tempDir = await mkdtemp(join(tmpdir(), 'icode-claude-prep-'))
      active.tempDir = tempDir
      const mcpConfigPath = join(tempDir, 'mcp-config.json')
      try {
        await protectPrivatePath(tempDir)
        const mcpConfig = {
          mcpServers: {
            teams_fixed_context: {
              type: 'http',
              url: effectiveReader.url,
              headers: {
                Authorization: `Bearer ${effectiveReader.token}`,
              },
            },
          },
        }
        await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 })

        const cliArgs = [
          ...runtime.launch.args,
          '-p',
          '--output-format', 'stream-json',
          '--verbose',
          ...(active.resumedExisting ? ['--resume', sessionId] : ['--session-id', sessionId]),
          '--strict-mcp-config',
          '--mcp-config', mcpConfigPath,
          '--tools', '',
          '--allowedTools', 'mcp__teams_fixed_context__read_fixed_context',
          '--append-system-prompt', RESTRICTED_PREPARATION_SYSTEM_PROMPT,
          ...(request.model && request.model !== 'default' ? ['--model', request.model] : []),
        ]
        const childEnv = mergeClaudeEnvironment(environment, {
          ...(runtime.launch.env ?? {}),
          CLAUDE_CONFIG_DIR: runtime.configRoot,
          ...preserveLoopbackNoProxy(environment),
        })
        const detached = process.platform !== 'win32'
        const outcome = await new Promise<{ ok: boolean; diagnostic?: string }>((resolveOutcome, rejectOutcome) => {
          const child = spawn(runtime.launch.command, cliArgs, {
            cwd: request.cwd,
            env: childEnv,
            detached,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          active.child = child
          active.detached = detached
          let timedOut = false
          let stdoutRemainder = ''
          let resultError: string | undefined

          endChildStdin(child.stdin, prompt, {
            encoding: 'utf8',
            ignoreCodes: ['ERR_STREAM_DESTROYED'],
            onError: error => {
              resultError ??= `写入 Claude Code 受限准备 stdin 失败：${error.message}`
            },
          })

          const timer = setTimeout(() => {
            timedOut = true
            void terminateClaudeProcess(child, environment, detached).catch(() => {
              resultError = 'Claude Code 受限准备超时且进程清理失败'
            })
          }, 300_000)

          const parseLine = (line: string) => {
            const trimmed = line.trim()
            if (!trimmed || !trimmed.startsWith('{')) return
            let parsed: unknown
            try {
              parsed = JSON.parse(trimmed)
            } catch (error) {
              resultError = `Claude Code 受限准备输出 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`
              return
            }
            if (object(parsed) && parsed.type === 'result' && parsed.is_error === true) {
              resultError = typeof parsed.result === 'string' && parsed.result.trim()
                ? parsed.result.trim().slice(0, 500)
                : 'Claude Code 受限准备返回错误结果'
            }
          }

          child.stdout.setEncoding('utf8')
          child.stdout.on('data', (chunk: string) => {
            stdoutRemainder += chunk
            if (stdoutRemainder.length > 1024 * 1024) {
              resultError = 'Claude Code 受限准备输出超过单行上限'
              void terminateClaudeProcess(child, environment, detached).catch(() => {
                resultError = 'Claude Code 受限准备输出超限且进程清理失败'
              })
              return
            }
            const parts = stdoutRemainder.split(/\r?\n/)
            stdoutRemainder = parts.pop() ?? ''
            for (const part of parts) parseLine(part)
          })
          child.stderr.resume()

          child.once('error', error => {
            clearTimeout(timer)
            active.child = undefined
            rejectOutcome(error)
          })
          child.once('close', (code, signal) => {
            clearTimeout(timer)
            active.child = undefined
            if (stdoutRemainder.trim()) parseLine(stdoutRemainder)
            if (timedOut) {
              resolveOutcome({ ok: false, diagnostic: 'Claude Code 受限准备执行超时' })
            } else if (code !== 0) {
              resolveOutcome({ ok: false, diagnostic: resultError ?? `Claude Code 受限准备进程退出异常（code=${code ?? 'null'}, signal=${signal ?? 'none'}）` })
            } else if (resultError) {
              resolveOutcome({ ok: false, diagnostic: resultError })
            } else {
              resolveOutcome({ ok: true })
            }
          })
        })

        let finalStage: 'prepared' | 'attention' = outcome.ok ? 'prepared' : 'attention'
        let finalDiagnostic = outcome.diagnostic

        if (finalStage === 'prepared') {
          const status = await readPreparationReaderStatus(effectiveReader)
          if (status.requiresConfirmation && !status.confirmed) {
            finalStage = 'attention'
            finalDiagnostic = '模型在首轮准备中尚未完成 read_fixed_context 确认，未交接终端。'
          }
        }

        const commitRelease = await acquireFileLock(journalFile + '.lock')
        try {
          const nextEntry: ClaudePreparationJournalEntry = {
            schemaVersion: 1,
            requestDigest: request.digest,
            stage: finalStage,
            sessionId,
            promptDigest,
            ...(finalDiagnostic ? { diagnostic: finalDiagnostic } : {}),
          }
          await writeJournalEntry(journalFile, nextEntry)
          return nextEntry
        } finally {
          await commitRelease()
        }
      } finally {
        active.tempDir = undefined
        await rm(tempDir, { recursive: true, force: true })
      }
    }

    if (action === 'work.bootstrap.open') {
      const release = await acquireFileLock(journalFile + '.lock')
      let record: ClaudePreparationJournalEntry | undefined
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Claude Code preparation request identity changed')
        }
        if (record.stage === 'opened') return record
        if (record.stage !== 'prepared' || !record.sessionId) {
          throw new Error(`Claude Code 会话尚未处于可打开阶段（当前：${record.stage}）`)
        }
        await this.verifyPinnedConfig(runtime, request)
        record = { ...record, stage: 'open-unknown' }
        await writeJournalEntry(journalFile, record)
      } finally {
        await release()
      }

      const terminalResult = await this.openTerminalForSession(
        runtime,
        record.sessionId!,
        request.cwd,
        request.model,
        object(command.invocation) ? (command.invocation as Record<string, string>) : undefined,
        environment,
        runtimeEnv,
        unsetEnvironment,
      )
      const handoff = buildHandoff(terminalResult, '固定上下文已读取确认，已在终端加载同一 Claude Code 会话。')
      const commitRelease = await acquireFileLock(journalFile + '.lock')
      try {
        if (handoff.kind === 'manual-required') {
          const kept: ClaudePreparationJournalEntry = {
            ...record,
            stage: 'prepared',
          }
          await writeJournalEntry(journalFile, kept)
          return { ...kept, handoff }
        }
        const opened: ClaudePreparationJournalEntry = {
          ...record,
          stage: 'opened',
        }
        await writeJournalEntry(journalFile, opened)
        await this.cleanupActive(request.key)
        return { ...opened, handoff }
      } finally {
        await commitRelease()
      }
    }

    throw new Error(`Unknown Claude Code bootstrap action: ${action}`)
  }

  async dispose(): Promise<void> {
    const keys = [...this.active.keys()]
    await Promise.allSettled(keys.map(key => this.cleanupActive(key)))
  }
}

export async function previewClaudeWork(
  runtime: ClaudeCodeRuntimeInspection,
  native?: { sessionId: string; cwd: string },
): Promise<ClaudeWorkPreviewResult> {
  try {
    if (!isVerifiedClaudeCodeVersion(runtime.version)) {
      return { available: false, reason: `当前 Claude Code 版本（${runtime.version}）尚未验证协作启动能力。`, ...(native ? { cwd: native.cwd } : {}) }
    }
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    if (!native) {
      return {
        available: true,
        configuration: { role: 'default', model: defaults.model },
        roleName: 'Claude Code',
        modelName: defaults.model === 'default' ? '默认模型' : defaults.model,
        configurationRevision: defaults.configRevision,
      }
    }
    const cwdInfo = await lstat(native.cwd)
    if (!isAbsolute(native.cwd) || cwdInfo.isSymbolicLink() || !cwdInfo.isDirectory()) {
      return { available: false, reason: '原会话工作目录已变化或不可访问。', cwd: native.cwd }
    }
    const canonicalCwd = await realpath(native.cwd)
    await access(canonicalCwd, constants.R_OK | constants.X_OK)
    const file = await locateClaudeSessionFile(runtime.configRoot, native.sessionId, native.cwd)
    if (!file) {
      return { available: false, reason: '原 Claude Code 会话文件不存在或已删除，无法恢复。', cwd: native.cwd }
    }
    const parsed = await parseClaudeSessionFile(file, native.sessionId)
    if (parsed.cwd && parsed.cwd !== native.cwd && await realpath(parsed.cwd) !== canonicalCwd) {
      return { available: false, reason: '原 Claude Code 会话工作目录与记录不一致。', cwd: native.cwd }
    }
    const model = parsed.model || defaults.model
    return {
      available: true,
      configuration: { role: 'default', model },
      roleName: 'Claude Code',
      modelName: model === 'default' ? '默认模型' : model,
      configurationRevision: hash([defaults.configRevision, model]),
      cwd: native.cwd,
      title: parsed.title || '未命名会话',
      state: 'restorable',
    }
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'Claude Code 配置或原会话状态不可核验。',
      ...(native ? { cwd: native.cwd } : {}),
    }
  }
}

export async function claudeWorkLaunch(
  dataDir: string,
  command: Record<string, unknown>,
  options: {
    environment: NodeJS.ProcessEnv
    preparations: ClaudeCodePreparations
    runtime?: ClaudeCodeRuntimeInspection
    runtimeEnv?: Record<string, string>
    unsetEnvironment?: string[]
    readIdentity?: () => Promise<unknown>
    startTerminal?: typeof startLocalTerminal
  },
) {
  const action = String(command.action)
  const environment = options.environment
  const startTerminal = options.startTerminal ?? startLocalTerminal

  if (action === 'work.capabilities') {
    const probe = await probeClaudeCode(environment)
    if (probe.provider.health !== 'healthy' || !probe.provider.version) {
      return { status: 'unsupported' as const, reason: probe.provider.lastError ?? 'Claude Code CLI 当前未就绪。' }
    }
    if (!isVerifiedClaudeCodeVersion(probe.provider.version)) {
      return { status: 'unsupported' as const, reason: `Claude Code CLI ${probe.provider.version} 尚未在已验证版本基线内。` }
    }
    if (command.sharedSkills !== true) {
      return { status: 'supported' as const, nativePreparation: true }
    }
    let sharedSkills: WorkSharedSkillsCapability
    try {
      sharedSkills = { status: 'available', root: await canonicalSharedSkillRoot(userSharedAgentsRoot(environment)) }
    } catch (error) {
      sharedSkills = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
    return { status: 'supported' as const, nativePreparation: true, sharedSkills }
  }

  if (action === 'context.capabilities') {
    return {
      contextPackage: true,
      mechanism: 'business-cli' as const,
      nativeImport: false,
      automaticLoading: false,
      confirmation: 'business-cli-read-confirmation' as const,
      nativePreparation: true,
    }
  }

  let runtime = options.runtime
  if (!runtime) {
    const probe = await probeClaudeCode(environment)
    if (probe.provider.health !== 'healthy' || !probe.entry || !probe.target || !probe.launch || !probe.provider.version) {
      throw new Error(probe.provider.lastError ?? 'Claude Code CLI is unavailable')
    }
    runtime = {
      configRoot: probe.configRoot,
      mcpFile: probe.mcpFile,
      version: probe.provider.version,
      entry: probe.entry,
      target: probe.target,
      launch: probe.launch,
      launchBinding: probe.launch.binding,
    }
  }

  if (action.startsWith('work.bootstrap.')) {
    return await options.preparations.call(runtime, action, command, environment, options.runtimeEnv, options.unsetEnvironment)
  }

  if (action === 'work.defaults') {
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    return {
      role: 'default',
      model: defaults.model,
      roleLabel: 'Claude Code',
      modelLabel: defaults.model === 'default' ? '默认模型' : defaults.model,
    }
  }

  if (action === 'work.preview') {
    if (command.natives !== undefined) {
      if (!Array.isArray(command.natives) || command.natives.length > 20) {
        throw new Error('Invalid batch work preview fields')
      }
      return await Promise.all(
        (command.natives as Array<{ sessionId: string; cwd: string }>).map(native => previewClaudeWork(runtime, native)),
      )
    }
    return await previewClaudeWork(runtime, command.native as { sessionId: string; cwd: string } | undefined)
  }

  if (action === 'work.verify-binding') {
    return { status: 'verified' as const }
  }

  if (action === 'work.builtin.inspect') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill inspection')
    const sharedRoot = userSharedAgentsRoot(environment)
    return await Promise.all((command.skills as PreparedBuiltinSkill[]).map(source => inspectBuiltinSkill(sharedRoot, source)))
  }

  if (action === 'work.builtin.install') {
    if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill application request')
    const resourceDataDir = join(dirname(dirname(dataDir)), 'agent-resources', 'data')
    const sharedAgentsRoot = userSharedAgentsRoot(environment)
    const expectedRoot = await physicalSharedSkillRoot(sharedAgentsRoot)
    const serviceOrigin = typeof command.serviceOrigin === 'string' && command.serviceOrigin ? command.serviceOrigin : undefined
    const skills = command.skills as PreparedBuiltinSkill[]
    const pins: BuiltinSkillPin[] = []
    for (const source of skills) {
      pins.push(await installBuiltinSkill(resourceDataDir, sharedAgentsRoot, source, {
        ...(serviceOrigin ? { serviceOrigin } : {}),
        acquireLock: acquireFileLock, expectedRoot,
      }))
    }
    if (command.retireSuperseded === true) {
      await archiveSupersededSkills(resourceDataDir, sharedAgentsRoot, skills, { acquireLock: acquireFileLock, expectedRoot })
    }
    return pins
  }

  if (action === 'work.skill-plan') {
    const skill = command.skill as { contractVersion?: number; name?: string; application?: WorkSkillApplication } | undefined
    if (!skill || skill.contractVersion !== 2) {
      throw new Error('Work Skill preparation contract is incompatible; prepare with the selected runtime shared root')
    }
    const proof = skill.application
    const expectedSharedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
    const expectedDirectory = typeof skill.name === 'string' && skillNamePattern.test(skill.name)
      ? join(expectedSharedRoot, 'skills', skill.name)
      : undefined
    if (
      !proof
      || proof.instanceId !== claudeCodeAdapterId
      || proof.configRoot !== runtime.configRoot
      || proof.sharedRoot !== expectedSharedRoot
      || !expectedDirectory
      || proof.directory !== expectedDirectory
      || !hex64(proof.installationDigest)
    ) {
      throw new Error('Resource-owner Skill application proof does not match this Claude Code instance')
    }
    return { status: 'planned' as const, plan: { existing: true, target: proof.directory, digest: proof.installationDigest } }
  }

  if (action === 'context.verify-session' || action === 'context.verify-preparation-session') {
    if (Object.keys(command).sort().join(',') !== 'action,native') {
      throw new Error('Invalid Claude Code context session verification')
    }
    return await options.preparations.verifySession(runtime, command.native as { sessionId: string; cwd: string })
  }

  if (action === 'context.start') {
    const plan = { ...(command.plan as WorkLaunchPlan), contextPackage: true as const }
    if (plan?.mode !== 'new') throw new Error('Context packages create a new Claude Code session; native recovery is a separate action')
    const preflight = await claudeWorkLaunch(dataDir, { action: 'work.preflight', plan }, { ...options, runtime }) as { status: string; error?: string; configurationProof?: WorkLaunchPlan['configurationProof'] }
    if (preflight.status !== 'ready') throw new Error(preflight.error ?? 'Claude Code context launch preflight failed')
    return await claudeWorkLaunch(
      dataDir,
      { action: 'work.start', plan: { ...plan, ...(preflight.configurationProof ? { configurationProof: preflight.configurationProof } : {}) } },
      { ...options, runtime },
    )
  }

  if (action === 'work.session.directory') {
    const sessionId = command.sessionId
    if (!isClaudeSessionUuid(sessionId)) throw new Error('Invalid Claude Code session identity')
    const file = await locateClaudeSessionFile(runtime.configRoot, sessionId)
    if (!file) throw new Error('原 Claude Code 会话不存在')
    const parsed = await parseClaudeSessionFile(file, sessionId)
    if (!parsed.cwd) throw new Error('原 Claude Code 会话缺少工作目录记录')
    return { sessionId, cwd: parsed.cwd }
  }

  if (action === 'work.session.configuration') {
    const native = command.native as { sessionId: string; cwd: string } | undefined
    if (!native || !isClaudeSessionUuid(native.sessionId) || !isAbsolute(native.cwd)) {
      throw new Error('Invalid Claude Code session configuration target')
    }
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    const file = await locateClaudeSessionFile(runtime.configRoot, native.sessionId, native.cwd)
    if (!file) throw new Error('原 Claude Code 会话不存在')
    const parsed = await parseClaudeSessionFile(file, native.sessionId)
    if (parsed.cwd && parsed.cwd !== native.cwd) {
      throw new Error('Claude Code 恢复会话的目录与原记录不一致')
    }
    const model = parsed.model || defaults.model
    return {
      configuration: { role: 'default', model },
      roleName: 'Claude Code',
      modelName: model === 'default' ? '默认模型' : model,
      configurationRevision: hash([defaults.configRevision, model]),
    }
  }

  if (action === 'work.session.resume') {
    const native = command.native as { sessionId: string; cwd: string; instanceId: string; adapterId: string; environment: string } | undefined
    if (
      !native
      || native.instanceId !== claudeCodeAdapterId
      || native.adapterId !== claudeCodeAdapterId
      || native.environment !== 'local'
      || !isAbsolute(native.cwd)
      || !isClaudeSessionUuid(native.sessionId)
    ) {
      throw new Error('Invalid reported Claude Code native session')
    }
    const recovery = await checkClaudeSessionRecovery(runtime.configRoot, native.sessionId, native.cwd)
    if (recovery.status !== 'available') throw new Error('原 Claude Code 会话未保存或已删除，无法恢复')
    const savedBinding = await readClaudeSessionBinding(dataDir, runtime, native)
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    if (!isValidClaudeModel(defaults.model)) {
      throw new Error('Invalid Claude Code model identifier')
    }
    const args = [
      ...runtime.launch.args,
      '--resume', native.sessionId,
      ...(defaults.model !== 'default' ? ['--model', defaults.model] : []),
    ]
    const env: Record<string, string> = {
      ...(options.runtimeEnv ?? {}),
      CLAUDE_CONFIG_DIR: runtime.configRoot,
      ...(runtime.launch.env ?? {}),
      ...(savedBinding?.invocation ?? {}),
    }
    const terminalResult = await startTerminal(
      {
        kind: 'cli',
        command: runtime.launch.command,
        args,
        environment: env,
        ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
      },
      { dataDir: resolveAgentManagementDataDir(dataDir), cwd: native.cwd, toolName: 'Claude Code' },
    )
    const handoff = buildHandoff(terminalResult, '已在终端恢复原 Claude Code 会话。')
    return {
      status: handoff.kind === 'manual-required' ? ('manual-required' as const) : ('resumed' as const),
      message: handoff.message,
      ...(handoff.instructions ? { instructions: handoff.instructions } : {}),
      handoff,
    }
  }

  if (action === 'work.invocation.adopt') {
    if (!options.readIdentity) throw new Error('Claude Code invocation adoption requires client identity')
    const identity = checkedClientRequestIdentity(await options.readIdentity())
    const native = command.native as { sessionId?: unknown; cwd?: unknown } | undefined
    if (!native || !isClaudeSessionUuid(native.sessionId) || typeof native.cwd !== 'string' || !isAbsolute(native.cwd)) {
      throw new Error('Invalid Claude Code invocation adoption target')
    }
    const checkedInvocation = checkedClaudeSessionInvocation(command.invocation)
    if (!checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT) {
      throw new Error('Claude Code invocation adoption requires ICODE_TEAMS_INVOCATION_CONTEXT')
    }
    const context = checkedWorkInvocationContext(checkedInvocation.ICODE_TEAMS_INVOCATION_CONTEXT)
    checkWorkInvocationAuthority(context, identity)
    const recovery = await checkClaudeSessionRecovery(runtime.configRoot, native.sessionId, native.cwd)
    if (recovery.status !== 'available') throw new Error('原 Claude Code 会话文件不存在')
    checkWorkInvocationAuthority(context, await options.readIdentity())
    const invocation = await bindClaudeSessionInvocation(
      dataDir,
      runtime,
      { sessionId: native.sessionId, cwd: native.cwd },
      checkedInvocation,
      true,
    )
    return { adopted: true, sessionId: native.sessionId, cwd: native.cwd, invocation }
  }

  if (!['work.preflight', 'work.start', 'work.recovery'].includes(action)) {
    throw new Error(`Unknown Claude Code work launch action: ${action}`)
  }

  const plan = command.plan as WorkLaunchPlan
  if (
    !plan
    || plan.contractVersion !== 1
    || !isAbsolute(plan.cwd)
    || typeof plan.invocationContext !== 'string'
    || plan.invocationContext.length > 4096
    || !['new', 'resume'].includes(plan.mode)
  ) {
    throw new Error('Invalid Claude Code work launch plan')
  }
  if (!(await stat(plan.cwd)).isDirectory()) throw new Error('Work directory is unavailable')
  if (plan.sharedSkillRoot !== undefined) {
    const expectedRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
    if (plan.sharedSkillRoot !== expectedRoot) {
      const reason = 'The selected Claude Code shared Skill root changed after preparation; prepare a new request'
      return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
    }
  }
  if (plan.mode === 'resume' && !plan.sessionId) throw new Error('Expected Claude Code native session is required')
  if (plan.sessionId !== undefined && !isClaudeSessionUuid(plan.sessionId)) {
    throw new Error('Invalid Claude Code session identity')
  }
  if (plan.mode === 'new' && plan.sessionId !== undefined) {
    throw new Error('新建 Claude Code 会话不允许指定已有 sessionId')
  }

  if (action === 'work.recovery') {
    return await checkClaudeSessionRecovery(runtime.configRoot, plan.sessionId!, plan.cwd)
  }

  if (!isVerifiedClaudeCodeVersion(runtime.version)) {
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: '当前 Claude Code CLI 版本未通过协作启动验证。' }
  }

  const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
  const rawModel = plan.configuration?.model !== undefined && plan.configuration.model !== ''
    ? plan.configuration.model
    : defaults.model
  if (!isValidClaudeModel(rawModel)) {
    throw new Error('Invalid Claude Code model identifier')
  }
  const model = rawModel
  const role = plan.configuration?.role || 'default'
  const roleFingerprint = hash(['claude-code-role', role])
  const modelFingerprint = hash(['claude-code-model', defaults.configRevision, model])
  const configurationProof = { roleFingerprint, modelFingerprint }
  if (
    plan.configurationProof
    && (plan.configurationProof.roleFingerprint !== configurationProof.roleFingerprint
      || plan.configurationProof.modelFingerprint !== configurationProof.modelFingerprint)
  ) {
    const reason = 'Claude Code 配置在准备后发生变化，请重新准备后再启动。'
    return { status: action === 'work.start' ? 'blocked' : 'configuration-unavailable', code: 'configuration-unavailable', error: reason, reason }
  }
  const configuration = {
    roleId: role,
    roleName: 'Claude Code',
    modelProfileId: model,
    roleFingerprint,
    modelFingerprint,
  }

  const recovery = plan.mode === 'resume' ? await checkClaudeSessionRecovery(runtime.configRoot, plan.sessionId!, plan.cwd) : undefined
  if (recovery?.status === 'missing') {
    const reason = '原 Claude Code 会话未保存或已删除，无法恢复；可明确新开会话处理当前业务。'
    return { status: action === 'work.start' ? 'blocked' : 'session-unavailable', code: 'session-unavailable', error: reason, reason, recovery }
  }

  let verifiedSkills: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }> = []
  if (Array.isArray(plan.builtinSkills) && plan.builtinSkills.length > 0) {
    try {
      const sharedAgentsRoot = await canonicalSharedSkillRoot(userSharedAgentsRoot(environment))
      verifiedSkills = await verifyClaudeBuiltinSkills(sharedAgentsRoot, plan.builtinSkills)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const reason = `内置 Skill 未在共享目录（~/.agents/skills）中验证通过：${detail}`
      return {
        status: action === 'work.start' ? 'blocked' : 'skill-unavailable',
        code: 'skill-unavailable',
        error: reason,
        reason,
      }
    }
  }
  const requestSha256 = hash([claudeCodeAdapterId, plan.cwd, plan.mode, plan.sessionId ?? null, role, model, verifiedSkills.map(s => s.sha256)])

  if (action === 'work.preflight') {
    return {
      status: 'ready' as const,
      requestSha256,
      configurationProof,
      configuration,
      ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
    }
  }

  const sessionId = plan.sessionId ?? randomUUID()
  const locatorKey = plan.contextPackage ? 'ICODE_TEAMS_CONTEXT_PACKAGE' : 'ICODE_TEAMS_WORK_CONTEXT'
  const invocationEnv: Record<string, string> = {
    ...(plan.cliCommand ? { ICODE_TEAMS_CLI: plan.cliCommand } : {}),
    ...(plan.invocationContext ? { [locatorKey]: plan.invocationContext } : {}),
  }
  let effectiveInvocationEnv = invocationEnv
  if (plan.cliCommand && plan.invocationContext && dataDir) {
    effectiveInvocationEnv = await bindClaudeSessionInvocation(dataDir, runtime, { sessionId, cwd: plan.cwd }, invocationEnv)
  }

  const isResume = plan.mode === 'resume'
  const args = [
    ...runtime.launch.args,
    ...(isResume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    ...(model !== 'default' ? ['--model', model] : []),
  ]
  const env: Record<string, string> = {
    ...(options.runtimeEnv ?? {}),
    CLAUDE_CONFIG_DIR: runtime.configRoot,
    ...(runtime.launch.env ?? {}),
    ...effectiveInvocationEnv,
  }

  const terminalResult = await startTerminal(
    {
      kind: 'cli',
      command: runtime.launch.command,
      args,
      environment: env,
      ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
    },
    { dataDir: resolveAgentManagementDataDir(dataDir), cwd: plan.cwd, toolName: 'Claude Code' },
  )
  const handoff = buildHandoff(terminalResult, '已在终端启动 Claude Code 会话。')

  return {
    status: 'requested' as const,
    ...(handoff.kind !== 'manual-required' ? { terminalStatus: 'started' as const } : {}),
    handoff,
    native: { adapterId: claudeCodeAdapterId, instanceId: claudeCodeAdapterId, environment: 'local' as const, sessionId, cwd: plan.cwd },
    configuration,
    configurationProof,
    ...(verifiedSkills.length ? { builtinSkills: verifiedSkills } : {}),
  }
}
