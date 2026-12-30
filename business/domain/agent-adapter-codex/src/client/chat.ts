// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { homedir } from 'node:os'
import { CodexAppServer, formatCodexTurnError, isRecord } from './app-server.js'
import type { CodexChatState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

export class CodexChat {
  configurationTarget() { return this.connection && this.state.threadId && !['stopped','error'].includes(this.state.status) ? {sessions:[this.state.threadId],request:(method:string,params:unknown,timeout:number)=>this.connection!.request(method,params,timeout)} : undefined }
  private connection?: CodexAppServer
  private state: CodexChatState
  private turnId?: string
  private disposed = false

  constructor(private readonly installation: { id: string; entry: string; configRoot: string }) {
    this.state = { status: 'idle', installationId: installation.id, messages: [] }
  }

  snapshot(): CodexChatState { return structuredClone(this.state) }

  private notification(method: string, params: unknown) {
    if (!isRecord(params)) return
    const turn = isRecord(params.turn) ? params.turn : undefined
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string' && this.state.status === 'streaming') {
      const last = this.state.messages.at(-1)
      if (last?.role === 'assistant') last.text = (last.text + params.delta).slice(0, 256_000)
    }
    if (method === 'turn/started' && turn && typeof turn.id === 'string') this.turnId = turn.id
    if (method === 'turn/completed' && turn && this.state.status === 'streaming') {
      this.turnId = undefined
      this.state.status = turn.status === 'completed' ? 'idle' : 'error'
      if (this.state.status === 'error') {
        const detail = formatCodexTurnError(turn)
        this.state.error = detail ? `Codex turn ended: ${String(turn.status)} — ${detail}` : `Codex turn ended: ${String(turn.status)}`
      }
    }
  }

  async send(message: string): Promise<CodexChatState> {
    if (this.disposed || this.state.status === 'stopped') throw new Error('Codex session has stopped')
    if (this.state.status === 'starting' || this.state.status === 'streaming') throw new Error('Codex is responding; wait for the current turn')
    if (this.state.status === 'error') throw new Error('Codex session needs review or reset before another turn')
    if (!message.trim() || message.length > 16_000) throw new Error('Codex message must contain 1–16000 characters')
    this.state.status = 'starting'
    try {
      if (!this.connection) {
        const connection = new CodexAppServer(this.installation.entry, this.installation.configRoot,
          (method, params) => this.notification(method, params),
          error => { if (this.state.status !== 'stopped') { this.state.status = 'error'; this.state.error = error.message } })
        this.connection = connection
        await connection.start()
        const started = await connection.request('thread/start', { cwd: homedir(), approvalPolicy: 'never', sandbox: 'read-only' }, 60_000)
        if (!isRecord(started) || !isRecord(started.thread) || typeof started.thread.id !== 'string') throw new Error('Codex returned no thread ID')
        this.state.threadId = started.thread.id
      }
      this.state.messages.push({ role: 'user', text: message.trim() }, { role: 'assistant', text: '' })
      this.state.status = 'streaming'
      const result = await this.connection.request('turn/start', { threadId: this.state.threadId, input: [{ type: 'text', text: message.trim() }] }, 60_000)
      if (!isRecord(result) || !isRecord(result.turn) || typeof result.turn.id !== 'string') throw new Error('Codex returned no turn ID')
      if (this.state.status === 'streaming') this.turnId = result.turn.id
      return this.snapshot()
    } catch (error) {
      this.state.status = 'error'
      this.state.error = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  async stop() {
    if (this.turnId && this.connection && this.state.threadId) {
      try { await this.connection.request('turn/interrupt', { threadId: this.state.threadId, turnId: this.turnId }, 10_000) }
      catch (error) { this.state.status = 'error'; this.state.error = error instanceof Error ? error.message : String(error); throw error }
    }
    await this.connection?.close()
    this.state.status = 'stopped'
    return this.snapshot()
  }

  async dispose() { this.disposed = true; await this.connection?.close() }
}
