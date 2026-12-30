// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { opendir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  inspectSkillLocation, sameSkillLocation, verifySkillLocation, withinSkillDirectory, compareSkillPaths,
  type CheckedSkillLocation, type SkillSourceCheck, type SkillSourceInput,
} from '@icode-teams/plugin-sdk/node/skill-source'
import { checkSkillPathsV2, reservedSkillPart, skillDirectoryPartV2, skillFilePartV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import type { SkillChoice, SkillListingLimit } from './skill-selection-model.js'

export interface SkillListingBudget {
  depth: number
  entries: number
}

export interface SkillCandidate {
  choice: SkillChoice
  location: CheckedSkillLocation
  ancestors: CheckedSkillLocation[]
}

export async function listSkillFiles(input: SkillSourceInput, source: SkillSourceCheck, budget: SkillListingBudget) {
  if (![budget.depth, budget.entries].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Skill 附件列举预算无效')
  const { snapshot } = source
  const root = await inspectSkillLocation(input.entryRoot, '.', input)
  if (root.kind !== 'directory' || snapshot.entryRoot !== input.entryRoot || snapshot.realRoot !== root.realPath
    || JSON.stringify(root.links) !== JSON.stringify(snapshot.rootLinks)) throw new Error('Skill 来源目录已变化，请重新核对')
  const candidates: SkillCandidate[] = [], limits: SkillListingLimit[] = [], directories = [root]
  let expanded = 0
  async function visit(location: CheckedSkillLocation, ancestors: CheckedSkillLocation[], externalRoot?: string) {
    const { kind, path, realPath } = location
    if (kind === 'directory' && ancestors.some(parent => sameSkillLocation(parent.realPath, realPath))) throw new Error('附件目录链接循环：' + path)
    if (externalRoot && !withinSkillDirectory(externalRoot, realPath)) {
      limits.push({ path, reason: 'outside' })
      return
    }
    const external = path !== 'SKILL.md' && !withinSkillDirectory(root.realPath, realPath)
    if (kind !== 'directory') {
      const linked = location.links.length || ancestors.length > 1
      candidates.push({ choice: { path, external, broken: kind === 'missing', bytes: location.size,
        ...(linked && !external && path !== 'SKILL.md' ? { internalPath: relative(root.realPath, realPath).split(sep).join('/') } : {}),
        ...(linked ? { linkedFrom: realPath } : {}) }, location, ancestors })
      return
    }
    directories.push(location)
    if (ancestors.length > budget.depth) {
      limits.push({ path, reason: 'depth', limit: budget.depth })
      return
    }
    const parents = [...ancestors, location]
    const scope = externalRoot ?? (external ? realPath : undefined)
    const names = new Set<string>()
    for await (const entry of await opendir(realPath)) {
      input.signal?.throwIfAborted()
      if (expanded >= budget.entries) {
        limits.push({ path, reason: 'entries', limit: budget.entries })
        break
      }
      expanded++
      const child = path + '/' + entry.name
      if (scope && !reservedSkillPart(entry.name) && (!skillFilePartV2(entry.name) || entry.isDirectory() && !skillDirectoryPartV2(entry.name))) {
        limits.push({ path: child, reason: 'unsupported-path' })
        continue
      }
      if (names.has(entry.name.toLowerCase())) throw new Error('Skill 附件路径大小写冲突：' + child)
      names.add(entry.name.toLowerCase())
      if (!skillFilePartV2(entry.name)) throw new Error('Skill 附件路径无效或为保留文件：' + child)
      const next = await inspectSkillLocation(join(realPath, entry.name), child, input)
      if (next.kind === 'directory' && !skillDirectoryPartV2(entry.name)) {
        if (!scope) throw new Error('Skill 附件目录名无效：' + child)
        limits.push({ path: child, reason: 'unsupported-path' })
        continue
      }
      await visit(next, parents, scope)
    }
    await verifySkillLocation(location, input)
  }
  checkSkillPathsV2(snapshot.entries.map(entry => entry.path))
  for (const entry of snapshot.entries) {
    const location = await inspectSkillLocation(join(root.realPath, entry.path), entry.path, input)
    const expectedKind = entry.kind === 'attachment-link' ? entry.targetKind : 'file'
    if (location.kind !== expectedKind || (entry.kind === 'file'
      ? location.links.length > 0
      : entry.realPath !== location.realPath || JSON.stringify(entry.links) !== JSON.stringify(location.links))) {
      throw new Error('Skill 文件或链接已变化，请重新核对：' + entry.path)
    }
    await visit(location, [root])
  }
  await verifySkillLocation(root, input)
  candidates.sort((a, b) => compareSkillPaths(a.choice, b.choice))
  checkSkillPathsV2(candidates.map(item => item.choice.path))
  return { candidates, limits, directories }
}
