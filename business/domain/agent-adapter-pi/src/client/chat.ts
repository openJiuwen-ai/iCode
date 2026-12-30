// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { PiChatState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { Context } from '@deepseek-ai/cordis'
import { resolvePiCommand, type PiCommand } from '../shared/pi-command.js'

export class PiChat {
  private child?: ChildProcessWithoutNullStreams
  private closed?: Promise<void>
  private timer?: NodeJS.Timeout
  private state: PiChatState = { status: 'idle', messages: [] }
  private ready = false
  private pending = ''
  private disposed = false
  private stopping = false

  constructor(private options: { command?: string; args?: string[]; script?: string; timeoutMs?: number; observe?: Context['observe']; environment?: NodeJS.ProcessEnv } = {}) {}

  snapshot(): PiChatState { return structuredClone(this.state) }

  send(message: string): PiChatState {
    if (this.options.observe) return this.options.observe.runSync('pi.chat.send', {
      componentId: 'agent-adapter-pi', 'business.scope': 'agent-management', stateScope: 'process',
    }, operation => {
      const state = this.sendMessage(message)
      operation.event('pi.chat.accepted', { componentId: 'agent-adapter-pi', status: state.status, messages: state.messages.length })
      operation.result({ status: state.status, messages: state.messages.length })
      return state
    })
    return this.sendMessage(message)
  }

  private sendMessage(message: string): PiChatState {
    if (this.disposed) throw new Error('Pi chat has been disposed')
    if (this.stopping) throw new Error('Pi 正在停止，请稍后重试')
    if (this.state.status === 'starting' || this.state.status === 'streaming') throw new Error('Pi 正在回复，请等待或停止当前对话')
    if (this.state.status === 'error' || this.state.status === 'stopped') throw new Error('请开始新会话后重试')
    if (this.state.messages.length >= 40) throw new Error('本会话已达到 20 轮，请开始新会话')
    this.state.messages.push({ role: 'user', text: message }, { role: 'assistant', text: '' })
    this.state.status = this.ready ? 'streaming' : 'starting'
    this.pending = message
    this.timer = setTimeout(() => this.fail('Pi 回复超时，请开始新会话重试'), this.options.timeoutMs ?? 120_000)
    if (this.child && this.ready) this.prompt()
    else this.start()
    return this.snapshot()
  }

  private start() {
    let resolved: PiCommand
    try { resolved = this.options.command ? { command: this.options.command, args: this.options.args ?? [] } : resolvePiCommand(this.options, this.options.environment) }
    catch (error) { this.fail(error instanceof Error ? error.message : String(error)); return }
    const child = spawn(resolved.command, [...resolved.args, '--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: this.options.environment,
    })
    this.child = child
    this.closed = new Promise(resolve => child.once('close', () => resolve()))
    let buffer = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4_000) })
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child || this.state.status === 'error') return
      buffer += chunk
      if (buffer.length > 2_000_000) { this.fail('Pi RPC output exceeded the size limit'); return }
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (!line) continue
        try { this.event(JSON.parse(line)) }
        catch { this.fail('Pi returned an invalid RPC event'); return }
      }
    })
    child.once('error', error => { if (this.child === child) this.fail(`Pi 启动失败：${error.message}`) })
    child.stdin.on('error', error => { if (this.child === child) this.fail(`Pi 输入失败：${error.message}`) })
    child.once('close', code => {
      if (this.child !== child) return
      this.child = undefined
      this.ready = false
      if (this.state.status !== 'error' && this.state.status !== 'stopped') this.fail(`Pi 进程退出 (${code})${stderr ? `：${stderr}` : ''}`)
    })
    this.write({ id: 'state', type: 'get_state' })
  }

  private write(value: unknown) { this.child?.stdin.write(`${JSON.stringify(value)}\n`) }
  private prompt() {
    this.state.status = 'streaming'
    this.write({ id: 'prompt', type: 'prompt', message: this.pending })
    this.pending = ''
  }

  private event(event: any) {
    if (!event || typeof event.type !== 'string') throw new Error('invalid event')
    if (event.type === 'response') {
      if (event.success !== true) { this.fail(typeof event.error === 'string' ? event.error : 'Pi RPC command failed'); return }
      if (event.id === 'state') {
        const model = event.data?.model
        if (!model || typeof model.id !== 'string' || typeof model.provider !== 'string') { this.fail('Pi 尚未配置可用模型'); return }
        this.state.model = `${model.provider} / ${model.id}`
        this.ready = true
        this.prompt()
      }
    }
    const last = this.state.messages.at(-1)
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      if (typeof event.assistantMessageEvent.delta !== 'string') throw new Error('invalid delta')
      if (last?.role === 'assistant') last.text += event.assistantMessageEvent.delta
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      if (['error', 'aborted'].includes(event.message.stopReason)) {
        this.fail(event.message.errorMessage || `Pi ${event.message.stopReason}`)
        return
      }
      if (!Array.isArray(event.message.content)) throw new Error('invalid message')
      if (last?.role === 'assistant') last.text = event.message.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('')
    }
    if (this.state.messages.reduce((length, item) => length + item.text.length, 0) > 256_000) { this.fail('对话内容超过上限，请开始新会话'); return }
    if (event.type === 'agent_settled' && this.state.status === 'streaming') {
      if (!last?.text.trim()) { this.fail('Pi 未返回文本回复'); return }
      clearTimeout(this.timer)
      this.state.status = 'idle'
    }
  }

  private fail(error: string) {
    clearTimeout(this.timer)
    this.state.status = 'error'
    this.state.error = error
    this.child?.kill()
  }

  async stop() {
    if (this.options.observe) return this.options.observe.run('pi.chat.stop', {
      componentId: 'agent-adapter-pi', 'business.scope': 'agent-management', stateScope: 'process',
    }, async operation => {
      const state = await this.stopChat()
      operation.event('pi.chat.stopped', { componentId: 'agent-adapter-pi', status: state.status, messages: state.messages.length })
      operation.result({ status: state.status, messages: state.messages.length })
      return state
    })
    return this.stopChat()
  }

  private async stopChat() {
    this.stopping = true
    clearTimeout(this.timer)
    const child = this.child
    this.child = undefined
    this.ready = false
    if (child) {
      child.kill()
      await this.closed
    }
    this.state.status = 'stopped'
    this.stopping = false
    return this.snapshot()
  }

  async reset() {
    if (this.options.observe) return this.options.observe.run('pi.chat.reset', {
      componentId: 'agent-adapter-pi', 'business.scope': 'agent-management', stateScope: 'process',
    }, async operation => {
      const state = await this.resetChat()
      operation.event('pi.chat.reset', { componentId: 'agent-adapter-pi', status: state.status, messages: state.messages.length })
      operation.result({ status: state.status, messages: state.messages.length })
      return state
    })
    return this.resetChat()
  }

  private async resetChat() { await this.stopChat(); this.state = { status: 'idle', messages: [] }; return this.snapshot() }

  async dispose() { this.disposed = true; await this.stop() }
}
