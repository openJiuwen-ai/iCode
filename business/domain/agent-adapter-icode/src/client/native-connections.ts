// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { ChrysNativeSessions } from './native-sessions.js'
import { InstallationCheckError } from './installation-verification.js'
import { assertIcodeIdle } from './process-ownership.js'

type Connection = Pick<ChrysNativeSessions, 'call' | 'hasConnectedSession' | 'dispose'>
type Slot = { installationId: string; binding: string; service: Connection; calls: number }
class ConnectionRetirementError extends AggregateError {}

function failures(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results.filter((item): item is PromiseRejectedResult => item.status === 'rejected').map(item => item.reason)
}

export class ChrysNativeConnections {
  private readonly slots = new Map<string, Slot>()
  private readonly opening = new Map<string, Promise<Slot>>()
  private readonly resumes = new Map<string, { identity: string; result: Promise<any> }>()
  private closing?: Promise<void>
  private stopping = false
  private readonly generations = new Map<string, number>()
  private readonly failedClosures = new Map<string, Set<Connection>>()
  private readonly retiring = new Map<string, Promise<void>>()

  generation(installationId: string) { return this.generations.get(installationId) ?? 0 }

  private async retire(installationId: string, service: Connection) {
    try {
      await service.dispose()
      const failed = this.failedClosures.get(installationId)
      failed?.delete(service)
      if (!failed?.size) this.failedClosures.delete(installationId)
    } catch (error) {
      const failed = this.failedClosures.get(installationId) ?? new Set<Connection>()
      failed.add(service)
      this.failedClosures.set(installationId, failed)
      throw error
    }
  }

  async retireInstallations(entries: string[]) {
    for (const slot of this.slots.values()) {
      if (entries.includes(slot.installationId) && (slot.calls || slot.service.hasConnectedSession()))
        throw new InstallationCheckError('session-reopened', '仍有 iCode 会话正在使用', '请等当前操作结束或退出会话后重试。')
    }
    const errors = failures(await Promise.allSettled(entries.map(entry => this.invalidate(entry))))
    if (errors.length) throw new AggregateError(errors, 'iCode connection retirement failed')
  }

  invalidate(installationId: string): Promise<void> {
    const existing = this.retiring.get(installationId)
    if (existing) return existing
    const failed = [...this.failedClosures.get(installationId) ?? []]
    this.generations.set(installationId, this.generation(installationId) + 1)
    const slots = [...this.slots].filter(([, slot]) => slot.installationId === installationId)
    for (const [key] of slots) this.slots.delete(key)
    const ownsKey = (key: string) => key === installationId || key.startsWith(JSON.stringify([installationId]).slice(0, -1) + ',')
    for (const key of this.resumes.keys()) if (ownsKey(key)) this.resumes.delete(key)
    const pending = [...this.opening].filter(([key]) => ownsKey(key))
    const services = [...failed, ...slots.map(([, slot]) => slot.service)]
    const cleanup = (async () => {
      const [results, opened] = await Promise.all([
        Promise.allSettled(services.map(service => this.retire(installationId, service))),
        Promise.allSettled(pending.map(([, result]) => result)),
      ])
      const errors = [...failures(results), ...failures(opened).filter(error => error instanceof ConnectionRetirementError)]
      if (!errors.length) return
      const failedServices = this.failedClosures.get(installationId)
      if (failedServices) {
        const retry = failures(await Promise.allSettled([...failedServices].map(service => this.retire(installationId, service))))
        if (!retry.length) return
        errors.push(...retry)
      }
      throw new AggregateError(errors, 'iCode previous installation connection cleanup failed')
    })().finally(() => this.retiring.delete(installationId))
    this.retiring.set(installationId, cleanup)
    return cleanup
  }

