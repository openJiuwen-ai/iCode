// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { ConfigurationOperationLock } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const tag = 'shared-skill-v2'
const addressRoot = (root: string) => process.platform === 'win32' ? root.toLowerCase() : root
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export function sharedSkillAddress(agentsRoot: string, name: string): string {
  if (!isAbsolute(agentsRoot) || agentsRoot.includes('\0') || agentsRoot.length > 1024 || !skillName.test(name) || name.length > 64) throw new Error('共享 Skill 地址无效')
  const root = resolve(agentsRoot)
  const address = JSON.stringify([tag, addressRoot(root), name])
  if (address.length > 2048) throw new Error('共享 Skill 地址超过长度限制')
  return address
}
export function parseSharedSkillAddress(nativeId: string): { agentsRoot: string; name: string } | undefined {
  if (/^skill\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(nativeId) && nativeId.length <= 70) return undefined
  let value: unknown
  try { value = JSON.parse(nativeId) } catch (error) { throw new Error('共享 Skill 地址损坏', { cause: error }) }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== tag || typeof value[1] !== 'string' || typeof value[2] !== 'string' || sharedSkillAddress(value[1], value[2]) !== nativeId) throw new Error('共享 Skill 地址损坏')
  return { agentsRoot: value[1], name: value[2] }
}
export async function physicalSharedSkillRoot(agentsRoot: string): Promise<string> {
  sharedSkillAddress(agentsRoot, 'lock')
  const suffix: string[] = []
  for (let part = resolve(agentsRoot); ; part = dirname(part)) {
    try { await lstat(part) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(part) === part) throw error
      suffix.unshift(basename(part))
      continue
    }
    const physical = await realpath(part)
    if (!(await lstat(physical)).isDirectory()) throw new Error('共享 Skill 根必须指向目录')
    return join(physical, ...suffix)
  }
}

export async function canonicalSharedSkillRoot(agentsRoot: string): Promise<string> {
  return addressRoot(await physicalSharedSkillRoot(agentsRoot))
}

export async function recordedSharedSkillRoot(agentsRoot: string): Promise<string> {
  const physical = await physicalSharedSkillRoot(agentsRoot)
  if (addressRoot(physical) !== addressRoot(resolve(agentsRoot))) throw new Error('原共享 Skill 安装目录已被重定向，请核对目录')
  return physical
}

export async function withSharedSkillOperation<T>(agentsRoot: string, acquireLock: ConfigurationOperationLock, work: (root: string, verifyRoot: () => Promise<void>) => Promise<T>, options?: { expectedRoot?: string; requireExisting?: boolean }): Promise<T> {
  const root = await physicalSharedSkillRoot(agentsRoot)
  if (options?.expectedRoot !== undefined && options.expectedRoot !== root) throw new Error('共享 Skill 目录指向已变化，请重新读取')
  const verifyRoot = async () => {
    if (await physicalSharedSkillRoot(agentsRoot) !== root) throw new Error('共享 Skill 目录指向已变化，请重新读取')
  }
  if (options?.requireExisting) await lstat(root)
  else await mkdir(root, { recursive: true, mode: 0o700 })
  await recordedSharedSkillRoot(root)
  const release = await acquireLock(join(root, '.teams-shared-skill-operation.lock'), { waitMs: 8_000 })
  try {
    await verifyRoot()
    return await work(root, verifyRoot)
  } finally { await release() }
}
