// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { canonicalSharedSkillRoot, sharedSkillAddress, withSharedSkillOperation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { forgetApplicationVersions } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ConfigurationCommitError } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { PublishedResource, ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage, validVersion } from '../shared/validation.js'
import { digestSkillFiles, inspectManagedSkillTarget, inspectManagedSkillOwnership, managedSkillTargetKey, ManagedSkillTargetChanged, installManagedSkill, type ManagedSkillIdentity, type ManagedSkillMarker } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { localResourceLibrary, type SkillWriterCheck } from './local.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex')
const executableSignificant = process.platform !== 'win32'

export type SharedWorkSkillVerification = (
  | { status: 'matched'; directory: string; digest: string; marker: ManagedSkillMarker; syncable: false }
  | { status: 'missing'; directory: string; expectedDigest: string; syncable: true; message: string }
  | { status: 'version-mismatch'; directory: string; expectedDigest: string; actualDigest: string; marker: ManagedSkillMarker; syncable: true; message: string }
  | { status: 'local-modified'; directory: string; expectedDigest: string; actualDigest: string; marker: ManagedSkillMarker; syncable: false; message: string }
  | { status: 'unmanaged-conflict'; directory: string; expectedDigest: string; syncable: false; message: string }
  | { status: 'corrupt'; directory: string; expectedDigest: string; syncable: false; message: string }
) & { targetKey?: string }

export class WorkSkillConfirmationRequired extends Error {
  constructor(readonly verification: SharedWorkSkillVerification) {
    super('共享 Skill 安装目标已变化，请核对当前来源后重新确认同步。')
  }
}

export async function prepareWorkSkill(dataDir: string, resource: PublishedResource, bundle: ResourcePackage, version: string, expectedSha256: string) {
  checkedPackage(bundle)
  const metadata = resource.versions.find(item => item.version === version)
  const raw = JSON.stringify(bundle)
  if (resource.category !== 'skill' || bundle.definition.payload.kind !== 'skill' || !metadata
    || metadata.sha256 !== expectedSha256 || hash(raw) !== expectedSha256 || metadata.bytes !== Buffer.byteLength(raw)) throw new Error('Work Skill package or published checksum mismatch')
  if (!validVersion(version) || !/^[0-9a-f-]{36}$/.test(resource.id)) throw new Error('Invalid work Skill identity')
  const container = join(dataDir, 'work-skills', resource.id, version, 'unapplied')
  const directory = join(container, 'skill')
  await mkdir(dirname(container), { recursive: true, mode: 0o700 })
  const release = await acquireFileLock(container + '.lock')
  const staged = container + '.part-' + randomUUID()
  const stagedSkill = join(staged, 'skill')
  try {
    let exists = false
    try { if (!(await lstat(container)).isDirectory()) throw new Error('Work Skill cache is not a directory'); exists = true }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (!exists) {
      await mkdir(stagedSkill, { recursive: true, mode: 0o700 })
      for (const file of bundle.files) {
        const path = join(stagedSkill, ...file.path.split('/'))
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        const handle = await open(path, 'wx', file.executable ? 0o700 : 0o600)
        try { await handle.writeFile(Buffer.from(file.content, 'base64')); await handle.sync() } finally { await handle.close() }
      }
      await rename(staged, container)
    }
    let remaining = metadata.bytes
    for (const file of bundle.files) {
      const snapshot = await readSkillFile(join(directory, ...file.path.split('/')), remaining)
      remaining -= snapshot.bytes.length
      if (hash(snapshot.bytes) !== file.sha256 || (executableSignificant && snapshot.executable !== !!file.executable)) throw new Error('Pinned work Skill cache has changed')
    }
    const text = Buffer.from(bundle.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/^\uFEFF/, '')
    return { resourceId: resource.id, version, packageSha256: expectedSha256, name: resource.name, sourceDirectory: directory,
      contentSha256: hash(text), files: bundle.files.map(file => ({ path: file.path, sha256: file.sha256, executable: !!file.executable })) }
  } finally { await rm(staged, { recursive: true, force: true }); await release() }
}

