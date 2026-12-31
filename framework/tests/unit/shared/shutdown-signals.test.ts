// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { installShutdownHandlers } from '../../../shared/shutdown/shutdown-signals.js'
import { endChildStdin, type ChildStdinWritable } from '../../../shared/shutdown/child-stdin.js'
import { signalProcessTree, terminateProcessTree, windowsTaskkillPath } from '../../../shared/shutdown/process-tree.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'

caseTest('shutdown handlers cover POSIX signals, the Windows break key and one-shot invocation', { category: 'unit', reason: 'Isolated process-signal registration: every platform exposes the same single stop entry point and later signals cannot run the shutdown twice.' }, async () => {
  const listeners = (signal: string) => process.listenerCount(signal)
  const base = { int: listeners('SIGINT'), term: listeners('SIGTERM'), brk: listeners('SIGBREAK') }
  let calls = 0
  const uninstallWindows = installShutdownHandlers(() => { calls += 1 }, { platform: 'win32' })
  try {
    checkpoint.equal(listeners('SIGINT'), base.int + 1, 'Ctrl+C stops the process')
    checkpoint.equal(listeners('SIGTERM'), base.term + 1, 'service managers stop the process through SIGTERM')
    checkpoint.equal(listeners('SIGBREAK'), base.brk + 1, 'Windows console breaks must stop the process')
    process.emit('SIGTERM'); process.emit('SIGBREAK'); process.emit('SIGINT')
    await new Promise(resolve => setImmediate(resolve))
    checkpoint.equal(calls, 1, 'the first stop wins; later signals are ignored')
  } finally { uninstallWindows() }
  checkpoint.equal(listeners('SIGINT'), base.int, 'uninstall removes every handler it added')
  checkpoint.equal(listeners('SIGBREAK'), base.brk)

  const uninstallPosix = installShutdownHandlers(() => { calls += 1 }, { platform: 'linux' })
  try {
    checkpoint.equal(listeners('SIGBREAK'), base.brk, 'SIGBREAK is only registered on Windows')
  } finally { uninstallPosix() }
})

caseTest('windowsTaskkillPath resolves SystemRoot case-insensitively without PATH and rejects invalid roots', {
  category: 'unit',
  reason: 'Guarantees Windows taskkill resolution succeeds when inherited PATH is empty and fails explicitly on missing, relative, or conflicting SystemRoot values.',
}, () => {
  const sampleRoot = process.platform === 'win32' ? 'C:\\Windows' : '/Windows'
  checkpoint.equal(windowsTaskkillPath({ PATH: '', systemroot: sampleRoot }), join(sampleRoot, 'System32', 'taskkill.exe'))
  checkpoint.throws(() => windowsTaskkillPath({ PATH: '' }), /SystemRoot is required/)
  checkpoint.throws(() => windowsTaskkillPath({ SystemRoot: sampleRoot, SYSTEMROOT: `${sampleRoot}-alt` }), /conflicting SystemRoot/)
  checkpoint.throws(() => windowsTaskkillPath({ SystemRoot: 'relative/windows' }), /absolute path/)
})

caseTest('signalProcessTree rejects invalid PIDs and terminateProcessTree stops parent and grandchild trees cleanly', {
  category: 'unit',
  reason: 'Exercises real cross-platform process-tree termination (POSIX process-group SIGTERM→SIGKILL escalation and Windows taskkill /T /F) and confirms grandchildren do not survive.',
  timeout: 20_000,
}, async () => {
  for (const invalidPid of [0, -5, 1.5, Number.NaN]) {
    await checkpoint.rejects(signalProcessTree(invalidPid, 'SIGKILL'), /invalid process id/)
  }

  const spawnStub = (ignoreSigterm: boolean, grandchildIgnoresSigterm = false) => {
    const grandchildScript = grandchildIgnoresSigterm
      ? "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 60000)"
      : "process.stdout.write('ready\\n'); setInterval(() => {}, 60000)"
    const script = `
      const { spawn } = require('node:child_process');
      ${ignoreSigterm ? "process.on('SIGTERM', () => {});" : ''}
      const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      grandchild.stdout.once('data', () => {
        grandchild.stdout.destroy();
        process.stdout.write(JSON.stringify({ pid: process.pid, grandchildPid: grandchild.pid }) + '\\n');
      });
      setInterval(() => {}, 60000);
    `
    return spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
  }

  const waitReady = (child: ReturnType<typeof spawnStub>): Promise<{ pid: number; grandchildPid: number }> =>
    new Promise((resolve, reject) => {
      let buf = ''
      child.once('error', reject)
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\n')
        if (idx >= 0) resolve(JSON.parse(buf.slice(0, idx)) as { pid: number; grandchildPid: number })
      })
    })

  const waitGone = async (pid: number): Promise<boolean> => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
      }
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    return false
  }

  const stubborn = spawnStub(true)
  const stubbornClosed = once(stubborn, 'close')
  const { grandchildPid } = await waitReady(stubborn)
  const outcome = await terminateProcessTree(stubborn.pid!, stubbornClosed, { graceMs: 120 })
  await stubbornClosed
  checkpoint.equal(outcome.forced, true, 'stubborn process tree must escalate to forced termination')
  checkpoint.equal(await waitGone(grandchildPid), true, 'grandchild process must be terminated with its parent tree')

  await signalProcessTree(stubborn.pid!, 'SIGKILL')

  if (process.platform !== 'win32') {
    const graceful = spawnStub(false)
    const gracefulClosed = once(graceful, 'close')
    const { grandchildPid: gracefulGrandchild } = await waitReady(graceful)
    const gracefulOutcome = await terminateProcessTree(graceful.pid!, gracefulClosed, { graceMs: 3_000 })
    await gracefulClosed
    checkpoint.equal(gracefulOutcome.forced, false, 'POSIX tree honoring SIGTERM must not require SIGKILL escalation')
    checkpoint.equal(await waitGone(gracefulGrandchild), true, 'graceful POSIX tree termination must stop grandchildren')

    const escaping = spawnStub(false, true)
    const escapingClosed = once(escaping, 'close')
    const { grandchildPid: escapingGrandchild } = await waitReady(escaping)
    const escapingOutcome = await terminateProcessTree(escaping.pid!, escapingClosed, { graceMs: 150 })
    await escapingClosed
    checkpoint.equal(escapingOutcome.forced, true, 'surviving grandchild after leader exit must trigger SIGKILL escalation')
    checkpoint.equal(await waitGone(escapingGrandchild), true, 'SIGKILL escalation must terminate SIGTERM-ignoring grandchild')
  }
})

