// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

const lockProgram = `
import fcntl, os, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
with os.fdopen(fd, 'rb') as lock:
    if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
        raise ValueError('Archive publication lock is not a regular file')
    fcntl.flock(lock, fcntl.LOCK_EX if sys.argv[2] == 'exclusive' else fcntl.LOCK_SH)
    sys.stdout.write('locked\\n')
    sys.stdout.flush()
    sys.stdin.buffer.read()
`

export async function withPublicationLock<T>(releaseRoot: string, mode: 'shared' | 'exclusive', operation: () => Promise<T>, options: { journalDirectory?: string } = {}): Promise<T> {
  const journal = operationJournal(options.journalDirectory ?? resolve(releaseRoot, '..', 'logs/publication-locks'))
  const telemetry = setupTelemetry({ serviceName: 'archive-lock', record: record => journal.record(record) })
  try {
    return await telemetry.observe.run('archive.publication.lock', { mode }, async observation => {
      observation.event('archive.publication.lock.requested', { mode })
      const child = spawn('python3', ['-c', lockProgram, resolve(releaseRoot, '..', '.publish.lock'), mode], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
      let processError: Error | undefined
      child.on('error', error => { processError = error })
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })))
      const failed = exited.then(({ code, signal }) => { throw new Error(`Archive publication lock ended (${code ?? signal}): ${processError?.message ?? stderr.trim()}`) })
      const ready = new Promise<void>((resolveReady, reject) => {
        let output = ''
        child.stdout.setEncoding('utf8').on('data', chunk => {
          output += chunk
          if (output === 'locked\n') resolveReady()
          else if (output.length >= 7) reject(new Error('invalid Archive lock readiness response'))
        })
      })
      const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000)
      let finished = false
      let acquired = false
      try {
        await Promise.race([ready, failed])
        clearTimeout(deadline)
        acquired = true
        observation.event('archive.publication.lock.acquired', { mode })
        const result = await Promise.race([operation(), failed])
        finished = true
        return result
      } finally {
        clearTimeout(deadline)
        child.stdin.end()
        if (!finished) child.kill('SIGKILL')
        const result = await exited
        observation.event(acquired ? 'archive.publication.lock.released' : 'archive.publication.lock.acquire_failed', { mode, completed: finished, code: result.code ?? -1, signal: result.signal ?? 'none' })
        if (finished && (result.code !== 0 || processError)) throw new Error(`Archive publication lock release failed: ${processError?.message ?? stderr.trim()}`)
      }
    })
  } finally { await telemetry.shutdown(); await journal.close() }
}
