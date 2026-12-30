// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile } from 'node:fs/promises'
import { dirname,join,win32 } from 'node:path'
import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'
import { atomicRemoveIfPresent, atomicWrite } from '../../../../shared/atomic-file/atomic-file.js'
import type { InstallationBinding } from './installation.js'
import { checkBinding } from './installation.js'
export { atomicWrite } from '../../../../shared/atomic-file/atomic-file.js'

export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"
const owner = (binding: InstallationBinding) => Buffer.from(JSON.stringify({ root: binding.root, profile: binding.profile })).toString('base64')
export function windowsCommandScriptPath(binding: InstallationBinding): string {
  const name = win32.basename(binding.commandPath, '.cmd')
  return join(binding.root, 'installation', `${name}.command.ps1`)
}
export function windowsPosixCommandPath(binding: InstallationBinding): string {
  return binding.commandPath.replace(/\.cmd$/i, '')
}
const recoveryCommand = (binding: InstallationBinding) => binding.platform === 'win32'
  ? windowsCommandScriptPath(binding) : binding.commandPath
export function legacyWindowsCommandContents(binding: InstallationBinding): string {
  const name = win32.basename(binding.commandPath, '.cmd')
  return `@echo off\r\nrem icode-teams-management:${owner(binding)}\r\nsetlocal DisableDelayedExpansion\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0${name}.command.ps1" %*\r\nexit /b %errorlevel%\r\n`
}
export function commandContents(binding: InstallationBinding): string {
  if (binding.platform === 'win32') {
    const name = win32.basename(binding.commandPath, '.cmd').replaceAll("'", "''")
    const encodedRoot = Buffer.from(binding.root, 'utf8').toString('base64')
    return `@echo off\r\nrem icode-teams-management:${owner(binding)}\r\nsetlocal DisableDelayedExpansion\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop';$r=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRoot}'));$p=Join-Path $r 'installation\\${name}.command.ps1';if(!(Test-Path -LiteralPath $p)){[Console]::Error.WriteLine('Missing command script: '+$p);exit 1};$a=@([Environment]::GetCommandLineArgs()|Select-Object -Skip 8);& $p @a;if(-not $? -and $null -eq $LASTEXITCODE){exit 1};exit $LASTEXITCODE #" -- %*\r\nexit /b %errorlevel%\r\n`
  }
  if (binding.serviceManager === 'node') {
    return `#!/bin/sh\n# icode-teams-management:${owner(binding)}\nexec ${shellQuote(join(binding.root, 'installation/supervisor/launch.sh'))} "$@"\n`
  }
  return `#!/bin/sh\n# icode-teams-management:${owner(binding)}\nexec ${shellQuote(join(binding.root, 'runtime/bin/node'))} ${shellQuote(join(binding.root, 'app/dist/deploy/platform-command.js'))} ${shellQuote(binding.root)} client-cli cli/index.js --installation ${shellQuote(binding.root)} ${binding.profile} "$@"\n`
}

export function windowsPosixCommandContents(binding: InstallationBinding): string {
  const name = win32.basename(binding.commandPath, '.cmd')
  const scriptPath = win32.join(binding.root, 'installation', `${name}.command.ps1`)
  return `#!/bin/sh\n# icode-teams-management:${owner(binding)}\nexec "\${SYSTEMROOT:-\${SystemRoot:-C:\\\\Windows}}\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${shellQuote(scriptPath)} "$@"\n`
}

export function legacyWindowsCommandScriptContents(binding: InstallationBinding): string {
  const encodedRoot = Buffer.from(binding.root, 'utf8').toString('base64')
  const command = binding.serviceManager === 'node'
    ? '& "$Root\\installation\\supervisor\\launch.ps1" @args'
    : `& "$Root\\runtime\\node.exe" "$Root\\app\\dist\\deploy\\platform-command.js" $Root client-cli cli/index.js --installation $Root ${binding.profile} @args`
  return `# icode-teams-management:${owner(binding)}\r\n$ErrorActionPreference = 'Stop'\r\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\r\n$Root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRoot}'))\r\nif ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne '${binding.owner}') { throw 'management command must run as the bound Windows user' }\r\n${command}\r\nexit $LASTEXITCODE\r\n`
}