  async call(installationId: string, binding: string, command: SessionCommand, create: () => Promise<Connection>, generation = this.generation(installationId)) {
    if (this.stopping) throw new Error('iCode native connections are stopping')
    if (this.retiring.has(installationId) || generation !== this.generation(installationId)) throw new Error('iCode installation changed while opening a connection')
    const sessionKey = JSON.stringify([installationId, command.sessionId])
    if (command.action === 'native.resume') {
      const identity = JSON.stringify([binding, command.cwd, command.parameters?.role, command.parameters?.model, command.parameters?.approval, command.parameters?.reasoning])
      const pending = this.resumes.get(sessionKey)
      if (pending) {
        if (pending.identity !== identity) throw new Error('iCode session restore target changed while a restore is in progress')
        return pending.result
      }
      const result = this.run(installationId, binding, command, create, generation)
      this.resumes.set(sessionKey, { identity, result })
      try { return await result } finally { if (this.resumes.get(sessionKey)?.result === result) this.resumes.delete(sessionKey) }
    }
    if (command.sessionId && this.resumes.has(sessionKey)) throw new Error('iCode 会话仍在恢复，请等待恢复完成。')
    return this.run(installationId, binding, command, create, generation)
  }

  private async run(installationId: string, binding: string, command: SessionCommand, create: () => Promise<Connection>, generation: number) {
    const sessionKey = JSON.stringify([installationId, command.sessionId])
    const owned = command.sessionId ? [...this.slots].find(([, slot]) => slot.installationId === installationId && slot.service.hasConnectedSession(command.sessionId!)) : undefined
    const key = owned?.[0] ?? (command.action === 'native.resume' || this.slots.has(sessionKey) ? sessionKey : installationId)
    let previous = this.slots.get(key)
    if (previous && previous.binding !== binding) throw new Error('iCode connection belongs to the previous installation')
    if (previous && command.action === 'native.resume' && !owned) {
      await previous.service.dispose()
      if (generation !== this.generation(installationId)) throw new Error('iCode installation changed while opening a connection')
      if (this.slots.get(key) === previous) this.slots.delete(key)
      previous = undefined
    }
    let slot = previous
    if (!slot) {
      if (this.stopping) throw new Error('iCode native connections are stopping')
      let pending = this.opening.get(key)
      if (!pending) {
        assertIcodeIdle(installationId)
        if (this.slots.size + this.opening.size >= 100) throw new Error('iCode native connection limit reached')
        pending = create().then(async service => {
          if (this.stopping || generation !== this.generation(installationId)) {
            try { await this.retire(installationId, service) } catch (error) { throw new ConnectionRetirementError([error], 'iCode obsolete connection cleanup failed') }
            throw new Error('iCode installation changed while opening a connection')
          }
          const opened = { installationId, binding, service, calls: 0 }
          this.slots.set(key, opened)
          return opened
        }).finally(() => this.opening.delete(key))
        this.opening.set(key, pending)
      }
      slot = await pending
      if (slot.binding !== binding) throw new Error('iCode connection belongs to the previous installation')
    }
    if (this.stopping) throw new Error('iCode native connections are stopping')
    if (generation !== this.generation(installationId)) throw new Error('iCode installation changed while opening a connection')
    slot.calls++
    try {
      const result = await slot.service.call(command)
      if (generation !== this.generation(installationId)) throw new Error('iCode installation changed while handling a session')
      if (command.action === 'native.delete' && key === sessionKey) {
        if (this.slots.get(key) === slot) this.slots.delete(key)
        await slot.service.dispose()
      }
      return result
    }
    catch (error) {
      if (command.action === 'native.resume' && !owned) {
        if (this.slots.get(key) === slot) this.slots.delete(key)
        await slot.service.dispose()
      }
      throw error
    } finally { slot.calls-- }
  }

  dispose() { return this.closing ??= this.close() }
  private async close() {
    this.stopping = true
    const opened = await Promise.allSettled(this.opening.values())
    const retirements = await Promise.allSettled(this.retiring.values())
    const services = new Set([...this.slots.values()].map(slot => slot.service))
    for (const failed of this.failedClosures.values()) for (const service of failed) services.add(service)
    const results = await Promise.allSettled([...services].map(service => service.dispose()))
    this.failedClosures.clear()
    await Promise.allSettled([...this.resumes.values()].map(value => value.result))
    this.slots.clear()
    const errors = [...failures(results), ...failures(retirements), ...failures(opened).filter(error => error instanceof ConnectionRetirementError)]
    if (errors.length) throw new AggregateError(errors, 'iCode native connection cleanup failed')
  }
}
