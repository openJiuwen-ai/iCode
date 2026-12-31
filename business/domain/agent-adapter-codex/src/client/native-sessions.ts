// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { homedir } from 'node:os'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { nativeRequestTimeout, StdioSession } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { remoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { formatCodexTurnError } from './app-server.js'
import { resolveCodexProviderWindowsEnv } from './process-env.js'
import { capabilities, object, text, type SessionCommand, type SessionSnapshot, type NativeSession, type SessionItem, type SessionRequest, type SessionOptions, type SessionChange } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

export const codexSessionCapabilities = capabilities(
  [
    'capabilities',
    'list',
    'history',
    'read',
    'create',
    'resume',
    'send',
    'cancel',
    'respond',
    'rename',
    'delete',
    'changes',
    'options'
  ],
  {
    listScope: 'installation',
    parameters: {
      create: ['model', 'approval'],
      send: ['model', 'reasoning', 'approval']
    }
  },
  {},
  '删除 Codex 原生会话及其保存的对话记录；不会删除工作目录或配置。'
)
const nativeSession = (raw: unknown): NativeSession => {
  const v = object(raw)
  return {
    id: text(v.id),
    cwd: text(v.cwd),
    ...(typeof v.name === 'string'
      ? { title: v.name }
      : typeof v.preview === 'string' && v.preview
        ? { title: v.preview }
        : {}),
    status: text(object(v.status).type),
    updatedAt: new Date(Number(v.updatedAt) * 1000).toISOString()
  }
}
export function codexItem(raw: unknown): SessionItem {
  const v = object(raw),
    id = text(v.id)
  if (v.type === 'userMessage')
    return {
      id,
      kind: 'user',
      text: v.content
        .filter((p: any) => p.type === 'text')
        .map((p: any) => text(p.text))
        .join('\n')
    }
  if (v.type === 'agentMessage')
    return {
      id,
      kind: 'assistant',
      text: typeof v.text === 'string' ? v.text : ''
    }
  if (v.type === 'reasoning')
    return {
      id,
      kind: 'reasoning',
      text: [...(v.summary ?? []), ...(v.content ?? [])].join('\n')
    }
  if (v.type === 'commandExecution')
    return {
      id,
      kind: 'tool',
      title: text(v.command),
      text: v.aggregatedOutput ?? '',
      status: v.status
    }
  if (v.type === 'fileChange')
    return {
      id,
      kind: 'tool',
      title: '文件变更',
      text: v.changes.map((c: any) => text(c.path)).join('\n'),
      status: v.status
    }
  if (v.type === 'mcpToolCall')
    return {
      id,
      kind: 'tool',
      title: `${v.server} / ${v.tool}`,
      text: v.error
        ? '原生工具调用失败'
        : (v.result?.content
            ?.filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join('\n') ?? ''),
      status: v.status
    }
  if (v.type === 'plan')
    return { id, kind: 'notice', title: '计划', text: v.text }
  return {
    id,
    kind: 'notice',
    title: String(v.type),
    text: '该原生事件保留在工具历史中；此界面尚无对应呈现。'
  }
}
const TURN_DIFF_PATH = '本轮原生差异'
const MAX_SESSION_ITEMS = 2000
const MAX_SESSION_TEXT_CHARS = 2_000_000
const HISTORY_OVERFLOW_ERROR = 'Native session view exceeded limit; reopen history'
const MAX_SESSION_CHANGES_FILES = 500
const MAX_SESSION_CHANGES_DIFF_BYTES = 2 * 1024 * 1024

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(value, 'utf8')
  if (buf.byteLength <= maxBytes) return value
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

