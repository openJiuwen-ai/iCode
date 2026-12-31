// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { StartupOutputTail, startupFileTail } from './startup-evidence.js'

export async function nativeInstallEvidence(root: string, environmentContext: NodeJS.ProcessEnv = process.env) {
  const secrets = Object.entries(environmentContext).filter(([key, value]) => value && /credential|password|secret|token|authorization|cookie/i.test(key)).map(([, value]) => value!)
  const environment = join(root, 'state/client.env')
  const errors: string[] = []
  let credentialsAvailable = false
  try {
    const handle = await open(environment, 'r')
    try {
      if ((await handle.stat()).size > 65_536) throw new Error('installation environment exceeds diagnostic read limit')
      const buffer = Buffer.alloc(65_537)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > 65_536) throw new Error('installation environment exceeds diagnostic read limit')
      const text = buffer.subarray(0, length).toString('utf8')
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue
        const split = line.indexOf('=')
        if (split < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, split))) throw new Error('invalid installation environment entry')
        if (split > 0 && /credential|password|secret|token|authorization|cookie/i.test(line.slice(0, split))) secrets.push(line.slice(split + 1))
      }
      credentialsAvailable = true
    } finally { await handle.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(String(error))
  }
  secrets.push(...secrets.map(secret => JSON.stringify(secret).slice(1, -1)))
  const redact = (text: string) => { const tail = new StartupOutputTail(secrets); tail.append(Buffer.from(text)); return tail.snapshot() }
  const files = await Promise.all(['logs/bootstrap/client-daemon.log', 'logs/bootstrap/client-web-gateway.log',
    'logs/runner-client-daemon/current.jsonl', 'logs/client-daemon/current.jsonl', 'logs/client-core/current.jsonl',
    'state/runner-events/client-daemon.ndjson', 'state/runner-events/client-core.ndjson', 'state/runner-events/client-web-gateway.ndjson']
    .map(async file => {
      try {
        const tail = await startupFileTail(join(root, file), secrets)
        return { file, ...tail, text: credentialsAvailable ? tail.text : '<withheld: installation credentials unavailable>' }
      }
      catch (error) { return { file, unavailable: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : redact(String(error)).text } }
    }))
  return { root, files, errors: errors.map(error => redact(error).text) }
}
