// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeChild } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, open, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
import { capabilities, text, type NativeSession, type SessionCommand, type SessionItem, type SessionOptions, type SessionSnapshot } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { mergeClaudeEnvironment, inspectRegularDirectory } from './runtime.js'
import { terminateClaudeProcess } from './launch.js'

export const claudeCodeSessionCapabilities = capabilities(
  [
    'capabilities',
    'list',
    'history',
    'read',
    'create',
    'resume',
    'send',
    'cancel',
    'options',
  ],
  {
    listScope: 'installation',
    parameters: {
      create: ['model'],
      send: ['model'],
    },
  },
  {
    rename: 'Claude Code CLI 无原生重命名接口。',
    delete: 'Claude Code CLI 无原生删除接口。',
    respond: 'Claude Code CLI 非交互流模式不支持实时权限审批回调。',
    changes: 'Claude Code CLI 无通用历史差异接口；不通过 Git 推断。',
  },
)

const MAX_JSONL_BYTES = 8 * 1024 * 1024
const MAX_SESSIONS_LIST = 200
const MAX_PROJECT_DIRS = 200
const MAX_SESSION_ITEMS = 2000
const MAX_SESSION_CHARS = 2_000_000
const MAX_LINE_BYTES = 1024 * 1024
const TURN_TIMEOUT_MS = 600_000
const ITEM_LIMIT_ERROR = 'Claude Code 会话实时视图超过上限，已停止继续追加'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export const isClaudeSessionUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_PATTERN.test(value)

export const isSafeClaudeSessionId = (value: unknown): value is string =>
  typeof value === 'string' && SAFE_SESSION_ID_PATTERN.test(value)

export const encodeClaudeProjectCwd = (cwd: string): string =>
  cwd.replace(/[^A-Za-z0-9-]/g, '-')

const optionalObject = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined

export interface ParsedClaudeSessionFile {
  sessionId: string
  path: string
  cwd: string
  title?: string
  model?: string
  updatedAt?: string
  items: SessionItem[]
}

