// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { isAbsolute, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { BuiltinSkillPin } from '@icode-teams/plugin-sdk/host'
import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { formatCodexTurnError, isRecord } from './app-server.js'
import { resolveCodexProcessEnvironment } from './process-env.js'
import { codexSessionsRoot, inspectCodexRolloutFile, isCodexUuid, locateCodexRollout, readCodexConfigDefaults } from './rollout-locator.js'
import { bindCodexSessionInvocation, readCodexSessionBinding } from './session-invocation.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const CODEX_MODEL_PATTERN = /^[^\s\p{Cc}-][^\s\p{Cc}]{0,127}$/u
const BARE_TOML_KEY = /^[A-Za-z0-9_-]+$/
const FIXED_CONTEXT_TOKEN_ENV = 'ICODE_TEAMS_FIXED_CONTEXT_TOKEN'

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

export interface CodexPreparationJournalEntry {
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

const MAX_CONFIRMATION_FOLLOWUPS = 1

const RESTRICTED_PREPARATION_SYSTEM_PROMPT = [
  '你正在执行受限上下文准备轮，仅用于读取并确认本轮业务固定上下文。',
  '除 teams_fixed_context MCP 服务器提供的 read_fixed_context 工具外，严禁调用任何其他工具（包括 Shell、命令执行、文件读写、网络搜索或其他 MCP 工具）。',
  '请立即调用 read_fixed_context({"operation":"bind"}) 获取必读材料；',
  '若返回 mode="inline"（已含 pages），严禁调用 read，阅读正文后直接调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认；',
  '若返回 mode="paged"，按清单逐页调用 read 后再调用 confirm；',
  '若返回 reading="unverified"（无需 confirm 的背景模式），阅读后直接结束即可。',
  '完成后立即停止调用任何工具，并用简短简体中文输出面向用户的回复。',
].join('\n')

const RESTRICTED_PREPARATION_RESUME_SYSTEM_PROMPT = [
  RESTRICTED_PREPARATION_SYSTEM_PROMPT,
  '【冷恢复刷新轮特别说明】本会话是恢复已有历史会话的只读上下文刷新轮：即使历史轮次曾调用过命令/文件工具或此前已调用过 read_fixed_context，在本轮交接终端前所有其他工具均被刻意临时禁用；绝对不要调用 exec_command/shell/文件工具，也不要以历史记忆或“未获执行授权”直接作答。你必须在本轮重新调用一次 read_fixed_context({"operation":"bind"}) 并完成 confirm 后再回复。',
].join('\n\n')

const CONFIRMATION_FOLLOWUP_PROMPT = '【系统核对提示】上一条回复尚未调用 read_fixed_context 完成本轮上下文确认。本轮仅做上下文核对，命令、CLI 与文件工具均暂不可用，唯一可用工具是 read_fixed_context。请立即调用一次 read_fixed_context({"operation":"bind"})；若返回 mode="inline"（已含 pages），不要调用 read，直接调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认后，立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'
const CONFIRMATION_ONLY_FOLLOWUP_PROMPT = '【系统核对提示】本轮已调用 read_fixed_context({"operation":"bind"}) 且必读材料已通过 inline pages 全部交付，但尚未完成 confirm 确认。不要再次调用 bind 或 read，请直接使用刚才 bind 返回的 acknowledge 令牌立即调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认（仅传 required=true 必读材料的 acknowledge），然后立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'
const PAGED_CONFIRMATION_FOLLOWUP_PROMPT = '【系统核对提示】本轮已调用 read_fixed_context({"operation":"bind"})（mode="paged"），但尚未完成全部必读材料的阅读与 confirm 确认。请按必读材料清单逐页调用 read_fixed_context({"operation":"read",...}) 读完后，再调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认，随后立即停止工具调用并用面向用户的自然简短简体中文回复（不要提及受限准备轮、工具禁用或内部协议词）。'

function assertValidCodexModel(model: unknown): string {
  if (typeof model !== 'string' || !CODEX_MODEL_PATTERN.test(model)) {
    throw new Error('Invalid Codex model identifier')
  }
  return model
}

function mergeLoopbackNoProxy(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...environment }
  let existing = ''
  for (const [key, value] of Object.entries(merged)) {
    if (key.toLowerCase() === 'no_proxy') {
      if (typeof value === 'string' && value.trim() && !existing) existing = value
      if (process.platform === 'win32') delete merged[key]
    }
  }
  const parts = existing.split(',').map(item => item.trim()).filter(Boolean)
  for (const required of ['127.0.0.1', 'localhost']) {
    if (!parts.some(item => item.toLowerCase() === required)) parts.push(required)
  }
  const joined = parts.join(',')
  merged.NO_PROXY = joined
  if (process.platform !== 'win32') merged.no_proxy = joined
  return merged
}

