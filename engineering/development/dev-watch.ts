// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { watch } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { ports } from '../../framework/shared/ports/ports.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const watched = ['business', 'framework', 'operations', 'observability', 'engineering', 'console', 'framework/client/core/examples/extensions']
let child: ChildProcess | undefined
let timer: NodeJS.Timeout | undefined
let stopping = false
let restarting = false
let pending = false
let selectedEnv: NodeJS.ProcessEnv = {}

async function availablePort(preferred: number, selected: Set<number>): Promise<number> {
  if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535) throw new Error(`invalid development port: ${preferred}`)
  const tryListen = (port: number) => new Promise<void>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(error => error ? reject(error) : resolve()))
  })
  if (!selected.has(preferred)) {
    try {
      await tryListen(preferred)
      selected.add(preferred)
      return preferred
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error
    }
  }
  const start = preferred + 10_000 <= 64_999 && preferred + 10_000 >= 55_000 ? preferred + 10_000 : 55_000
  for (let offset = 0; offset < 10_000; offset++) {
    const port = 55_000 + (start - 55_000 + offset) % 10_000
    if (selected.has(port)) continue
    try {
      await tryListen(port)
      selected.add(port)
      return port
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error
    }
  }
  throw new Error('no available development port in 55000-64999')
}

async function selectLocalPorts(): Promise<NodeJS.ProcessEnv> {
  const selected = new Set<number>()
  const requested = [
    ['ICODE_SERVER_PORT', ports.server],
    ['ICODE_BUSINESS_PORT', 45840],
    ['ICODE_CORE_PORT', ports.core],
    ['ICODE_DAEMON_PORT', ports.daemon],
    ['ICODE_UI_PORT', ports.ui],
  ] as const
  const values: NodeJS.ProcessEnv = {}
  for (const [name, fallback] of requested) {
    const explicit = process.env[name]
    const port = await availablePort(Number(explicit ?? fallback), selected)
    values[name] = String(port)
    if (port !== Number(explicit ?? fallback)) console.log(`${name}: ${explicit ?? fallback} occupied; using ${port}`)
  }
  values.ICODE_SERVER_URL = process.env.ICODE_SERVER_URL ?? `http://127.0.0.1:${values.ICODE_SERVER_PORT}`
  values.ICODE_BUSINESS_URL = process.env.ICODE_BUSINESS_URL ?? `http://127.0.0.1:${values.ICODE_BUSINESS_PORT}`
  values.ICODE_CORE_URL = process.env.ICODE_CORE_URL ?? `http://127.0.0.1:${values.ICODE_CORE_PORT}`
  values.ICODE_DAEMON_URL = process.env.ICODE_DAEMON_URL ?? `http://127.0.0.1:${values.ICODE_DAEMON_PORT}`
  return values
}

function start(): void {
  child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./dev.ts', import.meta.url)), ...process.argv.slice(2)], {
    cwd: root,
    env: { ...process.env, ...selectedEnv, ICODE_DEV_WATCH: '1' },
    stdio: 'inherit',
  })
  child.once('exit', (code, signal) => {
    child = undefined
    if (!stopping && !restarting) {
      console.error(`dev exited (${signal ?? code})`)
      stop()
      process.exitCode = code || 1
    }
  })
}

async function restart(): Promise<void> {
  pending = true
  if (restarting || stopping) return
  restarting = true
  try {
    do {
      pending = false
      if (child) {
        const previous = child
        const exited = new Promise<void>(resolve => previous.once('exit', () => resolve()))
        previous.kill('SIGTERM')
        await exited
      }
      if (!stopping) start()
    } while (pending && !stopping)
  } finally {
    restarting = false
  }
}

const watchers = watched.map(path => watch(new URL(`../../${path}/`, import.meta.url), { recursive: true }, (_event, filename) => {
  if (filename && /(?:^|[\\/])(tests|docs)(?:[\\/]|$)/.test(filename)) return
  if (filename && !/\.(?:[cm]?[jt]sx?|css|json)$/.test(filename)) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    console.log(`source changed (${path}/${filename ?? 'unknown'}); restarting dev`)
    void restart()
  }, 200)
}))

function stop(): void {
  if (stopping) return
  stopping = true
  if (timer) clearTimeout(timer)
  for (const watcher of watchers) watcher.close()
  if (child) child.kill('SIGTERM')
}

process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  selectedEnv = await selectLocalPorts()
  start()
  console.log(`watching ${watched.join(', ')}`)
} catch (error) {
  stop()
  throw error
}
