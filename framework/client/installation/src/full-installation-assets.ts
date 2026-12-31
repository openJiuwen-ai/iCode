// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareAssets, activateAssets, activateRecoveryCommand, retireServiceDefinitions, restoreAssets, existingFile, shellQuote } from './management/assets.js'
import { checkBinding, loadInstallation, type InstallationBinding } from './management/installation.js'
import { assertClientPortsStopped, executeManagement } from './management/execute.js'
import { type SupervisorProgram, NodeSupervisorAdapter, shutdownNodeSupervisor, supervisorServices } from './management/node-supervisor.js'
import { checkServiceOwnership } from './management/service-ownership.js'
import { launchdPlist, serviceLabel, systemdUnit, unitName } from './management/service-definition.js'
import { runCommand, successful } from './management/process.js'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import { windowsSystemRoot } from '../../../shared/file-lock/file-lock.js'
import { darwinRunnerBinary } from './installer-material.js'
import { darwinBoot, darwinProcess, drainDarwinLegacyCoalition } from './management/darwin-processes.js'

interface ServiceSnapshot {
  name: string
  active: boolean
  enabled: boolean
  runtimeEnabled?: boolean
  controlGroup?: string
  coalitions?: Array<{ boot: string; group: string }>
}
const names = ['client', 'core', 'ui', 'daemon', 'gateway']
const powershell = () => join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe')
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
const systemArgs = (binding: InstallationBinding, ...args: string[]) => [...(binding.scope === 'user' ? ['--user'] : []), ...args]
const legacyUnit = (binding: InstallationBinding, name: string) => unitName(binding, 'daemon').replace('-daemon.service', `-${name}.service`)
const legacyLabel = (binding: InstallationBinding, name: string) => serviceLabel(binding, 'daemon').replace(/\.daemon$/, `.${name}`)
const darwinDefinitions = (binding: InstallationBinding) => names.map(name => join(binding.serviceDirectory, legacyLabel(binding, name) + '.plist'))
const cgroupRoot = '/sys/fs/cgroup'

async function systemdService(binding: InstallationBinding, name: string) {
  const result = await runCommand('systemctl', systemArgs(binding, 'show', legacyUnit(binding, name),
    '--property=LoadState,ActiveState,UnitFileState,ControlGroup,KillMode,MainPID'))
  const fields = Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split('=')))
  if (result.code && fields.LoadState !== 'not-found') throw new Error(`could not inspect installation service: ${name}`)
  return fields
}

