// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'
import { applyPendingClientEnvironment } from '../../../application/src/environment-settings.js'
import { context } from '@opentelemetry/api'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { incomingContext, setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { ManagedInstallation } from './installation.js'
import { ClientLifecycle, type LifecycleProbe, type ServiceAdapter } from './lifecycle.js'
import { LaunchdAdapter } from './launchd.js'
import { SystemdAdapter } from './systemd.js'
import { ScheduledTasksAdapter } from './scheduled-tasks.js'
import { type SupervisorProgram, NodeSupervisorAdapter, readSupervisorProgram, startNodeSupervisor } from './node-supervisor.js'
import { verifyPinnedInstaller } from '../installer-executor.js'
import { LocalProbe } from './probe.js'
import { runCommand } from './process.js'
import { windowsSystemRoot } from '../../../../shared/file-lock/file-lock.js'
import type { ClientStartupConfigurationReader } from '../../../application/src/startup-configuration.js'

export type ManagementAction = 'start' | 'stop' | 'restart' | 'status'

class ManagementTraceFailure extends Error {
  constructor(readonly original: unknown) { super('client management operation failed') }
}

export function installationServices(installation: ManagedInstallation, executor?: SupervisorProgram): ServiceAdapter {
  if (installation.binding.serviceManager === 'node') return new NodeSupervisorAdapter(installation.binding, async binding => {
    const program = await readSupervisorProgram(binding.root)
    if (!program) throw new Error('Teams supervisor program was not installed')
    await verifyPinnedInstaller(binding.root, program)
    await startNodeSupervisor(binding, program)
  }, executor)
  return installation.binding.platform === 'darwin' ? new LaunchdAdapter(installation)
    : installation.binding.platform === 'linux' ? new SystemdAdapter(installation) : new ScheduledTasksAdapter(installation)
}

export async function executeManagement(installation: ManagedInstallation, action: ManagementAction,
  options: { journalDirectory?: string; parentTrace?: string; services?: ServiceAdapter; probe?: LifecycleProbe; timing?: { deadlineMs: number; pollMs: number }; startupConfiguration?: ClientStartupConfigurationReader } = {}) {
  const journal = options.journalDirectory ? operationJournal(options.journalDirectory) : undefined
  const credential = installation.telemetry?.credential
  const telemetry = setupTelemetry({
    serviceName: 'cli', nodeId: installation.telemetry?.nodeId, version: installation.telemetry?.version,
    deliveryTimeoutMs: 250,
    record(record) { journal?.record(record) },
    ...(credential ? { otlp: { tracesUrl: `http://127.0.0.1:${installation.ports.core}/api/otlp/v1/traces`, logsUrl: `http://127.0.0.1:${installation.ports.core}/api/otlp/v1/logs`,
      headers: { authorization: `Bearer ${credential}` } } } : {}),
  })
  try {
    return await context.with(options.parentTrace ? incomingContext({ traceparent: options.parentTrace }) : context.active(), () => telemetry.observe.run(`client.management.${action}`, { action, profile: installation.profile }, async operation => {
      try {
        const services = options.services ?? installationServices(installation)
        const lifecycle = new ClientLifecycle(installation, services, options.probe ?? new LocalProbe(), options.timing, operation)
        if (action === 'restart') await lifecycle.stop()
        if (action === 'start' || action === 'restart') await applyPendingClientEnvironment(installation.root, installation.profile, async () =>
          await services.stopped() && !(await Promise.all(Object.values(installation.ports).map(port => (options.probe ?? new LocalProbe()).listening(port)))).some(Boolean), options.startupConfiguration)
        const result = await lifecycle[action === 'restart' ? 'start' : action]()
        const outcome = 'healthy' in result ? { healthy: result.healthy, healthScope: result.healthScope } : { stopped: result.stopped }
        operation.result(outcome)
        operation.event('client.management.result', { action, profile: installation.profile, ...outcome })
        return result
      } catch (error) { throw new ManagementTraceFailure(error) }
    }))
  } catch (error) {
    if (error instanceof ManagementTraceFailure) throw error.original
    throw error
  } finally {
    await Promise.all([telemetry.shutdown(), journal?.close()])
  }
}

export interface ListeningPortOwner {
  pid?: number
  name?: string
  detail?: string
}

export interface ListeningPortOccupancy {
  role: string
  port: number
  owners: ListeningPortOwner[]
}

const procEphemeralError = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ESRCH'
}