export class CodexNativeSessions {
  private rpc?: StdioSession
  private starting?: Promise<void>
  private snapshots = new Map<string, SessionSnapshot>()
  private hydrating = new Map<string, { resume: boolean; cursor?: string; promise: Promise<SessionSnapshot> }>()
  private overflowed = new Set<string>()
  private turns = new Map<string, string>()
  private callbacks = new Map<
    string,
    { id: string | number; method: string; sessionId: string }
  >()
  private changes = new Map<string, SessionChange[]>()
  configurationTarget() { return this.rpc ? {sessions:[...this.snapshots.values()].filter(state=>state.connection==='connected').map(state=>state.session.id),request:(method:string,params:unknown,timeout:number)=>this.rpc!.request(method,params===null?null:object(params),timeout)} : undefined }
  isActive(): boolean {
    if (this.starting || this.hydrating.size > 0 || this.turns.size > 0 || this.callbacks.size > 0) return true
    for (const state of this.snapshots.values()) {
      if (state.session.status === 'active' || state.requests.length > 0) return true
    }
    return false
  }
  constructor(
    private readonly installation: {
      entry: string
      configRoot: string
      version?: string
      args?: string[]
      environment?: Record<string, string>
      resolveEnv?: () => Promise<Record<string, string>>
      requestTimeoutMs?: number
    }
  ) {}
  private async connect() {
    if (this.starting) return await this.starting
    if (this.rpc) return
    const rpc = new StdioSession(
      'codex',
      (method, value, id) => this.event(method, value, id),
      (error) => {
        for (const state of this.snapshots.values()) {
          state.connection = 'disconnected'
          state.error = error.message
          state.requests = []
        }
        this.callbacks.clear()
        this.turns.clear()
        this.overflowed.clear()
        this.rpc = undefined
      }
    )
    this.rpc = rpc
    this.starting = (async () => {
      const dynamicEnv = this.installation.resolveEnv ? await this.installation.resolveEnv() : {}
      const explicitEnv = { ...dynamicEnv, ...(this.installation.environment ?? {}) }
      const providerEnv = await resolveCodexProviderWindowsEnv(this.installation.configRoot, { ...process.env, ...explicitEnv })
      rpc.start(
        this.installation.entry,
        [
          ...(this.installation.args ?? []),
          'app-server',
          '--listen',
          'stdio://'
        ],
        homedir(),
        { ...remoteTools()?.values, ...providerEnv, ...explicitEnv, CODEX_HOME: this.installation.configRoot }
      )
      await rpc.request(
        'initialize',
        {
          clientInfo: { name: 'icode-teams', version: '0.2.0' },
          capabilities: { experimentalApi: true }
        },
        10000
      )
      rpc.write({ method: 'initialized' })
    })()
    try {
      await this.starting
    } catch (error) {
      await rpc.close()
      throw error
    } finally {
      this.starting = undefined
    }
  }
  private event(method: string, raw: unknown, id?: string | number) {
    const p = object(raw)
    if (id !== undefined) {
      if (
        ![
          'item/commandExecution/requestApproval',
          'item/fileChange/requestApproval',
          'item/tool/requestUserInput'
        ].includes(method)
      ) {
        this.rpc!.reject(id)
        return
      }
      const sessionId = text(p.threadId),
        state = this.snapshots.get(sessionId)
      if (!state || this.callbacks.size >= 32) {
        this.rpc!.reject(id)
        return
      }
      const key = JSON.stringify(id)
      const request: SessionRequest =
        method === 'item/tool/requestUserInput'
          ? {
              id: key,
              kind: 'input',
              title: 'Codex 请求输入',
              questions: p.questions.map((q: any) => ({
                id: text(q.id),
                title: text(q.question),
                options: q.options?.map((o: any) => text(o.label)),
                secret: q.isSecret
              }))
            }
          : {
              id: key,
              kind: 'approval',
              title:
                method === 'item/fileChange/requestApproval'
                  ? '批准文件修改'
                  : '批准命令执行',
              decisions: [
                { id: 'accept', label: '允许本次' },
                { id: 'decline', label: '拒绝' },
                { id: 'cancel', label: '取消执行' }
              ]
            }
      this.callbacks.set(key, { id, method, sessionId })
      state.requests.push(request)
      return
    }
    const sessionId = typeof p.threadId === 'string' ? p.threadId : p.thread?.id
    const state = this.snapshots.get(sessionId)
    if (!state) return
    if (method === 'thread/status/changed')
      state.session.status = text(object(p.status).type)
    if (method === 'turn/started') {
      this.turns.set(sessionId, text(p.turn.id))
      state.session.status = 'active'
    }
    if (method === 'turn/completed') {
      this.turns.delete(sessionId)
      state.session.status =
        p.turn.status === 'completed' || p.turn.status === 'interrupted'
          ? 'idle'
          : 'error'
      if (p.turn.status === 'failed') {
        const detail = formatCodexTurnError(p.turn)
        state.error = detail ? `Codex 原生执行失败：${detail}` : 'Codex 原生执行失败，请查看原生工具诊断。'
      }
      state.requests = []
      for (const [key, c] of this.callbacks)
        if (c.sessionId === sessionId) this.callbacks.delete(key)
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = codexItem(p.item)
      if (this.importedHistory) {
        this.checkHistoryBudget([item])
        this.importedHistory.notifications.set(item.id, item)
      } else if (!this.overflowed.has(sessionId)) {
        const index = state.items.findIndex((v) => v.id === item.id)
        const extraItems = index < 0 ? 1 : 0
        const extraChars = index < 0 ? item.text.length : item.text.length - state.items[index]!.text.length
        if (this.wouldExceedHistoryBudget(state.items, extraItems, extraChars)) {
          this.overflowed.add(sessionId)
          state.error = HISTORY_OVERFLOW_ERROR
        } else if (index < 0) {
          state.items.push(item)
        } else {
          state.items[index] = item
        }
      }
      if (p.item.type === 'fileChange' && method === 'item/completed') {
        const byPath = new Map(
          (this.changes.get(sessionId) ?? [])
            .filter((entry) => entry.path !== TURN_DIFF_PATH)
            .map((entry) => [entry.path, entry])
        )
        let totalDiffBytes = 0
        for (const entry of byPath.values()) {
          totalDiffBytes += Buffer.byteLength(entry.diff, 'utf8')
        }
        for (const c of p.item.changes) {
          const path = text(c.path)
          const existing = byPath.get(path)
          if (!existing && byPath.size >= MAX_SESSION_CHANGES_FILES) break
          const existingBytes = existing ? Buffer.byteLength(existing.diff, 'utf8') : 0
          const available = MAX_SESSION_CHANGES_DIFF_BYTES - (totalDiffBytes - existingBytes)
          if (available <= 0) {
            if (!existing) break
            continue
          }
          const diff = truncateUtf8(String(c.diff), available)
          const nextBytes = Buffer.byteLength(diff, 'utf8')
          totalDiffBytes = totalDiffBytes - existingBytes + nextBytes
          byPath.set(path, {
            path,
            diff,
            provenance: 'native'
          })
        }
        this.changes.set(sessionId, [...byPath.values()])
      }
    }
    if (
      [
        'item/agentMessage/delta',
        'item/reasoning/summaryTextDelta',
        'item/commandExecution/outputDelta'
      ].includes(method)
    ) {
      if (this.importedHistory) {
        const history = this.importedHistory, entry = history.items.get(p.itemId)
        if (!entry) throw new Error('Delta references unknown native item')
        const delta = text(p.delta), tail = entry.item.text.slice(-1)
        const bytes = Buffer.byteLength(tail + delta) - Buffer.byteLength(tail)
        entry.item.text += delta; entry.bytes += bytes; history.textBytes += bytes
        if (history.textBytes > history.maxTextBytes) throw new Error('Native imported history exceeded the fixed snapshot budget')
        history.notifications.set(entry.item.id, entry.item)
      } else if (!this.overflowed.has(sessionId)) {
        const item = state.items.find((v) => v.id === p.itemId)
        if (!item) {
          state.error = 'Delta references unknown native item'
        } else {
          const delta = text(p.delta)
          if (this.wouldExceedHistoryBudget(state.items, 0, delta.length)) {
            this.overflowed.add(sessionId)
            state.error = HISTORY_OVERFLOW_ERROR
          } else {
            item.text += delta
          }
        }
      }
    }
    if (method === 'turn/diff/updated') {
      const existing = this.changes.get(sessionId) ?? []
      if (!existing.some((entry) => entry.path !== TURN_DIFF_PATH) && typeof p.diff === 'string') {
        this.changes.set(sessionId, [
          { path: TURN_DIFF_PATH, diff: truncateUtf8(p.diff, MAX_SESSION_CHANGES_DIFF_BYTES), provenance: 'native' }
        ])
      }
    }
    if (method === 'error' && !p.willRetry) {
      state.error = 'Codex 返回执行错误，请检查原生工具诊断。'
      state.session.status = 'error'
    }
  }
  private importedHistory?: {
    maxItems: number
    maxTextBytes: number
    seenItems: Set<string>
    items: Map<string, { item: SessionItem; bytes: number }>
    notifications: Map<string, SessionItem>
    textBytes: number
  }
  private wouldExceedHistoryBudget(items: SessionItem[], extraItems = 0, extraChars = 0): boolean {
    if (items.length + extraItems > MAX_SESSION_ITEMS) return true
    const totalChars = items.reduce((size, item) => size + item.text.length, 0) + extraChars
    return totalChars > MAX_SESSION_TEXT_CHARS
  }
  private checkHistoryBudget(items: SessionItem[]) {
    const budget = this.importedHistory
    if (budget) {
      for (const item of items) {
        const bytes = Buffer.byteLength(item.text), previous = budget.items.get(item.id)
        budget.textBytes += bytes - (previous?.bytes ?? 0)
        budget.items.set(item.id, { item, bytes })
      }
      if (budget.items.size > budget.maxItems || budget.textBytes > budget.maxTextBytes) throw new Error('Native imported history exceeded the fixed snapshot budget')
    } else if (this.wouldExceedHistoryBudget(items)) {
      throw new Error(HISTORY_OVERFLOW_ERROR)
    }
  }
  private async hydrate(
    id: string,
    resume: boolean,
    cursor?: string,
    imported?: { cwd: string; model: string }
  ): Promise<SessionSnapshot> {
    while (true) {
      const existing = this.hydrating.get(id)
      if (!existing) break
      const compatible = !imported && existing.cursor === cursor && (existing.resume === resume || (!resume && existing.resume))
      if (compatible) {
        const snapshot = await existing.promise
        return this.importedHistory ? snapshot : structuredClone(snapshot)
      }
      await Promise.allSettled([existing.promise])
      if (!this.rpc) await this.connect()
      if (resume && !cursor && !imported && this.snapshots.get(id)?.connection === 'connected') {
        return structuredClone(this.snapshots.get(id)!)
      }
    }
    const task = this.runHydrate(id, resume, cursor, imported)
    const entry = { resume, cursor, promise: task }
    this.hydrating.set(id, entry)
    try {
      const snapshot = await task
      return this.importedHistory ? snapshot : structuredClone(snapshot)
    } finally {
      if (this.hydrating.get(id) === entry) this.hydrating.delete(id)
    }
  }
  private async runHydrate(
    id: string,
    resume: boolean,
    cursor?: string,
    imported?: { cwd: string; model: string }
  ): Promise<SessionSnapshot> {
    if (this.snapshots.size >= 100 && !this.snapshots.has(id))
      throw new Error('Codex native view limit reached')
    const rpc = this.rpc!,
      previous = this.snapshots.get(id)
    const notifications = new Map<string, SessionItem>()
    if (this.importedHistory) this.importedHistory.notifications = notifications
    const state: SessionSnapshot = {
      session: { id, cwd: '', status: 'reconnecting' },
      connection: 'disconnected',
      items: [],
      requests: []
    }
    this.snapshots.set(id, state)
    try {
      if (this.importedHistory && cursor && previous) {
        state.session = previous.session
      } else {
        let rawResult: unknown
        try {
          rawResult = await rpc.request(
            resume ? 'thread/resume' : 'thread/read',
            resume
              ? { threadId: id, excludeTurns: true, ...imported }
              : { threadId: id, includeTurns: false },
            this.installation.requestTimeoutMs
          )
        } catch (error) {
          if (resume && nativeRequestTimeout(error)) {
            rpc.terminate(error instanceof Error ? error : new Error(String(error)))
          }
          throw error
        }
        const result = object(rawResult)
        const session = nativeSession(result.thread)
        if (session.id !== id)
          throw new Error('Codex returned a different native session')
        if (state.session.status !== 'reconnecting')
          session.status = state.session.status
        state.session = session
      }
      const page = object(
        await rpc.request(
          'thread/items/list',
          {
            threadId: id,
            cursor,
            limit: this.importedHistory ? 1 : 100,
            sortDirection: 'asc'
          },
          this.installation.requestTimeoutMs
        )
      )
      if (!Array.isArray(page.data))
        throw new Error('Invalid Codex native history')
      const items: SessionItem[] = page.data.map((entry: any) =>
        codexItem(entry.item)
      )
      if (this.importedHistory) {
        if (!items.length && page.nextCursor) throw new Error('Codex imported history page made no progress')
        for (const item of items) {
          if (this.importedHistory.seenItems.has(item.id)) throw new Error('Codex imported history repeated a saved item')
          this.importedHistory.seenItems.add(item.id)
        }
        this.checkHistoryBudget(items)
        this.checkHistoryBudget([...notifications.values()])
        notifications.clear()
        state.items = items
      } else {
        if (!cursor) this.overflowed.delete(id)
        const merged = [
          ...new Map(
            [
              ...(cursor && previous ? previous.items : []),
              ...items,
              ...state.items
            ].map((item) => [item.id, item])
          ).values()
        ]
        if (this.wouldExceedHistoryBudget(merged)) {
          const bounded: SessionItem[] = []
          let chars = 0
          for (const item of merged) {
            if (bounded.length + 1 > MAX_SESSION_ITEMS || chars + item.text.length > MAX_SESSION_TEXT_CHARS) break
            bounded.push(item)
            chars += item.text.length
          }
          state.items = bounded
          this.overflowed.add(id)
          state.error = HISTORY_OVERFLOW_ERROR
        } else {
          state.items = merged
        }
      }
      if (this.rpc === rpc && (resume || previous?.connection === 'connected')) {
        state.connection = 'connected'
      }
      if (page.nextCursor) state.cursor = text(page.nextCursor)
      return state
    } catch (error) {
      if (this.snapshots.get(id) === state) {
        if (previous) {
          if (this.rpc !== rpc) {
            previous.connection = 'disconnected'
            previous.requests = []
          }
          this.snapshots.set(id, previous)
        } else {
          this.snapshots.delete(id)
        }
      }
      throw error
    }
  }
  async restoreImported(
    id: string,
    configuration: { cwd: string; model: string },
    budget: { maxItems: number; maxTextBytes: number },
    signal: AbortSignal
  ): Promise<SessionSnapshot> {
    signal.throwIfAborted()
    if (![budget.maxItems, budget.maxTextBytes].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid fixed import history budget')
    const history = this.importedHistory = { ...budget, seenItems: new Set<string>(), items: new Map<string, { item: SessionItem; bytes: number }>(), notifications: new Map<string, SessionItem>(), textBytes: 0 }
    let closing: Promise<void> | undefined
    const abort = () => { closing ??= this.dispose() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      await this.connect()
      signal.throwIfAborted()
      let state = await this.hydrate(id, true, undefined, configuration)
      signal.throwIfAborted()
      if (state.connection !== 'connected' || state.error) throw new Error('Codex import lost its native connection or received an execution error')
      const cursors = new Set<string>()
      while (state.cursor) {
        signal.throwIfAborted()
        if (cursors.has(state.cursor) || cursors.size >= budget.maxItems) throw new Error('Invalid Codex native history cursor')
        cursors.add(state.cursor)
        state = await this.hydrate(id, false, state.cursor)
        signal.throwIfAborted()
        if (state.connection !== 'connected' || state.error) throw new Error('Codex import lost its native connection or received an execution error')
      }
      const items = [...history.seenItems].map(id => history.items.get(id)!.item)
      for (const [id, entry] of history.items) if (!history.seenItems.has(id)) items.push(entry.item)
      return structuredClone({ ...state, items })
    } finally {
      signal.removeEventListener('abort', abort)
      if (closing) await closing
    }
  }

  async call(c: SessionCommand): Promise<any> {
    if (c.action === 'native.history') c = { ...c, action: 'native.read' }
    if (this.snapshots.size >= 100 && c.action === 'native.create')
      throw new Error(
        'Codex live view limit reached; unload adapter to release views'
      )
    if (c.action === 'native.capabilities')
      return { capabilities: codexSessionCapabilities }
    if (
      c.action === 'native.read' &&
      !c.cursor &&
      !this.hydrating.has(c.sessionId!) &&
      this.snapshots.has(c.sessionId!)
    )
      return structuredClone(this.snapshots.get(c.sessionId!))
    await this.connect()
    const rpc = this.rpc!,
      id = c.sessionId!
    if (c.action === 'native.list') {
      const r = object(
        await rpc.request('thread/list', {
          limit: 40,
          cursor: c.cursor,
          searchTerm: c.query,
          sortKey: 'updated_at',
          sortDirection: 'desc'
        })
      )
      if (!Array.isArray(r.data)) throw new Error('Invalid Codex native list')
      return {
        sessions: r.data.map(nativeSession),
        ...(r.nextCursor ? { cursor: text(r.nextCursor) } : {})
      }
    }
    if (c.action === 'native.options') {
      const r = object(await rpc.request('model/list', { limit: 100 }))
      if (!Array.isArray(r.data))
        throw new Error('Invalid native model catalog')
      const options: SessionOptions = {
        models: r.data
          .filter((m: any) => !m.hidden)
          .map((m: any) => ({
            id: text(m.model),
            label: text(m.displayName),
            reasoning: m.supportedReasoningEfforts.map((e: any) =>
              text(e.reasoningEffort)
            )
          })),
        roles: [],
        approvals: [
          { id: 'on-request', label: '按请求审批' },
          { id: 'untrusted', label: '不可信命令审批' },
          { id: 'never', label: '不请求审批' }
        ]
      }
      return { options }
    }
    if (c.action === 'native.create') {
      if (!isAbsolute(c.cwd!) || !(await stat(c.cwd!)).isDirectory())
        throw new Error('Working directory must exist and be absolute')
      if (c.parameters?.role || c.parameters?.reasoning)
        throw new Error(
          'Codex thread creation has no primary role or reasoning setting; reasoning is selected per turn'
        )
      let rawCreated: unknown
      try {
        rawCreated = await rpc.request(
          'thread/start',
          {
            cwd: c.cwd,
            model: c.parameters?.model,
            approvalPolicy: c.parameters?.approval ?? 'on-request',
            sandbox: 'workspace-write'
          },
          this.installation.requestTimeoutMs
        )
      } catch (error) {
        if (nativeRequestTimeout(error)) {
          rpc.terminate(error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      }
      const r = object(rawCreated)
      const session = nativeSession(r.thread),
        state: SessionSnapshot = {
          session,
          connection: 'connected',
          items: [],
          requests: []
        }
      this.snapshots.set(session.id, state)
      return structuredClone(state)
    }
    if (c.action === 'native.resume') {
      if (this.snapshots.get(id)?.connection === 'connected')
        return structuredClone(this.snapshots.get(id))
      return await this.hydrate(id, true)
    }
    if (c.action === 'native.read')
      return await this.hydrate(id, false, c.cursor)
    if (c.action === 'native.rename') {
      await rpc.request('thread/name/set', { threadId: id, name: c.name })
      const state = this.snapshots.get(id)
      if (state) state.session.title = c.name
      return { renamed: true }
    }
    if (c.action === 'native.delete') {
      await rpc.request('thread/delete', { threadId: id })
      this.snapshots.delete(id)
      this.changes.delete(id)
      this.overflowed.delete(id)
      return { deleted: true }
    }
    const state = this.snapshots.get(id)
    if (!state || state.connection !== 'connected')
      throw new Error('Explicitly resume this native session before execution')
    if (c.action === 'native.changes')
      return {
        changes: this.changes.get(id) ?? [],
        reason:
          '仅展示原生事件提供的差异；历史中未提供的差异不会从工作目录推测。'
      }
    if (c.action === 'native.cancel') {
      let turnId = this.turns.get(id)
      if (!turnId) {
        const r = object(
          await rpc.request('thread/turns/list', {
            threadId: id,
            limit: 1,
            sortDirection: 'desc'
          })
        )
        if (!Array.isArray(r.data)) throw new Error('Invalid native turn list')
        turnId = r.data.find((turn: any) => turn.status === 'inProgress')?.id
      }
      if (!turnId) throw new Error('No native turn is running')
      await rpc.request('turn/interrupt', { threadId: id, turnId })
      return { accepted: true }
    }
    if (c.action === 'native.respond') {
      const callback = this.callbacks.get(c.requestId!)
      if (!callback || callback.sessionId !== id)
        throw new Error('Native request expired or belongs to another session')
      if (callback.method === 'item/tool/requestUserInput')
        rpc.reply(callback.id, {
          answers: Object.fromEntries(
            (
              state.requests.find((r) => r.id === c.requestId)?.questions ?? []
            ).map((q) => [q.id, { answers: c.response?.answers?.[q.id] ?? [] }])
          )
        })
      else {
        if (
          !['accept', 'decline', 'cancel'].includes(c.response?.decision ?? '')
        )
          throw new Error('Invalid approval decision')
        rpc.reply(callback.id, { decision: c.response!.decision })
      }
      this.callbacks.delete(c.requestId!)
      state.requests = state.requests.filter((r) => r.id !== c.requestId)
      return { answered: true }
    }
    if (c.action === 'native.send') {
      if (state.session.status === 'active')
        throw new Error('Wait for the active turn or cancel it')
      if (c.parameters?.role)
        throw new Error('Codex has no equivalent primary role selector')
      state.session.status = 'active'
      try {
        const r = object(
          await rpc.request(
            'turn/start',
            {
              threadId: id,
              input: [{ type: 'text', text: c.message }],
              model: c.parameters?.model,
              effort: c.parameters?.reasoning,
              approvalPolicy: c.parameters?.approval
            },
            this.installation.requestTimeoutMs
          )
        )
        if (state.session.status === 'active')
          this.turns.set(id, text(r.turn.id))
        return { accepted: true }
      } catch (error) {
        if (nativeRequestTimeout(error)) {
          rpc.terminate(error instanceof Error ? error : new Error(String(error)))
        }
        state.error = '发送结果未知或被拒绝，请重新连接核对原生状态后继续。'
        state.session.status = 'error'
        throw error
      }
    }
    throw new Error('Unsupported Codex session operation')
  }
  async dispose() {
    await this.rpc?.close()
    this.snapshots.clear()
    this.callbacks.clear()
    this.changes.clear()
    this.turns.clear()
    this.overflowed.clear()
  }
}
