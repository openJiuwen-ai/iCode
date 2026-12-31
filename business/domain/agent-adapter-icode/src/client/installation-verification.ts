// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { containsPath } from './installation-path.js'
import { launchFileIdentity } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { ChrysUpgradeOperation, ChrysInstallationProof, ChrysOperationIssue, UpgradeStep } from '../shared/chrys.js'

export function installationCheck(operation: ChrysUpgradeOperation): ChrysUpgradeOperation {
  const record = structuredClone(operation)
  for (const key of ['confirmation', 'requestId', 'controls', 'control', 'completedAt', 'recoveryOf', 'retryOf', 'revision', 'updatedAt', 'result', 'step'] as const) delete record[key]
  return { ...record, id: randomUUID(), checkOf: operation.id, state: 'installing', installationEffect: 'unverified',
    cleanupComplete: false, startedAt: new Date().toISOString() }
}

export class InstallationCheckError extends Error {
  constructor(readonly code: string, message: string, readonly guidance: string, readonly changedFiles?: string[], readonly path?: string, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }) }
}
export async function directoryIdentity(path: string): Promise<string> {
  const actual = await realpath(path), info = await lstat(actual, { bigint: true })
  if (!info.isDirectory()) throw new InstallationCheckError('target-changed', '安装目录已不是目录', '检查安装位置，联系维护者处理目录变化。')
  return JSON.stringify([actual, String(info.dev), String(info.ino), String(info.uid), String(info.gid)])
}
export async function optionalLauncherIdentity(entry: string): Promise<string | null> {
  try {
    const file = await lstat(entry)
    if (file.isDirectory()) throw new InstallationCheckError('target-changed', '安装文件已变为目录', '请重新选择安装位置。', undefined, entry)
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  return JSON.stringify(await launchFileIdentity(entry))
}
async function runtimeIdentity(root?: string): Promise<string | null | undefined> {
  if (!root) return undefined
  try { return await directoryIdentity(join(root, 'runtime')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
async function physicalPath(path: string): Promise<string> {
  let cursor = resolve(path)
  const missing: string[] = []
  for (;;) {
    try { await lstat(cursor) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || cursor === dirname(cursor)) throw error
      missing.unshift(basename(cursor))
      cursor = dirname(cursor)
      continue
    }
    return join(await realpath(cursor), ...missing)
  }
}

export async function assertSafeDirectoryMutation(paths: ChrysInstallationProof['dataPaths'], targets: string[]) {
  if (!paths) return
  const roots: string[] = []
  for (const path of new Set([paths.config, paths.sessionRoot])) {
    try { roots.push(await physicalPath(path)) }
    catch (error) {
      throw new InstallationCheckError(path === paths.config ? 'configuration-access' : 'session-access',
        '无法确认用户数据目录', '检查目录路径和访问权限后继续。', undefined, path, error)
    }
  }
  for (const path of new Set(targets)) {
    const actual = await physicalPath(path)
    if (roots.some(root => containsPath(root, actual) || containsPath(actual, root))) {
      throw new InstallationCheckError('data-overlap', '安装位置与用户数据目录重叠', '请检查安装位置和数据目录。', undefined, path)
    }
  }
}

function launcherParts(launcher: string): string[] {
  const fields: unknown = JSON.parse(launcher)
  if (!Array.isArray(fields) || fields.length !== 6 || !fields.every(field => typeof field === 'string'))
    throw new InstallationCheckError('target-changed', '无法识别原来的 iCode 程序', '请重新检查安装状态。')
  return fields
}

export function launcherHash(launcher: string | null) {
  return launcher === null ? undefined : launcherParts(launcher)[5]
}

export async function captureDataIdentity(paths: NonNullable<ChrysInstallationProof['dataPaths']>): Promise<NonNullable<ChrysInstallationProof['dataIdentity']>> {
  const identity = async (path: string) => {
    try { await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    return directoryIdentity(path)
  }
  return { config: await identity(paths.config), sessionRoot: await identity(paths.sessionRoot) }
}
export async function verifyDataIdentity(paths: ChrysInstallationProof['dataPaths'], identity: ChrysInstallationProof['dataIdentity']) {
  if (!paths) return
  if (!identity) throw new InstallationCheckError('evidence-missing', '缺少原配置目录归属记录', '查看诊断并恢复原始目录记录，不能重新取基线。')
  const current = await captureDataIdentity(paths)
  if (identity.config !== null && current.config !== identity.config || identity.sessionRoot !== null && current.sessionRoot !== identity.sessionRoot)
    throw new InstallationCheckError('target-changed', '配置或会话目录身份已变化', '原数据保持不动；查看诊断并恢复原目录归属后再检查。')
}
export async function captureInstallationProof(input: Omit<ChrysInstallationProof, 'launcher' | 'directory' | 'runtime' | 'dataIdentity'>): Promise<ChrysInstallationProof> {
  return { entry: input.entry, dataOperationId: input.dataOperationId, effect: input.effect,
    ...(input.preparationOnly ? { preparationOnly: true as const } : {}),
    ...(input.version ? { version: input.version } : {}), ...(input.dataPaths ? { dataPaths: input.dataPaths } : {}),
    launcher: await optionalLauncherIdentity(input.entry), directory: await directoryIdentity(dirname(input.entry)),
    ...(input.root ? { root: input.root, runtime: await runtimeIdentity(input.root) } : {}) }
}
type LauncherTarget = Pick<ChrysInstallationProof, 'entry' | 'directory' | 'launcher'>

export async function verifyLauncherTarget(proof: LauncherTarget) {
  if (await directoryIdentity(dirname(proof.entry)) !== proof.directory)
    throw new InstallationCheckError('target-changed', '安装目录已变化', '刷新安装状态并检查安装位置。')
  const changed = new InstallationCheckError('target-changed', '安装程序已变化', '请重新检查安装状态。', undefined, proof.entry)
  const file = await lstat(proof.entry, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file && proof.launcher === null) return
  if (!file || !proof.launcher) throw changed
  if (file.isDirectory()) throw new InstallationCheckError('target-changed', '安装文件已变为目录', '请重新选择安装位置。', undefined, proof.entry)
  const expected = launcherParts(proof.launcher)
  if (await realpath(proof.entry) !== expected[0]) throw changed
  const identity = await launchFileIdentity(proof.entry)
  if (identity[0] !== expected[0] || identity[5] !== expected[5]) throw changed
}

export async function verifyLauncherBackup(file: string, digest: string | undefined) {
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') throw new InstallationCheckError('backup-missing', '找不到原版本备份', '请修复安装。', undefined, file)
    throw error
  })
  if (!info.isFile() || !digest || launcherHash(await optionalLauncherIdentity(file)) !== digest)
    throw new InstallationCheckError('backup-invalid', '原版本备份已变化', '请修复安装。', undefined, file)
}

export async function verifyInstallationProof(proof: ChrysInstallationProof) {
  await verifyLauncherTarget(proof)
  if (await runtimeIdentity(proof.root) !== proof.runtime)
    throw new InstallationCheckError('target-changed', '运行环境已变化', '刷新安装状态并检查运行环境。')
}

export function installationIssue(error: unknown, step: UpgradeStep): ChrysOperationIssue {
  type Failure = NodeJS.ErrnoException & { dest?: string; cause?: Failure }
  const outer = error as Failure
  const failure = outer?.cause?.syscall && !outer.syscall ? outer.cause : outer
  const nativeCode = failure?.code ?? failure?.cause?.code
  const systemCode = typeof nativeCode === 'string' && !(failure instanceof InstallationCheckError) ? nativeCode : undefined
  const syscall = failure?.syscall
  const path = failure?.path ?? failure?.cause?.path
  const dest = failure?.dest ?? failure?.cause?.dest
  const pair = Boolean(dest && path)
  const fields = {
    step,
    syscall: syscall?.slice(0, 128), systemCode: systemCode?.slice(0, 128),
    ...(pair ? { sourcePath: path, destinationPath: dest } : { path }),
  }
  if (error instanceof InstallationCheckError) return { ...fields, code: error.code, message: error.message, guidance: error.guidance,
    ...(error.path ? { path: error.path } : {}), ...(error.changedFiles ? { changedFiles: error.changedFiles.slice(0, 128) } : {}) }
  if (systemCode === 'ENOSPC') return { ...fields, code: 'disk-full', message: '磁盘空间不足', guidance: '清理安装位置所在磁盘的空间，再重新执行。' }
  if (systemCode === 'EBUSY' || systemCode === 'ETXTBSY') return { ...fields, code: 'file-busy', message: '安装文件仍被占用', guidance: '保存工作并退出占用程序，再重新检查。' }
  if (pair) return { ...fields, code: 'file-transfer', message: syscall === 'copyfile' ? '复制安装文件失败' : '移动安装文件失败', guidance: '请检查来源文件和目标目录的访问权限。' }
  if (['EACCES','EPERM','EROFS'].includes(systemCode ?? '')) {
    const installation = ['install','remove','verify','restore'].includes(step)
    const writing = installation && ['mkdir','write','chmod','unlink'].includes(syscall ?? '')
    return { ...fields, code: writing ? 'installation-write' : installation ? 'installation-access' : 'directory-access',
      message: writing ? '无法写入安装目录' : installation ? '无法访问安装文件' : '无法访问升级所需文件', guidance: '检查文件权限后继续。' }
  }
  if (['ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET'].includes(systemCode ?? '')) return { ...fields, code: 'network', message: '无法完成网络请求', guidance: '检查网络和归档服务，恢复可达后重试。' }
  return { ...fields, code: 'execution-failed', message: '升级未完成', guidance: '查看诊断后继续升级，或放弃任务。' }
}