async function verifyEmptyCgroup(name: string, controlGroup: string) {
  if (!controlGroup.startsWith('/') || !controlGroup.endsWith('/' + name)
    || controlGroup.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
    throw new Error(`invalid service cgroup for ${name}`)
  }
  try {
    const events = await readFile(join(cgroupRoot, controlGroup, 'cgroup.events'), 'utf8')
    if (!events.split('\n').includes('populated 0')) throw new Error(`service process tree did not stop: ${name}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function deactivateSystemd(binding: InstallationBinding, services: ServiceSnapshot[]) {
  for (const service of services) {
    const name = legacyUnit(binding, service.name)
    const current = await systemdService(binding, service.name)
    if (current.LoadState === 'not-found') {
      if (service.controlGroup) await verifyEmptyCgroup(name, service.controlGroup)
      continue
    }
    if (['enabled', 'enabled-runtime'].includes(current.UnitFileState)) {
      await successful(runCommand, 'systemctl', systemArgs(binding, 'disable', ...(current.UnitFileState === 'enabled-runtime' ? ['--runtime'] : []), name))
    }
    const group = current.ControlGroup || service.controlGroup
    if (['active', 'activating', 'deactivating', 'reloading'].includes(current.ActiveState)) {
      if (!group || current.KillMode !== 'control-group') throw new Error(`cannot verify all processes owned by ${name}`)
      await successful(runCommand, 'systemctl', systemArgs(binding, 'stop', name), 45_000)
    }
    const stopped = await systemdService(binding, service.name)
    if (!['inactive', 'failed'].includes(stopped.ActiveState) || Number(stopped.MainPID) > 0) throw new Error(`service did not stop: ${name}`)
    if (group) await verifyEmptyCgroup(name, group)
    if (stopped.ControlGroup && stopped.ControlGroup !== group) await verifyEmptyCgroup(name, stopped.ControlGroup)
  }
}

async function darwinPrint(binding: InstallationBinding, label: string) {
  const target = `gui/${binding.owner}/${label}`
  const result = await runCommand('/bin/launchctl', ['print', target])
  if (result.code === 113 && result.stderr.includes(`Could not find service "${label}" in domain for user gui: ${binding.owner}`)) return undefined
  if (result.code !== 0) throw new Error(`could not inspect ${target}: ${result.stderr || result.stdout}`)
  return { target, details: result.stdout }
}

async function ownedDarwinJob(binding: InstallationBinding, name: string) {
  const label = legacyLabel(binding, name)
  const loaded = await darwinPrint(binding, label)
  if (!loaded) return undefined
  const { target, details } = loaded
  const plist = join(binding.serviceDirectory, label + '.plist')
  const file = await existingFile(plist)
  if (!file) throw new Error(`loaded service has no restorable definition: ${target}`)
  const definition = JSON.parse(await successful(runCommand, '/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]))
  const lines = details.split('\n')
  if (definition.Label !== label || definition.EnvironmentVariables?.ICODE_INSTALL_ROOT !== binding.root ||
    !lines.includes(`\tpath = ${await realpath(plist)}`) || !lines.includes(`\t\tICODE_INSTALL_ROOT => ${binding.root}`)) {
    throw new Error(`loaded service does not belong to this installation: ${target}`)
  }
  const state = details.match(/^\tstate = (.+)$/m)?.[1]
  const section = details.match(/^\tresource coalition = \{\n([\s\S]*?)^\t\}/m)?.[1]
  const group = section?.match(/^\t\tID = ([1-9][0-9]*)$/m)?.[1]
  const pid = Number(details.match(/^\tpid = ([1-9][0-9]*)$/m)?.[1])
  if (!state || (state === 'running' ? !Number.isSafeInteger(pid) || pid <= 1 : !group) ||
    (/^\tresource coalition\b/m.test(details) && (!group || group === '1' || !section?.split('\n').includes(`\t\tname = ${label}`)))) {
    throw new Error(`unknown process coalition for ${target}`)
  }
  return { target, group, pid, active: state === 'running' }
}

async function darwinJob(binding: InstallationBinding, name: string, binary: string) {
  const job = await ownedDarwinJob(binding, name)
  if (!job) return undefined
  if (!job.active) return { ...job, group: job.group! }
  const before = await darwinProcess(binary, job.pid)
  const current = await ownedDarwinJob(binding, name)
  const after = await darwinProcess(binary, job.pid)
  if (!before || !after || !current?.active || current.pid !== job.pid ||
    before.unique !== after.unique || before.version !== after.version || before.coalition !== after.coalition ||
    before.coalition === '1' || (job.group && job.group !== before.coalition) || (current.group && current.group !== before.coalition)) {
    throw new Error(`cannot verify process coalition for ${job.target}`)
  }
  return { ...job, group: before.coalition }
}

async function deactivateDarwin(binding: InstallationBinding, directory: string, services: ServiceSnapshot[], binary: string) {
  const boot = await darwinBoot(binary)
  for (const service of services) {
    const current = await darwinJob(binding, service.name, binary)
    if (current) {
      service.coalitions ??= []
      if (!service.coalitions.some(item => item.boot === boot && item.group === current.group)) {
        service.coalitions.push({ boot, group: current.group })
        await atomicWrite(join(directory, 'services.json'), JSON.stringify(services), 0o600)
      }
      await successful(runCommand, '/bin/launchctl', ['bootout', current.target])
      const deadline = Date.now() + 30_000
      while (await darwinPrint(binding, legacyLabel(binding, service.name))) {
        if (Date.now() >= deadline) throw new Error(`legacy service is still loaded: ${current.target}`)
        await delay(100)
      }
    }
    for (const group of service.coalitions ?? []) await drainDarwinLegacyCoalition(binary, group.boot, group.group)
  }
}

async function darwinDesktopAssets(binding: InstallationBinding, installerDirectory: string) {
  const title = `${binding.profile === 'test' ? 'iCode Teams Test' : 'iCode Teams'}${binding.instance ? ` (${binding.instance})` : ''}`
  const app = join(homedir(), 'Applications', `${title}.app`)
  const installedRoot = join(app, 'Contents/Resources/install-root')
  let appExists = false
  try { if (!(await lstat(app)).isDirectory()) throw new Error('desktop entry is not an owned directory'); appExists = true }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  try { if ((await readFile(installedRoot, 'utf8')).trim() !== binding.root) throw new Error('desktop entry belongs to another installation') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || appExists) throw error }
  const after = binding.serviceManager === 'node'
    ? `#!/bin/sh\nexec ${shellQuote(join(binding.root, 'installation/supervisor/launch.sh'))} open\n`
    : await readFile(join(installerDirectory, 'deploy/posix-desktop.sh'), 'utf8')
  return [
    { path: join(app, 'Contents/MacOS', title), after, mode: 0o755 },
    { path: installedRoot, after: binding.root + '\n', mode: 0o600 },
    { path: join(app, 'Contents/Info.plist'), after: `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>${title}</string><key>CFBundleIdentifier</key><string>ai.icode-teams.desktop${binding.profile === 'test' ? '.test' : ''}${binding.instance ? '.' + binding.instance : ''}</string><key>CFBundleName</key><string>${title}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`, mode: 0o644 },
  ]
}

function windowsDesktopAsset(binding: InstallationBinding) {
  const encoded = Buffer.from(binding.root, 'utf8').toString('base64')
  const command = binding.serviceManager === 'node'
    ? '& "$env:ICODE_INSTALL_ROOT\\installation\\supervisor\\launch.ps1" open'
    : '& "$env:ICODE_INSTALL_ROOT\\app\\dist\\deploy\\windows-desktop.ps1"'
  return {
    path: join(binding.root, 'desktop/launch.ps1'), mode: 0o600,
    after: `$ErrorActionPreference='Stop'\n$env:ICODE_INSTALL_ROOT=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))\n${command}\nexit $LASTEXITCODE\n`,
  }
}

export async function prepareFullInstallationAssets(binding: InstallationBinding, directory: string, installerDirectory: string, migrateServiceManager = false, executor?: SupervisorProgram) {
  checkBinding(binding)
  if (binding.serviceManager === 'node' && (!migrateServiceManager || binding.platform === 'win32')) {
    const adapter = new NodeSupervisorAdapter(binding, async () => { throw new Error('asset inspection is read-only') }, executor)
    const services = (await adapter.inspect()).map(({ name, state }) => ({ name, active: state === 'running', enabled: false }))
    await atomicWrite(join(directory, 'services.json'), JSON.stringify(services), 0o600)
    const desktop = binding.platform === 'win32' ? [windowsDesktopAsset(binding)]
      : binding.platform === 'darwin' ? await darwinDesktopAssets(binding, installerDirectory) : []
    await prepareAssets(binding, homedir(), desktop, directory, migrateServiceManager)
    if (migrateServiceManager) await activateRecoveryCommand(binding.root, directory)
    return
  }
  await checkServiceOwnership(binding)
  const services: ServiceSnapshot[] = []
  const additional: Array<{ path: string; after: string | null; mode: number }> = []
  if (binding.platform === 'linux') {
    if (migrateServiceManager) await readFile(join(cgroupRoot, 'cgroup.controllers'), 'utf8')
    for (const name of names) {
      const fields = await systemdService(binding, name)
      const active = ['active', 'activating', 'reloading'].includes(fields.ActiveState)
      const path = join(binding.serviceDirectory, legacyUnit(binding, name))
      if (active && !await existingFile(path)) throw new Error(`active service has no restorable definition: ${name}`)
      if (migrateServiceManager && fields.LoadState !== 'not-found' &&
        (!['enabled', 'enabled-runtime', 'disabled', 'static'].includes(fields.UnitFileState)
          || fields.KillMode !== 'control-group' || active && !fields.ControlGroup)) {
        throw new Error(`cannot safely migrate unit activation or process ownership: ${name}`)
      }
      services.push({ name, active, enabled: ['enabled', 'enabled-runtime', 'linked', 'linked-runtime'].includes(fields.UnitFileState),
        ...(fields.UnitFileState === 'enabled-runtime' ? { runtimeEnabled: true } : {}),
        ...(migrateServiceManager && fields.ControlGroup ? { controlGroup: fields.ControlGroup } : {}) })
      if (migrateServiceManager) additional.push({ path, after: null, mode: 0o644 })
    }
    if (!migrateServiceManager) for (const name of ['daemon', 'gateway'] as const) additional.push({ path: join(binding.serviceDirectory, unitName(binding, name)), after: systemdUnit(binding, name), mode: 0o644 })
  } else if (binding.platform === 'darwin') {
    if (migrateServiceManager) {
      const binary = join(installerDirectory, darwinRunnerBinary())
      const boot = await darwinBoot(binary)
      for (const name of names) {
        const path = join(binding.serviceDirectory, legacyLabel(binding, name) + '.plist')
        const job = await darwinJob(binding, name, binary)
        if (!job && await existingFile(path)) throw new Error(`cannot identify unloaded legacy macOS process tree: ${name}`)
        services.push({ name, enabled: !!job, active: job?.active ?? false, coalitions: job ? [{ boot, group: job.group }] : [] })
        additional.push({ path, after: null, mode: 0o644 })
      }
    } else {
      const listed = await successful(runCommand, '/bin/launchctl', ['list'])
      for (const name of names) services.push({ name, active: listed.split('\n').some(line => line.trim().split(/\s+/)[2] === legacyLabel(binding, name)), enabled: true })
      for (const name of ['daemon', 'gateway'] as const) additional.push({ path: join(binding.serviceDirectory, `${serviceLabel(binding, name)}.plist`), after: launchdPlist(binding, name), mode: 0o644 })
    }
    additional.push(...await darwinDesktopAssets(binding, installerDirectory))
  }
  if (binding.platform === 'win32') additional.push(windowsDesktopAsset(binding))
  if (binding.platform !== 'win32' && !migrateServiceManager) for (const name of ['client', 'core', 'ui']) {
    const path = join(binding.serviceDirectory, binding.platform === 'darwin' ? legacyLabel(binding, name) + '.plist' : legacyUnit(binding, name))
    additional.push({ path, after: null, mode: 0o644 })
    try { const contents = await readFile(path, 'utf8'); await atomicWrite(join(directory, 'retired-services', name), contents, 0o600) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  await atomicWrite(join(directory, 'services.json'), JSON.stringify(services), 0o600)
  await prepareAssets(binding, homedir(), additional, directory, migrateServiceManager)
  if (migrateServiceManager) await activateRecoveryCommand(binding.root, directory)
  if (binding.platform === 'win32') await windowsAssets(binding, directory, 'prepare')
}
export async function stopFullInstallationServices(binding: InstallationBinding, directory: string, migrateServiceManager = false, installerDirectory?: string, executor?: SupervisorProgram) {
  const services = JSON.parse(await readFile(join(directory, 'services.json'), 'utf8')) as ServiceSnapshot[]
  if (binding.serviceManager === 'node') {
    const adapter = new NodeSupervisorAdapter(binding, async () => { throw new Error('asset shutdown cannot start the supervisor') }, executor)
    for (const name of [...supervisorServices].reverse()) await adapter.stop(name)
    if (migrateServiceManager) {
      await shutdownNodeSupervisor(binding)
      if (binding.platform === 'linux') await deactivateSystemd(binding, services)
      if (binding.platform === 'darwin') {
        if (!installerDirectory) throw new Error('macOS migration requires the pinned process runner')
        await deactivateDarwin(binding, directory, services, join(installerDirectory, darwinRunnerBinary()))
        await retireServiceDefinitions(binding.root, directory, darwinDefinitions(binding))
      }
    }
    const current = await existingFile(join(binding.root, 'state/client-management.json'))
    if (current) {
      await assertClientPortsStopped(binding.root, (await loadInstallation(binding.root, binding.profile)).ports, 'installation ports did not stop')
    }
    return
  }
  if (binding.platform === 'linux') for (const service of services) {
    const state = await runCommand('systemctl', systemArgs(binding, 'show', legacyUnit(binding, service.name), '--property=ActiveState', '--value'))
    if (['active', 'activating', 'deactivating'].includes(state.stdout.trim())) await successful(runCommand, 'systemctl', systemArgs(binding, 'stop', legacyUnit(binding, service.name)), 45_000)
  }
  else if (binding.platform === 'darwin') {
    const listed = await successful(runCommand, '/bin/launchctl', ['list'])
    for (const service of services.filter(item => listed.split('\n').some(line => line.trim().split(/\s+/)[2] === legacyLabel(binding, item.name)))) await successful(runCommand, '/bin/launchctl', ['bootout', `gui/${binding.owner}/${legacyLabel(binding, service.name)}`])
  }
  else await windowsAssets(binding, directory, 'stop')
}
export async function activateFullInstallationAssets(binding: InstallationBinding, directory: string, migrateServiceManager = false) {
  if (binding.serviceManager === 'node') {
    await activateAssets(binding.root, directory, migrateServiceManager, migrateServiceManager && binding.platform === 'darwin' ? darwinDefinitions(binding) : [])
    if (migrateServiceManager && binding.platform === 'linux') await successful(runCommand, 'systemctl', systemArgs(binding, 'daemon-reload'))
    if (binding.platform === 'win32') {
      const commandDirectory = dirname(binding.commandPath)
      await protectWindowsInstallationPaths(binding.root, binding.owner, isWindowsAppsDirectory(commandDirectory) ? undefined : commandDirectory)
    }
    return
  }
  if (binding.platform === 'linux') {
    const services = JSON.parse(await readFile(join(directory, 'services.json'), 'utf8')) as ServiceSnapshot[]
    for (const service of services.filter(item => item.enabled && ['client', 'core', 'ui'].includes(item.name))) await successful(runCommand, 'systemctl', systemArgs(binding, 'disable', legacyUnit(binding, service.name)))
  }
  await activateAssets(binding.root, directory)
  if (binding.platform === 'linux') {
    await successful(runCommand, 'systemctl', systemArgs(binding, 'daemon-reload'))
    await successful(runCommand, 'systemctl', systemArgs(binding, 'enable', unitName(binding, 'daemon'), unitName(binding, 'gateway')))
  } else if (binding.platform === 'win32') {
    await windowsAssets(binding, directory, 'activate')
    await protectWindowsInstallationPaths(binding.root, binding.owner, dirname(binding.commandPath))
  }
}
export async function restoreFullInstallationAssets(binding: InstallationBinding, directory: string, migrateServiceManager = false) {
  if (binding.serviceManager === 'node' && !migrateServiceManager) {
    await restoreAssets(binding.root, directory)
    const services = JSON.parse(await readFile(join(directory, 'services.json'), 'utf8')) as ServiceSnapshot[]
    if (!services.some(service => service.active)) return false
    await executeManagement(await loadInstallation(binding.root, binding.profile), 'start')
    return true
  }
  if (binding.platform === 'win32' && migrateServiceManager) {
    await restoreAssets(binding.root, directory)
    return false
  }
  if (binding.platform === 'linux') for (const name of names) {
    const state = await runCommand('systemctl', systemArgs(binding, 'show', legacyUnit(binding, name), '--property=UnitFileState', '--value'))
    if (['enabled', 'enabled-runtime', 'linked', 'linked-runtime'].includes(state.stdout.trim())) await successful(runCommand, 'systemctl', systemArgs(binding, 'disable', legacyUnit(binding, name)))
  }
  await restoreAssets(binding.root, directory)
  const services = JSON.parse(await readFile(join(directory, 'services.json'), 'utf8')) as ServiceSnapshot[]
  if (binding.platform === 'linux') {
    await successful(runCommand, 'systemctl', systemArgs(binding, 'daemon-reload'))
    for (const service of services.filter(item => item.enabled)) await successful(runCommand, 'systemctl', systemArgs(binding, 'enable', ...(service.runtimeEnabled ? ['--runtime'] : []), legacyUnit(binding, service.name)))
    for (const service of services.filter(item => item.active)) await successful(runCommand, 'systemctl', systemArgs(binding, 'start', legacyUnit(binding, service.name)))
  } else if (binding.platform === 'darwin') for (const service of services.filter(item => migrateServiceManager ? item.enabled : item.active)) {
    if (migrateServiceManager && await ownedDarwinJob(binding, service.name)) continue
    await successful(runCommand, '/bin/launchctl', ['bootstrap', `gui/${binding.owner}`, join(binding.serviceDirectory, legacyLabel(binding, service.name) + '.plist')])
  }
  else return await windowsAssets(binding, directory, 'restore')
  return services.some(service => service.active)
}

export function isWindowsAppsDirectory(directory: string): boolean {
  const normalized = directory.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
  return normalized.endsWith('\\microsoft\\windowsapps') || normalized === 'microsoft\\windowsapps'
}

export function buildWindowsInstallationProtectionScript(root: string, owner: string, commandDirectory?: string): string {
  if (commandDirectory !== undefined && isWindowsAppsDirectory(commandDirectory)) {
    throw new Error(`refusing to modify ACLs on WindowsApps directory: ${commandDirectory}`)
  }
  const directories = commandDirectory !== undefined
    ? `@((Join-Path $Root 'state'), (Join-Path $Root 'logs'), ${literal(commandDirectory)})`
    : `@((Join-Path $Root 'state'), (Join-Path $Root 'logs'))`
  return `$ErrorActionPreference='Stop';
$Root=${literal(root)}; $Owner=${literal(owner)};
$Expected=@('S-1-5-18','S-1-5-32-544',$Owner);
function N([string]$P){ if($P.StartsWith('\\\\?\\')){return $P}; if($P.StartsWith('\\\\')){return '\\\\?\\UNC\\' + $P.Substring(2)}; return '\\\\?\\' + $P }
foreach($P in ${directories}){
 $L=N $P; $null=[IO.Directory]::CreateDirectory($L);$Acl=[IO.Directory]::GetAccessControl($L);
 $Rules=@($Acl.Access);$Sids=@($Rules | ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value});$Protected=$Acl.AreAccessRulesProtected -and $Rules.Count -eq 3 -and @($Expected | Where-Object {$_ -notin $Sids}).Count -eq 0;
 foreach($Rule in $Rules){$Sid=$Rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value;if($Sid -notin $Expected -or $Rule.AccessControlType -ne 'Allow' -or $Rule.FileSystemRights -ne 'FullControl' -or $Rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $Rule.PropagationFlags -ne 'None' -or $Rule.IsInherited){$Protected=$false}};
 if(!$Protected){$Desired=[Security.AccessControl.DirectorySecurity]::new();$Desired.SetAccessRuleProtection($true,$false);foreach($Sid in $Expected){$Desired.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($Sid),'FullControl','ContainerInherit, ObjectInherit','None','Allow'))};[IO.Directory]::SetAccessControl($L,$Desired)}
}
foreach($P in @((Join-Path $Root 'client-management.lock'), (Join-Path $Root 'client-startup.lock'))){
 $L=N $P
 if(![IO.File]::Exists($L)){[IO.File]::WriteAllText($L,'')}
 $Acl=[IO.File]::GetAccessControl($L);
 $Rules=@($Acl.Access);$Sids=@($Rules | ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value});$Protected=$Acl.AreAccessRulesProtected -and $Rules.Count -eq 3 -and @($Expected | Where-Object {$_ -notin $Sids}).Count -eq 0;
 foreach($Rule in $Rules){$Sid=$Rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value;if($Sid -notin $Expected -or $Rule.AccessControlType -ne 'Allow' -or $Rule.FileSystemRights -ne 'FullControl' -or $Rule.InheritanceFlags -ne 'None' -or $Rule.PropagationFlags -ne 'None' -or $Rule.IsInherited){$Protected=$false}};
 if(!$Protected){$Desired=[Security.AccessControl.FileSecurity]::new();$Desired.SetAccessRuleProtection($true,$false);foreach($Sid in $Expected){$Desired.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($Sid),'FullControl','None','None','Allow'))};[IO.File]::SetAccessControl($L,$Desired)}
}`
}

export async function protectWindowsInstallationPaths(root: string, owner: string, commandDirectory?: string) {
  const script = buildWindowsInstallationProtectionScript(root, owner, commandDirectory)
  await successful(runCommand, powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], 60_000)
}

async function windowsAssets(binding: InstallationBinding, directory: string, action: 'prepare' | 'stop' | 'activate' | 'restore') {
  await mkdir(directory, { recursive: true })
  const prefix = `iCode Teams${binding.profile === 'test' ? ' Test' : ''}${binding.instance ? ` (${binding.instance})` : ''}`
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop;
Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop;
Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1') -ErrorAction Stop;
$Root=${literal(binding.root)}; $Owner=${literal(binding.owner)}; $Prefix=${literal(prefix)}; $Saved=${literal(join(directory, 'windows-assets.json'))};
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $Owner) {throw 'installer identity differs from target SID'}
$Names=@('Client','Core','UI','Daemon','Web Gateway') | ForEach-Object {"$Prefix $_"};
$Tasks=@(Get-ScheduledTask | Where-Object {$_.TaskName -in $Names});
${action === 'prepare' ? `
$Rows=@(); foreach($Task in $Tasks) {
 $Sid=if($Task.Principal.UserId -match '^S-1-'){$Task.Principal.UserId}else{([Security.Principal.NTAccount]::new($Task.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value};
 if($Sid -cne $Owner -or @($Task.Actions).Count -ne 1 -or !$Task.Actions[0].Arguments.Contains('-File "'+$Root+'\\')){throw 'task belongs to another installation'};
 $Rows+=@{name=$Task.TaskName;path=$Task.TaskPath;xml=(Export-ScheduledTask -TaskName $Task.TaskName -TaskPath $Task.TaskPath);active=($Task.State -eq 'Running')}
};
$Shortcut=Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) ($Prefix+'.lnk');
$Link=if(Test-Path -LiteralPath $Shortcut){[Convert]::ToBase64String([IO.File]::ReadAllBytes($Shortcut))}else{$null};
if($Link){$Existing=(New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut);$Args=$Existing.Arguments;if($Args -match '-EncodedCommand ([A-Za-z0-9+/=]+)$'){$Args=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))};if(!$Args.Contains($Root+'\\desktop\\launch.ps1')){throw ('desktop shortcut belongs to another installation: '+$Shortcut+' (target='+$Existing.TargetPath+', args='+$Args+')')}};
$Acls=@();foreach($P in @((Join-Path $Root 'client-management.lock'),(Join-Path $Root 'client-startup.lock'),(Join-Path $Root 'state'),${literal(dirname(binding.commandPath))})){if(Test-Path -LiteralPath $P){$Acls+=@{path=$P;sddl=(Get-Acl -LiteralPath $P).Sddl}}};
$Bytes=[Text.Encoding]::UTF8.GetBytes((@{root=$Root;owner=$Owner;tasks=$Rows;shortcut=$Shortcut;link=$Link;acls=$Acls} | ConvertTo-Json -Depth 8));$Stream=[IO.File]::Open($Saved,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$Stream.Write($Bytes,0,$Bytes.Length);$Stream.Flush($true)}finally{$Stream.Dispose()};
` : `$Snapshot=Get-Content -LiteralPath $Saved -Raw -Encoding UTF8 | ConvertFrom-Json;if($Snapshot.root -cne $Root -or $Snapshot.owner -cne $Owner){throw 'asset snapshot belongs to another installation'};`}
${action === 'stop' || action === 'restore' ? `foreach($Task in $Tasks){if($Task.State -eq 'Running'){Stop-ScheduledTask -InputObject $Task}};` : ''}
${action === 'activate' ? `
foreach($Task in $Tasks){if($Task.TaskName -notin @(($Prefix+' Daemon'),($Prefix+' Web Gateway'))){Unregister-ScheduledTask -InputObject $Task -Confirm:$false}};
$Trigger=New-ScheduledTaskTrigger -AtLogOn -User $Owner; $Principal=New-ScheduledTaskPrincipal -UserId $Owner -LogonType Interactive -RunLevel Highest;
$Settings=New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;
foreach($Definition in @(@('Daemon','client-daemon'),@('Web Gateway','client-web-gateway'))){$Args='-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$Root+'\\app\\dist\\deploy\\windows-start.ps1" -Component '+$Definition[1];$A=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Argument $Args;Register-ScheduledTask -TaskName ($Prefix+' '+$Definition[0]) -Action $A -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null};
$Shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($Snapshot.shortcut);$Shortcut.TargetPath="$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";$Launch="& '"+$Root.Replace("'","''")+"\\desktop\\launch.ps1'";$Shortcut.Arguments='-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Launch));$Shortcut.Save();
` : ''}
${action === 'restore' ? `
foreach($Task in $Tasks){Unregister-ScheduledTask -InputObject $Task -Confirm:$false};foreach($Row in $Snapshot.tasks){$Task=Register-ScheduledTask -TaskName $Row.name -TaskPath $Row.path -Xml $Row.xml;if($Row.active){Start-ScheduledTask -InputObject $Task}};
if($Snapshot.link){[IO.File]::WriteAllBytes($Snapshot.shortcut,[Convert]::FromBase64String($Snapshot.link))}elseif(Test-Path -LiteralPath $Snapshot.shortcut){Remove-Item -LiteralPath $Snapshot.shortcut};foreach($A in $Snapshot.acls){$Acl=Get-Acl -LiteralPath $A.path;$Before=$Acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access);$Acl.SetSecurityDescriptorSddlForm($A.sddl,[Security.AccessControl.AccessControlSections]::Access);if($Before -cne $Acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)){Set-Acl -LiteralPath $A.path -AclObject $Acl}};
` : ''}`
  const output = await successful(runCommand, powershell(), ['-NoProfile', '-NonInteractive', '-Command', script + (action === 'restore' ? `\nWrite-Output (@($Snapshot.tasks | Where-Object {$_.active}).Count -gt 0)` : '')], 60_000)
  if (action !== 'restore') return false
  if (!['True', 'False'].includes(output.trim())) throw new Error('invalid restored service activity result')
  return output.trim() === 'True'
}
