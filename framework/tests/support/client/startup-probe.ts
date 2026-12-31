// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { subscribe } from 'node:diagnostics_channel'
import { errorMonitor, EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { threadId } from 'node:worker_threads'
import { StartupOutputTail } from './startup-evidence.js'

const directory = process.env.ICODE_TEST_STARTUP_PROBE_DIR
if (!directory) throw new Error('startup probe directory is required')
const secrets = Object.entries(process.env).filter(([name, value]) => value && /credential|token|secret|password|pg_url/i.test(name)).map(([, value]) => value!)
const tail = new StartupOutputTail([...secrets, ...secrets.map(secret => JSON.stringify(secret).slice(1, -1))])
const file = join(directory, `${process.pid}-${threadId}.ndjson`)
const record = (name: string, fields: Record<string, unknown> = {}) => {
  tail.append(Buffer.from(JSON.stringify({ at: new Date().toISOString(), pid: process.pid, threadId, name, ...fields }) + '\n'))
  writeFileSync(file, tail.snapshot().text, { mode: 0o600 })
}
record('node.started', { entry: basename(process.argv[1] ?? ''), version: process.env.ICODE_COMPONENT_VERSION })
process.on('uncaughtExceptionMonitor', (error, origin) => record('node.uncaught', { origin, error: String(error), stack: error.stack }))
process.on('exit', code => record('node.exit', { code }))
const pulse = setInterval(() => record('node.resources', { resources: process.getActiveResourcesInfo() }), 5_000)
pulse.unref()
subscribe('child_process', message => {
  const { process: child } = message as { process: ChildProcess & { spawnfile: string } }
  const creationStack = new Error('child process creation').stack
  child.once('spawn', () => {
    record('child.spawned', { childPid: child.pid, executable: basename(child.spawnfile), creationStack })
    for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]] as const) {
      if (stream?.listenerCount('data')) stream.on('data', chunk => record(`child.${name}`, { childPid: child.pid, output: String(chunk).slice(-2_048) }))
    }
  })
  ;(child as EventEmitter).on(errorMonitor, (error: unknown) => record('child.error', { childPid: child.pid, error: String(error) }))
  child.once('exit', (code, signal) => record('child.exit', { childPid: child.pid, code, signal }))
})
