// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { lstat, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { redactSensitiveText } from '../../observability/telemetry/src/telemetry-record.js'
import { writeAtomicSecretFile } from './local-credential.js'

export function devLogText(text: string, secrets: ReadonlySet<string>): string {
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, '[REDACTED]')
  }
  return redactSensitiveText(text)
}

export async function demoAdmin(dataDir: string, environment: NodeJS.ProcessEnv = process.env) {
  const username = environment.ICODE_DEMO_USER ?? 'admin'
  const password = environment.ICODE_DEMO_PASSWORD
  if (password !== undefined) {
    if (password.length < 8 || password.length > 128 || !password.trim() || /[\r\n]/.test(password)) throw new Error('ICODE_DEMO_PASSWORD must contain 8 to 128 characters on one line')
    return { username, password }
  }
  const local = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
  const control = URL.parse(environment.ICODE_SERVER_URL ?? 'http://127.0.0.1')
  if (!local.has(environment.ICODE_SERVER_HOST ?? '127.0.0.1') || !control || !local.has(control.hostname)
    || control.username || control.password || control.search || control.hash || control.pathname !== '/') {
    throw new Error('Generated credentials require a loopback Control instance. Set ICODE_DEMO_PASSWORD for another target')
  }
  const file = join(dataDir, 'local-admin-password')
  let saved: string
  try {
    const info = await lstat(file)
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw new Error('Local administrator credential must be a private file')
    saved = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const existing = await stat(join(dataDir, 'server.json')).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT') throw cause
      return undefined
    })
    if (existing) throw new Error('Existing Control store requires ICODE_DEMO_PASSWORD for the current administrator')
    saved = randomBytes(32).toString('base64url')
    await writeAtomicSecretFile(file, saved)
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(saved)) throw new Error('Invalid local administrator credential file')
  return { username, password: saved }
}
