// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChildProcess } from 'node:child_process'
import { open } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

export class StartupOutputTail {
  private tail = ''
  private pending = ''
  private decoder = new StringDecoder('utf8')
  private totalBytes = 0
  private readonly secrets: string[]
  private readonly hold: number
  constructor(secrets: readonly string[], private readonly limit = 16_384) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid output limit')
    this.secrets = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)
    this.hold = Math.max(0, ...this.secrets.map(secret => secret.length - 1))
  }
  private redact(value: string) {
    for (const secret of this.secrets) value = value.split(secret).join('[REDACTED]')
    return value
  }
  private bounded(value: string) {
    const bytes = Buffer.from(value)
    let offset = Math.max(0, bytes.length - this.limit)
    while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++
    return bytes.subarray(offset).toString('utf8')
  }
  append(chunk: Buffer) {
    this.totalBytes += chunk.length
    const text = this.redact(this.pending + this.decoder.write(chunk))
    const split = Math.max(0, text.length - this.hold)
    this.tail = this.bounded(this.tail + text.slice(0, split))
    this.pending = text.slice(split)
  }
  snapshot() {
    let pending = this.redact(this.pending)
    for (const secret of this.secrets) {
      for (let length = Math.min(secret.length - 1, pending.length); length > 0; length--) {
        if (pending.endsWith(secret.slice(0, length))) { pending = pending.slice(0, -length) + '[REDACTED]'; break }
      }
    }
    const text = this.bounded(this.tail + pending)
    return { text, totalBytes: this.totalBytes, truncated: this.totalBytes > this.limit }
  }
}

export function captureStartupOutput(child: ChildProcess, component: string, secrets: readonly string[]) {
  const stdout = new StartupOutputTail(secrets), stderr = new StartupOutputTail(secrets)
  let spawnError: string | undefined
  child.stdout?.on('data', chunk => stdout.append(chunk))
  child.stderr?.on('data', chunk => stderr.append(chunk))
  child.on('error', error => { const tail = new StartupOutputTail(secrets); tail.append(Buffer.from(String(error))); spawnError = tail.snapshot().text })
  return () => ({ component, pid: child.pid, exitCode: child.exitCode, signal: child.signalCode, spawnError,
    stdout: stdout.snapshot(), stderr: stderr.snapshot() })
}

export async function startupFileTail(file: string, secrets: readonly string[], limit = 16_384) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const context = Math.max(0, ...secrets.map(secret => Buffer.byteLength(secret)))
    const buffer = Buffer.alloc(Math.min(size, limit + context))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length))
    const tail = new StartupOutputTail(secrets, limit)
    tail.append(buffer.subarray(0, bytesRead))
    return { ...tail.snapshot(), fileBytes: size, truncated: size > limit }
  } finally { await handle.close() }
}
