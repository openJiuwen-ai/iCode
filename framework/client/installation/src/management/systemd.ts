// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readManagementObservers } from './observer.js'
import { processInventory } from './posix-processes.js'
import { readFile, readlink, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import type { ManagedInstallation } from './installation.js'
import type { ServiceAdapter, ServiceName, ServiceState } from './lifecycle.js'
import { runCommand, successful, type RunCommand } from './process.js'
import { systemdUnit, unitName } from './service-definition.js'

export class SystemdAdapter implements ServiceAdapter {
  private groups = new Set<string>()
  constructor(private installation: ManagedInstallation, private run: RunCommand = runCommand,
    private files: { readFile(path: string, encoding: 'utf8'): Promise<string>; readlink(path: string): Promise<string> } = { readFile, readlink }) {
    if (installation.binding.platform !== 'linux') throw new Error('systemd requires Linux')
  }
  private args(...args: string[]): string[] { return [...(this.installation.binding.scope === 'user' ? ['--user'] : []), ...args] }
  async inspect(): Promise<ServiceState[]> {
    await this.files.readFile('/sys/fs/cgroup/cgroup.controllers', 'utf8')
    const states: ServiceState[] = []
    for (const name of ['daemon', 'gateway'] as const) {
      const unit = unitName(this.installation.binding, name)
      const output = await successful(this.run, 'systemctl', this.args('show', unit, '--no-pager', '--property=LoadState,ActiveState,SubState,MainPID,FragmentPath,NeedDaemonReload,ControlGroup'))
      const fields: Record<string, string> = Object.create(null)
      for (const line of output.trim().split('\n')) {
        const index = line.indexOf('=')
        if (index <= 0 || Object.hasOwn(fields, line.slice(0, index))) throw new Error('invalid systemd service response')
        fields[line.slice(0, index)] = line.slice(index + 1)
      }
      if (fields.LoadState === 'not-found' && fields.ActiveState === 'inactive' && fields.SubState === 'dead'
        && fields.MainPID === '0' && fields.FragmentPath === '' && fields.ControlGroup === '' && fields.NeedDaemonReload === 'no') {
        const path = posix.join(this.installation.binding.serviceDirectory, unit)
        try { await this.files.readFile(path, 'utf8') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          states.push({ name, state: 'stopped', detail: 'uninstalled' })
          continue
        }
        throw new Error(`service manager cannot see existing definition: ${unit}`)
      }
      if (fields.LoadState !== 'loaded') throw new Error(`service definition unavailable: ${unit}: ${fields.LoadState}`)
      const path = posix.join(this.installation.binding.serviceDirectory, unit)
      if (fields.FragmentPath !== path || fields.NeedDaemonReload !== 'no'
        || await this.files.readFile(path, 'utf8') !== systemdUnit(this.installation.binding, name)) throw new Error(`service definition mismatch: ${unit}`)
      if (!/^(0|[1-9][0-9]*)$/.test(fields.MainPID)) throw new Error(`invalid service PID: ${unit}`)
      if (fields.ControlGroup) {
        if (!fields.ControlGroup.startsWith('/') || fields.ControlGroup.includes('..')) throw new Error('invalid service control group')
        this.groups.add(fields.ControlGroup)
      }
      if (!['active', 'inactive', 'failed', 'activating', 'deactivating'].includes(fields.ActiveState)) throw new Error(`unknown service state: ${unit}`)
      states.push({ name, state: fields.ActiveState === 'active' ? 'running' : fields.ActiveState === 'inactive' ? 'stopped' : 'failed', detail: `${fields.ActiveState}/${fields.SubState}`,
        ...(fields.ActiveState === 'failed' && fields.SubState === 'failed' && fields.MainPID === '0' ? { inactive: true as const } : {}),
      })
    }
    return states
  }
  async start(name: ServiceName): Promise<void> {
    if ((await this.inspect()).find(item => item.name === name)?.detail === 'uninstalled') throw new Error(`service definition unavailable: ${unitName(this.installation.binding, name)}`)
    await successful(this.run, 'systemctl', this.args('start', unitName(this.installation.binding, name)))
  }
  async stop(name: ServiceName): Promise<void> {
    await this.inspect()
    await successful(this.run, 'systemctl', this.args('stop', unitName(this.installation.binding, name)))
  }
  async owns(pid: number): Promise<boolean> {
    try {
      return await this.files.readlink(`/proc/${pid}/exe`) === posix.join(this.installation.root, 'runtime/bin/node')
        && String((await stat(`/proc/${pid}`)).uid) === this.installation.binding.owner
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  }
  async stopped(): Promise<boolean> {
    const executable = posix.join(this.installation.root, 'runtime/bin/node')
    const observers = await readManagementObservers(this.installation.root)
    const identities = observers.size ? await processInventory(this.run, 'linux') : []
    const processes = await successful(this.run, '/bin/ps', ['-axo', 'uid=,pid=,args='])
    for (const line of processes.split('\n')) {
      if (!line.trim()) continue
      const match = line.match(/^\s*(\d+)\s+([1-9]\d*)\s+(.+)$/)
      if (!match) throw new Error('invalid process inventory')
      const pid = Number(match[2])
      if (match[1] !== this.installation.binding.owner || pid === process.pid
        || (match[3] !== executable && !match[3].startsWith(`${executable} `))) continue
      const observing = observers.has(pid) && identities.some(item => item.pid === pid && item.uid === this.installation.binding.owner && item.identity === observers.get(pid))
      try { if (await this.files.readlink(`/proc/${pid}/exe`) === executable && !observing) return false }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    for (const group of this.groups) {
      try {
        const events = await this.files.readFile(`/sys/fs/cgroup${group}/cgroup.events`, 'utf8')
        if (!/^populated [01]$/m.test(events)) throw new Error('invalid cgroup population response')
        if (/^populated 1$/m.test(events)) return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return true
  }
}