async function inspectLinuxListeningPortOwners(ports: readonly number[]): Promise<Map<number, ListeningPortOwner[]>> {
  const result = new Map<number, ListeningPortOwner[]>()
  const wanted = new Set(ports)
  const inodeToPort = new Map<string, number>()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let contents: string
    try { contents = await readFile(table, 'utf8') }
    catch (error) { if (procEphemeralError(error)) continue; throw error }
    for (const line of contents.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/)
      if (columns.length < 10 || columns[3] !== '0A') continue
      const portHex = columns[1]?.split(':')[1]
      if (!portHex) continue
      const port = Number.parseInt(portHex, 16)
      const inode = columns[9]
      if (wanted.has(port) && inode && inode !== '0') inodeToPort.set(inode, port)
    }
  }
  if (!inodeToPort.size) return result
  let entries: string[]
  try { entries = await readdir('/proc') }
  catch (error) { if (procEphemeralError(error)) return result; throw error }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    let fds: string[]
    try { fds = await readdir(`/proc/${entry}/fd`) }
    catch (error) { if (procEphemeralError(error)) continue; throw error }
    let comm: string | undefined
    for (const fd of fds) {
      let link: string
      try { link = await readlink(`/proc/${entry}/fd/${fd}`) }
      catch (error) { if (procEphemeralError(error)) continue; throw error }
      const match = /^socket:\[(\d+)\]$/.exec(link)
      if (!match) continue
      const port = inodeToPort.get(match[1]!)
      if (port === undefined) continue
      if (comm === undefined) {
        try { comm = (await readFile(`/proc/${entry}/comm`, 'utf8')).trim() }
        catch (error) { if (procEphemeralError(error)) comm = ''; else throw error }
      }
      const list = result.get(port) ?? []
      if (!list.some(item => item.pid === pid)) list.push({ pid, ...(comm ? { name: comm } : {}) })
      result.set(port, list)
    }
  }
  return result
}

async function inspectDarwinListeningPortOwners(ports: readonly number[]): Promise<Map<number, ListeningPortOwner[]>> {
  const result = new Map<number, ListeningPortOwner[]>()
  for (const port of new Set(ports)) {
    const output = await runCommand('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pc'], 10_000)
    if (output.code !== 0) {
      const detail = output.stderr.trim()
      if (detail) result.set(port, [{ detail }])
      continue
    }
    const owners: ListeningPortOwner[] = []
    let currentPid: number | undefined
    for (const line of output.stdout.split(/\r?\n/)) {
      if (line.startsWith('p') && /^\d+$/.test(line.slice(1))) {
        currentPid = Number(line.slice(1))
      } else if (line.startsWith('c') && currentPid !== undefined) {
        const name = line.slice(1).trim()
        if (!owners.some(item => item.pid === currentPid)) owners.push({ pid: currentPid, ...(name ? { name } : {}) })
      }
    }
    if (owners.length) result.set(port, owners)
  }
  return result
}

