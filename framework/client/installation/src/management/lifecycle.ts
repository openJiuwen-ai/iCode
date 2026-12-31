// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationScope } from '../../../../shared/plugin-contracts/observation.js'
import { setTimeout as delay } from 'node:timers/promises'

export type ServiceName = 'daemon' | 'gateway'
export interface ServiceState {
  name: ServiceName
  state: 'running' | 'stopped' | 'failed'
  detail: string
  inactive?: true
}
export interface HealthState {
  healthy: boolean
  detail: string
  pid?: number
}
export interface Installation {
  profile: 'prod' | 'test'
  root: string
  ports: { daemon: number; gateway: number; core: number }
}
export interface ServiceAdapter {
  inspect(): Promise<ServiceState[]>
  start(name: ServiceName): Promise<void>
  stop(name: ServiceName): Promise<void>
  owns(pid: number): Promise<boolean>
  inspectOwned?(pids: readonly number[]): Promise<{ services: ServiceState[]; owned: boolean[] }>
  stopped(): Promise<boolean>
}
export interface LifecycleProbe {
  health(port: number): Promise<HealthState>
  listening(port: number): Promise<boolean>
}
export interface ClientStatus {
  profile: 'prod' | 'test'
  root: string
  url: string
  services: ServiceState[]
  healthScope: 'base'
  health: Record<ServiceName, HealthState>
  healthy: boolean
}

function checkedStates(states: ServiceState[]): ServiceState[] {
  if (states.length !== 2 || !['daemon', 'gateway'].every(name => states.filter(item => item.name === name).length === 1)) {
    throw new Error('service adapter did not report both services')
  }
  return states
}

export class ClientLifecycle {
  constructor(
    readonly installation: Installation,
    private services: ServiceAdapter,
    private probe: LifecycleProbe,
    private timing = { deadlineMs: 60_000, pollMs: 200 },
    private operation?: OperationScope,
  ) {
    if (!(timing.deadlineMs > 0) || !(timing.pollMs > 0)) throw new Error('invalid lifecycle deadline')
  }

  private async phase<T>(phase: string, run: () => Promise<T>, service?: ServiceName): Promise<T> {
    const started = performance.now()
    this.operation?.event('client.management.phase.started', { phase, service })
    try {
      const value = await run()
      this.operation?.event('client.management.phase.completed', { phase, service, durationMs: performance.now() - started })
      return value
    } catch (error) {
      this.operation?.event('client.management.phase.failed', { phase, service, durationMs: performance.now() - started })
      throw error
    }
  }

  async status(): Promise<ClientStatus> { return this.phase('status', () => this.readStatus()) }

  private async readStatus(): Promise<ClientStatus> {
    const combined = this.services.inspectOwned?.bind(this.services)
    let services = combined ? undefined : checkedStates(await this.services.inspect())
    const [daemon, gateway] = await Promise.all([
      this.probe.health(this.installation.ports.daemon), this.probe.health(this.installation.ports.gateway),
    ])
    const healthStates = [daemon, gateway]
    const pids = healthStates.map(health => health.healthy && health.pid ? health.pid : 0)
    const owned: boolean[] = []
    if (combined) {
      const snapshot = await combined(pids)
      services = checkedStates(snapshot.services)
      if (!Array.isArray(snapshot.owned) || snapshot.owned.length !== 2 || snapshot.owned.some(value => typeof value !== 'boolean')) throw new Error('invalid service ownership snapshot')
      owned.push(...snapshot.owned)
    } else {
      for (const health of healthStates) owned.push(health.healthy && health.pid ? await this.services.owns(health.pid) : false)
    }
    for (const [index, health] of healthStates.entries()) {
      if (health.healthy && (!health.pid || !owned[index])) { health.healthy = false; health.detail = 'health process does not belong to this installation' }
    }
    return {
      profile: this.installation.profile, root: this.installation.root,
      url: `http://127.0.0.1:${this.installation.ports.gateway}`,
      healthScope: 'base', services: services!, health: { daemon, gateway },
      healthy: services!.every(item => item.state === 'running') && daemon.healthy && gateway.healthy,
    }
  }

  async start(): Promise<ClientStatus> { return this.phase('start', () => this.startServices()) }

  private async startServices(): Promise<ClientStatus> {
    const states = checkedStates(await this.services.inspect())
    for (const name of ['daemon', 'gateway'] as const) {
      if (states.find(item => item.name === name)!.state !== 'running') await this.phase('service.start', () => this.services.start(name), name)
    }
    return this.waitUntilHealthy()
  }

  async waitUntilHealthy(): Promise<ClientStatus> {
    const deadline = Date.now() + this.timing.deadlineMs
    for (;;) {
      const status = await this.readStatus()
      if (status.healthy) return status
      if (Date.now() >= deadline) throw new Error(`client did not become healthy: ${JSON.stringify(status)}`)
      await delay(Math.min(this.timing.pollMs, deadline - Date.now()))
    }
  }

  async stop(): Promise<{ stopped: true; profile: string; root: string }> { return this.phase('stop', () => this.stopServices()) }

  private async stopServices(): Promise<{ stopped: true; profile: string; root: string }> {
    const states = checkedStates(await this.services.inspect())
    const errors: unknown[] = []
    for (const name of ['gateway', 'daemon'] as const) {
      if (states.find(item => item.name === name)!.state !== 'stopped') {
        try { await this.phase('service.stop', () => this.services.stop(name), name) } catch (error) { errors.push(error) }
      }
    }
    if (errors.length) throw new AggregateError(errors, `service stop failed: ${errors.map(String).join('; ')}`)
    const deadline = Date.now() + this.timing.deadlineMs
    for (;;) {
      const states = checkedStates(await this.services.inspect())
      const ports = Object.values(this.installation.ports)
      const listening = await Promise.all(ports.map(port => this.probe.listening(port)))
      const stopped = await this.services.stopped()
      if (states.every(item => item.state === 'stopped' || item.state === 'failed' && item.inactive === true) && stopped && listening.every(value => !value)) {
        for (const item of states.filter(item => item.state === 'failed')) {
          this.operation?.event('client.management.service.inactive', { service: item.name, state: 'failed', inactive: true })
        }
        return { stopped: true, profile: this.installation.profile, root: this.installation.root }
      }
      if (Date.now() >= deadline) throw new Error(`client did not stop: ${JSON.stringify({ services: states, processesStopped: stopped, listeningPorts: ports.filter((_, index) => listening[index]) })}`)
      await delay(Math.min(this.timing.pollMs, deadline - Date.now()))
    }
  }

  async restart(): Promise<ClientStatus> {
    await this.stop()
    return this.start()
  }
}
