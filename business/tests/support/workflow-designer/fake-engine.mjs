#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '0.29.0'
const args = process.argv.slice(2)
const probeHangAfter = Number(process.env.FAKE_ENGINE_PROBE_HANG_AFTER ?? '0')
const ACP_SCRIPT = process.env.FAKE_ENGINE_ACP_SCRIPT ?? join(dirname(fileURLToPath(import.meta.url)), 'fake-acp.mjs')

const out = text => process.stdout.write(`${text}\n`)
const err = text => process.stderr.write(`${text}\n`)
const hex = bytes => randomBytes(bytes).toString('hex')

function workflowsDirectory(directory) {
  return join(directory, '.chrys', 'workflows')
}

function listWorkflows(directory) {
  const root = workflowsDirectory(directory)
  const names = existsSync(root) ? readdirSync(root) : []
  const workflows = names.filter(name => name.endsWith('.py')).sort().map(name => ({
    id: basename(name, '.py'),
    source: 'project',
    title: basename(name, '.py'),
    path: join(root, name),
  }))
  out(JSON.stringify({ workflows }))
}

function runAcp(rest) {
  const child = spawn(process.execPath, [ACP_SCRIPT, ...rest], {
    stdio: 'inherit',
    env: { ...process.env, FAKE_ACP_SCENARIO: process.env.FAKE_ACP_SCENARIO ?? 'full', FAKE_ACP_SESSION_ID: process.env.FAKE_ACP_SESSION_ID ?? hex(18) },
  })
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0))
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
}

const [first, second] = args
if (first === '--version') {
  out(VERSION)
} else if (first === 'workflow' && second === 'list') {
  const counterFile = process.env.FAKE_ENGINE_PID_FILE ? `${process.env.FAKE_ENGINE_PID_FILE}.count` : undefined
  const seen = counterFile ? (existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0) + 1 : 0
  if (counterFile) writeFileSync(counterFile, String(seen))
  if (probeHangAfter > 0 && seen > probeHangAfter) {
    process.on('SIGTERM', () => {})
    if (process.env.FAKE_ENGINE_PID_FILE) writeFileSync(process.env.FAKE_ENGINE_PID_FILE, String(process.pid))
    setInterval(() => {}, 1 << 30)
  } else {
    listWorkflows(process.cwd())
  }
} else if (first === 'acp') {
  runAcp(args.slice(1))
} else {
  err(`Error: unknown command ${args.join(' ')}`)
  process.exit(2)
}
