// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientEnvironmentStateOwners } from './environment-state.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'

const names = clientEnvironmentStateOwners.flatMap(owner => [...owner.files])
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
interface Switch { schema: 1; id: string; before: string; after: string; files: string[] }
async function present(path: string) {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function recoverEnvironmentSwitch(dataDir: string) {
  const file = join(dataDir, 'environment-switch.json')
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const record = JSON.parse(text) as Switch
  if (!record || record.schema !== 1 || !/^[a-f0-9-]{36}$/.test(record.id) || !/^[a-f0-9]{64}$/.test(record.before)
    || !/^[a-f0-9]{64}$/.test(record.after) || !Array.isArray(record.files) || new Set(record.files).size !== record.files.length
    || record.files.some(name => !names.includes(name))) throw new Error('本地环境切换记录无效')
  const current = digest(await readFile(join(dataDir, 'client.env'), 'utf8'))
  if (current !== record.before && current !== record.after) throw new Error('本地配置与环境切换记录冲突')
  for (const name of record.files) {
    const source = join(dataDir, name), archive = join(dataDir, 'environment-history', record.id, name)
    const live = await present(source), saved = await present(archive)
    if (live === saved) throw new Error('本地环境切换数据缺失或冲突')
    if (current === record.before && saved) await rename(archive, source)
    if (current === record.after && live) await rename(source, archive)
  }
  await unlink(file)
}

export async function assertEnvironmentIdle(dataDir: string) {
  for (const owner of clientEnvironmentStateOwners) await owner.assertIdle(dataDir)
}

export async function switchEnvironment(dataDir: string, before: string, after: string) {
  await recoverEnvironmentSwitch(dataDir)
  const id = randomUUID(), archive = join(dataDir, 'environment-history', id)
  await mkdir(archive, { recursive: true, mode: 0o700 })
  await atomicWrite(join(archive, 'client.env'), before, 0o600)
  const files: string[] = []
  for (const name of names) if (await present(join(dataDir, name))) files.push(name)
  const record: Switch = { schema: 1, id, before: digest(before), after: digest(after), files }
  await atomicWrite(join(dataDir, 'environment-switch.json'), JSON.stringify(record), 0o600)
  try {
    for (const name of files) await rename(join(dataDir, name), join(archive, name))
    await atomicWrite(join(dataDir, 'client.env'), after, 0o600)
  } finally { await recoverEnvironmentSwitch(dataDir) }
}