async function canonicalDirectoryKey(path: string): Promise<string> {
  const resolved = resolve(path)
  try {
    const canonical = await realpath(resolved)
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    throw error
  }
}

export async function sameDirectoryPath(left: string, right: string): Promise<boolean> {
  if (left === right) return true
  return (await canonicalDirectoryKey(left)) === (await canonicalDirectoryKey(right))
}

export async function codexTerminalReceiptPath(dataDir: string, configRoot: string, sessionId: string): Promise<string> {
  const rootKey = await canonicalDirectoryKey(configRoot)
  const directory = join(dataDir, 'session-terminals')
  return join(directory, hash(['codex', rootKey, sessionId.toLowerCase()]) + '.json.process')
}

export async function clearCodexTerminalReceipt(dataDir: string, configRoot: string, sessionId: string): Promise<string> {
  const receiptPath = await codexTerminalReceiptPath(dataDir, configRoot, sessionId)
  await ensurePrivateDirectory(join(dataDir, 'session-terminals'))
  await rm(receiptPath, { force: true })
  return receiptPath
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export async function isCodexTerminalOpen(dataDir: string, configRoot: string, sessionId: string): Promise<boolean> {
  if (!dataDir || !configRoot || !isCodexUuid(sessionId)) return false
  const receiptPath = await codexTerminalReceiptPath(dataDir, configRoot, sessionId)
  let raw: string
  try {
    const info = await lstat(receiptPath)
    if (info.isSymbolicLink() || !info.isFile() || info.size > 4096) {
      throw new Error('Invalid Codex terminal receipt file')
    }
    raw = await readFile(receiptPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed) || typeof parsed.state !== 'string' || typeof parsed.pid !== 'number') {
    throw new Error('Invalid Codex terminal receipt format')
  }
  if (parsed.state !== 'started') return false
  return isProcessAlive(parsed.pid)
}

async function listUserMcpServerKeys(configRoot: string): Promise<string[]> {
  let raw: string
  try {
    raw = await readFile(join(resolve(configRoot), 'config.toml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const parsed = parseToml(raw) as Record<string, unknown>
  const servers = parsed.mcp_servers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  return Object.keys(servers as Record<string, unknown>).filter(key => key !== 'teams_fixed_context')
}

function formatTomlPathSegment(key: string): string {
  return BARE_TOML_KEY.test(key) ? key : JSON.stringify(key)
}

export async function buildCodexRestrictedAppServerArgs(
  configRoot: string,
  reader?: PreparationReaderEndpoint,
): Promise<string[]> {
  const args: string[] = []
  for (const key of await listUserMcpServerKeys(configRoot)) {
    args.push('-c', `mcp_servers.${formatTomlPathSegment(key)}.enabled=false`)
  }
  if (reader) {
    args.push(
      '-c',
      `mcp_servers.teams_fixed_context={url=${JSON.stringify(reader.url)},enabled=true,required=true,enabled_tools=["read_fixed_context"],bearer_token_env_var=${JSON.stringify(FIXED_CONTEXT_TOKEN_ENV)}}`,
    )
  }
  args.push('app-server', '--listen', 'stdio://')
  return args
}

async function readPreparationReaderStatus(
  reader: PreparationReaderEndpoint,
): Promise<{ requiresConfirmation: boolean; confirmed: boolean; bound?: boolean; inline?: boolean; requiredMaterialIds?: string[] }> {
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
  const reply = JSON.parse(raw) as { result?: { requiresConfirmation?: unknown; confirmed?: unknown; bound?: unknown; inline?: unknown; requiredMaterialIds?: unknown }; error?: { message?: string } }
  if (reply.error) throw new Error(reply.error.message ?? 'Preparation reader status rejected')
  if (!reply.result || typeof reply.result.requiresConfirmation !== 'boolean' || typeof reply.result.confirmed !== 'boolean') {
    throw new Error('Invalid preparation reader status response')
  }
  const requiredMaterialIds = Array.isArray(reply.result.requiredMaterialIds) && reply.result.requiredMaterialIds.every(item => typeof item === 'string')
    ? reply.result.requiredMaterialIds
    : undefined
  return {
    requiresConfirmation: reply.result.requiresConfirmation,
    confirmed: reply.result.confirmed,
    ...(typeof reply.result.bound === 'boolean' ? { bound: reply.result.bound } : {}),
    ...(typeof reply.result.inline === 'boolean' ? { inline: reply.result.inline } : {}),
    ...(requiredMaterialIds ? { requiredMaterialIds } : {}),
  }
}

async function writeJournalEntry(file: string, entry: CodexPreparationJournalEntry): Promise<void> {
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

async function readJournalEntry(file: string): Promise<CodexPreparationJournalEntry | undefined> {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > 8192) {
      throw new Error('Invalid Codex preparation journal')
    }
    const parsed = JSON.parse(await readFile(file, 'utf8')) as CodexPreparationJournalEntry
    if (
      parsed.schemaVersion !== 1
      || !hex64(parsed.requestDigest)
      || !PREPARATION_STAGES.includes(parsed.stage)
      || (parsed.stage === 'create-unknown' ? parsed.sessionId !== undefined : typeof parsed.sessionId !== 'string' || !parsed.sessionId)
    ) {
      throw new Error('Invalid Codex preparation journal')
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

class RestrictedCodexAppServer {
  private child?: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private turnWaiter?: {
    threadId: string
    turnId?: string
    resolve: (result: { ok: boolean; diagnostic?: string }) => void
    timer: NodeJS.Timeout
  }
  private nextId = 1
  private buffer = ''
  private stopped = false
  private closing?: Promise<void>
  private failure?: Error
  private fatalTurnError?: string

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly cwd: string,
    private readonly spawnFn: typeof spawn = spawn,
  ) {}

  async start(): Promise<void> {
    if (this.child || this.stopped) throw new Error('Restricted Codex app-server cannot be restarted')
    const child = this.spawnFn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.resume()
    child.stdin.on('error', () => this.fail(new Error('Codex 受限准备连接写入失败')))
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      if (this.buffer.length > 4_000_000) {
        this.fail(new Error('Codex 受限准备协议输出超过上限'))
        return
      }
      let index: number
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).replace(/\r$/, '')
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        try {
          this.receive(JSON.parse(line))
        } catch {
          this.fail(new Error('Codex 受限准备协议消息解析失败'))
          return
        }
      }
    })
    child.once('error', error => this.fail(new Error(`无法启动 Codex 受限准备进程：${error.message}`)))
    child.once('close', code => {
      if (!this.stopped) {
        this.fail(new Error(`Codex 受限准备进程异常退出（code=${code ?? 'null'}）`))
      }
    })
    await this.request('initialize', {
      clientInfo: { name: 'icode-teams', title: 'iCode Teams', version: '0.2.0' },
      capabilities: { experimentalApi: true },
    }, 30_000)
    this.send({ method: 'initialized' })
  }

  private send(message: unknown) {
    if (!this.child || this.stopped || !this.child.stdin.writable) {
      throw new Error('Codex 受限准备连接不可用')
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private receive(value: unknown) {
    if (!isRecord(value)) return
    if (value.id !== undefined && typeof value.method === 'string') {
      const params = isRecord(value.params) ? value.params : {}
      if (value.method === 'item/commandExecution/requestApproval' || value.method === 'item/fileChange/requestApproval') {
        this.send({ id: value.id, result: { decision: 'decline' } })
        return
      }
      if (value.method === 'mcpServer/elicitation/request') {
        const meta = isRecord(params._meta) ? params._meta : {}
        const allowed = params.serverName === 'teams_fixed_context'
          && meta.codex_approval_kind === 'mcp_tool_call'
          && meta.tool_name === 'read_fixed_context'
        this.send({ id: value.id, result: allowed ? { action: 'accept', content: {} } : { action: 'decline' } })
        return
      }
      this.send({ id: value.id, error: { code: -32601, message: 'Restricted Codex preparation rejects this request' } })
      return
    }
    if (typeof value.id === 'number') {
      const pending = this.pending.get(value.id)
      if (!pending) return
      this.pending.delete(value.id)
      clearTimeout(pending.timer)
      if (value.error !== undefined) {
        const msg = isRecord(value.error) && typeof value.error.message === 'string' && value.error.message.trim()
          ? value.error.message.trim().slice(0, 240)
          : 'Codex RPC error'
        pending.reject(new Error(`Codex 受限准备请求失败：${msg}`))
      } else {
        pending.resolve(value.result)
      }
      return
    }
    if (typeof value.method !== 'string') return
    const params = isRecord(value.params) ? value.params : {}
    if (value.method === 'error' && !params.willRetry) {
      const detail = formatCodexTurnError(params)
      this.fatalTurnError = detail ? `Codex 受限准备执行错误：${detail}` : 'Codex 受限准备返回执行错误'
    }
    if (value.method === 'turn/completed' && this.turnWaiter) {
      const turn = isRecord(params.turn) ? params.turn : {}
      const eventThreadId = typeof params.threadId === 'string' ? params.threadId : undefined
      const eventTurnId = typeof turn.id === 'string' ? turn.id : undefined
      if (
        (eventThreadId && eventThreadId !== this.turnWaiter.threadId)
        || (!eventThreadId && this.turnWaiter.turnId && eventTurnId && eventTurnId !== this.turnWaiter.turnId)
      ) {
        return
      }
      const waiter = this.turnWaiter
      this.turnWaiter = undefined
      clearTimeout(waiter.timer)
      if (turn.status === 'completed') {
        waiter.resolve({ ok: true })
      } else {
        const detail = formatCodexTurnError(turn)
        waiter.resolve({
          ok: false,
          diagnostic: detail
            ? `Codex 受限准备执行失败：${detail}`
            : this.fatalTurnError ?? `Codex 受限准备未完成（status=${String(turn.status ?? 'unknown')}）`,
        })
      }
    }
  }

  request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error(`Codex 受限准备请求超时（${method}）`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      try {
        this.send({ id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectReq(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async runTurn(threadId: string, prompt: string, model: string, timeoutMs = 300_000): Promise<{ ok: boolean; diagnostic?: string }> {
    if (this.failure) return { ok: false, diagnostic: this.failure.message }
    this.fatalTurnError = undefined
    const completed = new Promise<{ ok: boolean; diagnostic?: string }>(resolveTurn => {
      const timer = setTimeout(() => {
        this.turnWaiter = undefined
        resolveTurn({ ok: false, diagnostic: 'Codex 受限准备执行超时' })
      }, timeoutMs)
      this.turnWaiter = { threadId, resolve: resolveTurn, timer }
    })
    try {
      const started = await this.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        model,
        approvalPolicy: 'untrusted',
      }, 60_000)
      if (this.turnWaiter && isRecord(started) && isRecord(started.turn) && typeof started.turn.id === 'string') {
        this.turnWaiter.turnId = started.turn.id
      }
    } catch (error) {
      if (this.turnWaiter) {
        clearTimeout(this.turnWaiter.timer)
        this.turnWaiter = undefined
      }
      return { ok: false, diagnostic: error instanceof Error ? error.message : String(error) }
    }
    return await completed
  }

  private fail(error: Error) {
    if (this.stopped) return
    this.failure = error
    this.stopped = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    if (this.turnWaiter) {
      const waiter = this.turnWaiter
      this.turnWaiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve({ ok: false, diagnostic: this.fatalTurnError ?? error.message })
    }
    this.child?.kill()
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing
    this.stopped = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Codex 受限准备连接已关闭'))
    }
    this.pending.clear()
    if (this.turnWaiter) {
      const waiter = this.turnWaiter
      this.turnWaiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve({ ok: false, diagnostic: 'Codex 受限准备连接已中止' })
    }
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    this.closing = new Promise<void>(resolveClose => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolveClose()
      }, 3_000)
      child.once('close', () => {
        clearTimeout(timer)
        resolveClose()
      })
      if (child.stdin.writable) child.stdin.end()
      else child.kill()
    })
    return this.closing
  }
}

interface ActiveCodexPreparation {
  binding: string
  request: PreparationRequest
  sessionId: string
  reader?: PreparationReaderEndpoint
  connection?: RestrictedCodexAppServer
}

export type CodexTerminalStarter = (
  invocation: { kind: 'cli'; command: string; args: string[]; environment: Record<string, string> },
  options: { dataDir: string; cwd: string; toolName?: string; receiptPath?: string },
) => Promise<{ message: string; instructions?: string }>

export interface CodexPreparationsOptions {
  startTerminal?: CodexTerminalStarter
  spawn?: typeof spawn
}

export class CodexPreparations {
  private readonly active = new Map<string, ActiveCodexPreparation>()
  private readonly defaultStartTerminal?: CodexTerminalStarter
  private readonly spawnFn: typeof spawn

  constructor(
    private readonly dataDir: string,
    options: CodexPreparationsOptions = {},
  ) {
    this.defaultStartTerminal = options.startTerminal
    this.spawnFn = options.spawn ?? spawn
  }

  private installationBinding(installation: CodexInstallation): string {
    return hash([installation.id, installation.entry, installation.target, installation.configRoot ?? '', installation.version ?? ''])
  }

  private validateRequest(raw: unknown): PreparationRequest {
    if (!isRecord(raw)) throw new Error('Invalid Codex preparation request')
    const req = raw as unknown as PreparationRequest
    if (
      !hex64(req.key)
      || !hex64(req.digest)
      || typeof req.cwd !== 'string'
      || !isAbsolute(req.cwd)
      || typeof req.role !== 'string'
      || !req.role
      || typeof req.model !== 'string'
      || !req.model
      || !isRecord(req.proof)
      || !hex64(req.proof.roleFingerprint)
      || !hex64(req.proof.modelFingerprint)
    ) {
      throw new Error('Invalid Codex preparation request')
    }
    if (req.sessionId !== undefined && !isCodexUuid(req.sessionId)) {
      throw new Error('Invalid Codex preparation session identity')
    }
    return req
  }

  private validateReader(raw: unknown): PreparationReaderEndpoint | undefined {
    if (raw === undefined) return undefined
    if (!isRecord(raw)) throw new Error('Invalid fixed preparation reader')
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

  private async verifyPinnedConfig(installation: CodexInstallation, request: PreparationRequest): Promise<string> {
    if (installation.kind !== 'cli' || !installation.configRoot) {
      throw new Error('Codex CLI configuration root is unavailable')
    }
    if (installation.status !== 'ready') {
      throw new Error('Codex CLI 当前未就绪，请检查模型配置或登录状态。')
    }
    if (!isVerifiedCodexVersion(installation.version)) {
      throw new Error(`Codex CLI ${installation.version ?? '未知'} 尚未验证受限准备能力`)
    }
    const defaults = await readCodexConfigDefaults(installation.configRoot)
    const model = assertValidCodexModel(request.model || defaults.model)
    const expectedRoleFp = hash(['codex-role', request.role || 'default'])
    const expectedModelFp = hash(['codex-model', defaults.configRevision, model])
    if (request.proof.roleFingerprint !== expectedRoleFp || request.proof.modelFingerprint !== expectedModelFp) {
      throw Object.assign(new Error('Selected Codex role or model changed during preparation'), { code: 'basis-changed' as const })
    }
    if (!(await stat(request.cwd)).isDirectory()) {
      throw new Error('Codex preparation working directory is unavailable')
    }
    return model
  }

  async verifySession(installation: CodexInstallation, native: { sessionId: string; cwd: string }) {
    if (!installation.configRoot || !isCodexUuid(native?.sessionId) || typeof native?.cwd !== 'string' || !isAbsolute(native.cwd)) {
      throw new Error('Invalid Codex context native session')
    }
    const binding = this.installationBinding(installation)
    for (const item of this.active.values()) {
      if (item.sessionId === native.sessionId && item.binding === binding && await sameDirectoryPath(item.request.cwd, native.cwd)) {
        return { verified: true }
      }
    }
    const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot), native.sessionId)
    if (!rollout) {
      throw new Error('Context reader requires the exact active or saved Codex session')
    }
    const summary = await inspectCodexRolloutFile(rollout, native.sessionId)
    if (summary.cwd && !await sameDirectoryPath(summary.cwd, native.cwd)) {
      throw new Error('Codex context session working directory differs from the recorded directory')
    }
    return { verified: true }
  }

  private async cleanupActive(key: string): Promise<void> {
    const current = this.active.get(key)
    if (!current) return
    this.active.delete(key)
    if (current.connection) {
      await current.connection.close()
    }
  }

  private async openTerminalForSession(
    installation: CodexInstallation,
    sessionId: string,
    cwd: string,
    model: string,
    invocation: Record<string, string> | undefined,
    runtimeEnv?: Record<string, string>,
    startTerminal?: CodexTerminalStarter,
  ) {
    const launchTerminal = this.defaultStartTerminal ?? startTerminal
    if (!launchTerminal) throw new Error('Codex terminal launcher is unavailable')
    if (!installation.configRoot) throw new Error('Codex CLI configuration root is unavailable')
    const validModel = assertValidCodexModel(model)
    let effectiveInvocationEnv: Record<string, string> | undefined = invocation
    if (invocation && this.dataDir) {
      effectiveInvocationEnv = await bindCodexSessionInvocation(this.dataDir, installation, { sessionId, cwd }, invocation)
    } else if (!invocation && this.dataDir) {
      effectiveInvocationEnv = (await readCodexSessionBinding(this.dataDir, installation, { sessionId, cwd }))?.invocation
    }
    const receiptPath = this.dataDir
      ? await clearCodexTerminalReceipt(this.dataDir, installation.configRoot, sessionId)
      : undefined
    const args = ['resume', sessionId, '-C', cwd, '-m', validModel]
    const env: Record<string, string> = {
      CODEX_HOME: installation.configRoot,
      ...(runtimeEnv ?? {}),
      ...(effectiveInvocationEnv ?? {}),
    }
    return await launchTerminal(
      { kind: 'cli', command: installation.entry, args, environment: env },
      { dataDir: this.dataDir, cwd, toolName: 'Codex', ...(receiptPath ? { receiptPath } : {}) },
    )
  }

  async call(
    installation: CodexInstallation,
    action: string,
    command: Record<string, unknown>,
    runtimeEnv?: Record<string, string>,
    startTerminal?: CodexTerminalStarter,
  ) {
    const request = this.validateRequest(command.preparation)
    const reader = this.validateReader(command.reader)
    const journalDir = join(this.dataDir, 'codex-preparations')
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
        if (record.requestDigest !== request.digest) throw new Error('Codex preparation request identity changed')
        await this.verifyPinnedConfig(installation, request)
        return record
      } finally {
        await release()
      }
    }

    if (action === 'work.bootstrap.direct-open') {
      if (!request.sessionId) throw new Error('Direct open requires an exact existing Codex session')
      if (!isRecord(command.invocation)) throw new Error('Direct open requires an exact session invocation context')
      const model = await this.verifyPinnedConfig(installation, request)
      const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot!), request.sessionId)
      if (!rollout) throw new Error('原 Codex 会话不存在或无法恢复')
      const summary = await inspectCodexRolloutFile(rollout, request.sessionId)
      if (summary.cwd && !await sameDirectoryPath(summary.cwd, request.cwd)) {
        throw new Error('Codex 恢复会话的目录与原记录不一致')
      }
      const terminalResult = await this.openTerminalForSession(
        installation,
        request.sessionId,
        request.cwd,
        model,
        command.invocation as Record<string, string>,
        runtimeEnv,
        startTerminal,
      )
      const handoff = buildHandoff(terminalResult, '已在终端直接打开恢复的 Codex 会话。')
      return {
        stage: handoff.kind === 'manual-required' ? ('prepared' as const) : ('opened' as const),
        sessionId: request.sessionId,
        handoff,
      }
    }

    if (action === 'work.bootstrap.review') {
      const release = await acquireFileLock(journalFile + '.lock')
      let record: CodexPreparationJournalEntry | undefined
      let model: string
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Codex preparation request identity changed')
        }
        model = await this.verifyPinnedConfig(installation, request)
      } finally {
        await release()
      }
      if (!record.sessionId || !['send-unknown', 'attention', 'prepared'].includes(record.stage)) {
        throw new Error('没有可查看的未完成 Codex 会话')
      }
      if (this.active.get(request.key)?.connection) {
        throw new Error('Codex 准备会话仍在执行中，请稍后核对')
      }
      const terminalResult = await this.openTerminalForSession(
        installation,
        record.sessionId,
        request.cwd,
        model,
        isRecord(command.invocation) ? (command.invocation as Record<string, string>) : undefined,
        runtimeEnv,
        startTerminal,
      )
      const handoff = buildHandoff(terminalResult, '已在终端打开原 Codex 会话供核对。')
      return {
        ...record,
        review: handoff.kind === 'manual-required' ? ('manual-required' as const) : ('opened' as const),
        handoff,
      }
    }

    if (action === 'work.bootstrap.reconcile') {
      const release = await acquireFileLock(journalFile + '.lock')
      try {
        await this.verifyPinnedConfig(installation, request)
        const record = await readJournalEntry(journalFile)
        if (!record) return { stage: 'not-created' as const }
        if (record.requestDigest !== request.digest) {
          throw new Error('Codex preparation request identity changed')
        }
        return record
      } finally {
        await release()
      }
    }

    if (action === 'work.bootstrap.create') {
      const release = await acquireFileLock(journalFile + '.lock')
      try {
        const model = await this.verifyPinnedConfig(installation, request)
        let record = await readJournalEntry(journalFile)
        if (record) {
          if (record.requestDigest !== request.digest) throw new Error('Codex preparation request identity changed')
          if (record.stage === 'created' && record.sessionId && !this.active.has(request.key)) {
            const connection = await this.openPreparationConnection(installation, request.cwd, reader)
            try {
              await connection.request('thread/resume', {
                threadId: record.sessionId,
                cwd: request.cwd,
                model,
                approvalPolicy: 'untrusted',
                sandbox: 'read-only',
                developerInstructions: request.sessionId ? RESTRICTED_PREPARATION_RESUME_SYSTEM_PROMPT : RESTRICTED_PREPARATION_SYSTEM_PROMPT,
              }, 60_000)
            } catch (error) {
              await connection.close()
              throw error
            }
            this.active.set(request.key, {
              binding: this.installationBinding(installation),
              request,
              sessionId: record.sessionId,
              ...(reader ? { reader } : {}),
              connection,
            })
          }
          return record
        }
        if (request.sessionId) {
          const rollout = await locateCodexRollout(codexSessionsRoot(installation.configRoot!), request.sessionId)
          if (!rollout) {
            throw new Error('原 Codex 会话不存在，无法继续受限准备')
          }
          const summary = await inspectCodexRolloutFile(rollout, request.sessionId)
          if (summary.cwd && !await sameDirectoryPath(summary.cwd, request.cwd)) {
            throw new Error('Codex 恢复会话的目录与原记录不一致')
          }
        }
        record = { schemaVersion: 1, requestDigest: request.digest, stage: 'create-unknown' }
        await writeJournalEntry(journalFile, record)
        const connection = await this.openPreparationConnection(installation, request.cwd, reader)
        let sessionId: string
        try {
          const started = await connection.request(
            request.sessionId ? 'thread/resume' : 'thread/start',
            {
              ...(request.sessionId ? { threadId: request.sessionId } : {}),
              cwd: request.cwd,
              model,
              approvalPolicy: 'untrusted',
              sandbox: 'read-only',
              developerInstructions: request.sessionId ? RESTRICTED_PREPARATION_RESUME_SYSTEM_PROMPT : RESTRICTED_PREPARATION_SYSTEM_PROMPT,
            },
            60_000,
          )
          const threadId = isRecord(started) && isRecord(started.thread) ? started.thread.id : undefined
          if (!isCodexUuid(threadId)) {
            throw new Error('Codex 受限准备未返回有效的原生会话 ID')
          }
          if (request.sessionId && threadId.toLowerCase() !== request.sessionId.toLowerCase()) {
            throw new Error('Codex 受限准备恢复了不同的原生会话 ID')
          }
          sessionId = threadId
        } catch (error) {
          await connection.close()
          const diagnostic = error instanceof Error ? error.message : String(error)
          await writeJournalEntry(journalFile, { ...record, diagnostic })
          throw error
        }
        record = { ...record, sessionId, stage: 'created' }
        await writeJournalEntry(journalFile, record)
        this.active.set(request.key, {
          binding: this.installationBinding(installation),
          request,
          sessionId,
          ...(reader ? { reader } : {}),
          connection,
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
      if (!active || active.binding !== this.installationBinding(installation) || !active.connection) {
        throw new Error('Codex active preparation state is unavailable; run work.bootstrap.create first')
      }
      const effectiveReader = reader ?? active.reader
      if (!effectiveReader) {
        throw new Error('Codex restricted preparation requires a fixed context reader endpoint')
      }

      const release = await acquireFileLock(journalFile + '.lock')
      let record: CodexPreparationJournalEntry | undefined
      let model: string
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Codex preparation request identity changed')
        }
        if (record.promptDigest && record.promptDigest !== promptDigest) {
          throw new Error('Codex preparation prompt changed')
        }
        if (record.stage !== 'created') return record
        model = await this.verifyPinnedConfig(installation, request)
        record = { ...record, stage: 'send-unknown', promptDigest }
        await writeJournalEntry(journalFile, record)
      } finally {
        await release()
      }

      const sessionId = record.sessionId!
      const connection = active.connection
      let outcome: { ok: boolean; diagnostic?: string }
      let finalStage: 'prepared' | 'attention' = 'attention'
      let finalDiagnostic: string | undefined
      const deadline = Date.now() + 300_000
      try {
        outcome = await connection.runTurn(sessionId, prompt, model, Math.max(1_000, deadline - Date.now()))
        let followups = 0
        while (outcome.ok) {
          const status = await readPreparationReaderStatus(effectiveReader)
          if (!status.requiresConfirmation || status.confirmed) {
            finalStage = 'prepared'
            break
          }
          const remaining = deadline - Date.now()
          if (followups >= MAX_CONFIRMATION_FOLLOWUPS || remaining <= 1_000) {
            finalStage = 'attention'
            finalDiagnostic = '模型在首轮准备中尚未完成 read_fixed_context 确认，未交接终端。'
            break
          }
          followups++
          const requiredHint = status.requiredMaterialIds?.length ? `待确认必读材料 ID：${status.requiredMaterialIds.join(', ')}。` : ''
          const followupPrompt = !status.bound
            ? CONFIRMATION_FOLLOWUP_PROMPT
            : status.inline === false
              ? `${PAGED_CONFIRMATION_FOLLOWUP_PROMPT}${requiredHint}`
              : `${CONFIRMATION_ONLY_FOLLOWUP_PROMPT}${requiredHint}`
          outcome = await connection.runTurn(sessionId, followupPrompt, model, remaining)
        }
        if (!outcome.ok) {
          finalStage = 'attention'
          finalDiagnostic = outcome.diagnostic
        }
      } finally {
        active.connection = undefined
        await connection.close()
      }

      const commitRelease = await acquireFileLock(journalFile + '.lock')
      try {
        const nextEntry: CodexPreparationJournalEntry = {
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
    }

    if (action === 'work.bootstrap.open') {
      const release = await acquireFileLock(journalFile + '.lock')
      let record: CodexPreparationJournalEntry | undefined
      let model: string
      try {
        record = await readJournalEntry(journalFile)
        if (!record || record.requestDigest !== request.digest) {
          throw new Error('Codex preparation request identity changed')
        }
        if (record.stage === 'opened') return record
        if (record.stage !== 'prepared' || !record.sessionId) {
          throw new Error(`Codex 会话尚未处于可打开阶段（当前：${record.stage}）`)
        }
        model = await this.verifyPinnedConfig(installation, request)
        record = { ...record, stage: 'open-unknown' }
        await writeJournalEntry(journalFile, record)
      } finally {
        await release()
      }

      const terminalResult = await this.openTerminalForSession(
        installation,
        record.sessionId!,
        request.cwd,
        model,
        isRecord(command.invocation) ? (command.invocation as Record<string, string>) : undefined,
        runtimeEnv,
        startTerminal,
      )
      const handoff = buildHandoff(terminalResult, '固定上下文已读取确认，已在终端加载同一 Codex 会话。')
      const commitRelease = await acquireFileLock(journalFile + '.lock')
      try {
        if (handoff.kind === 'manual-required') {
          const kept: CodexPreparationJournalEntry = {
            ...record,
            stage: 'prepared',
          }
          await writeJournalEntry(journalFile, kept)
          return { ...kept, handoff }
        }
        const opened: CodexPreparationJournalEntry = {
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

    throw new Error(`Unknown Codex bootstrap action: ${action}`)
  }

  private async openPreparationConnection(
    installation: CodexInstallation,
    cwd: string,
    reader?: PreparationReaderEndpoint,
  ): Promise<RestrictedCodexAppServer> {
    const configRoot = installation.configRoot!
    const args = await buildCodexRestrictedAppServerArgs(configRoot, reader)
    const baseEnv = await resolveCodexProcessEnvironment(undefined, { configRoot })
    const env: NodeJS.ProcessEnv = mergeLoopbackNoProxy({
      ...baseEnv,
      CODEX_HOME: configRoot,
      ...(reader ? { [FIXED_CONTEXT_TOKEN_ENV]: reader.token } : {}),
    })
    const connection = new RestrictedCodexAppServer(installation.entry, args, env, cwd, this.spawnFn)
    try {
      await connection.start()
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  async dispose(): Promise<void> {
    const keys = [...this.active.keys()]
    await Promise.allSettled(keys.map(key => this.cleanupActive(key)))
  }
}
