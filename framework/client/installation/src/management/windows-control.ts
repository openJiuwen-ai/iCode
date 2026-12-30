// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { toNamespacedPath } from 'node:path'
import { createInterface } from 'node:readline'
import { endChildStdin } from '../../../../shared/shutdown/child-stdin.js'
import type { InstallationBinding } from './installation.js'

export const windowsControlBinary = 'deploy/win32-x64/control-pipe.exe'

export function windowsControlArguments(binding: InstallationBinding) {
  const key = createHash('sha256').update(JSON.stringify([binding.root, binding.profile, binding.instance ?? null, binding.owner])).digest('hex')
  return [key, binding.owner]
}

export async function requestWindowsControl(binary: string, binding: InstallationBinding, json: string) {
  const child = spawn(toNamespacedPath(binary), ['request', ...windowsControlArguments(binding)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], timeout: 70_000 })
  let response = '', errorOutput = ''
  const closed = once(child, 'close')
  child.stdout.setEncoding('utf8').on('data', chunk => {
    response += chunk
    if (response.length > 16_385) child.kill()
  })
  child.stderr.setEncoding('utf8').on('data', chunk => { errorOutput = (errorOutput + chunk).slice(-4096) })
  let writeFailure: Error | undefined
  endChildStdin(child.stdin, json + '\n', {
    ignoreEpipe: false,
    onError: error => { writeFailure = error },
  })
  const [code, signal] = await closed
  if (code === 3) return undefined
  if (code !== 0) throw new Error(`Windows supervisor request failed (${signal ?? code}): ${errorOutput.trim()}`)
  if (writeFailure) throw writeFailure
  return response
}

export function serveWindowsControl(binary: string, binding: InstallationBinding, birth: string,
  dispatch: (request: Buffer) => Promise<{ reply: string, close?: true }>) {
  const child = spawn(toNamespacedPath(binary), ['serve', ...windowsControlArguments(binding), String(process.pid), birth],
    { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  child.stdin.on('error', error => process.stderr.write(`Windows supervisor pipe: ${error.message}\n`))
  const exited = Promise.allSettled([once(child, 'close')]).then(([outcome]) => outcome!)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const closed = (async () => {
    try {
      let ready = false
      for await (const line of lines) {
        if (!ready) {
          if (line !== 'ready') throw new Error('invalid Windows supervisor readiness response')
          ready = true
          continue
        }
        const response = await dispatch(Buffer.from(line))
        await new Promise<void>((resolve, reject) => child.stdin.write(`${response.close ? 'close ' : ''}${response.reply}\n`, error => error ? reject(error) : resolve()))
      }
      const outcome = await exited
      if (outcome.status === 'rejected') throw outcome.reason
      const [code, signal] = outcome.value
      if (code !== 0 || !ready) throw new Error(`Windows supervisor pipe exited (${signal ?? code})`)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
  })()
  return { close: () => child.stdin.end(), closed }
}
