// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, parse } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { resolveSkillLocation, sameSkillLocation } from './skill-location.js'
import { extendedSkillPaths } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import type { ConfigurationDefinition, SharedConfigurationResource, StoredConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedManagedSkillManifest, digestSkillFiles, isLibrarySource, readManagedSkillDirectoryFiles, readManagedSkillLibraryManifest, readSkillManifestValue, writeManagedSkillManifest } from './managed-skill-install.js'
import { checkedSkillSourceManifest, serializeSkillSourceManifest, type SkillSourceCheck, type SkillSourceSnapshot } from './skill-source.js'

const suffix = '.manifest.json'
export type SkillFiles = Awaited<ReturnType<typeof readManagedSkillDirectoryFiles>>

export async function prepareStoredSkill(dataDir: string, definition: ConfigurationDefinition, resourceId: string, previous?: SharedConfigurationResource, verifiedFiles?: SkillFiles, managedWrite?: { digest: string; extended: boolean }) {
  const payload = definition.payload
  if (payload.kind !== 'skill') return { definition: definition as StoredConfigurationDefinition, createdManifest: undefined as string | undefined }
  const previousSource = previous && await storedSourceSkill(dataDir, previous)
  if (previousSource?.snapshot) throw new Error('请从来源卡核对后更新，不能用普通文件清单替换原来源')
  const files = verifiedFiles ?? await readManagedSkillDirectoryFiles(payload.directory, true)
  const primary = files.find(file => file.path === 'SKILL.md')
  if (!primary || primary.sha256 !== createHash('sha256').update(payload.content).digest('hex')) throw new Error('Skill 主文件已变化，请重新读取本地资源')
  const contentDigest = digestSkillFiles(files)
  const managed = isLibrarySource(dataDir, payload.directory)
  if (managedWrite && (!managed || managedWrite.digest !== contentDigest)) throw new Error('Skill 文件与本次核对的内容不一致，本机资源未更新')
  if (extendedSkillPaths(files) && !managedWrite?.extended) throw new Error('新版 Skill 路径需要先核对资源插件与 Agent 管理版本')
  if (previous?.payload.kind === 'skill' && previous.payload.directory === payload.directory && previous.payload.contentDigest === contentDigest) {
    if (!previousSource) await readStoredSkillManifest(previous)
    return { definition: { ...definition, payload: previous.payload } satisfies StoredConfigurationDefinition, createdManifest: undefined }
  }
  const manifestRoot = managed ? payload.directory : join(dataDir, 'skill-manifests', randomUUID())
  let createdManifest: string | undefined
  let existing: Awaited<ReturnType<typeof readManagedSkillLibraryManifest>> | undefined
  if (managed) {
    try { existing = await readManagedSkillLibraryManifest(manifestRoot) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  if (existing) {
    if (existing.resourceId !== resourceId || digestSkillFiles(existing.files) !== contentDigest) throw new Error('受管 Skill 清单归属或内容已变化，未保存资源')
  } else {
    await mkdir(dirname(manifestRoot), { recursive: true, mode: 0o700 })
    if (!managed) await checkManifestDirectory(dirname(manifestRoot))
    try { await writeManagedSkillManifest(manifestRoot, resourceId, files) } catch (error) {
      try {
        const written = await readManagedSkillLibraryManifest(manifestRoot)
        if (written.resourceId === resourceId && digestSkillFiles(written.files) === contentDigest) await rm(manifestRoot + suffix)
      } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw new AggregateError([error, cleanup], 'Skill 清单准备失败且清理未完成') }
      throw error
    }
    createdManifest = manifestRoot + suffix
  }
  return { definition: { ...definition, payload: { kind: 'skill', directory: payload.directory, contentDigest, manifest: manifestRoot + suffix } } satisfies StoredConfigurationDefinition, createdManifest }
}

export async function readStoredSkillManifest(resource: SharedConfigurationResource) {
  if (resource.payload.kind !== 'skill') throw new Error('资源不是 Skill')
  const { manifest, contentDigest } = resource.payload
  if (!manifest.endsWith(suffix)) throw new Error('Skill 清单位置无效')
  const baseline = await readManagedSkillLibraryManifest(manifest.slice(0, -suffix.length))
  if (baseline.resourceId !== resource.id || digestSkillFiles(baseline.files) !== contentDigest) throw new Error('Skill 文件清单与资源目录不一致')
  return baseline
}

export async function verifyStoredSkill(resource: SharedConfigurationResource, actual?: SkillFiles) {
  await readStoredSkillManifest(resource)
  if (resource.payload.kind !== 'skill') throw new Error('资源不是 Skill')
  const files = actual ?? await readManagedSkillDirectoryFiles(resource.payload.directory, true)
  if (digestSkillFiles(files) !== resource.payload.contentDigest) throw new Error('Skill 内容已修改，请重新读取来源或另存本地资源')
  return files
}

async function checkManifestDirectory(directory: string) {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('来源 Skill 清单目录必须是普通目录')
}

export async function storedSourceSkill(dataDir: string, resource: SharedConfigurationResource) {
  if (resource.payload.kind !== 'skill' || isLibrarySource(dataDir, resource.payload.directory)) return
  const manifest = resource.payload.manifest
  if (dirname(manifest) !== join(dataDir, 'skill-manifests') || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.manifest\.json$/.test(basename(manifest))) throw new Error('来源 Skill 清单不在 Teams 专属目录')
  await checkManifestDirectory(dirname(manifest))
  const source = manifest.slice(0, -suffix.length), value = await readSkillManifestValue(source)
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 2) {
    return { manifest, snapshot: checkedSkillSourceManifest(value, resource.id, resource.payload.directory, resource.payload.contentDigest) }
  }
  const baseline = checkedManagedSkillManifest(value, source)
  if (baseline.resourceId !== resource.id || digestSkillFiles(baseline.files) !== resource.payload.contentDigest) throw new Error('Skill 文件清单与资源目录不一致')
  return { manifest, files: baseline.files }
}

