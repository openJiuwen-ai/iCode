// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readManagementObservers } from './observer.js'
import { serviceLabel } from './service-definition.js'
import { descendants, processInventory } from './posix-processes.js'
import { posix } from 'node:path'
import { lstat } from 'node:fs/promises'
import type { ManagedInstallation } from './installation.js'
import type { ServiceAdapter, ServiceName, ServiceState } from './lifecycle.js'
import { runCommand, successful, type RunCommand } from './process.js'

export class LaunchdAdapter implements ServiceAdapter {
  private tracked = new Set<string>()
  private servicePids = new Map<ServiceName, number>()
  constructor(private installation: ManagedInstallation, private run: RunCommand = runCommand,
    private files: { lstat(path: string): Promise<unknown> } = { lstat }) {
    if (installation.binding.platform !== 'darwin' || installation.binding.scope !== 'user') throw new Error('launchd requires a macOS user installation')
  }

  private label(name: ServiceName): string {
    return serviceLabel(this.installation.binding, name)
  }
  private domain(): string { return `gui/${this.installation.binding.owner}` }
  private plist(name: ServiceName): string { return posix.join(this.installation.binding.serviceDirectory, `${this.label(name)}.plist`) }

  async inspect(): Promise<ServiceState[]> {
    const states: ServiceState[] = []
    for (const name of ['daemon', 'gateway'] as const) {
      let definitionPresent = true
      try { await this.files.lstat(this.plist(name)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        definitionPresent = false
      }
      const component = name === 'daemon' ? 'client-daemon' : 'client-web-gateway'
      if (definitionPresent) {
        const source = await successful(this.run, '/usr/bin/plutil', ['-convert', 'json', '-o', '-', this.plist(name)])
        const definition = JSON.parse(source)
        if (definition.Label !== this.label(name) || definition.EnvironmentVariables?.ICODE_INSTALL_ROOT !== this.installation.root
          || !Array.isArray(definition.ProgramArguments) || definition.ProgramArguments.length !== 2
          || definition.ProgramArguments[0] !== posix.join(this.installation.root, 'app/dist/deploy/posix-start.sh')
          || definition.ProgramArguments[1] !== component) throw new Error(`service does not belong to this installation: ${this.label(name)}`)
      }
      const target = `${this.domain()}/${this.label(name)}`
      const result = await this.run('/bin/launchctl', ['print', target])
      const absent = result.code === 113 && result.stderr.includes(`Could not find service "${this.label(name)}" in domain for user gui: ${this.installation.binding.owner}`)
      if (absent) {
        this.servicePids.set(name, 0)
        states.push({ name, state: 'stopped', detail: definitionPresent ? 'unloaded' : 'uninstalled' })
        continue
      }
      if (result.code !== 0) throw new Error(`launchctl print ${target} failed (${result.code}): ${result.stderr || result.stdout}`)
      if (!definitionPresent) throw new Error(`loaded service has no definition: ${this.label(name)}`)
      const loaded = result.stdout
      if (!loaded.split('\n').includes(`\tpath = ${this.plist(name)}`)
        || !loaded.split('\n').includes(`\tprogram = ${posix.join(this.installation.root, 'app/dist/deploy/posix-start.sh')}`)
        || !loaded.split('\n').includes(`\t\tICODE_INSTALL_ROOT => ${this.installation.root}`)
        || !loaded.includes(`\targuments = {\n\t\t${posix.join(this.installation.root, 'app/dist/deploy/posix-start.sh')}\n\t\t${component}\n\t}`)) throw new Error(`loaded service binding differs from installation: ${this.label(name)}`)
      const state = loaded.match(/^\tstate = (.+)$/m)?.[1]
      const pidText = loaded.match(/^\tpid = (.+)$/m)?.[1]
      if (!state || (pidText !== undefined && !/^[1-9][0-9]*$/.test(pidText)) || (state === 'running' && !pidText)) throw new Error(`invalid loaded service state: ${this.label(name)}`)
      this.servicePids.set(name, pidText ? Number(pidText) : 0)
      states.push({ name, state: state === 'running' ? 'running' : 'failed', detail: `loaded; state=${state}; pid=${pidText ?? '-'}` })
    }
    return states
  }

  async start(name: ServiceName): Promise<void> {
    const states = await this.inspect()
    const state = states.find(item => item.name === name)!
    if (state.state === 'running') return
    if (state.detail === 'uninstalled') throw new Error(`service definition unavailable: ${this.label(name)}`)
    if (state.detail === 'unloaded') await successful(this.run, '/bin/launchctl', ['bootstrap', this.domain(), this.plist(name)])
    else await successful(this.run, '/bin/launchctl', ['kickstart', `${this.domain()}/${this.label(name)}`])
  }

  async stop(name: ServiceName): Promise<void> {
    const states = await this.inspect()
    if (states.find(item => item.name === name)!.state === 'stopped') return
    const pid = this.servicePids.get(name)
    if (pid) for (const item of descendants(await processInventory(this.run, 'darwin'), pid, this.installation.binding.owner)) this.tracked.add(item.identity)
    await successful(this.run, '/bin/launchctl', ['bootout', `${this.domain()}/${this.label(name)}`])
  }

  async owns(pid: number): Promise<boolean> {
    await this.inspect()
    const inventory = await processInventory(this.run, 'darwin')
    return [...this.servicePids.values()].some(root => root > 1 &&
      descendants(inventory, root, this.installation.binding.owner).some(item => item.pid === pid))
  }

  async stopped(): Promise<boolean> {
    const inventory = await processInventory(this.run, 'darwin')
    const executable = posix.join(this.installation.root, 'runtime/bin/node')
    const observers = await readManagementObservers(this.installation.root)
    return !inventory.some(item => this.tracked.has(item.identity) || item.uid === this.installation.binding.owner && item.pid !== process.pid && item.executable === executable && observers.get(item.pid) !== item.identity)
  }
}
