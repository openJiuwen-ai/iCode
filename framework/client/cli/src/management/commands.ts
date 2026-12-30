// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { startInstalledClient } from '../../../installation/src/startup.js'
import type { StartupProgressListener } from '../../../installation/src/startup-update.js'
import { openBrowser } from './browser.js'
import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { windowsSystemRoot } from '../../../../shared/file-lock/file-lock.js'
import { CliRegistry, CliUsageError } from '../registry.js'
import { canonicalInstallationRoot, loadInstallation, parseClientEnvironment } from '../../../installation/src/management/installation.js'
import type { ClientStatus } from '../../../installation/src/management/lifecycle.js'
import { clientPortsAreStopped, executeManagement, withManagementObserver } from '../../../installation/src/management/execute.js'
import { acquireManagementLock, acquireStartupCommandLock } from '../../../installation/src/management/lock.js'
import { accountOAuthCallbackPort, accountOAuthCallbackPortKey } from '../../../../shared/plugin-contracts/account-oauth.js'
import { sshShareCommand } from './ssh-share.js'

export function registerManagementCommands(registry: CliRegistry, root: string, profile: string, options: { progress?: StartupProgressListener; open?: typeof openBrowser } = {}): void {
  registry.register({ definition: {
    path: ['share'], description: 'Show the Linux share link or generate a PowerShell SSH command',
    arguments: [
      { name: 'action', type: 'string', description: 'start, stop, ssh, or ssh-url', required: false },
      { name: 'target', type: 'string', description: 'SSH host or user@host for the ssh action', required: false },
    ],
    options: [
      { name: 'ssh-port', type: 'integer', description: 'Override the SSH port for the ssh action' },
      { name: 'container', type: 'string', description: 'Run the share-link lookup inside this Docker container on the SSH host' },
    ],
  }, async execute(values) {
    const action = values.action
    if (action !== undefined && action !== 'start' && action !== 'stop' && action !== 'ssh' && action !== 'ssh-url') throw new CliUsageError('share action must be start, stop, ssh, or ssh-url')
    if (action !== 'ssh' && (values.target !== undefined || values['ssh-port'] !== undefined || values.container !== undefined)) throw new CliUsageError('SSH parameters require the share ssh action')
    const mutation = action === 'start' || action === 'stop'
    return observeLocal(root, 'client.share', { action: action ?? 'status', profile }, async () => {
      const release = await acquireManagementLock(root)
      try {
        const installation = await loadInstallation(root, profile)
        if (installation.binding.platform !== 'linux') throw new CliUsageError('LAN share is supported on Linux only')
        const contents = await readFile(join(root, 'state/client.env'), 'utf8')
        const environment = parseClientEnvironment(contents)
        const credential = environment.ICODE_LOCAL_CREDENTIAL
        if (!credential) throw new Error('local credential is required')
        const response = await fetch(`http://127.0.0.1:${installation.ports.gateway}/api/supervision/share`, {
          method: mutation ? 'POST' : 'GET', headers: { authorization: `Bearer ${credential}`, ...(mutation ? { 'content-type': 'application/json' } : {}) },
          ...(mutation ? { body: JSON.stringify({ action }) } : {}), signal: AbortSignal.timeout(10_000),
        })
        const result = await response.json() as { enabled?: boolean; token?: string | null; port?: number; addresses?: string[]; error?: string }
        if (!response.ok) throw new Error(result.error ?? `LAN share request failed (${response.status})`)
        if (typeof result.enabled !== 'boolean' || !Number.isInteger(result.port) || !Array.isArray(result.addresses)) throw new Error('invalid LAN share response')
        if (action === 'ssh' || action === 'ssh-url') {
          if (!result.enabled) throw new CliUsageError('LAN share is closed; run share start')
          if (typeof result.port !== 'number' || result.port < 1 || result.port > 65535 || typeof result.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.token)) throw new Error('invalid SSH share endpoint')
          if (action === 'ssh-url') return { exitCode: 0, value: `http://127.0.0.1:${result.port}/s/${result.token}` }
          const callbackPort = accountOAuthCallbackPort(environment[accountOAuthCallbackPortKey], { ...installation.ports, share: result.port })
          if (callbackPort === undefined) throw new CliUsageError(`configure ${accountOAuthCallbackPortKey} in state/client.env and restart this installation`)
          if (!await clientPortsAreStopped(root, { oauthCallback: callbackPort })) throw new CliUsageError(`OAuth callback port 127.0.0.1:${callbackPort} is already listening; finish or cancel any active login, or configure a free ${accountOAuthCallbackPortKey} and restart`)
          return { exitCode: 0, value: sshShareCommand({
            target: values.target, sshPort: values['ssh-port'], container: values.container,
            commandPath: installation.binding.commandPath, webPort: result.port, callbackPort,
          }) }
        }
        const urls = result.enabled && result.token ? result.addresses.map(address => `http://${address}:${result.port}/s/${result.token}`) : []
        return { exitCode: 0, value: result.enabled ? urls.length ? urls.join('\n') : '局域网共享已开启，但当前没有可用的局域网 IPv4 地址' : '局域网共享已关闭' }
      } finally { await release() }
    })
  } })
  registry.register({ definition: {
    path: ['uninstall'],
    description: 'Uninstall this installation using its standalone native uninstall script',
    options: [
      { name: 'purge', type: 'boolean', description: 'Remove Teams data and state (Chrys is retained if present)' },
      { name: 'force', type: 'boolean', description: 'Force OS-native cleanup when the installation is damaged' },
    ],
  }, async execute(values) {
    const scriptName = process.platform === 'win32' ? 'uninstall.ps1' : 'uninstall.sh'
    const scriptPath = join(root, scriptName)
    let info
    try { info = await lstat(scriptPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`uninstall script is missing at ${scriptPath}; download ${scriptName} from your Control server and run it with ${process.platform === 'win32' ? `-Root "${root}" -Force` : `--root "${root}" --force`}`)
      }
      throw error
    }
    if (!info.isFile()) throw new Error(`refusing non-file uninstall script: ${scriptPath}`)
    const purge = values.purge === true
    const force = values.force === true
    if (process.platform === 'win32') {
      const powershell = join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe')
      const rel = relative(resolve(root), resolve(process.execPath))
      const runningFromRoot = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      if (runningFromRoot) {
        const detachedScript = join(tmpdir(), `icode-teams-uninstall-${randomUUID()}.ps1`)
        await copyFile(scriptPath, detachedScript)
        const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
        const switches = [purge ? '-Purge' : '', force ? '-Force' : ''].filter(Boolean).join(' ')
        const runner = `$ErrorActionPreference='Stop'; $Temp=${literal(detachedScript)}; try { $deadline=(Get-Date).AddSeconds(10); while((Get-Date) -lt $deadline){ if(!(Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue)){ break }; Start-Sleep -Milliseconds 100 }; Set-Location -LiteralPath ([IO.Path]::GetTempPath()); & $Temp -Root ${literal(root)} -Profile ${literal(profile)} ${switches} } finally { if(Test-Path -LiteralPath $Temp){ Remove-Item -LiteralPath $Temp -Force -ErrorAction SilentlyContinue } }`
        const encoded = Buffer.from(runner, 'utf16le').toString('base64')
        const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
          cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true,
        })
        child.unref()
        return { exitCode: 0, value: `Uninstall started in background for ${root}.` }
      }
      const args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Root', root, '-Profile', profile]
      if (purge) args.push('-Purge')
      if (force) args.push('-Force')
      const result = spawnSync(powershell, args, { cwd: tmpdir(), stdio: 'inherit' })
      if (result.error) throw result.error
      return { exitCode: result.status ?? 1, value: undefined }
    }
    const args = [scriptPath, '--root', root, '--profile', profile]
    if (purge) args.push('--purge')
    if (force) args.push('--force')
    const result = spawnSync('sh', args, { cwd: tmpdir(), stdio: 'inherit' })
    if (result.error) throw result.error
    return { exitCode: result.status ?? 1, value: undefined }
  } })
  registry.register({ definition: { path: ['open'], description: 'Start this client and open its Web UI' }, async execute() {
    const result = await registry.run(['start'], profile === 'test' ? 'icode-teams-test' : 'icode-teams')
    if (result.exitCode !== 0) return result
    await observeLocal(root, 'client.browser.open', { profile }, () => (options.open ?? openBrowser)((result.value as ClientStatus).url))
    return result
  } })
  for (const action of ['start', 'stop', 'restart', 'status'] as const) {
    registry.register({ definition: { path: [action], description: `${action} this installation's client services` }, async execute() {
      if (action === 'start' || action === 'restart') return { exitCode: 0, value: await startInstalledClient(root, profile, action === 'restart', { progress: options.progress ?? (value => { process.stderr.write(`client startup: ${value.phase}\n`) }) }) }
      await canonicalInstallationRoot(root, profile)
      return observeLocal(root, 'client.management.dispatch', { action, profile }, async () => {
        const releaseStartup = action === 'stop' ? await acquireStartupCommandLock(root) : undefined
        try {
          const release = await acquireManagementLock(root)
          try {
            for (const marker of ['base-install.pending', 'state/client-management.pending']) {
              try { await readFile(join(root, marker)); throw new Error(`installation transaction is pending: ${marker}`) }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
            }
            const installation = await loadInstallation(root, profile)
            const result = await withManagementObserver(installation, () => executeManagement(installation, action, { journalDirectory: join(root, 'logs/operations') }))
            return { exitCode: action === 'status' && !(result as ClientStatus).healthy ? 1 : 0, value: result }
          } finally { await release() }
        } finally { await releaseStartup?.() }
      })
    } })
  }
}
