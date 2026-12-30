// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { link, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { activePlatformComponent } from './platform-component-store.js'
import { checkBinding, loadInstallation, type InstallationBinding } from './management/installation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { UpdateDownloads } from '../../updates/src/update-downloads.js'
import { windowsSystemRoot } from '../../../shared/file-lock/file-lock.js'
import { commitInstallationJson } from '../../updates/src/installation-state.js'
import { runCommand, successful } from './management/process.js'
import { assertNoOtherNodeInstallerJob, launchNodeInstallerJob, nodeInstallerJobActive } from './node-installer-job.js'
import { querySupervisor, readSupervisorProgram, setSupervisorProgram, startNodeSupervisor } from './management/node-supervisor.js'
import { darwinRunnerBinary, executorDirectory, linuxRunnerBinary, PinnedInstallerIntegrityError, stageInstallerMaterial, verifyPinnedInstaller } from './installer-material.js'
import { assertRealDirectoryChainOrMissing, assertRealDirectoryOrMissing, atomicRemoveIfPresent, atomicRename, atomicWrite, cleanupStagingPath, ensureRealDirectoryChain, serializeImmutablePath, writeImmutableFile } from '../../../shared/atomic-file/atomic-file.js'

export { installerProgramFiles, PinnedInstallerIntegrityError, verifyPinnedInstaller } from './installer-material.js'

const exec = promisify(execFile)
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const jobLabel = (root: string, id: string) => `icode-teams-install-${digest(Buffer.from(root)).slice(0, 16)}-${id.slice(0, 16)}`

export async function secureInstallerDirectory(root: string, expectedOwner?: string) {
  const directory = join(root, 'installation')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('installer directory must not be redirected')
  if (process.platform !== 'win32') return
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const script = `$ErrorActionPreference='Stop';$Path=${literal(directory)};$Owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
${expectedOwner ? `if($Owner -cne ${literal(expectedOwner)}){throw 'installer directory belongs to another Windows user'};` : ''}
$Acl=[IO.Directory]::GetAccessControl($Path);$Expected=@('S-1-5-18','S-1-5-32-544',$Owner);$Rules=@($Acl.Access);$Sids=@($Rules|ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value});
$Protected=$Acl.AreAccessRulesProtected -and $Rules.Count -eq 3 -and @($Expected|Where-Object {$_ -notin $Sids}).Count -eq 0;
foreach($Rule in $Rules){if($Rule.AccessControlType -ne 'Allow' -or $Rule.FileSystemRights -ne 'FullControl' -or $Rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $Rule.PropagationFlags -ne 'None' -or $Rule.IsInherited){$Protected=$false}};
if(!$Protected){$Desired=[Security.AccessControl.DirectorySecurity]::new();$Desired.SetAccessRuleProtection($true,$false);foreach($Sid in $Expected){$Desired.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($Sid),'FullControl','ContainerInherit, ObjectInherit','None','Allow'))};[IO.Directory]::SetAccessControl($Path,$Desired)};`
  await exec(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true })
}

