// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { buildClientProcessRunners } from '../../../../engineering/release/build/client-process-runners.js'

const repoRoot = resolve(import.meta.dirname, '../../../..')
const sourceFile = join(repoRoot, 'framework', 'client', 'installation', 'src', 'native', 'windows-control-pipe.go')
const targetFile = join(repoRoot, 'dist', 'deploy', 'win32-x64', 'control-pipe.exe')
const stampFile = join(repoRoot, 'dist', 'deploy', 'win32-x64', '.control-pipe.sha256')

let inflight: Promise<string | undefined> | undefined

async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function buildIfNeeded(): Promise<string> {
  const sourceHash = createHash('sha256').update(await readFile(sourceFile)).digest('hex')
  if (existsSync(targetFile) && await readOptionalText(stampFile) === sourceHash) return targetFile

  const stagingRoot = await mkdtemp(join(tmpdir(), 'teams-control-pipe-build-'))
  try {
    await buildClientProcessRunners(
      { has: id => id === 'client-installer', version: '2.0.0', finalVersions: new Map(), declaredSkillVersions: {}, componentVersion: () => '2.0.0' },
      { outputRoot: stagingRoot, onlyWindowsControlPipe: true },
    )
    const built = join(stagingRoot, 'deploy', 'win32-x64', 'control-pipe.exe')
    await mkdir(dirname(targetFile), { recursive: true })
    const pendingTarget = `${targetFile}.${process.pid}.${randomUUID()}.tmp`
    await copyFile(built, pendingTarget)
    try {
      await rename(pendingTarget, targetFile)
    } catch (error) {
      await rm(pendingTarget, { force: true })
      const code = (error as NodeJS.ErrnoException).code
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EEXIST') && existsSync(targetFile) && await readOptionalText(stampFile) === sourceHash) {
        return targetFile
      }
      throw error
    }
    const pendingStamp = `${stampFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(pendingStamp, `${sourceHash}\n`, { encoding: 'utf8', flush: true })
    await rename(pendingStamp, stampFile)
    return targetFile
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}

export async function ensureWindowsControlPipeHelper(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  if (!inflight) {
    inflight = buildIfNeeded().catch(error => {
      inflight = undefined
      throw error
    })
  }
  return inflight
}
