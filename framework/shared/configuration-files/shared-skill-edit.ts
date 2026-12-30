// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { access, constants, lstat, open, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { checkedDirectory, readBoundedFile } from './native-files.js'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { skillRelativePath, skillResourceKey } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { configurationWrite, type ConfigurationOperationLock, type SharedSkillEditTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { readManagedSkillMarker, type ManagedSkillMarker } from '../agent-runtime-utils/managed-skill-install.js'
import { physicalSharedSkillRoot, withSharedSkillOperation } from '../agent-runtime-utils/shared-skill-address.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
type Authorize = (root: string, name: string, marker: ManagedSkillMarker) => Promise<boolean>
async function exists(path: string) {
  try { await lstat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
export function checkedSharedSkillEditTarget(value: unknown): SharedSkillEditTarget {
  const target = value as SharedSkillEditTarget | undefined
  if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).sort().join(',') !== 'fileIdentity,ownershipRevision,relativePath,root'
    || ![target.root, target.fileIdentity, target.relativePath].every(item => typeof item === 'string' && !!item && item.length <= 4096 && !item.includes('\0'))
    || typeof target.ownershipRevision !== 'string' || !/^[a-f0-9]{64}$/.test(target.ownershipRevision)) throw new Error('共享 Skill 保存目标无效')
  if (!isAbsolute(target.root) || !isAbsolute(target.fileIdentity)) throw new Error('共享 Skill 保存目标必须是绝对路径')
  skillRelativePath(skillResourceKey(target.relativePath))
  return target
}
export function sameSharedSkillEditTarget(a: SharedSkillEditTarget, b: SharedSkillEditTarget): boolean {
  return a.root === b.root && a.relativePath === b.relativePath && a.fileIdentity === b.fileIdentity && a.ownershipRevision === b.ownershipRevision
}

export async function inspectSharedSkillEdit(root: string, relativePath: string, authorize: Authorize) {
  const relative = skillRelativePath(skillResourceKey(relativePath))
  if (relative === '.') throw new Error('共享 Skill 编辑需要独立的 Skill 目录')
  const actualRoot = await physicalSharedSkillRoot(root), parts = relative.split('/')
  if (!await checkedDirectory(actualRoot)) throw new Error('共享 Skill 根目录已不存在')
  let directory = join(actualRoot, 'skills'), reason: string | undefined
  const ownership: Array<unknown> = []
  for (let i = 0; i <= parts.length; i++) {
    if (!await checkedDirectory(directory)) throw new Error('共享 Skill 目录已不存在')
    const builtin = await exists(join(directory, '.teams-builtin-skill.json'))
    const marker = await readManagedSkillMarker(directory)
    ownership.push([i, builtin, marker ?? null])
    if (builtin) reason = 'Teams 内置 Skill · 只读'
    if (marker && (i !== 1 || parts.length !== 1 || !await authorize(actualRoot, parts[0]!, marker))) reason ??= '共享 Skill 安装归属无法确认 · 只读'
    if (i < parts.length) {
      if (await exists(join(directory, 'SKILL.md'))) throw new Error('Skill 目录边界已变化，请重新读取')
      directory = join(directory, parts[i]!)
    }
  }
  const path = join(directory, 'SKILL.md'), content = await readBoundedFile(path)
  if (content === undefined) throw new Error('共享 Skill 文件已不存在')
  try { await access(directory, constants.W_OK); await access(path, constants.W_OK) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EACCES' && (error as NodeJS.ErrnoException).code !== 'EPERM') throw error; reason ??= '共享 Skill 文件或目录没有写入权限' }
  const target: SharedSkillEditTarget = { root: actualRoot, relativePath: relative, fileIdentity: await realpath(path), ownershipRevision: hash(JSON.stringify(ownership)) }
  return { target, path, content, revision: hash(content), readOnlyReason: reason }
}

export async function saveSharedSkillEdit(root: string, relativePath: string, expected: SharedSkillEditTarget, revision: string, content: string, authorize: Authorize, acquireLock: ConfigurationOperationLock, verifySource: () => Promise<void> = async () => {}, onCommit: () => void = () => {}) {
  return configurationWrite(async committing => {
    checkedSharedSkillEditTarget(expected)
    const relative = skillRelativePath(skillResourceKey(relativePath))
    const name = basename(relative)
    if (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Skill 名称必须使用小写字母、数字和单连字符')
    if (Buffer.byteLength(content) > 256 * 1024) throw new Error('共享 Skill 内容超过大小限制')
    const metadata = skillFrontmatter(content)
    if (metadata.error || metadata.name !== basename(relativePath) || !metadata.description?.trim()) throw new Error(metadata.error ?? 'Skill 名称必须与目录一致，且必须提供 description')
    return withSharedSkillOperation(root, acquireLock, async (actualRoot, verifyRoot) => {
      const release = await acquireLock(join(actualRoot, 'skills', '.teams-skill-' + relative.split('/')[0] + '.lock'))
      try {
        const check = async () => {
          await verifySource()
          await verifyRoot()
          const current = await inspectSharedSkillEdit(actualRoot, relativePath, authorize)
          if (current.readOnlyReason) throw new Error(current.readOnlyReason)
          if (!sameSharedSkillEditTarget(current.target, expected)) throw new Error('共享 Skill 来源或安装归属已变化，请重新读取')
          if (current.revision !== revision) throw new Error('共享 Skill 已被修改，请重新读取；草稿已保留')
          return current
        }
        const before = await check(), staged = join(dirname(before.path), `.teams-${randomUUID()}.tmp`)
        let created = false
        try {
          const file = await open(staged, 'wx', 0o600)
          created = true
          try { await file.writeFile(content); await file.sync() } finally { await file.close() }
          await check()
          committing(); onCommit()
          await rename(staged, before.path)
          const after = await inspectSharedSkillEdit(actualRoot, relativePath, authorize)
          if (!sameSharedSkillEditTarget(after.target, expected) || after.content !== content) throw new Error('共享 Skill 已写入，但保存回读不一致，请核对原操作')
          return { ...after, name: metadata.name, description: metadata.description }
        } finally { if (created) await rm(staged, { force: true }) }
      } finally { await release() }
    }, { expectedRoot: expected.root, requireExisting: true })
  })
}
