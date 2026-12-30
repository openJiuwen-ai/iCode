// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { dirname, join, toNamespacedPath } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireFileLock, posixFileLockCommand, posixFileLockProbe, windowsFileLockHeld } from '../../../shared/file-lock/file-lock.js'
import { runCommand } from './management/process.js'
import { windowsControlBinary } from './management/windows-control.js'

async function resolveExecutorWindowsLockHelper(node: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  const candidate = join(dirname(node), windowsControlBinary)
  try {
    const info = await lstat(candidate)
    if (info.isFile()) return candidate
    throw new Error('installer job Windows lock helper must be a regular file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function jobDirectory(root: string) { return join(root, 'installation', 'jobs') }

function jobLock(root: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid local installer job ID')
  return join(jobDirectory(root), id + '.lock')
}

export async function nodeInstallerJobActive(root: string, id: string) {
  const file = jobLock(root, id)
  try {
    const info = await lstat(file)
    if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid!()))) {
      throw new Error('invalid local installer job lock')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (process.platform === 'win32') return windowsFileLockHeld(file)
  const probeCommand = posixFileLockProbe(file)
  const probe = await runCommand(probeCommand.file, probeCommand.args)
  if (probe.code === 0) return false
  if (probe.code === 75) return true
  throw new Error(`could not inspect local installer job (${probe.code}): ${probe.stderr}`)
}

export function acquireWindowsInstallerJob(root: string, id: string) {
  return acquireFileLock(jobLock(root, id), { waitMs: 5_000 })
}

export async function assertNoOtherNodeInstallerJob(root: string, currentId: string) {
  let files: string[]
  try { files = await readdir(jobDirectory(root)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.lock$/.test(file)) continue
    const id = file.slice(0, -5)
    if (id !== currentId && await nodeInstallerJobActive(root, id)) throw new Error('another local installer job is still running')
  }
}

export async function launchNodeInstallerJob(root: string, id: string, node: string, args: string[], prepare?: () => Promise<void>) {
  const directory = jobDirectory(root)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await acquireFileLock(join(directory, 'launch.lock'), { waitMs: 15_000 })
  try {
    if (await nodeInstallerJobActive(root, id)) return
    await assertNoOtherNodeInstallerJob(root, id)
    await prepare?.()
    const lock = jobLock(root, id)
    await (await open(lock, 'a', 0o600)).close()
    const log = await open(join(directory, id + '.log'), 'a', 0o600)
    let failure: Error | undefined
    let succeeded = false
    try {
      const command = process.platform === 'win32' ? { file: toNamespacedPath(node), args } : posixFileLockCommand(lock, node, args, 5)
      const env: NodeJS.ProcessEnv = { ...process.env, ICODE_NODE_INSTALLER_JOB: '1' }
      delete env.ICODE_INSTALLER_SHA256
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'ICODE_FILE_LOCK_HELPER') delete env[key]
      }
      const lockHelper = await resolveExecutorWindowsLockHelper(node)
      if (lockHelper) env.ICODE_FILE_LOCK_HELPER = lockHelper
      const child = spawn(command.file, command.args, {
        cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log.fd, log.fd],
        env,
      })
      child.once('error', error => { failure = error })
      child.once('exit', (code, signal) => {
        if (code === 0) succeeded = true
        else failure = new Error(`local installer job exited (${signal ?? code}); see ${id}.log`)
      })
      child.unref()
    } finally { await log.close() }
    const deadline = Date.now() + (process.platform === 'win32' ? 30_000 : 10_000)
    while (Date.now() < deadline) {
      if (failure) throw failure
      if (succeeded || await nodeInstallerJobActive(root, id)) return
      await delay(30)
    }
    throw new Error('local installer job did not acquire its execution lock')
  } finally { await release() }
}
