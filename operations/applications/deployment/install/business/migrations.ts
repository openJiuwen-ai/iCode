// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chown, lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PreparedDeploymentMigration } from '../../../../../engineering/release/contracts/deployment-migration.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkDeploymentDatabaseConnection } from './database.js'
import { runtimeDirectory } from './runtime-inputs.js'

const exec = promisify(execFile)
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
async function atomic(file: string, content: string) {
  const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try { await writeFile(pending, content, { flag: 'wx', mode: 0o600, flush: true }); await rename(pending, file) }
  finally { await rm(pending, { force: true }) }
}

export function assertMigrationRelease(migration: PreparedDeploymentMigration, releases: ReleaseManifest[]) {
  const release = releases.find(item => item.componentId === migration.componentId)
  if (!release || release.version !== migration.version || release.sha256 !== migration.artifactSha256 || release.source?.commit !== migration.sourceCommit) throw new Error('migration differs from the frozen published component')
}

export async function reconcileDeploymentMigration(input: {
  root: string; staging: string; migration: PreparedDeploymentMigration; program: string; connection: string
  action: 'plan' | 'apply' | 'verify'; nodeOptions?: string
}) {
  const { migration } = input
  if (hash(input.program) !== migration.sha256) throw new Error('migration program transport digest differs')
  const database = await checkDeploymentDatabaseConnection(input.connection)
  const identity = { componentId: migration.componentId, version: migration.version, artifactSha256: migration.artifactSha256,
    sourceCommit: migration.sourceCommit, programSha256: migration.sha256, database }
  const receipts = join(input.root, 'config', 'migrations')
  await runtimeDirectory(receipts, process.getuid!(), false)
  const receipt = join(receipts, `${hash(JSON.stringify(identity))}.json`)
  if (input.action === 'plan') return { ...identity, action: 'migrate' }
  if (input.action === 'verify') {
    const info = await lstat(receipt)
    if (!info.isFile() || info.uid !== process.getuid!() || info.mode & 0o077 || await readFile(receipt, 'utf8') !== JSON.stringify(identity)) throw new Error('migration receipt differs from its published identity, database or successful state')
    return { ...identity, action: 'verified' }
  }
  await runtimeDirectory(join(input.root, 'config'), process.getuid!(), true, 0o755)
  await runtimeDirectory(receipts, process.getuid!(), true)
  const directory = await lstat(receipts)
  if (directory.uid !== process.getuid!() || directory.mode & 0o077) throw new Error('migration receipt directory must be private and operator-owned')
  await atomic(receipt, JSON.stringify({ ...identity, status: 'running' }))
  const execution = await mkdtemp('/tmp/icode-deployment-migration-')
  const executionUid = process.getuid!() === 0 ? 65534 : process.getuid!()
  const executionGid = process.getuid!() === 0 ? 65534 : process.getgid!()
  try {
    const file = join(execution, 'migration.mjs')
    await atomic(file, input.program)
    await chown(file, executionUid, executionGid)
    await chown(execution, executionUid, executionGid)
    const result = await exec(process.execPath, [file], { cwd: execution, uid: executionUid, gid: executionGid,
      env: { PATH: process.env.PATH, USER: process.env.USER, ...(input.nodeOptions ? { NODE_OPTIONS: input.nodeOptions } : {}), [migration.connectionEnvironment]: input.connection },
      timeout: 120_000, maxBuffer: 1024 * 1024 })
    await atomic(`${receipt}.log`, result.stdout + result.stderr)
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string }
    await atomic(`${receipt}.log`, (failure.stdout ?? '') + (failure.stderr ?? ''))
    await atomic(receipt, JSON.stringify({ ...identity, status: 'failed' }))
    throw new Error(`deployment migration failed: ${migration.componentId}; the plugin will not be activated`)
  } finally {
    await rm(execution, { recursive: true, force: true })
  }
  await atomic(receipt, JSON.stringify(identity))
  return { ...identity, action: 'migrated', executionUid }
}