export function fullInstallerJob(binding: InstallationBinding, id: string, reference: { sha256: string; nodeSha256: string }) {
  checkBinding(binding)
  if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(reference.sha256) || !/^[a-f0-9]{64}$/.test(reference.nodeSha256)) throw new Error('invalid full installer job identity')
  const label = jobLabel(binding.root, id), directory = executorDirectory(binding.root, reference)
  const node = join(directory, binding.platform === 'win32' ? 'node.exe' : 'node'), entry = join(directory, 'deploy/client-update.js')
  const args = [entry, 'full', binding.root, id]
  const quote = (v: string) => '"' + v.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$') + '"'
  const xml = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const file = binding.platform === 'win32' ? undefined : join(binding.serviceDirectory, label + (binding.platform === 'linux' ? '.service' : '.plist'))
  const contents = binding.platform === 'linux'
    ? `[Unit]\nDescription=iCode Teams installation recovery ${id}\n[Service]\nType=exec\nExecStart=${[node, ...args].map(quote).join(' ')}\nRestart=on-failure\nRestartSec=2\n[Install]\nWantedBy=default.target\n`
    : `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${[node, ...args].map(v => `<string>${xml(v)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>`
  return { label, node, entry, args, file, contents }
}

export function fullInstallerJobReference(binding: InstallationBinding, contents: string) {
  const id = (binding.platform === 'linux' ? /Description=iCode Teams installation recovery ([a-f0-9]{64})\n/ : /<string>([a-f0-9]{64})<\/string>/).exec(contents)?.[1]
  const hashes = [...contents.matchAll(/installation\/executors\/([a-f0-9]{64})-([a-f0-9]{64})\//g)]
  if (!id || !hashes.length) throw new Error('invalid installer recovery definition')
  for (const match of hashes) {
    const reference = { sha256: match[1]!, nodeSha256: match[2]! }, job = fullInstallerJob(binding, id, reference)
    if (contents === job.contents) return { id, reference, job }
  }
  throw new Error('installer recovery entry ownership changed')
}

export async function retireAbandonedFullInstallerJobs(binding: InstallationBinding, currentId: string) {
  if (binding.serviceManager === 'node') return assertNoOtherNodeInstallerJob(binding.root, currentId)
  const prefix = jobLabel(binding.root, currentId).slice(0, -16)
  if (binding.platform !== 'win32') {
    const suffix = binding.platform === 'linux' ? '.service' : '.plist'
    for (const entry of await readdir(binding.serviceDirectory, { withFileTypes: true })) {
      if (!entry.name.startsWith(prefix) || !entry.name.endsWith(suffix)) continue
      if (!entry.isFile()) throw new Error('redirected installer recovery definition')
      const owned = fullInstallerJobReference(binding, await readFile(join(binding.serviceDirectory, entry.name), 'utf8'))
      if (entry.name !== owned.job.label + suffix) throw new Error('installer recovery label differs')
      if (owned.id !== currentId) await retireFullInstallerJob(binding, owned.id, owned.reference, true)
    }
  } else {
    const literal = (v: string) => `'${v.replaceAll("'", "''")}'`
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(Get-ScheduledTask | Where-Object {$_.TaskName.StartsWith(${literal(prefix)})} | ForEach-Object { if(@($_.Actions).Count -ne 1){throw 'installer action ownership changed'}; @{name=$_.TaskName;node=$_.Actions[0].Execute;args=$_.Actions[0].Arguments} }) | ConvertTo-Json -Compress`
    const { stdout } = await exec(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true })
    const value = stdout.trim() ? JSON.parse(stdout) : []
    for (const task of Array.isArray(value) ? value : [value]) {
      if (!task.args.includes(' "full" ')) continue
      const id = /"([a-f0-9]{64})"$/.exec(task.args)?.[1]
      const hashes = /installation[\\/]executors[\\/]([a-f0-9]{64})-([a-f0-9]{64})[\\/]node\.exe$/.exec(task.node)
      if (!id || !hashes) throw new Error('invalid installer recovery task')
      const reference = { sha256: hashes[1]!, nodeSha256: hashes[2]! }, job = fullInstallerJob(binding, id, reference)
      if (task.name !== job.label || task.node !== job.node || task.args !== job.args.map(v => '"' + v.replaceAll('"', '\\"') + '"').join(' ')) throw new Error('installer recovery task ownership changed')
      if (id !== currentId) await retireFullInstallerJob(binding, id, reference, true)
    }
  }
}

export async function retireFullInstallerJob(binding: InstallationBinding, id: string, reference: { sha256: string; nodeSha256: string }, stop = false) {
  if (binding.serviceManager === 'node') {
    if (stop && await nodeInstallerJobActive(binding.root, id)) throw new Error('local installer job is still running')
    return
  }
  const job = fullInstallerJob(binding, id, reference)
  if (job.file) {
    let contents: string
    try { contents = await readFile(job.file, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (contents !== job.contents) throw new Error('installer recovery entry belongs to another program')
    if (binding.platform === 'linux') await exec('systemctl', [...(binding.scope === 'user' ? ['--user'] : []), 'disable', ...(stop ? ['--now'] : []), job.label + '.service'], { timeout: 15_000 })
    else if (stop && await installerJobActive(binding.root, id, reference, binding)) await exec('/bin/launchctl', ['bootout', `gui/${binding.owner}/${job.label}`], { timeout: 15_000 })
    await rm(job.file)
    if (binding.platform === 'linux') await exec('systemctl', [...(binding.scope === 'user' ? ['--user'] : []), 'daemon-reload'], { timeout: 15_000 })
  } else {
    await retireInstallerTask(binding.root, id, reference, stop)
  }
}

export async function retireInstallerTask(root: string, id: string, reference: { sha256: string; nodeSha256: string }, stop = false, online = false) {
  if (process.platform !== 'win32') return
  if (online) {
    const binding = checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
    if (binding.root !== root) throw new Error('installer task binding belongs to another root')
    if (binding.serviceManager === 'node') return
  }
  if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(reference.sha256) || !/^[a-f0-9]{64}$/.test(reference.nodeSha256)) throw new Error('invalid installer task reference')
  const directory = executorDirectory(root, reference), node = join(directory, 'node.exe'), entry = join(directory, 'deploy/client-update.js')
  const literal = (v: string) => `'${v.replaceAll("'", "''")}'`
  const allowed = ['apply', 'recover', 'full'].map(action => literal([entry, action, root, id].map(v => '"' + v.replaceAll('"', '\\"') + '"').join(' '))).join(',')
  const taskName = literal(jobLabel(root, id))
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $t=@(Get-ScheduledTask | Where-Object {$_.TaskName -eq ${taskName}}); if($t.Count -gt 1){throw 'installer task identity conflict'}; if($t.Count -eq 1){$p=$t[0].Principal.UserId; if(!$p.StartsWith('S-1-')){$p=([Security.Principal.NTAccount]$p).Translate([Security.Principal.SecurityIdentifier]).Value}; if($p -cne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or @($t[0].Actions).Count -ne 1 -or $t[0].Actions[0].Execute -cne ${literal(node)} -or @(${allowed}) -cnotcontains $t[0].Actions[0].Arguments){throw 'installer task ownership changed'}; ${stop ? 'Stop-ScheduledTask -InputObject $t[0]; $deadline=(Get-Date).AddSeconds(15); while((Get-ScheduledTask -TaskName $t[0].TaskName).State -eq 4){if((Get-Date) -gt $deadline){throw \'installer task did not stop\'}; Start-Sleep -Milliseconds 100};' : ''} try{Unregister-ScheduledTask -InputObject $t[0] -Confirm:$false}catch{if($_.CategoryInfo.Category -ne 'ObjectNotFound' -or @(Get-ScheduledTask | Where-Object {$_.TaskName -eq ${taskName}}).Count -ne 0){throw}}}`
  await exec(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true })
}

export async function installerJobActive(root: string, id: string, reference: { sha256: string; nodeSha256: string }, bootstrapBinding?: InstallationBinding) {
  const installation = bootstrapBinding ? { binding: checkBinding(bootstrapBinding) } : await loadInstallation(root, checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))).profile)
  if (installation.binding.root !== root) throw new Error('installer binding belongs to another root')
  if (!/^[a-f0-9]{64}$/.test(reference.sha256) || !/^[a-f0-9]{64}$/.test(reference.nodeSha256)) throw new Error('invalid installer job reference')
  if (installation.binding.serviceManager === 'node') return nodeInstallerJobActive(root, id)
  const directory = executorDirectory(root, reference)
  const pinned = { node: join(directory, process.platform === 'win32' ? 'node.exe' : 'node'), entry: join(directory, 'deploy/client-update.js') }
  const label = jobLabel(root, id)
  if (process.platform === 'linux') {
    const result = await runCommand('systemctl', [...(installation.binding.scope === 'user' ? ['--user'] : []), 'show', label + '.service', '--no-pager', '--property=LoadState,ActiveState,ExecStart'])
    const fields = Object.fromEntries(result.stdout.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    if (fields.LoadState === 'not-found' && fields.ActiveState === 'inactive') return false
    if (result.code || fields.LoadState !== 'loaded' || !fields.ExecStart?.includes(pinned.node) || !fields.ExecStart.includes(pinned.entry) || !fields.ExecStart.includes(id)) throw new Error('installer service ownership could not be verified')
    return ['active', 'activating', 'deactivating'].includes(fields.ActiveState)
  }
  if (process.platform === 'darwin') {
    const result = await runCommand('/bin/launchctl', ['print', `gui/${installation.binding.owner}/${label}`])
    if (result.code === 113 && /Could not find service/.test(result.stderr)) return false
    if (result.code || !result.stdout.includes(pinned.node) || !result.stdout.includes(pinned.entry) || !result.stdout.includes(id)) throw new Error('installer launchd ownership could not be verified')
    if (/state = running/.test(result.stdout)) return true
    await successful(runCommand, '/bin/launchctl', ['bootout', `gui/${installation.binding.owner}/${label}`])
    return false
  }
  if (process.platform === 'win32') {
    const literal = (v: string) => `'${v.replaceAll("'", "''")}'`
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $t=@(Get-ScheduledTask | Where-Object {$_.TaskName -eq ${literal(label)}}); if($t.Count -eq 0){'null'}elseif($t.Count -ne 1){throw 'installer task identity conflict'}else{$t | Select-Object State,@{n='Executable';e={$_.Actions.Execute}},@{n='Arguments';e={$_.Actions.Arguments}} | ConvertTo-Json -Compress}`
    const output = await successful(runCommand, join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], 30_000)
    const task = JSON.parse(output) as { State: number; Executable: string; Arguments: string } | null
    if (!task) return false
    if (task.Executable !== pinned.node || !task.Arguments.includes(pinned.entry) || !task.Arguments.includes(id)) throw new Error('installer task ownership could not be verified')
    return task.State === 4 || task.State === 2
  }
  throw new Error('unsupported installer supervision platform')
}

export function canHardlinkExecutorNode(
  platform: NodeJS.Platform,
  serviceManager: InstallationBinding['serviceManager'] | undefined,
  sourceStat: { isFile(): boolean; dev: number | bigint },
  targetDirStat: { dev: number | bigint },
  withinInstallRoot = true,
): boolean {
  if (!withinInstallRoot) return false
  if (platform === 'win32' && serviceManager !== 'node') return false
  return sourceStat.isFile() && sourceStat.dev === targetDirStat.dev
}

export async function deduplicateStagedRuntimeNode(
  root: string,
  stagedRuntimeNode: string,
  pinnedNode: string,
  serviceManager?: InstallationBinding['serviceManager'],
): Promise<boolean> {
  const [stagedStat, pinnedStat, canonicalRoot, canonicalStaged, canonicalPinned] = await Promise.all([
    lstat(stagedRuntimeNode, { bigint: true }),
    lstat(pinnedNode, { bigint: true }),
    realpath(root),
    realpath(stagedRuntimeNode),
    realpath(pinnedNode),
  ])
  if (stagedStat.ino === pinnedStat.ino && stagedStat.dev === pinnedStat.dev) return true
  const insideRoot = (target: string) => {
    const rel = relative(canonicalRoot, target)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  if (!canHardlinkExecutorNode(process.platform, serviceManager, pinnedStat, stagedStat, insideRoot(canonicalStaged) && insideRoot(canonicalPinned))) {
    return false
  }
  const replacement = `${stagedRuntimeNode}.${randomUUID()}.tmp`
  let primaryError: unknown
  try {
    await link(pinnedNode, replacement)
    await atomicRename(replacement, stagedRuntimeNode)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await cleanupStagingPath(replacement, primaryError)
  }
  return true
}

async function copyInstallerDirectoryImmutable(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  const deferredMarkers: Array<{ src: string; dst: string; mode: number }> = []
  const walk = async (src: string, dst: string) => {
    const entries = await readdir(src, { withFileTypes: true })
    for (const entry of entries) {
      const srcPath = join(src, entry.name)
      const dstPath = join(dst, entry.name)
      if (entry.isSymbolicLink()) throw new PinnedInstallerIntegrityError('pinned installer source must not contain symlinks')
      if (entry.isDirectory()) {
        await assertRealDirectoryOrMissing(dstPath, 'pinned installer subdirectory')
        await mkdir(dstPath, { recursive: true, mode: 0o700 })
        await walk(srcPath, dstPath)
      } else if (entry.isFile()) {
        const info = await lstat(srcPath)
        const mode = (info.mode & 0o111) ? 0o700 : 0o600
        if (src === sourceDir && (entry.name === 'artifact.envelope.json' || entry.name === 'artifact.json')) {
          deferredMarkers.push({ src: srcPath, dst: dstPath, mode })
        } else {
          await writeImmutableFile(dstPath, await readFile(srcPath), mode)
        }
      } else {
        throw new PinnedInstallerIntegrityError(`unsupported installer entry: ${entry.name}`)
      }
    }
  }
  await walk(sourceDir, targetDir)
  for (const marker of deferredMarkers) {
    await atomicWrite(marker.dst, await readFile(marker.src), marker.mode)
  }
}

export async function pinInstaller(
  root: string,
  program?: ReleaseManifest,
  artifactUrl?: string,
  signal?: AbortSignal,
  options: { repair?: boolean; artifactFile?: string; serviceManager?: InstallationBinding['serviceManager']; nodeSource?: string } = {},
) {
  signal?.throwIfAborted()
  const selected = program ?? await activePlatformComponent(join(root, 'state'), 'client-installer')
  if (selected.componentId !== 'client-installer') throw new Error('execution program is not an installer')
  await secureInstallerDirectory(root)
  const runtimeSource = options.nodeSource ?? process.execPath
  const expected = { sha256: selected.sha256, nodeSha256: digest(await readFile(process.execPath)) }
  if (options.nodeSource && digest(await readFile(runtimeSource)) !== expected.nodeSha256) {
    throw new PinnedInstallerIntegrityError('pinned installer runtime source differs from the verified running runtime')
  }
  const directory = executorDirectory(root, expected)
  const node = join(directory, process.platform === 'win32' ? 'node.exe' : 'node')
  await serializeImmutablePath(directory, async () => {
    await assertRealDirectoryChainOrMissing(root, directory, 'pinned installer directory')
    let existing: string | undefined
    try { existing = await readFile(join(directory, 'executor.json'), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (existing && options.repair && program) {
      try { await verifyPinnedInstaller(root, expected) }
      catch (error) {
        if (!(error instanceof PinnedInstallerIntegrityError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const archive = join(root, 'installation/executor-archive', randomUUID())
        await mkdir(join(archive, '..'), { recursive: true, mode: 0o700 })
        await atomicRename(directory, archive)
        existing = undefined
      }
    }
    if (!existing) {
      await ensureRealDirectoryChain(root, directory, 'pinned installer directory', 0o700)
      if (program) {
        if (!artifactUrl && !options.artifactFile) throw new Error('installer program has no authenticated download capability')
        const bytes = await readFile(options.artifactFile ?? await new UpdateDownloads(join(root, 'state')).downloadFile({ ...program, artifact: artifactUrl! }, signal))
        if (digest(bytes) !== expected.sha256 || bytes.length !== program.size) throw new PinnedInstallerIntegrityError('installer program material differs from the frozen release')
        if (JSON.parse(bytes.toString()).version !== program.version) throw new PinnedInstallerIntegrityError('installer program version differs from the frozen release')
        signal?.throwIfAborted()
        await stageInstallerMaterial(directory, bytes, { signal })
      } else {
        const active = await activePlatformComponent(join(root, 'state'), 'client-installer')
        await copyInstallerDirectoryImmutable(active.directory, directory)
      }
      const destinationNode = join(directory, process.platform === 'win32' ? 'node.exe' : 'node')
      let nodeValid = false
      let nodeExists = false
      try {
        const nodeInfo = await lstat(destinationNode)
        if (nodeInfo.isSymbolicLink() || !nodeInfo.isFile()) {
          throw new PinnedInstallerIntegrityError('pinned installer runtime must be a regular file')
        }
        nodeExists = true
        nodeValid = digest(await readFile(destinationNode)) === expected.nodeSha256
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (!nodeValid) {
        const [sourceStat, targetDirStat, canonicalRoot, canonicalSource] = await Promise.all([
          lstat(runtimeSource, { bigint: true }),
          lstat(directory, { bigint: true }),
          realpath(root),
          realpath(runtimeSource),
        ])
        const relSource = relative(canonicalRoot, canonicalSource)
        const withinInstallRoot = relSource !== '' && relSource !== '..' && !relSource.startsWith(`..${sep}`) && !isAbsolute(relSource)
        if (canHardlinkExecutorNode(process.platform, options.serviceManager, sourceStat, targetDirStat, withinInstallRoot)) {
          if (nodeExists) await atomicRemoveIfPresent(destinationNode)
          try { await link(runtimeSource, destinationNode) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        } else {
          await writeImmutableFile(destinationNode, await readFile(runtimeSource), 0o700)
        }
      }
      await commitInstallationJson(join(directory, 'executor.json'), expected)
    }
  })
  const verified = await verifyPinnedInstaller(root, expected)
  if (program && (verified.size !== program.size || verified.version !== program.version)) {
    throw new PinnedInstallerIntegrityError('cached installer material differs from the frozen release')
  }
  return { ...expected, directory, node, entry: join(directory, 'deploy', 'client-update.js') }
}

async function hasInstalledNodeSupervisor(binding: InstallationBinding) {
  let content: string
  try { content = await readFile(join(binding.root, 'state/client-management.json'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  const installed = checkBinding(JSON.parse(content))
  if (installed.root !== binding.root || installed.profile !== binding.profile || installed.instance !== binding.instance ||
    installed.platform !== binding.platform) throw new Error('installed supervisor binding belongs to another installation')
  return installed.serviceManager === 'node'
}

export async function assertNodeSupervisorProgram(directory: string, platform: InstallationBinding['platform'], arch: string = process.arch) {
  const runner = platform === 'win32' ? 'deploy/windows-managed-service.ps1'
    : platform === 'darwin' ? darwinRunnerBinary(arch) : linuxRunnerBinary(arch)
  if (!(await lstat(join(directory, 'deploy/user-supervisor.js'))).isFile() || !(await lstat(join(directory, runner))).isFile()) {
    throw new Error('the selected Installer does not contain the Node service manager')
  }
}

export async function launchInstaller(root: string, id: string, action: 'apply' | 'recover' | 'full', reference: { sha256: string; nodeSha256: string }, bootstrapBinding?: InstallationBinding) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid installer invocation target')
  const installation = bootstrapBinding ? { binding: checkBinding(bootstrapBinding) } : await loadInstallation(root, checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8'))).profile)
  if (installation.binding.root !== root) throw new Error('installer binding belongs to another root')
  const pinned = await verifyPinnedInstaller(root, reference)
  if (await installerJobActive(root, id, reference, bootstrapBinding)) return
  const args = [pinned.entry, action, root, id]
  if (installation.binding.serviceManager === 'node') {
    await assertNodeSupervisorProgram(pinned.directory, installation.binding.platform)
    if (action === 'full') {
      return launchNodeInstallerJob(root, id, pinned.node, args, async () => {
        if (!await readSupervisorProgram(root) || !await hasInstalledNodeSupervisor(installation.binding)) {
          await setSupervisorProgram(installation.binding, reference)
        }
      })
    }
    const program = await readSupervisorProgram(root)
    if (!program) throw new Error('Teams supervisor program was not installed')
    await verifyPinnedInstaller(root, program)
    await startNodeSupervisor(installation.binding, program)
    const accepted = await querySupervisor(installation.binding, { action: 'install', job: action, id, executor: reference })
    if (accepted !== true) throw new Error('Teams supervisor did not accept the installer job')
    return
  }
  const label = jobLabel(root, id)
  const durable = bootstrapBinding && fullInstallerJob(bootstrapBinding, id, reference)
  if (durable?.file) {
    let existing: string | undefined
    try { existing = await readFile(durable.file, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (existing !== undefined && existing !== durable.contents) throw new Error('installer recovery entry belongs to another program')
    await atomicWrite(durable.file, durable.contents, 0o600)
  }
  if (process.platform === 'linux') {
    const scope = installation.binding.scope === 'user' ? ['--user'] : []
    if (durable) {
      await exec('systemctl', [...scope, 'daemon-reload'], { timeout: 15_000 })
      await exec('systemctl', [...scope, '--no-block', 'enable', '--now', label + '.service'], { timeout: 15_000 })
    } else await exec('systemd-run', [...scope, '--collect', '--no-block', '--unit', label, '--property=Type=exec', '--', pinned.node, ...args], { timeout: 15_000 })
  } else if (process.platform === 'darwin') {
    const file = durable?.file ?? join(pinned.directory, `${label}.plist`)
    const xml = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
    if (!durable) await writeFile(file, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${[pinned.node, ...args].map(v => `<string>${xml(v)}</string>`).join('')}</array><key>RunAtLoad</key><true/></dict></plist>`, { mode: 0o600, flush: true })
    await exec('/bin/launchctl', ['bootstrap', `gui/${installation.binding.owner}`, file], { timeout: 15_000 })
  } else if (process.platform === 'win32') {
    const literal = (v: string) => `'${v.replaceAll("'", "''")}'`
    const commandArgs = (durable?.args ?? args).map(v => '"' + v.replaceAll('"', '\\"') + '"').join(' ')
    const triggers = durable ? `$t=New-ScheduledTaskTrigger -AtLogOn -User ${literal(installation.binding.owner)}; $s=New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero);` : ''
    const script = `$ErrorActionPreference='Stop'; $a=New-ScheduledTaskAction -Execute ${literal(pinned.node)} -Argument ${literal(commandArgs)}; $p=New-ScheduledTaskPrincipal -UserId ${literal(installation.binding.owner)} -LogonType Interactive -RunLevel Highest; ${triggers} Register-ScheduledTask -TaskName ${literal(label)} -Action $a -Principal $p ${durable ? '-Trigger $t -Settings $s ' : ''}-Force | Out-Null; Start-ScheduledTask -TaskName ${literal(label)}`
    await exec(join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true })
  } else throw new Error('unsupported installer execution platform')
}
