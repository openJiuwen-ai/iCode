// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface EnvProfileResource {
  slot?: string
  slug?: string
  access?: {
    url?: string
    ssh?: { hostAlias?: string; hostname?: string; userHint?: string }
    metadata?: Record<string, string>
  }
  labels?: Record<string, string>
}

export interface EnvProfileDocument {
  envId?: string
  name?: string
  slug?: string
  bindings?: EnvProfileResource[]
}

export function resolveLinuxServer(profile: EnvProfileDocument) {
  const resources = profile.bindings ?? []
  const server = resources.find(item => item.slot === 'server' || item.labels?.role === 'server' || item.labels?.os === 'linux')
  if (!server?.access?.ssh?.hostAlias) {
    throw new Error('EnvProfile does not contain a Linux server resource with access.ssh.hostAlias')
  }
  return {
    hostAlias: server.access.ssh.hostAlias,
    slug: server.slug ?? server.access.ssh.hostAlias,
    pgCredentialFile: server.access.metadata?.postgresCredentialFile ?? '/opt/icode-teams-dev/private/pg-password',
    pgEndpoint: server.labels?.postgresEndpoint ?? server.access.metadata?.postgresEndpoint ?? '127.0.0.1:5432',
    pgContainer: server.labels?.postgresContainer ?? server.access.metadata?.postgresContainer ?? 'icode-teams-dev-postgres',
    controlPort: Number(server.labels?.controlPort ?? 46830),
    businessPort: Number(server.labels?.businessPort ?? 46840),
  }
}

async function runSsh(sshConfig: string, hostAlias: string, remoteCommand: string, timeoutMs = 240_000) {
  return execFileAsync('ssh', [
    '-F', sshConfig,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    hostAlias,
    remoteCommand,
  ], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
}

export async function runProdProfileOnTempEnv(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'env-profile': { type: 'string' },
      'ssh-config': { type: 'string' },
      'remote-dir': { type: 'string' },
      'skip-sync': { type: 'boolean', default: false },
    },
  })
  const profilePath = values['env-profile']
  const sshConfigPath = values['ssh-config']
  if (!profilePath || !sshConfigPath) {
    throw new Error('Usage: prod-profile-temp-env.ts --env-profile <profile.json> --ssh-config <ssh_config> [--remote-dir <dir>] [--skip-sync]')
  }
  const profile = JSON.parse(await readFile(resolve(profilePath), 'utf8')) as EnvProfileDocument
  const server = resolveLinuxServer(profile)
  const remoteDir = values['remote-dir'] ?? '/tmp/icode-pr5-e2e-repo'

  if (!values['skip-sync']) {
    await runSsh(sshConfigPath, server.hostAlias, `mkdir -p ${JSON.stringify(remoteDir)}`)
    const syncCmd = [
      'COPYFILE_DISABLE=1 tar -czf -',
      '--exclude=.git',
      '--exclude=node_modules',
      '--exclude=dist',
      '--exclude=coverage',
      '--exclude=.demo-data',
      '.',
      `| ssh -F ${JSON.stringify(sshConfigPath)} -o BatchMode=yes -o ConnectTimeout=20 ${JSON.stringify(server.hostAlias)}`,
      `"tar -xzf - -C ${remoteDir}"`,
    ].join(' ')
    await execFileAsync('sh', ['-c', syncCmd], { timeout: 180_000, maxBuffer: 32 * 1024 * 1024 })
  }

  const remoteScript = [
    'set -euo pipefail',
    `cd ${JSON.stringify(remoteDir)}`,
    'if [ ! -d node_modules ]; then npm ci --prefer-offline --no-audit --no-fund >/tmp/icode-pr5-npm-ci.log 2>&1; fi',
    `PG_IMAGE="$(docker inspect ${JSON.stringify(server.pgContainer)} --format '{{.Config.Image}}' 2>/dev/null || echo 'postgres:17.12-alpine')"`,
    'PG_CONTAINER="icode-pr5-ephemeral-pg-$$"',
    'cleanup_pg() { docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true; }',
    'trap cleanup_pg EXIT',
    'POSTGRES_PASSWORD="$(openssl rand -hex 32)"',
    'export POSTGRES_PASSWORD',
    'docker run -d --rm --name "$PG_CONTAINER" -p 127.0.0.1:0:5432 -e POSTGRES_USER=icode_test -e POSTGRES_PASSWORD -e POSTGRES_DB=postgres "$PG_IMAGE" >/dev/null',
    'PG_PORT="$(docker port "$PG_CONTAINER" 5432/tcp | head -n1 | awk -F: \'{print $NF}\')"',
    'for i in $(seq 1 40); do if docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U icode_test -d postgres >/dev/null 2>&1; then break; fi; sleep 0.25; done',
    'export ICODE_TEST_PG_URL="postgres://icode_test:${POSTGRES_PASSWORD}@127.0.0.1:${PG_PORT}/postgres"',
    'unset POSTGRES_PASSWORD',
    `LIVE_CONTROL_HEALTH="$(curl -fsS --max-time 5 http://127.0.0.1:${server.controlPort}/health || echo '{}')"`,
    `LIVE_BUSINESS_HEALTH="$(curl -fsS --max-time 5 http://127.0.0.1:${server.businessPort}/health || echo '{}')"`,
    'echo "[TEMP_ENV_LIVE_HEALTH] control=$LIVE_CONTROL_HEALTH business=$LIVE_BUSINESS_HEALTH" >&2',
    'node --import tsx console/tests/integration/capacity/control-capacity.ts --prod-profile',
  ].join('\n')

  try {
    const { stdout, stderr } = await runSsh(sshConfigPath, server.hostAlias, remoteScript, 260_000)
    if (stderr) process.stderr.write(stderr)
    process.stdout.write(stdout)
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number }
    if (failed.stderr) process.stderr.write(failed.stderr)
    if (failed.stdout) process.stdout.write(failed.stdout)
    process.exitCode = typeof failed.code === 'number' && failed.code !== 0 ? failed.code : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runProdProfileOnTempEnv()
}