caseTest('endChildStdin avoids empty-string EPIPE writes, observes early-exit EPIPE, and forwards non-EPIPE errors', {
  category: 'unit',
  reason: 'Prevents the Node Writable.end(\'\') EPIPE race on fast-exiting children while proving non-EPIPE stdin failures are never silently swallowed.',
  timeout: 20_000,
}, async () => {
  for (const emptyInput of [undefined, '', new Uint8Array(0)]) {
    const endCalls: unknown[][] = []
    const stub = Object.assign(new EventEmitter(), {
      writableEnded: false,
      end(...args: unknown[]) {
        endCalls.push(args)
        this.writableEnded = true
        return this
      },
    }) as unknown as ChildStdinWritable & EventEmitter
    const forwarded: NodeJS.ErrnoException[] = []
    endChildStdin(stub, emptyInput, { onError: error => forwarded.push(error) })
    checkpoint.deepEqual(endCalls, [[]], 'empty inputs must close EOF without queuing a pipe write')

    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) as NodeJS.ErrnoException
    stub.emit('error', epipe)
    checkpoint.equal(forwarded.length, 0, 'default ignoreEpipe must observe EPIPE without rejecting')

    const eio = Object.assign(new Error('write EIO'), { code: 'EIO' }) as NodeJS.ErrnoException
    stub.emit('error', eio)
    checkpoint.deepEqual(forwarded, [eio], 'non-EPIPE stdin error must surface to onError')
  }

  {
    const stub = Object.assign(new EventEmitter(), {
      writableEnded: false,
      end() { this.writableEnded = true; return this },
    }) as unknown as ChildStdinWritable & EventEmitter
    const forwarded: NodeJS.ErrnoException[] = []
    endChildStdin(stub, 'payload', { ignoreEpipe: false, onError: error => forwarded.push(error) })
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) as NodeJS.ErrnoException
    stub.emit('error', epipe)
    checkpoint.deepEqual(forwarded, [epipe], 'ignoreEpipe: false must forward EPIPE')
  }

  for (let i = 0; i < 60; i++) {
    const out = await new Promise<string>((resolve, reject) => {
      const proc = execFile(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8', windowsHide: true },
        (error, stdout) => error ? reject(error) : resolve(stdout))
      endChildStdin(proc.stdin, i % 2 === 0 ? undefined : '', { onError: reject })
    })
    checkpoint.equal(out, 'ok')
  }

  const largePayload = 'x'.repeat(256 * 1024)
  await checkpoint.rejects(
    new Promise<string>((resolve, reject) => {
      const proc = execFile(process.execPath, ['-e', 'process.stderr.write("real-exit-error"); process.exit(7)'], { encoding: 'utf8', windowsHide: true },
        (error, stdout, stderr) => error ? reject(new Error(`exit:${(error as { code?: unknown }).code}:${stderr}`)) : resolve(stdout))
      endChildStdin(proc.stdin, largePayload, { onError: reject })
    }),
    /exit:7:real-exit-error/,
    'early-exit EPIPE must not mask the child exit code and stderr',
  )

  const echoed = await new Promise<string>((resolve, reject) => {
    const proc = execFile(process.execPath, ['-e', 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => process.stdout.write(s))'], { encoding: 'utf8', windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    endChildStdin(proc.stdin, 'hello-stdin-中文\n', { encoding: 'utf8', onError: reject })
  })
  checkpoint.equal(echoed, 'hello-stdin-中文\n')
})