async function inspectWindowsListeningPortOwners(ports: readonly number[]): Promise<Map<number, ListeningPortOwner[]>> {
  const result = new Map<number, ListeningPortOwner[]>()
  const unique = [...new Set(ports)].filter(port => Number.isSafeInteger(port) && port >= 1 && port <= 65535)
  if (!unique.length) return result
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
$Ports=@(${unique.join(',')});
$Rows=@();
$Connections=@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in $Ports });
if($Connections.Count -gt 0){
  $Pids=@($Connections | Select-Object -ExpandProperty OwningProcess -Unique);
  $Procs=@{};
  foreach($Proc in @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -in $Pids })){ $Procs[[int]$Proc.ProcessId]=$Proc };
  foreach($Conn in $Connections){
    $ProcPid=[int]$Conn.OwningProcess;
    $Proc=$Procs[$ProcPid];
    $Rows+=@{ port=[int]$Conn.LocalPort; pid=$ProcPid; name=if($Proc){[string]$Proc.Name}else{''} };
  }
}
ConvertTo-Json -InputObject $Rows -Compress`
  const output = await runCommand(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], 15_000)
  if (output.code !== 0) {
    const detail = output.stderr.trim()
    if (detail) for (const port of unique) result.set(port, [{ detail }])
    return result
  }
  const text = output.stdout.trim()
  if (!text) return result
  const parsed = JSON.parse(text) as Array<{ port?: number; pid?: number; name?: string }> | { port?: number; pid?: number; name?: string }
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    if (typeof row?.port !== 'number') continue
    const list = result.get(row.port) ?? []
    const pid = typeof row.pid === 'number' && row.pid > 0 ? row.pid : undefined
    const name = typeof row.name === 'string' && row.name ? row.name : undefined
    if (pid !== undefined || name) {
      if (!list.some(item => item.pid === pid && item.name === name)) list.push({ ...(pid !== undefined ? { pid } : {}), ...(name ? { name } : {}) })
      result.set(row.port, list)
    }
  }
  return result
}

export async function inspectListeningPortOwners(ports: readonly number[]): Promise<Map<number, ListeningPortOwner[]>> {
  if (!ports.length) return new Map()
  if (process.platform === 'linux') return inspectLinuxListeningPortOwners(ports)
  if (process.platform === 'darwin') return inspectDarwinListeningPortOwners(ports)
  if (process.platform === 'win32') return inspectWindowsListeningPortOwners(ports)
  return new Map()
}

export function formatListeningPorts(occupied: readonly ListeningPortOccupancy[]): string {
  return occupied.map(({ role, port, owners }) => {
    if (!owners.length) return `${role}:${port} (owner unavailable)`
    const summary = owners.map(owner => {
      if (owner.pid !== undefined && owner.name) return `pid=${owner.pid}, ${owner.name}`
      if (owner.pid !== undefined) return `pid=${owner.pid}`
      if (owner.name) return owner.name
      return owner.detail || 'owner unavailable'
    }).join('; ')
    return `${role}:${port} (${summary})`
  }).join(', ')
}

export async function inspectListeningClientPorts(
  root: string,
  ports: Record<string, number>,
  options: {
    probe?: LifecycleProbe
    observe?: boolean
    inspectOwners?: (ports: readonly number[]) => Promise<Map<number, ListeningPortOwner[]>>
  } = {},
): Promise<ListeningPortOccupancy[]> {
  const probe = options.probe ?? new LocalProbe()
  const run = async (): Promise<ListeningPortOccupancy[]> => {
    const entries = Object.entries(ports)
    const states = await Promise.all(entries.map(async ([role, port]) => ({ role, port, listening: await probe.listening(port) })))
    const active = states.filter(item => item.listening)
    if (!active.length) return []
    const ownerMap = await (options.inspectOwners ?? inspectListeningPortOwners)(active.map(item => item.port))
    return active.map(({ role, port }) => ({ role, port, owners: ownerMap.get(port) ?? [] }))
  }
  if (options.observe === false) return run()
  return observeLocal(root, 'client.management.probe-stopped', {}, async operation => {
    const occupied = await run()
    operation.result({ stopped: occupied.length === 0, listeningCount: occupied.length })
    return occupied
  })
}

export async function assertClientPortsStopped(
  root: string,
  ports: Record<string, number>,
  messagePrefix = 'installation ports did not stop',
  options?: Parameters<typeof inspectListeningClientPorts>[2],
): Promise<void> {
  const occupied = await inspectListeningClientPorts(root, ports, options)
  if (occupied.length) {
    throw new Error(`${messagePrefix}: ${formatListeningPorts(occupied)}`)
  }
}

export async function clientPortsAreStopped(root: string, ports: Record<string, number>): Promise<boolean> {
  return (await inspectListeningClientPorts(root, ports)).length === 0
}

export type { ClientStatus, LifecycleProbe, ServiceAdapter } from './lifecycle.js'

export async function waitForRestoredWindowsServices(installation: ManagedInstallation, verifier: string) {
  if (installation.binding.platform !== 'win32' || installation.binding.serviceManager) {
    throw new Error('restored service readiness requires a legacy Windows binding')
  }
  return observeLocal(installation.root, 'client.management.await-restored', {}, async operation => {
    const adapter = new ScheduledTasksAdapter(installation, runCommand, undefined, verifier)
    await new ClientLifecycle(installation, adapter, new LocalProbe()).waitUntilHealthy()
    operation.result({ healthy: true })
  })
}

export async function clientInstallationIsStopped(installation: ManagedInstallation, options: { services?: ServiceAdapter; probe?: LifecycleProbe } = {}) {
  return observeLocal(installation.root, 'client.management.admit-stopped', {}, async operation => {
    const services = options.services ?? installationServices(installation), probe = options.probe ?? new LocalProbe()
    const stopped = await services.stopped() && !(await Promise.all(Object.values(installation.ports).map(port => probe.listening(port)))).some(Boolean)
    operation.result({ stopped })
    return stopped
  })
}

export { withManagementObserver } from './observer.js'
