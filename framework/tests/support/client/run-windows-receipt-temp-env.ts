// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const execFileAsync = promisify(execFile)

interface EnvProfileResource {
  slot?: string
  slug?: string
  access?: {
    ssh?: { hostAlias?: string }
    metadata?: Record<string, string>
  }
  labels?: Record<string, string>
}

interface EnvProfileDocument {
  bindings?: EnvProfileResource[]
}

export function resolveWindowsTarget(profile: EnvProfileDocument) {
  const win = (profile.bindings ?? []).find(item => item.labels?.os === 'windows' || item.slot === 'client')
  if (!win?.access?.ssh?.hostAlias) {
    throw new Error('EnvProfile missing Windows client host with access.ssh.hostAlias')
  }
  return win
}

async function main() {
  const { values } = parseArgs({
    options: {
      'env-profile': { type: 'string' },
      'ssh-config': { type: 'string' },
      'remote-dir': { type: 'string', default: 'C:\\icode-pr5-win-e2e' },
    },
  })
  const profilePath = values['env-profile']
  const sshConfigPath = values['ssh-config']
  if (!profilePath || !sshConfigPath) {
    throw new Error('Usage: run-windows-receipt-temp-env.ts --env-profile <profile.json> --ssh-config <ssh_config> [--remote-dir C:\\icode-pr5-win-e2e]')
  }
  const profile = JSON.parse(await readFile(resolve(profilePath), 'utf8')) as EnvProfileDocument
  const win = resolveWindowsTarget(profile)
  const hostAlias = win.access!.ssh!.hostAlias!
  const remoteDir = values['remote-dir'] ?? 'C:\\icode-pr5-win-e2e'
  const clientRoot = win.access?.metadata?.clientRoot ?? 'C:\\icode-teams-e2e-client'

  const runSsh = (cmd: string, timeoutMs = 240_000) => execFileAsync('ssh', [
    '-F', sshConfigPath,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    hostAlias,
    cmd,
  ], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })

  const psCommand = [
    '$ErrorActionPreference = "Stop"',
    `$root = "${remoteDir}"`,
    `Set-Location $root`,
    `$artifact = $env:ICODE_WINDOWS_INSTALLER_ARTIFACT`,
    `if (-not $artifact -or -not (Test-Path $artifact)) {`,
    `  $pin = Get-ChildItem "${clientRoot}\\installation\\executors" -Recurse -Filter artifact.json -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `  if ($pin) { $artifact = $pin.FullName }`,
    `}`,
    `if (-not $artifact -or -not (Test-Path $artifact)) { $artifact = Join-Path $root "dist\\components\\client-installer\\artifact.json" }`,
    `$env:ICODE_WINDOWS_INSTALLER_ARTIFACT = $artifact`,
    `Write-Output "[WIN_ARTIFACT] $artifact"`,
    `node engineering/testing/run-tests.mjs --focused framework/tests/system/client/windows-supervisor-receipt-recovery.test.ts`,
  ].join('; ')

  try {
    const encoded = Buffer.from(psCommand, 'utf16le').toString('base64')
    const { stdout, stderr } = await runSsh(`powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`)
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number }
    if (failed.stdout) process.stdout.write(failed.stdout)
    if (failed.stderr) process.stderr.write(failed.stderr)
    process.exitCode = typeof failed.code === 'number' && failed.code !== 0 ? failed.code : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
