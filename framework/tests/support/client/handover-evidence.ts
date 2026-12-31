// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { redactSensitiveText } from '../../../../observability/telemetry/src/telemetry-record.js'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'

async function logTail(path: string, credential: string) {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const buffer = Buffer.alloc(Math.min(size, 16 * 1024))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length)
    const bom = Buffer.alloc(2)
    await file.read(bom, 0, 2, 0)
    const text = buffer.toString(bom.readUInt16LE() === 0xfeff ? 'utf16le' : 'utf8', 0, bytesRead)
    const lines = size > buffer.length ? text.replace(/^[^\n]*(?:\n|$)/, '[truncated]\n') : text
    return redactSensitiveText(lines.replaceAll(credential, '[REDACTED]'))
  } finally { await file.close() }
}

export async function collectHandoverEvidence(options: {
  root: string; state: string; credential: string; scenario: string; daemonPort: number; corePort: number
  directory?: string
}) {
  const { root, state, credential, scenario, daemonPort, corePort, directory } = options
  const sources = [
    [state, 'runner-events/client-daemon.ndjson'],
    [state, 'process-history.ndjson'],
    [root, 'service.log'],
    [root, 'logs/runner-client-daemon/current.jsonl'],
    [root, 'logs/client-daemon/current.jsonl'],
    [root, 'logs/client-core/current.jsonl'],
    [root, 'installation/supervisor/daemon.log'],
    [root, 'installation/supervisor/supervisor.log'],
  ]
  const logs: Record<string, string> = {}
  const errors: Record<string, string> = {}
  for (const [base, folder] of [[state, 'logs/daemon-startup'], [root, 'logs/operations']]) {
    try {
      const entries = await readdir(join(base, folder), { withFileTypes: true })
      for (const entry of entries.filter(item => item.isFile() && item.name.endsWith('.ndjson')).slice(-4)) {
        sources.push([base, folder + '/' + entry.name])
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') errors[folder] = code ?? String(error)
    }
  }
  for (const [base, name] of sources) {
    try { logs[name] = await logTail(join(base, name), credential) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') errors[name] = code ?? String(error)
    }
  }
  const summary = { scenario, daemonPort, corePort, errors }
  const preview = Object.fromEntries(Object.entries(logs).filter(([name, text]) => text && !name.startsWith('logs/operations/') && !name.startsWith('logs/daemon-startup/'))
    .map(([name, text]) => [name, text.slice(-1500)]))
  console.error('Platform handover failure', JSON.stringify({ ...summary, logs: preview }))
  console.error(`Platform handover evidence retained at ${root}`)
  if (directory) {
    const path = join(directory, basename(root) + '.json')
    await atomicWrite(path, JSON.stringify({ ...summary, logs }, null, 2), 0o600)
    console.error(`Platform handover diagnostics archived at ${path}`)
  }
}
