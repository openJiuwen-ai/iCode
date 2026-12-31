// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readManagementObservers } from './observer.js'
import { win32 } from 'node:path'
import type { ManagedInstallation } from './installation.js'
import type { ServiceAdapter, ServiceName, ServiceState } from './lifecycle.js'
import { runCommand, successful, type RunCommand } from './process.js'

export class ScheduledTasksAdapter implements ServiceAdapter {
  private installerScript?: Promise<string>
  constructor(private installation: ManagedInstallation, private run: RunCommand = runCommand, private systemRoot = process.env.SystemRoot, installerScript?: string) {
    if (installation.binding.platform !== 'win32' || !systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Scheduled Tasks requires Windows and SystemRoot')
    if (installerScript !== undefined) {
      if (!win32.isAbsolute(installerScript) || /[\r\n]/.test(installerScript)) throw new Error('invalid installer service path')
      this.installerScript = Promise.resolve(installerScript)
    }
  }
  private async invoke(action: string, name?: ServiceName, targetPid?: number, statusPids?: readonly number[]): Promise<string> {
    this.installerScript ??= successful(this.run, win32.join(this.installation.root, 'runtime/node.exe'), [
      win32.join(this.installation.root, 'app/dist/deploy/platform-command.js'), this.installation.root,
      'client-installer', '--path', 'deploy/windows-service.ps1',
    ]).then(output => {
      const path = output.trim()
      if (!win32.isAbsolute(path) || /[\r\n]/.test(path)) throw new Error('invalid installer service path')
      return path
    })
    const script = await this.installerScript
    const observers = action === 'stopped' ? [...await readManagementObservers(this.installation.root)].map(([pid, identity]) => ({ pid, identity })) : []
    return successful(this.run, win32.join(this.systemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      ...(observers.length ? ['-ManagementObservers', Buffer.from(JSON.stringify(observers)).toString('base64')] : []),
      '-ManagementPid', String(process.pid), '-Action', action, '-Root', this.installation.root, '-Profile', this.installation.profile, ...(name ? ['-Service', name] : []), ...(targetPid ? ['-TargetPid', String(targetPid)] : []), ...(statusPids ? ['-DaemonPid', String(statusPids[0]), '-GatewayPid', String(statusPids[1])] : []),
    ], 30_000)
  }
  async inspect(): Promise<ServiceState[]> {
    const value = JSON.parse(await this.invoke('inspect'))
    if (!Array.isArray(value) || value.length !== 2 || !['daemon', 'gateway'].every(name => value.filter(item => item?.name === name).length === 1)
      || value.some(item => !['running', 'stopped', 'failed'].includes(item.state) || typeof item.detail !== 'string')) throw new Error('invalid Scheduled Tasks response')
    return value
  }
  async inspectOwned(pids: readonly number[]): Promise<{ services: ServiceState[]; owned: boolean[] }> {
    if (pids.length !== 2 || pids.some(pid => !Number.isSafeInteger(pid) || pid < 0)) throw new Error('invalid health PIDs')
    const value = JSON.parse(await this.invoke('inspect-owned', undefined, undefined, pids))
    const services = value?.services
    const owned = value?.owned
    if (!Array.isArray(services) || services.length !== 2 || !['daemon', 'gateway'].every(name => services.filter(item => item?.name === name).length === 1)
      || services.some(item => !['running', 'stopped', 'failed'].includes(item.state) || typeof item.detail !== 'string')
      || !Array.isArray(owned) || owned.length !== 2 || owned.some(item => typeof item !== 'boolean')) throw new Error('invalid Scheduled Tasks status snapshot')
    return { services, owned }
  }
  async start(name: ServiceName): Promise<void> { await this.invoke('start', name) }
  async stop(name: ServiceName): Promise<void> { await this.invoke('stop', name) }
  async owns(pid: number): Promise<boolean> {
    const value = JSON.parse(await this.invoke('owns', undefined, pid))
    if (typeof value !== 'boolean') throw new Error('invalid task process ownership response')
    return value
  }
  async stopped(): Promise<boolean> {
    const value = JSON.parse(await this.invoke('stopped'))
    if (typeof value !== 'boolean') throw new Error('invalid task process response')
    return value
  }
}
