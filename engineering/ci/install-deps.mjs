#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

export const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000]

export const TRANSIENT_NPM_ERROR_RE = new RegExp(
  [
    'ECONNRESET',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'EPIPE',
    'ERR_SOCKET_TIMEOUT',
    'socket hang up',
    'network timeout',
    'TLS handshake timeout',
    'FetchError',
    'code E(429|502|503|504)',
    'status code (429|502|503|504)',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout',
  ].join('|'),
  'i',
)

export function isTransientNpmOutput(output) {
  return TRANSIENT_NPM_ERROR_RE.test(output)
}

export function buildNpmCiArgs(options = {}) {
  const args = ['ci', '--no-audit']
  if (options.preferOffline !== false) args.push('--prefer-offline')
  if (options.ignoreScripts === true) args.push('--ignore-scripts')
  if (options.prefix) args.push('--prefix', options.prefix)
  return args
}

export function parseInstallDepsArgs(argv) {
  const options = {
    prefix: '',
    workingDirectory: '',
    ignoreScripts: false,
    preferOffline: true,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--prefix') {
      const value = argv[++i]
      if (!value) throw new Error('--prefix requires a non-empty value')
      options.prefix = value
    } else if (arg === '--working-directory') {
      const value = argv[++i]
      if (!value) throw new Error('--working-directory requires a non-empty value')
      options.workingDirectory = value
    } else if (arg === '--ignore-scripts') {
      options.ignoreScripts = true
    } else if (arg === '--no-prefer-offline') {
      options.preferOffline = false
    } else if (arg === '--prefer-offline') {
      options.preferOffline = true
    } else {
      throw new Error(`Unknown install-deps option: ${arg}`)
    }
  }
  return options
}

function defaultRunNpm(args, cwd) {
  return new Promise((resolve, reject) => {
    const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const child = spawn(command, args, {
      cwd: cwd || process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    })
    let combined = ''
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk)
      combined += chunk.toString('utf8')
    })
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk)
      combined += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', code => {
      resolve({ status: typeof code === 'number' ? code : 1, output: combined })
    })
  })
}

export async function runInstallDeps(options = {}, deps = {}) {
  const runNpm = deps.runNpm ?? defaultRunNpm
  const wait = deps.sleep ?? sleep
  const delaysMs = deps.delaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const log = deps.log ?? (message => process.stderr.write(`${message}\n`))
  const args = buildNpmCiArgs(options)
  const maxAttempts = delaysMs.length + 1

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = await runNpm(args, options.workingDirectory || undefined)
    if (result.status === 0) return { attempts: attempt, status: 0 }
    if (attempt >= maxAttempts || !isTransientNpmOutput(result.output)) {
      return { attempts: attempt, status: result.status || 1 }
    }
    const delayMs = delaysMs[attempt - 1]
    log(`npm ci transient network failure (exit ${result.status}), retry ${attempt}/${delaysMs.length} in ${Math.round(delayMs / 1000)}s`)
    await wait(delayMs)
  }
  return { attempts: maxAttempts, status: 1 }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const options = parseInstallDepsArgs(process.argv.slice(2))
  const outcome = await runInstallDeps(options)
  process.exit(outcome.status)
}