async function readRegularJsonl(filePath: string): Promise<{ content: string; mtimeIso: string }> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Claude Code 会话文件必须是普通文件，不支持符号链接：${filePath}`)
  }
  if (info.size > MAX_JSONL_BYTES) {
    throw new Error(`Claude Code 会话文件超过 8 MiB 上限：${filePath}`)
  }
  const handle = await open(filePath, 'r')
  try {
    const actual = await handle.stat()
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > MAX_JSONL_BYTES) {
      throw new Error(`Claude Code 会话文件在读取期间发生变化：${filePath}`)
    }
    const buf = Buffer.alloc(actual.size)
    let offset = 0
    while (offset < actual.size) {
      const read = await handle.read(buf, offset, actual.size - offset, offset)
      if (!read.bytesRead) break
      offset += read.bytesRead
    }
    const textContent = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, offset))
    return { content: textContent, mtimeIso: actual.mtime.toISOString() }
  } finally {
    await handle.close()
  }
}

function extractMessageItems(
  entryId: string,
  role: 'user' | 'assistant',
  content: unknown,
): SessionItem[] {
  const items: SessionItem[] = []
  if (typeof content === 'string') {
    const trimmed = content
    if (trimmed) items.push({ id: `${role}:${entryId}`, kind: role, text: trimmed })
    return items
  }
  if (!Array.isArray(content)) return items
  content.forEach((rawBlock, idx) => {
    const block = optionalObject(rawBlock)
    if (!block) return
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      items.push({ id: `${role}:${entryId}:${idx}`, kind: role, text: block.text })
    } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      items.push({ id: `reasoning:${entryId}:${idx}`, kind: 'reasoning', text: block.thinking })
    } else if (block.type === 'tool_use') {
      const toolId = typeof block.id === 'string' && block.id ? block.id : `${entryId}:${idx}`
      const title = typeof block.name === 'string' && block.name ? block.name : 'tool'
      const inputText = block.input !== undefined ? JSON.stringify(block.input) : ''
      items.push({ id: `tool:${toolId}`, kind: 'tool', title, status: 'completed', text: inputText })
    } else if (block.type === 'tool_result') {
      const toolId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : `${entryId}:${idx}`
      let resultText = ''
      if (typeof block.content === 'string') resultText = block.content
      else if (Array.isArray(block.content)) {
        resultText = block.content
          .map(part => optionalObject(part))
          .filter((part): part is Record<string, any> => !!part && part.type === 'text' && typeof part.text === 'string')
          .map(part => part.text as string)
          .join('\n')
      }
      if (resultText) {
        items.push({
          id: `tool-result:${toolId}:${idx}`,
          kind: 'tool',
          title: 'tool_result',
          status: block.is_error === true ? 'error' : 'completed',
          text: resultText,
        })
      }
    }
  })
  return items
}

export async function parseClaudeSessionFile(filePath: string, fallbackSessionId: string): Promise<ParsedClaudeSessionFile> {
  const { content, mtimeIso } = await readRegularJsonl(filePath)
  const lines = content.split(/\r?\n/)
  let sessionId = fallbackSessionId
  let cwd = ''
  let title: string | undefined
  let model: string | undefined
  let updatedAt: string | undefined
  let totalChars = 0
  const rawEntries: Array<{
    uuid?: string
    parentUuid?: string | null
    order: number
    items: SessionItem[]
  }> = []

  lines.forEach((rawLine, index) => {
    const line = rawLine.trim()
    if (!line) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`Claude Code 会话记录 JSONL 第 ${index + 1} 行格式损坏：${error instanceof Error ? error.message : String(error)}`)
    }
    const entry = optionalObject(parsed)
    if (!entry) {
      throw new Error(`Claude Code 会话记录 JSONL 第 ${index + 1} 行必须是 JSON 对象`)
    }
    if (typeof entry.sessionId === 'string' && isSafeClaudeSessionId(entry.sessionId)) {
      sessionId = entry.sessionId
    }
    if (typeof entry.cwd === 'string' && isAbsolute(entry.cwd)) {
      cwd = entry.cwd
    }
    if (typeof entry.timestamp === 'string' && entry.timestamp) {
      updatedAt = entry.timestamp
    }
    if (entry.type === 'summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
      title = entry.summary.trim()
      return
    }
    const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : `line-${index}`
    const parentUuid = typeof entry.parentUuid === 'string' ? entry.parentUuid : null
    if (entry.type === 'user' || entry.type === 'assistant') {
      const msg = optionalObject(entry.message)
      if (entry.type === 'assistant' && typeof msg?.model === 'string' && msg.model) {
        model = msg.model
      }
      const messageContent = msg ? msg.content : entry.content
      const extracted = extractMessageItems(uuid, entry.type, messageContent)
      if (!title && entry.type === 'user') {
        const firstText = extracted.find(item => item.kind === 'user')?.text.trim()
        if (firstText) title = firstText.split(/\r?\n/, 1)[0]!.slice(0, 80)
      }
      rawEntries.push({ uuid, parentUuid, order: index, items: extracted })
    }
  })

  const items: SessionItem[] = []
  for (const entry of rawEntries) {
    for (const item of entry.items) {
      if (items.length >= MAX_SESSION_ITEMS || totalChars + item.text.length > MAX_SESSION_CHARS) break
      totalChars += item.text.length
      items.push(item)
    }
  }

  return {
    sessionId,
    path: filePath,
    cwd,
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    updatedAt: updatedAt ?? mtimeIso,
    items,
  }
}

export async function locateClaudeSessionFile(
  configRoot: string,
  sessionId: string,
  cwd?: string,
): Promise<string | undefined> {
  if (!isSafeClaudeSessionId(sessionId)) {
    throw new Error('Invalid Claude Code session identity')
  }
  const projectsRoot = join(configRoot, 'projects')
  if (await inspectRegularDirectory(projectsRoot) === 'absent') return undefined

  const checkCandidate = async (projectDir: string): Promise<string | undefined> => {
    const dirInfo = await lstat(projectDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!dirInfo) return undefined
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`Claude Code 项目会话目录必须是普通目录，不支持符号链接：${projectDir}`)
    }
    const candidate = join(projectDir, `${sessionId}.jsonl`)
    try {
      const info = await lstat(candidate)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`Claude Code 会话文件必须是普通文件，不支持符号链接：${candidate}`)
      }
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  if (cwd) {
    const direct = await checkCandidate(join(projectsRoot, encodeClaudeProjectCwd(cwd)))
    if (direct) return direct
  }

  const dirs = await readdir(projectsRoot, { withFileTypes: true })
  let scanned = 0
  for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (dir.name.startsWith('.')) continue
    if (++scanned > MAX_PROJECT_DIRS) break
    const projectDir = join(projectsRoot, dir.name)
    if (dir.isSymbolicLink()) {
      if (cwd && dir.name === encodeClaudeProjectCwd(cwd)) {
        throw new Error(`Claude Code 项目会话目录必须是普通目录，不支持符号链接：${projectDir}`)
      }
      continue
    }
    if (!dir.isDirectory()) continue
    const candidate = await checkCandidate(projectDir)
    if (candidate) return candidate
  }
  return undefined
}

export async function listClaudeSessionFiles(
  configRoot: string,
  options?: { cwd?: string },
): Promise<ParsedClaudeSessionFile[]> {
  const projectsRoot = join(configRoot, 'projects')
  if (await inspectRegularDirectory(projectsRoot) === 'absent') return []

  const projectDirs: string[] = []
  if (options?.cwd) {
    const encodedDir = join(projectsRoot, encodeClaudeProjectCwd(options.cwd))
    const dirState = await inspectRegularDirectory(encodedDir)
    if (dirState === 'directory') projectDirs.push(encodedDir)
  } else {
    const entries = await readdir(projectsRoot, { withFileTypes: true })
    let count = 0
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (++count > MAX_PROJECT_DIRS) break
      projectDirs.push(join(projectsRoot, entry.name))
    }
  }

  const results: ParsedClaudeSessionFile[] = []
  for (const projectDir of projectDirs) {
    const entries = await readdir(projectDir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.endsWith('.jsonl')) continue
      const filePath = join(projectDir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`Claude Code 会话文件必须是普通文件，不支持符号链接：${filePath}`)
      }
      if (!entry.isFile()) continue
      const sessionId = entry.name.slice(0, -6)
      if (!isSafeClaudeSessionId(sessionId)) continue
      const parsed = await parseClaudeSessionFile(filePath, sessionId)
      if (options?.cwd && parsed.cwd && parsed.cwd !== options.cwd) continue
      results.push(parsed)
      if (results.length >= MAX_SESSIONS_LIST) break
    }
    if (results.length >= MAX_SESSIONS_LIST) break
  }

  results.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return results
}

interface ActiveTurn {
  child: ChildProcess
  detached: boolean
  cancelled: boolean
  timer: ReturnType<typeof setTimeout>
  done: Promise<void>
}

interface LiveSessionMeta {
  persisted: boolean
  model?: string
}

export class ClaudeCodeNativeSessions {
  private stopped = false
  private states = new Map<string, SessionSnapshot>()
  private meta = new Map<string, LiveSessionMeta>()
  private activeTurns = new Map<string, ActiveTurn>()
  private resuming = new Map<string, Promise<SessionSnapshot>>()
  private sequence = 0

  constructor(
    private readonly command: string,
    private readonly configRoot: string,
    private readonly args: string[] = [],
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly launchEnv: Record<string, string> = {},
  ) {}

  hasActiveSessions(): boolean {
    return this.activeTurns.size > 0 || [...this.states.values()].some(state => state.session.status === 'active')
  }

  private childEnv(): NodeJS.ProcessEnv {
    return mergeClaudeEnvironment(this.environment, {
      ...this.launchEnv,
      CLAUDE_CONFIG_DIR: this.configRoot,
    })
  }

  private totalChars(state: SessionSnapshot): number {
    let total = 0
    for (const item of state.items) total += item.text.length
    return total
  }

  private canFit(state: SessionSnapshot, deltaChars: number, addsNewItem: boolean): boolean {
    if ((addsNewItem && state.items.length >= MAX_SESSION_ITEMS) || this.totalChars(state) + deltaChars > MAX_SESSION_CHARS) {
      state.error = ITEM_LIMIT_ERROR
      return false
    }
    return true
  }

  private upsertItem(state: SessionSnapshot, next: SessionItem): void {
    const existingIndex = state.items.findIndex(item => item.id === next.id)
    if (existingIndex >= 0) {
      const prev = state.items[existingIndex]!
      const delta = next.text.length - prev.text.length
      if (delta <= 0 || this.canFit(state, delta, false)) state.items[existingIndex] = next
      return
    }
    if (this.canFit(state, next.text.length, true)) {
      state.items.push(next)
    }
  }

  private appendTextDelta(state: SessionSnapshot, id: string, kind: 'assistant' | 'reasoning', chunk: string): void {
    if (!chunk) return
    const existing = state.items.find(item => item.id === id && item.kind === kind)
    if (existing) {
      if (!this.canFit(state, chunk.length, false)) return
      existing.text += chunk
    } else {
      if (!this.canFit(state, chunk.length, true)) return
      state.items.push({ id, kind, text: chunk })
    }
  }

  private handleStreamEvent(
    sessionId: string,
    state: SessionSnapshot,
    event: Record<string, any>,
    turnSeq: number,
    turnState: { hasAssistant: boolean },
  ): void {
    const type = event.type
    if (type === 'system' && event.subtype === 'init') {
      const entry = this.meta.get(sessionId)
      if (typeof event.model === 'string' && event.model && entry) entry.model = event.model
      return
    }
    if (type === 'assistant') {
      const msg = optionalObject(event.message)
      const msgId = typeof msg?.id === 'string' && msg.id ? msg.id : `turn-${turnSeq}`
      const extracted = extractMessageItems(msgId, 'assistant', msg ? msg.content : event.content)
      for (const item of extracted) {
        if (item.kind === 'assistant') turnState.hasAssistant = true
        this.upsertItem(state, item)
      }
      state.session.updatedAt = new Date().toISOString()
      return
    }
    if (type === 'content_block_delta') {
      const delta = optionalObject(event.delta)
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        if (delta.text) turnState.hasAssistant = true
        this.appendTextDelta(state, `assistant:stream-${turnSeq}`, 'assistant', delta.text)
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        this.appendTextDelta(state, `reasoning:stream-${turnSeq}`, 'reasoning', delta.thinking)
      }
      state.session.updatedAt = new Date().toISOString()
      return
    }
    if (type === 'result') {
      const entry = this.meta.get(sessionId)
      if (event.is_error === true) {
        const safeMessage = typeof event.result === 'string' && event.result.trim()
          ? event.result.trim().slice(0, 500)
          : 'Claude Code 回合执行失败'
        state.error = safeMessage
      } else {
        if (entry) entry.persisted = true
        if (typeof event.result === 'string' && event.result.trim()) {
          if (!turnState.hasAssistant) {
            turnState.hasAssistant = true
            this.upsertItem(state, { id: `assistant:result-${turnSeq}`, kind: 'assistant', text: event.result })
          }
        }
      }
      state.session.updatedAt = new Date().toISOString()
    }
  }

  private async readOptions(): Promise<SessionOptions> {
    const models: SessionOptions['models'] = [
      { id: 'sonnet', label: 'Claude Sonnet (sonnet)' },
      { id: 'opus', label: 'Claude Opus (opus)' },
      { id: 'haiku', label: 'Claude Haiku (haiku)' },
    ]
    const settingsPath = join(this.configRoot, 'settings.json')
    const raw = await readBoundedFile(settingsPath)
    if (raw !== undefined) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        throw new Error(`Claude Code settings.json 格式损坏：${error instanceof Error ? error.message : String(error)}`)
      }
      const obj = optionalObject(parsed)
      if (!obj) {
        throw new Error('Claude Code settings.json 顶层必须是 JSON 对象')
      }
      if (typeof obj.model === 'string' && obj.model.trim()) {
        const configured = obj.model.trim()
        if (!models.some(item => item.id === configured)) {
          models.unshift({ id: configured, label: `${configured} (settings.json)` })
        }
      }
    }
    return { models, roles: [], approvals: [] }
  }

  async call(command: SessionCommand): Promise<any> {
    if (this.stopped) throw new Error('Claude Code adapter is unloaded')

    if (command.action === 'native.capabilities') {
      return { capabilities: claudeCodeSessionCapabilities }
    }
    if (command.action === 'native.rename') {
      throw new Error(claudeCodeSessionCapabilities.reasons.rename)
    }
    if (command.action === 'native.delete') {
      throw new Error(claudeCodeSessionCapabilities.reasons.delete)
    }
    if (command.action === 'native.respond') {
      throw new Error(claudeCodeSessionCapabilities.reasons.respond)
    }
    if (command.action === 'native.changes') {
      throw new Error(claudeCodeSessionCapabilities.reasons.changes)
    }

    if (command.action === 'native.options') {
      return { options: await this.readOptions() }
    }

    if (command.action === 'native.list') {
      if (command.cwd !== undefined && !isAbsolute(command.cwd)) {
        throw new Error('Claude Code session list cwd must be an absolute path')
      }
      const persisted = await listClaudeSessionFiles(this.configRoot, command.cwd ? { cwd: command.cwd } : undefined)
      const combined = new Map<string, NativeSession>()
      for (const state of this.states.values()) {
        if (command.cwd && state.session.cwd !== command.cwd) continue
        combined.set(state.session.id, { ...state.session })
      }
      for (const file of persisted) {
        if (combined.has(file.sessionId)) continue
        combined.set(file.sessionId, {
          id: file.sessionId,
          cwd: file.cwd || command.cwd || '',
          ...(file.title ? { title: file.title } : {}),
          ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}),
          status: 'idle',
        })
      }
      const sessions = [...combined.values()].filter(session =>
        !command.query || session.id.includes(command.query) || (session.title?.includes(command.query) ?? false),
      )
      return { sessions }
    }

    if (command.action === 'native.history') {
      const sessionId = text(command.sessionId)
      if (!isSafeClaudeSessionId(sessionId)) throw new Error('Invalid Claude Code session identity')
      const filePath = await locateClaudeSessionFile(this.configRoot, sessionId, command.cwd)
      if (!filePath) {
        const live = this.states.get(sessionId)
        if (live) return structuredClone(live)
        throw new Error('原 Claude Code 会话不存在')
      }
      const parsed = await parseClaudeSessionFile(filePath, sessionId)
      const live = this.states.get(sessionId)
      return {
        session: {
          id: parsed.sessionId,
          cwd: parsed.cwd || live?.session.cwd || command.cwd || '',
          ...(parsed.title ? { title: parsed.title } : {}),
          ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
          status: live?.session.status ?? 'idle',
        },
        connection: live?.connection ?? 'disconnected',
        items: parsed.items,
        requests: [],
      } satisfies SessionSnapshot
    }

    if (command.action === 'native.create') {
      const cwd = text(command.cwd)
      if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) {
        throw new Error('Claude Code workspace directory must exist and be absolute')
      }
      if (command.parameters?.role || command.parameters?.reasoning || command.parameters?.approval) {
        throw new Error('Claude Code 原生会话当前仅支持指定 model 参数')
      }
      if (this.states.size >= 100) throw new Error('Claude Code native session limit reached')
      const sessionId = randomUUID()
      const state: SessionSnapshot = {
        session: { id: sessionId, cwd, status: 'idle', updatedAt: new Date().toISOString() },
        connection: 'connected',
        items: [],
        requests: [],
      }
      this.states.set(sessionId, state)
      this.meta.set(sessionId, {
        persisted: false,
        ...(command.parameters?.model ? { model: command.parameters.model } : {}),
      })
      return structuredClone(state)
    }

    if (command.action === 'native.resume') {
      const sessionId = text(command.sessionId)
      if (!isSafeClaudeSessionId(sessionId)) throw new Error('Invalid Claude Code session identity')
      if (command.parameters?.role || command.parameters?.reasoning || command.parameters?.approval) {
        throw new Error('Claude Code 原生会话当前仅支持指定 model 参数')
      }
      const inFlight = this.resuming.get(sessionId)
      if (inFlight) {
        const loaded = await inFlight
        if (this.stopped) throw new Error('Claude Code adapter is unloaded')
        if (command.cwd && loaded.session.cwd !== command.cwd) {
          throw new Error('会话工作目录不匹配，请核对原会话目录')
        }
        if (command.parameters?.model) {
          const entry = this.meta.get(sessionId) ?? { persisted: true }
          entry.model = command.parameters.model
          this.meta.set(sessionId, entry)
        }
        return structuredClone(loaded)
      }
      const existing = this.states.get(sessionId)
      if (existing) {
        if (command.parameters?.model) {
          const entry = this.meta.get(sessionId) ?? { persisted: false }
          entry.model = command.parameters.model
          this.meta.set(sessionId, entry)
        }
        existing.connection = 'connected'
        return structuredClone(existing)
      }
      if (this.states.size >= 100) throw new Error('Claude Code native session limit reached')
      const resumeTask = (async (): Promise<SessionSnapshot> => {
        const filePath = await locateClaudeSessionFile(this.configRoot, sessionId, command.cwd)
        if (!filePath) throw new Error('原 Claude Code 会话不存在或无法恢复')
        const parsed = await parseClaudeSessionFile(filePath, sessionId)
        const cwd = command.cwd ?? parsed.cwd
        if (!cwd || !isAbsolute(cwd)) throw new Error('恢复 Claude Code 会话需要有效的绝对工作目录 cwd')
        if (parsed.cwd && command.cwd && parsed.cwd !== command.cwd) {
          throw new Error('会话工作目录不匹配，请核对原会话目录')
        }
        if (!(await stat(cwd)).isDirectory()) throw new Error('原 Claude Code 会话目录不存在')
        if (this.stopped) throw new Error('Claude Code adapter is unloaded')
        if (this.states.size >= 100 && !this.states.has(sessionId)) {
          throw new Error('Claude Code native session limit reached')
        }
        const state: SessionSnapshot = {
          session: {
            id: parsed.sessionId,
            cwd,
            ...(parsed.title ? { title: parsed.title } : {}),
            updatedAt: parsed.updatedAt ?? new Date().toISOString(),
            status: 'idle',
          },
          connection: 'connected',
          items: parsed.items,
          requests: [],
        }
        this.states.set(sessionId, state)
        this.meta.set(sessionId, {
          persisted: true,
          model: command.parameters?.model ?? parsed.model,
        })
        return state
      })()
      this.resuming.set(sessionId, resumeTask)
      try {
        const state = await resumeTask
        return structuredClone(state)
      } finally {
        if (this.resuming.get(sessionId) === resumeTask) this.resuming.delete(sessionId)
      }
    }

    const sessionId = text(command.sessionId)
    if (!isSafeClaudeSessionId(sessionId)) throw new Error('Invalid Claude Code session identity')

    if (command.action === 'native.read') {
      const live = this.states.get(sessionId)
      if (live) return structuredClone(live)
      return await this.call({ action: 'native.history', sessionId, ...(command.cwd ? { cwd: command.cwd } : {}) })
    }

    const state = this.states.get(sessionId)
    if (!state || state.connection !== 'connected') {
      throw new Error('请先创建或恢复该 Claude Code 原生会话')
    }

    if (command.action === 'native.cancel') {
      const active = this.activeTurns.get(sessionId)
      if (active) {
        active.cancelled = true
        clearTimeout(active.timer)
        await terminateClaudeProcess(active.child, this.environment, active.detached)
        let waitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            active.done,
            new Promise<void>(resolve => {
              waitTimer = setTimeout(resolve, 5_000)
            }),
          ])
        } finally {
          if (waitTimer) clearTimeout(waitTimer)
        }
        if (this.activeTurns.get(sessionId) === active) {
          this.activeTurns.delete(sessionId)
          state.session.status = 'idle'
          state.session.updatedAt = new Date().toISOString()
        }
      }
      return { accepted: true }
    }

    if (command.action === 'native.send') {
      if (this.activeTurns.has(sessionId) || state.session.status === 'active') {
        throw new Error('请等待当前 Claude Code 回合执行完成')
      }
      if (command.parameters?.role || command.parameters?.reasoning || command.parameters?.approval) {
        throw new Error('Claude Code 原生会话当前仅支持指定 model 参数')
      }
      const message = text(command.message)
      const sessionMeta = this.meta.get(sessionId) ?? { persisted: false }
      const model = command.parameters?.model ?? sessionMeta.model
      if (model) sessionMeta.model = model
      this.meta.set(sessionId, sessionMeta)

      delete state.error
      const turnSeq = ++this.sequence
      if (this.canFit(state, message.length, true)) {
        state.items.push({ id: `user:${turnSeq}`, kind: 'user', text: message })
      }
      if (!state.session.title) {
        state.session.title = message.trim().split(/\r?\n/, 1)[0]!.slice(0, 80)
      }
      state.session.status = 'active'
      state.session.updatedAt = new Date().toISOString()

      const cliArgs = [
        ...this.args,
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        ...(sessionMeta.persisted ? ['--resume', sessionId] : ['--session-id', sessionId]),
        ...(model ? ['--model', model] : []),
      ]
      const detached = process.platform !== 'win32'
      const child = spawn(this.command, cliArgs, {
        cwd: state.session.cwd,
        env: this.childEnv(),
        detached,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdoutRemainder = ''
      let timedOut = false
      let overflowed = false
      const turnState = { hasAssistant: false }
      const active: ActiveTurn = {
        child,
        detached,
        cancelled: false,
        timer: setTimeout(() => {
          timedOut = true
          void terminateClaudeProcess(child, this.environment, detached).catch(() => {
            state.error = 'Claude Code 回合超时且终止进程失败'
          })
        }, TURN_TIMEOUT_MS),
        done: Promise.resolve(),
      }

      observeChild(child, () => active.cancelled || this.stopped)
      const processLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('{')) return
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch (error) {
          state.error = `Claude Code 流输出 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`
          return
        }
        const event = optionalObject(parsed)
        if (event) this.handleStreamEvent(sessionId, state, event, turnSeq, turnState)
      }

      endChildStdin(child.stdin, message, {
        encoding: 'utf8',
        ignoreCodes: ['ERR_STREAM_DESTROYED'],
        onError: error => {
          if (!active.cancelled) {
            state.error ??= `写入 Claude Code stdin 失败：${error.message}`
          }
        },
      })

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (active.cancelled || overflowed) return
        stdoutRemainder += chunk
        if (Buffer.byteLength(stdoutRemainder, 'utf8') > MAX_LINE_BYTES) {
          overflowed = true
          stdoutRemainder = ''
          state.error = 'Claude Code 流输出单行超过 1 MiB 上限，已终止'
          child.stdout.destroy()
          void terminateClaudeProcess(child, this.environment, detached).catch(() => {
            state.error = 'Claude Code 流输出超限且终止失败'
          })
          return
        }
        const parts = stdoutRemainder.split(/\r?\n/)
        stdoutRemainder = parts.pop() ?? ''
        for (const part of parts) {
          if (active.cancelled || overflowed) return
          processLine(part)
        }
      })
      child.stderr.resume()

      active.done = new Promise<void>(resolveDone => {
        child.once('error', () => {
          clearTimeout(active.timer)
          if (this.activeTurns.get(sessionId) === active) {
            state.session.status = 'idle'
            if (!active.cancelled) state.error = 'Claude Code 进程启动失败'
            state.session.updatedAt = new Date().toISOString()
            this.activeTurns.delete(sessionId)
          }
          resolveDone()
        })
        child.once('close', (code, signal) => {
          clearTimeout(active.timer)
          if (this.activeTurns.get(sessionId) === active) {
            if (!active.cancelled && !overflowed && stdoutRemainder.trim()) processLine(stdoutRemainder)
            state.session.status = 'idle'
            if (active.cancelled) {
              state.error = '会话回合已取消'
            } else if (overflowed) {
              state.error ??= 'Claude Code 流输出单行超过 1 MiB 上限，已终止'
            } else if (timedOut) {
              state.error = `Claude Code 回合执行超时（${Math.round(TURN_TIMEOUT_MS / 1000)} 秒）`
            } else if (code !== 0) {
              state.error ??= `Claude Code 执行异常退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`
            } else {
              sessionMeta.persisted = true
            }
            state.session.updatedAt = new Date().toISOString()
            this.activeTurns.delete(sessionId)
          }
          resolveDone()
        })
      })

      this.activeTurns.set(sessionId, active)
      return { accepted: true }
    }

    throw new Error('Unsupported Claude Code native session operation')
  }

  async dispose(): Promise<void> {
    this.stopped = true
    const turns = [...this.activeTurns.values()]
    this.activeTurns.clear()
    await Promise.allSettled(turns.map(async turn => {
      turn.cancelled = true
      clearTimeout(turn.timer)
      await terminateClaudeProcess(turn.child, this.environment, turn.detached)
      await turn.done
    }))
    this.states.clear()
    this.meta.clear()
    this.resuming.clear()
  }
}