export async function skillSourcePosition(snapshot: SkillSourceSnapshot | undefined, directory: string) {
  const entry = snapshot?.entryRoot ?? directory
  let current
  try { current = await resolveSkillLocation(entry, '.') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await lstat(parse(entry).root)
    return { state: 'missing' as const, entry }
  }
  if (current.kind === 'missing') {
    await lstat(parse(current.realPath).root)
    return { state: 'missing' as const, entry, ...current }
  }
  if (snapshot ? !sameSkillLocation(current.realPath, directory) || !isDeepStrictEqual(snapshot.rootLinks, current.links) : current.links.length > 0) {
    return { state: 'redirected' as const, entry, ...current }
  }
  if (!(await lstat(current.realPath)).isDirectory()) throw new Error('原 Skill 位置已不是目录，请核对：' + entry)
  return { state: 'present' as const, entry, ...current }
}

export type SkillSourcePosition = Awaited<ReturnType<typeof skillSourcePosition>>
export async function assertSkillRelocation(snapshot: SkillSourceSnapshot | undefined, directory: string, expected: SkillSourcePosition) {
  const current = await skillSourcePosition(snapshot, directory)
  if (current.state === 'present' || !isDeepStrictEqual(expected, current)) throw new Error('原 Skill 位置仍可用或已变化，未重新指定：' + current.entry)
}

export async function checkedSourceSkillManifest(dataDir: string, resource: SharedConfigurationResource) {
  return (await storedSourceSkill(dataDir, resource))?.manifest
}

export async function prepareSourceSkill(dataDir: string, resourceId: string, check: SkillSourceCheck) {
  const directory = check.snapshot.realRoot
  if (isLibrarySource(dataDir, directory)) throw new Error('不能接管 Teams 已管理的 Skill 目录')
  const raw = serializeSkillSourceManifest(resourceId, check.snapshot)
  checkedSkillSourceManifest(JSON.parse(raw), resourceId, directory, check.contentDigest)
  const root = join(dataDir, 'skill-manifests'), manifest = join(root, randomUUID() + suffix)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await checkManifestDirectory(root)
  const staged = manifest + '.part-' + randomUUID()
  try {
    await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
    await checkManifestDirectory(root)
    await rename(staged, manifest)
  } catch (error) {
    await checkManifestDirectory(root)
    await rm(staged, { force: true })
    try {
      const written = await readSkillManifestValue(manifest.slice(0, -suffix.length))
      checkedSkillSourceManifest(written, resourceId, directory, check.contentDigest)
      await checkManifestDirectory(root)
      await rm(manifest)
    } catch (cleanup) {
      if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw new AggregateError([error, cleanup], '来源清单写入失败且无法确认清理结果')
    }
    throw error
  }
  const definition: StoredConfigurationDefinition = { category: 'skill', name: check.name, toolType: null,
    ...(check.description ? { description: check.description } : {}),
    payload: { kind: 'skill', directory, contentDigest: check.contentDigest, manifest } }
  return definition
}

export async function removeSourceSkillManifest(dataDir: string, resource: SharedConfigurationResource) {
  const manifest = await checkedSourceSkillManifest(dataDir, resource)
  if (manifest) await rm(manifest)
}