export function windowsCommandContents(binding: InstallationBinding): string {
  const encodedRoot = Buffer.from(binding.root, 'utf8').toString('base64')
  const command = binding.serviceManager === 'node'
    ? '& "$Root\\installation\\supervisor\\launch.ps1" @args'
    : `& "$Root\\runtime\\node.exe" "$Root\\app\\dist\\deploy\\platform-command.js" $Root client-cli cli/index.js --installation $Root ${binding.profile} @args`
  return `# icode-teams-management:${owner(binding)}\r\n$ErrorActionPreference = 'Stop'\r\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\r\n$Root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRoot}'))\r\nif ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne '${binding.owner}') { throw 'management command must run as the bound Windows user' }\r\n${command}\r\nif (-not $? -and $null -eq $LASTEXITCODE) { exit 1 }\r\nexit $LASTEXITCODE\r\n`
}

interface Asset { path: string; before: string | null; mode: number; after: string | null; afterMode: number }
interface Journal { schemaVersion: 1; binding: InstallationBinding; assets: Asset[] }
export async function existingFile(path: string): Promise<{ contents: string; mode: number } | undefined> {
  let info
  try { info = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error(`refusing non-file or oversized managed asset: ${path}`)
  return { contents: await readFile(path, 'utf8'), mode: info.mode & 0o777 }
}

const journalPath = (root: string, directory = join(root, 'base-previous')) => join(directory, 'management/transaction.json')
async function readJournal(root: string, directory?: string): Promise<Journal> {
  const value = JSON.parse(await readFile(journalPath(root, directory), 'utf8')) as Journal
  checkBinding(value.binding)
  if (value.schemaVersion !== 1 || value.binding.root !== root || !Array.isArray(value.assets)) throw new Error('invalid command transaction journal')
  return value
}

async function prepareAssetsImpl(binding: InstallationBinding, home: string, additional: Array<{ path: string; after: string | null; mode: number }> = [], directory?: string, migrateServiceManager = false): Promise<void> {
  checkBinding(binding)
  const metadataPath = join(binding.root, 'state/client-management.json')
  const oldBinding = await existingFile(metadataPath)
  const retiredCommands: Array<{ path: string; after: null; mode: number }> = []
  if (oldBinding) {
    const previous = checkBinding(JSON.parse(oldBinding.contents))
    if (previous.instance !== binding.instance) throw new Error('existing installation binding conflicts with candidate instance')
    if (migrateServiceManager ? previous.serviceManager !== undefined || binding.serviceManager !== 'node' : previous.serviceManager !== binding.serviceManager) {
      throw new Error('existing service manager does not match the requested installation or migration')
    }
    const extension = binding.platform === 'win32' ? '.cmd' : ''
    const renameMainCommand = binding.profile === 'test' && binding.instance === 'main'
      && binding.commandPath === join(dirname(previous.commandPath), `icode-teams-main${extension}`)
      && previous.commandPath === join(dirname(binding.commandPath), `icode-teams-test-main${extension}`)
    if (previous.platform !== binding.platform || previous.root !== binding.root || previous.profile !== binding.profile || previous.scope !== binding.scope || previous.owner !== binding.owner || previous.serviceDirectory !== binding.serviceDirectory || (previous.commandPath !== binding.commandPath && !renameMainCommand)) throw new Error('existing installation binding conflicts with candidate')
    if (renameMainCommand) {
      const previousCommand = (await existingFile(previous.commandPath))?.contents
      const validPreviousCommand = previousCommand === commandContents(previous)
        || (binding.platform === 'win32' && previousCommand === legacyWindowsCommandContents(previous))
      if (!validPreviousCommand) throw new Error('installed command ownership or contents changed')
      retiredCommands.push({ path: previous.commandPath, after: null, mode: 0o755 })
      if (binding.platform === 'win32') {
        const previousPosixPath = windowsPosixCommandPath(previous)
        const previousPosix = await existingFile(previousPosixPath)
        if (previousPosix) {
          if (previousPosix.contents !== windowsPosixCommandContents(previous)) throw new Error('POSIX command ownership changed')
          retiredCommands.push({ path: previousPosixPath, after: null, mode: 0o755 })
        }
        const previousPsPath = windowsCommandScriptPath(previous)
        const previousLegacyPsPath = previous.commandPath.replace(/\.cmd$/i, '.command.ps1')
        const expectedPs = windowsCommandContents(previous)
        const expectedLegacyPs = legacyWindowsCommandScriptContents(previous)
        let matchedPreviousPs = false
        for (const psCandidate of new Set([previousPsPath, previousLegacyPsPath])) {
          const found = await existingFile(psCandidate)
          if (!found) continue
          if (found.contents !== expectedPs && found.contents !== expectedLegacyPs) throw new Error('PowerShell command ownership changed')
          retiredCommands.push({ path: psCandidate, after: null, mode: 0o755 })
          matchedPreviousPs = true
        }
        if (!matchedPreviousPs) throw new Error('PowerShell command ownership changed')
      }
    }
  }
  if (migrateServiceManager && !oldBinding) throw new Error('migration requires an existing native service binding')
  const command = await existingFile(binding.commandPath)
  if (command && !command.contents.split(/\r?\n/).includes(`${binding.platform === 'win32' ? 'rem' : '#'} icode-teams-management:${owner(binding)}`)) throw new Error(`command belongs to another installation: ${binding.commandPath}`)
  const desired: Array<{ path: string; after: string | null; mode: number }> = [
    { path: metadataPath, after: JSON.stringify(binding, null, 2) + '\n', mode: 0o600 },
    { path: binding.commandPath, after: commandContents(binding), mode: 0o755 },
  ]
  if (binding.platform === 'win32') {
    const posixPath = windowsPosixCommandPath(binding)
    const previousPosix = await existingFile(posixPath)
    if (previousPosix && !previousPosix.contents.split(/\r?\n/).includes(`# icode-teams-management:${owner(binding)}`)) throw new Error('POSIX command belongs to another installation')
    desired.push({ path: posixPath, after: windowsPosixCommandContents(binding), mode: 0o755 })
    const psPath = windowsCommandScriptPath(binding)
    const previous = await existingFile(psPath)
    if (previous && !previous.contents.split(/\r?\n/).includes(`# icode-teams-management:${owner(binding)}`)) throw new Error('PowerShell command belongs to another installation')
    desired.push({ path: psPath, after: windowsCommandContents(binding), mode: 0o755 })
    const legacyPsPath = binding.commandPath.replace(/\.cmd$/i, '.command.ps1')
    if (legacyPsPath !== psPath) {
      const legacyPs = await existingFile(legacyPsPath)
      if (legacyPs) {
        if (!legacyPs.contents.split(/\r?\n/).includes(`# icode-teams-management:${owner(binding)}`)) throw new Error('PowerShell command belongs to another installation')
        retiredCommands.push({ path: legacyPsPath, after: null, mode: 0o755 })
      }
    }
  }
  if (binding.platform !== 'win32' && binding.scope === 'user' && !binding.instance) {
    const bin = dirname(binding.commandPath)
    const marker = '# iCode Teams command PATH'
    const block = `${marker}\nexport PATH=${shellQuote(bin)}:"$PATH"\n`
    let bashLogin = '.profile'
    for (const name of ['.bash_profile', '.bash_login']) {
      if (await existingFile(join(home, name))) { bashLogin = name; break }
    }
    for (const name of new Set(['.profile', bashLogin, '.bashrc', '.zprofile', '.zshrc'])) {
      const path = join(home, name)
      const before = await existingFile(path)
      if (before?.contents.includes(marker) && !before.contents.includes(block)) throw new Error(`conflicting managed PATH block: ${path}`)
      if (!before?.contents.includes(block)) desired.push({ path, after: `${before?.contents ?? ''}\n${block}`, mode: before?.mode ?? 0o644 })
    }
  }
  desired.push(...additional, ...retiredCommands)
  if (new Set(desired.map(item => item.path)).size !== desired.length) throw new Error('duplicate transaction asset')
  const assets: Asset[] = []
  for (const item of desired) {
    const before = await existingFile(item.path)
    assets.push({ path: item.path, before: before?.contents ?? null, mode: before?.mode ?? item.mode, after: item.after, afterMode: item.mode })
  }
  await atomicWrite(journalPath(binding.root, directory), JSON.stringify({ schemaVersion: 1, binding, assets }), 0o600)
}

async function activateAssetsImpl(root: string, directory?: string, recoveryCommandReady = false, retiredFiles: readonly string[] = []): Promise<void> {
  const journal = await readJournal(root, directory)
  for (const asset of journal.assets) {
    const current = await existingFile(asset.path)
    if (retiredFiles.includes(asset.path)) {
      if (asset.after !== null || current) throw new Error(`retired service definition changed during installation: ${asset.path}`)
      continue
    }
    if (recoveryCommandReady && asset.path === recoveryCommand(journal.binding)) {
      if (current?.contents !== asset.after || (journal.binding.platform !== 'win32' && current.mode !== asset.afterMode)) {
        throw new Error('migration recovery command changed during installation')
      }
      continue
    }
    if ((current?.contents ?? null) !== asset.before) throw new Error(`asset changed during install: ${asset.path}`)
    if (asset.after === null) { if (current) await atomicRemoveIfPresent(asset.path) }
    else await atomicWrite(asset.path, asset.after, asset.afterMode)
  }
}

async function restoreAssetsImpl(root: string, directory?: string): Promise<void> {
  const journal = await readJournal(root, directory)
  for (const asset of [...journal.assets].reverse()) {
    const current = await existingFile(asset.path)
    if ((current?.contents ?? null) === asset.before) continue
    if ((current?.contents ?? null) !== asset.after) throw new Error(`asset changed during rollback: ${asset.path}`)
    if (asset.before === null) await atomicRemoveIfPresent(asset.path)
    else await atomicWrite(asset.path, asset.before, asset.mode)
  }
}

async function removeCommandImpl(binding: InstallationBinding): Promise<void> {
  const current = await existingFile(binding.commandPath)
  const isCurrent = current?.contents === commandContents(binding)
  const isLegacy = binding.platform === 'win32' && current?.contents === legacyWindowsCommandContents(binding)
  if (!current || (!isCurrent && !isLegacy)) throw new Error('installed command ownership or contents changed')
  if (binding.platform === 'win32') {
    if (isCurrent) {
      const posixPath = windowsPosixCommandPath(binding)
      if ((await existingFile(posixPath))?.contents !== windowsPosixCommandContents(binding)) throw new Error('POSIX command ownership changed')
      const psPath = windowsCommandScriptPath(binding)
      if ((await existingFile(psPath))?.contents !== windowsCommandContents(binding)) throw new Error('PowerShell command ownership changed')
      await atomicRemoveIfPresent(posixPath)
      await atomicRemoveIfPresent(psPath)
    } else {
      const legacyPsPath = binding.commandPath.replace(/\.cmd$/i, '.command.ps1')
      const legacyPs = (await existingFile(legacyPsPath))?.contents
      if (legacyPs !== windowsCommandContents(binding) && legacyPs !== legacyWindowsCommandScriptContents(binding)) {
        throw new Error('PowerShell command ownership changed')
      }
      await atomicRemoveIfPresent(legacyPsPath)
    }
  }
  await atomicRemoveIfPresent(binding.commandPath)
}


export function prepareAssets(binding: InstallationBinding, home: string, additional: Array<{ path: string; after: string | null; mode: number }> = [], directory?: string, migrateServiceManager = false): Promise<void> {
  return observeLocal(binding.root, 'client.assets.prepare', { profile: binding.profile }, () => prepareAssetsImpl(binding, home, additional, directory, migrateServiceManager))
}
export async function activateRecoveryCommand(root: string, directory: string): Promise<void> {
  const journal = await readJournal(root, directory)
  const command = journal.assets.find(asset => asset.path === recoveryCommand(journal.binding))
  if (!command?.after || (await existingFile(command.path))?.contents !== command.before) {
    throw new Error('migration recovery command cannot be installed')
  }
  await atomicWrite(command.path, command.after, command.afterMode)
}
export async function retireServiceDefinitions(root: string, directory: string, paths: readonly string[]) {
  const journal = await readJournal(root, directory)
  for (const path of paths) {
    const asset = journal.assets.find(item => item.path === path && item.after === null)
    if (!asset) throw new Error(`missing retirement snapshot for ${path}`)
    const current = await existingFile(path)
    if (!current) continue
    if (current.contents !== asset.before || current.mode !== asset.mode) throw new Error(`service definition changed before retirement: ${path}`)
    await atomicRemoveIfPresent(path)
  }
}

export function activateAssets(root: string, directory?: string, recoveryCommandReady = false, retiredFiles: readonly string[] = []): Promise<void> {
  return observeLocal(root, 'client.assets.activate', {}, () => activateAssetsImpl(root, directory, recoveryCommandReady, retiredFiles))
}
export function restoreAssets(root: string, directory?: string): Promise<void> {
  return observeLocal(root, 'client.assets.restore', {}, () => restoreAssetsImpl(root, directory))
}
export function removeCommand(binding: InstallationBinding): Promise<void> {
  return observeLocal(binding.root, 'client.assets.remove-command', { profile: binding.profile }, () => removeCommandImpl(binding))
}
