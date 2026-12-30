// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signalProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { reject } from '../../shared/releases/validation-fields.js'
import type { PreparedControl } from './control.js'

declare const RELEASE_CONTROL_PREPARER_SOURCE: string

async function killTree(pid: number, force: boolean): Promise<void> {
  await signalProcessTree(pid, force ? 'SIGKILL' : 'SIGTERM', { timeoutMs: 5_000 })
}
async function run(entry: string, registry: string, root: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise<string>((resolve, fail) => {
    const child = spawn(process.execPath, [entry, '--registry', registry, '--prefix', join(root, 'verified-cli')], { env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true })
    let output = '', bytes = 0, closed = false, settled = false, failure: Error | undefined
    let stopping: Promise<void> | undefined
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (settled || !closed) return
      settled = true
      signal.removeEventListener('abort', abort)
      clearTimeout(cleanupTimer)
      if (failure) fail(failure)
      else resolve(output)
    }
    const stop = (reason: string) => {
      if (stopping) return
      failure = new Error(reason)
      if (!child.pid) { closed = true; finish(); return }
      const pid = child.pid
      stopping = (async () => {
        await killTree(pid, false)
        if (process.platform !== 'win32') {
          await new Promise<void>(done => setTimeout(done, 250))
          await killTree(pid, true)
        }
      })()
      stopping.then(() => {
        if (closed) finish()
        else cleanupTimer = setTimeout(() => { closed = true; failure = new Error('control-preparer-cleanup-incomplete'); finish() }, 5_000)
      }, () => { closed = true; failure = new Error('control-preparer-cleanup-failed'); finish() })
    }
    const abort = () => stop('control-preparation-cancelled-or-timed-out')
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 256 * 1024) stop('control-preparer-output-exceeded'); else if (!failure) output += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 256 * 1024) stop('control-preparer-output-exceeded') })
    child.once('error', () => { failure = new Error('control-preparer-spawn-failed'); closed = true; finish() })
    child.once('close', code => {
      closed = true
      if (!failure && code !== 0) failure = new Error('control-preparation-failed')
      if (!stopping) finish()
    })
  })
}
export async function prepareReleaseControl(registry: string, signal: AbortSignal): Promise<{ prepared: PreparedControl; close(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'teams-release-control-'))
  try {
    const entry = join(root, 'install-control-cli.mjs')
    await writeFile(entry, RELEASE_CONTROL_PREPARER_SOURCE, { mode: 0o600, flag: 'wx' })
    const result = JSON.parse(await run(await realpath(entry), registry, await realpath(root), signal)) as { package?: string; executable?: string; version?: string; catalogRevision?: string }
    if (result.package !== '@icode-teams/component-control-cli' || typeof result.executable !== 'string' || typeof result.version !== 'string' || typeof result.catalogRevision !== 'string') reject(502, 'control-preparation-invalid', 'Control preparer returned invalid identity')
    return { prepared: { executable: result.executable, version: result.version, catalogRevision: result.catalogRevision }, close: () => rm(root, { recursive: true, force: true }) }
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error }
}