export async function verifySharedWorkSkill(
  agentsRoot: string,
  resourceName: string,
  bundle: ResourcePackage,
  expected?: { resourceId?: string; version?: string; serviceOrigin?: string },
): Promise<SharedWorkSkillVerification> {
  const expectedDigest = digestSkillFiles(bundle.files.map(file => ({ path: file.path, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) })))
  let directory = join(agentsRoot, 'skills', resourceName)
  const probeId = expected?.resourceId ?? '00000000-0000-0000-0000-000000000000'
  let inspection: Awaited<ReturnType<typeof inspectManagedSkillTarget>>
  try {
    agentsRoot = await canonicalSharedSkillRoot(agentsRoot)
    directory = join(agentsRoot, 'skills', resourceName)
    inspection = await inspectManagedSkillTarget(agentsRoot, resourceName, {
      resourceId: probeId,
      ...(expected?.serviceOrigin !== undefined ? { serviceOrigin: expected.serviceOrigin } : {}),
      name: resourceName,
    })
  } catch (error) {
    return {
      status: 'corrupt',
      directory,
      expectedDigest,
      syncable: false,
      message: `共享 Skill 目录异常，请人工排查：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (inspection.status === 'absent') {
    const ver = expected?.version ? ` v${expected.version}` : ''
    return {
      status: 'missing',
      directory,
      expectedDigest,
      syncable: true,
      targetKey: managedSkillTargetKey(inspection),
      message: `共享 Skill「${resourceName}${ver}」尚未安装到 ${directory}；确认后可一键同步到目标版本`,
    }
  }
  if (inspection.status === 'unmanaged') {
    return {
      status: 'unmanaged-conflict',
      directory,
      expectedDigest,
      syncable: false,
      message: `${directory} 存在无 Teams 归属标记的用户自有同名 Skill，已阻断启动；请先行处理，Teams 不会覆盖用户资产`,
    }
  }
  const locallyModified = inspection.status === 'local-modified' || (inspection.status === 'foreign-managed' && inspection.locallyModified)
  if (locallyModified) {
    return {
      status: 'local-modified',
      directory,
      expectedDigest,
      actualDigest: inspection.actualDigest,
      marker: inspection.marker,
      syncable: false,
      message: `${directory} 存在本地未保存修改，已阻断启动；请先另存为本地资源或恢复原版本后再试`,
    }
  }
  const versionMatches = expected?.version === undefined || inspection.marker.version === undefined || inspection.marker.version === expected.version
  if (inspection.actualDigest === expectedDigest && inspection.marker.digest === expectedDigest && versionMatches) {
    return { status: 'matched', directory, digest: expectedDigest, marker: inspection.marker, syncable: false, targetKey: managedSkillTargetKey(inspection) }
  }
  const currentEnv = inspection.marker.environmentLabel ?? inspection.marker.serviceOrigin ?? '本机'
  const currentVer = inspection.marker.version ? ` v${inspection.marker.version}` : ''
  const targetVer = expected?.version ? ` v${expected.version}` : ''
  return {
    status: 'version-mismatch',
    targetKey: managedSkillTargetKey(inspection),
    directory,
    expectedDigest,
    actualDigest: inspection.actualDigest,
    marker: inspection.marker,
    syncable: true,
    message: `${directory} 当前为 ${currentEnv} 安装的版本${currentVer}，与作业要求的目标版本${targetVer}不一致；确认后可一键同步到目标版本`,
  }
}

export async function syncWorkSkillToShared(
  dataDir: string,
  agentsRoot: string,
  resource: PublishedResource,
  bundle: ResourcePackage,
  version: string,
  expectedSha256: string,
  options: { confirmed: true; expectedTargetKey?: string; serviceOrigin?: string; environmentLabel?: string; checkSkillWriters?: SkillWriterCheck },
): Promise<{ directory: string; digest: string; localResourceId: string; warnings?: string[] }> {
  if (options.confirmed !== true) throw new Error('同步作业绑定 Skill 需要用户显式确认，禁止静默替换')
  checkedPackage(bundle)
  const metadata = resource.versions.find(item => item.version === version)
  const raw = JSON.stringify(bundle)
  if (resource.category !== 'skill' || bundle.definition.payload.kind !== 'skill' || !metadata
    || metadata.sha256 !== expectedSha256 || hash(raw) !== expectedSha256 || metadata.bytes !== Buffer.byteLength(raw)) {
    throw new Error('Work Skill package or published checksum mismatch')
  }
  return withSharedSkillOperation(agentsRoot, acquireFileLock, async (agentsRoot, verifyRoot) => {
    const precheck = await verifySharedWorkSkill(agentsRoot, resource.name, bundle, { version, serviceOrigin: options.serviceOrigin })
    if (precheck.status === 'unmanaged-conflict' || precheck.status === 'local-modified' || precheck.status === 'corrupt') {
      throw new Error(precheck.message)
    }
    if (!options.expectedTargetKey || options.expectedTargetKey !== precheck.targetKey) throw new WorkSkillConfirmationRequired(precheck)
    const library = localResourceLibrary(dataDir, options.checkSkillWriters)
    await library.initialize()
    const obtained = await library.obtain(resource, bundle, version)
    const catalog = configurationResourceStore(dataDir)
    const current = await catalog.read()
    const local = current.resources.find(item => item.id === obtained.localId)
    if (!local || local.payload.kind !== 'skill') throw new Error('获取后的本地 Skill 资源不可用')
    const identity: ManagedSkillIdentity = {
      resourceId: local.id,
      serviceOrigin: options.serviceOrigin ?? 'local',
      environmentLabel: options.environmentLabel ?? 'local',
      name: resource.name,
      version,
    }
    const nativeId = sharedSkillAddress(agentsRoot, resource.name)
    let installed: Awaited<ReturnType<typeof installManagedSkill>>
    try {
      installed = await installManagedSkill(dataDir, local.payload.directory, agentsRoot, resource.name, identity, { expectedSourceDigest: local.payload.contentDigest, confirmedOverwrite: true, expectedTargetKey: precheck.targetKey, verifyRoot, acquireLock: acquireFileLock })
    } catch (error) {
      if (!(error instanceof ManagedSkillTargetChanged)) throw error
      const latest = await verifySharedWorkSkill(agentsRoot, resource.name, bundle, { version, serviceOrigin: options.serviceOrigin })
      if (latest.status === 'unmanaged-conflict' || latest.status === 'local-modified' || latest.status === 'corrupt') throw new Error(latest.message)
      throw new WorkSkillConfirmationRequired(latest)
    }
    const ownership = await inspectManagedSkillOwnership(agentsRoot, resource.name, identity)
    if (!('marker' in ownership) || ownership.status !== 'owned' || ownership.marker.digest !== installed.digest) throw new Error('Skill 已安装，但目录归属在登记前变化，请重新核对；旧关系未自动清理')
    const warnings: string[] = []
    try { await catalog.bindSharedSkill({ resourceId: local.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId, appliedRevision: local.revision, created: true }, current.revision!) }
    catch (error) {
      if (!(error instanceof ConfigurationCommitError)) throw new Error('Skill 安装已完成，但应用关系登记未确认，请重新读取核对：' + (error instanceof Error ? error.message : String(error)), { cause: error })
      warnings.push('安装与应用关系已保存，但登记回执或收尾未完成，请刷新核对')
    }
    const old = current.applications.filter(link => link.target === USER_SHARED_SKILLS_TARGET && link.nativeId === nativeId && link.resourceId !== local.id)
    if (old.length) try { await forgetApplicationVersions(dataDir, old.map(link => ({ localId: link.resourceId, target: link.target, nativeId: link.nativeId })), acquireFileLock) }
    catch (error) { warnings.push('安装与应用关系已更新，旧应用版本补记未清理：' + (error instanceof Error ? error.message : String(error))) }
    return { directory: installed.target, digest: installed.digest, localResourceId: local.id, ...(warnings.length ? { warnings } : {}) }
  })
}
