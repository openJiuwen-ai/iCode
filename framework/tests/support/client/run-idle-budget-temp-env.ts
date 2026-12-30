// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const execFileAsync = promisify(execFile)

interface EnvProfileResource {
  slot?: string
  slug?: string
  access?: {
    url?: string
    ssh?: { hostAlias?: string; hostname?: string; userHint?: string }
    metadata?: Record<string, string>
  }
  labels?: Record<string, string>
}

interface EnvProfileDocument {
  bindings?: EnvProfileResource[]
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.close(error => error ? reject(error) : resolvePort(address.port))
    })
  })
}

async function waitForHttp(url: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'unreachable'
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      if (resp.ok) return
      lastError = `HTTP ${resp.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  throw new Error(`SSH tunnel target ${url} did not become reachable: ${lastError}`)
}

export function resolveIdleTarget(profile: EnvProfileDocument, targetOs: string) {
  const resources = profile.bindings ?? []
  const clientRes = resources.find(r => r.labels?.os === targetOs)
    ?? resources.find(r => r.slot === 'client')
    ?? resources.find(r => r.slot === 'server')
  if (!clientRes?.access?.ssh?.hostAlias) {
    throw new Error(`EnvProfile missing target host (${targetOs}) with access.ssh.hostAlias`)
  }
  return clientRes
}

async function main() {
  const { values } = parseArgs({
    options: {
      'env-profile': { type: 'string' },
      'ssh-config': { type: 'string' },
      target: { type: 'string', default: 'windows' },
      'idle-ms': { type: 'string', default: '60000' },
      'warmup-ms': { type: 'string', default: process.env.ICODE_IDLE_BUDGET_WARMUP_MS ?? '15000' },
      'gateway-port': { type: 'string' },
    },
  })
  const profilePath = values['env-profile']
  const sshConfigPath = values['ssh-config']
  if (!profilePath || !sshConfigPath) {
    throw new Error('Usage: run-idle-budget-temp-env.ts --env-profile <profile.json> --ssh-config <ssh_config> [--target windows|linux] [--idle-ms 60000]')
  }
  const profile = JSON.parse(await readFile(resolve(profilePath), 'utf8')) as EnvProfileDocument
  const clientRes = resolveIdleTarget(profile, values.target ?? 'windows')
  const hostAlias = clientRes.access!.ssh!.hostAlias!
  const remoteGatewayPort = Number(values['gateway-port'] ?? clientRes.labels?.gatewayPort ?? 48833)
  const localGatewayPort = await freePort()
  const tunnel = spawn('ssh', [
    '-F', sshConfigPath,
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=20',
    '-L', `127.0.0.1:${localGatewayPort}:127.0.0.1:${remoteGatewayPort}`,
    hostAlias,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let tunnelStderr = ''
  tunnel.stderr?.on('data', chunk => { tunnelStderr += String(chunk) })

  try {
    await waitForHttp(`http://127.0.0.1:${localGatewayPort}/health`, 20_000)
    const result = await execFileAsync(
      process.execPath,
      ['engineering/testing/run-tests.mjs', '--focused', 'framework/tests/system/client/client-idle-budget.test.ts'],
      {
        env: {
          ...process.env,
          ICODE_IDLE_BUDGET_URL: `http://127.0.0.1:${localGatewayPort}`,
          ICODE_IDLE_BUDGET_MS: values['idle-ms'] ?? '60000',
          ICODE_IDLE_BUDGET_WARMUP_MS: values['warmup-ms'] ?? '15000',
        },
        maxBuffer: 32 * 1024 * 1024,
        timeout: 180_000,
      },
    )
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number; message?: string }
    if (failed.stdout) process.stdout.write(failed.stdout)
    if (failed.stderr) process.stderr.write(failed.stderr)
    if (tunnelStderr) process.stderr.write(`[SSH_TUNNEL_STDERR] ${tunnelStderr}\n`)
    process.exitCode = typeof failed.code === 'number' && failed.code !== 0 ? failed.code : 1
  } finally {
    tunnel.kill('SIGTERM')
    await new Promise(resolveExit => tunnel.once('close', resolveExit))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
