// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { InstallationTarget, InstallationTransaction } from '../contracts/installation.js'
import { clientUpdateReleaseError, clientUpdateReleaseBudgetError } from '../contracts/client-updates.js'
import { isDeepStrictEqual } from 'node:util'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { checkBinding } from '../../application/src/bound-installation.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import { atomicReadUtf8, atomicRemove, atomicRemoveIfPresent, atomicWrite, retryWindowsTransientAccess, type WindowsTransientRetryOptions } from '../../../shared/atomic-file/atomic-file.js'
import { checkedProductInstallation } from '../../installation/src/product-installation.js'

export async function withInstallationIntent<T>(root: string, work: () => Promise<T>): Promise<T> {
  await mkdir(join(root, 'installation'), { recursive: true, mode: 0o700 })
  const release = await acquireFileLock(join(root, 'installation/intent.lock'), { waitMs: 30_000 })
  try { return await work() } finally { await release() }
}

export class InvalidInstallationJournalError extends Error {}

export function installationDirectory(root: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || resolve(root) !== root) throw new Error('invalid installation transaction binding')
  return join(root, 'installation', 'transactions', id)
}

export function installationStageDirectory(root: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || resolve(root) !== root) throw new Error('invalid installation transaction binding')
  return join(root, 'installation', 's', id.slice(0, 12))
}

export async function commitInstallationJson(file: string, value: unknown, options?: WindowsTransientRetryOptions) {
  const bytes = JSON.stringify(value)
  if (Buffer.byteLength(bytes) > 16 * 1024 * 1024) throw new Error('installation record exceeds byte budget')
  await atomicWrite(file, bytes, 0o600, options)
}

export async function removeInstallationFile(file: string) {
  await atomicRemove(file)
}

export async function removeInstallationFileIfPresent(file: string) {
  await atomicRemoveIfPresent(file)
}

export async function installationPathPresent(file: string): Promise<boolean> {
  try { await retryWindowsTransientAccess(() => lstat(file)); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

const isTrustedTeamsFeedRelease = (release: { npmArtifact?: unknown; sourceKind?: unknown; publisher?: unknown }): boolean =>
  release.npmArtifact === undefined
  && release.sourceKind === 'teams'
  && typeof release.publisher === 'string'
  && /^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(release.publisher)

export function checkedInstallationTarget(value: InstallationTarget, nodeId: string, bootstrap = false) {
  const releasesError = bootstrap ? clientUpdateReleaseBudgetError : clientUpdateReleaseError
  if (!value || !/^[a-f0-9]{64}$/.test(value.id) || !Number.isSafeInteger(value.revision) || value.revision < 1 || value.nodeId !== nodeId
    || (!value.productRelease || value.releases.length ? releasesError(value.releases) : undefined) || new Set(value.releases.map(r => r.componentId)).size !== value.releases.length
    || value.executor !== undefined && (value.executor.componentId !== 'client-installer' || releasesError([value.executor]) || !/^[a-f0-9]{64}$/.test(value.executor.sha256) || typeof value.artifactUrls?.[value.executor.sha256] !== 'string')
    || !value.artifactUrls || value.releases.some(r => !/^[a-f0-9]{64}$/.test(r.sha256) || typeof value.artifactUrls[r.sha256] !== 'string')) throw new Error('invalid bound installation target')
  for (const release of value.releases) checkedArtifactDownloadUrl(value.artifactUrls[release.sha256])
  if (value.productRelease) {
    checkedProductInstallation({ release: value.productRelease, deploymentId: value.id })
    for (const release of value.releases) if (
      !isTrustedTeamsFeedRelease(release)
      && !value.productRelease.members.some(member => member.componentId === release.componentId
        && member.version === release.version && member.sha256 === release.sha256)
    ) throw new Error('installation target escaped its product baseline')
  }
  if (value.executor) checkedArtifactDownloadUrl(value.artifactUrls[value.executor.sha256])
  return value
}

export function sameInstallationTarget(left: InstallationTarget, right: InstallationTarget) {
  return isDeepStrictEqual({ ...left, artifactUrls: {} }, { ...right, artifactUrls: {} })
}

export async function readInstallationTransaction(root: string, id: string): Promise<InstallationTransaction | undefined> {
  let bytes: string
  try { bytes = await atomicReadUtf8(join(installationDirectory(root, id), 'record.json')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  try {
    const record = JSON.parse(bytes) as InstallationTransaction
    if (record.schema !== 1 || record.root !== root || record.platform !== `${process.platform}-${process.arch}` || record.target?.id !== id
      || !['preparing', 'prepared', 'applying', 'verifying', 'applied', 'rolling-back', 'rolled-back', 'failed', 'repair-required', 'cancelled'].includes(record.phase)
      || !record.executor || !/^[a-f0-9]{64}$/.test(record.executor.sha256) || !/^[a-f0-9]{64}$/.test(record.executor.nodeSha256)
      || record.repairResolvedBy !== undefined && (typeof record.repairResolvedBy !== 'string' || !/^[a-f0-9]{64}$/.test(record.repairResolvedBy))
      || record.supervisorBaseline !== undefined && (!record.supervisorBaseline || !/^[a-f0-9]{64}$/.test(record.supervisorBaseline.sha256) || !/^[a-f0-9]{64}$/.test(record.supervisorBaseline.nodeSha256))) throw new Error('invalid installation transaction record')
    checkedInstallationTarget(record.target, record.target.nodeId, !!record.bootstrap)
    if (record.bootstrap) {
      const { binding, plan, server, migrateServiceManager, environment = {} } = record.bootstrap
      checkBinding(binding)
      const { planId, ...content } = plan
      if (binding.root !== root || binding.platform !== process.platform || plan.environment !== binding.profile || plan.platform !== record.platform
        || migrateServiceManager !== undefined && (migrateServiceManager !== true || binding.serviceManager !== 'node' || binding.platform === 'win32')
        || sha256(Buffer.from(JSON.stringify(content))) !== planId || !Array.isArray(plan.artifacts)
        || record.target.releases.length !== plan.artifacts.filter(item => item.type !== 'runtime').length
        || record.target.releases.some(release => !plan.artifacts.some(item => item.componentId === release.componentId && item.version === release.version && item.sha256 === release.sha256))
        || record.target.executor?.sha256 !== record.executor.sha256
        || !isDeepStrictEqual(record.target.productRelease, plan.productRelease)
        || Object.entries(environment).some(([key, value]) => !['ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT', 'ICODE_INSTALL_INSTANCE', 'ICODE_BUSINESS_URL'].includes(key) || typeof value !== 'string' || /[\r\n\0]/.test(value))) throw new Error('invalid full installation binding')
      checkedArtifactDownloadUrl(server)
      if (record.fullBaseline && (typeof record.fullBaseline.switching !== 'boolean' || !Array.isArray(record.fullBaseline.programs)
        || record.fullBaseline.programs.some(name => !['app', 'runtime'].includes(name)) || new Set(record.fullBaseline.programs).size !== record.fullBaseline.programs.length)) throw new Error('invalid full installation baseline')
    }
    return record
  } catch (error) {
    throw new InvalidInstallationJournalError(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export interface ReadInstallationOwnerOptions extends WindowsTransientRetryOptions {
  readFile?: (path: string) => Promise<string>
}

export async function readInstallationOwner(root?: string, options?: ReadInstallationOwnerOptions): Promise<InstallationTransaction | undefined> {
  if (!root) return
  const ownerFile = join(root, 'installation', 'owner.json')
  const readOwner = options?.readFile ?? ((path: string) => readFile(path, 'utf8'))
  let raw: string
  try { raw = await retryWindowsTransientAccess(() => readOwner(ownerFile), options) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  let owner: { id: string }
  try { owner = JSON.parse(raw) }
  catch (error) { throw new InvalidInstallationJournalError('invalid installation owner', { cause: error }) }
  if (!owner || Object.keys(owner).join() !== 'id' || !/^[a-f0-9]{64}$/.test(owner.id)) throw new InvalidInstallationJournalError('invalid installation owner')
  const transaction = await readInstallationTransaction(root, owner.id)
  if (!transaction) throw new InvalidInstallationJournalError('installation owner has no transaction')
  return transaction
}

export async function installationOwner(root?: string): Promise<InstallationTransaction | undefined> {
  const transaction = await readInstallationOwner(root)
  return transaction && ['prepared', 'applying', 'verifying', 'rolling-back', 'repair-required'].includes(transaction.phase) ? transaction : undefined
}

export async function beginFullRepair(root: string, planId: string, offer?: { id: string; planId: string }, inspected?: { previous?: InstallationTransaction; damaged?: boolean; requestId?: string }) {
  if (!/^[a-f0-9]{64}$/.test(planId)) throw new Error('invalid full installation repair plan')
  let previous = inspected ? inspected.previous : await readInstallationOwner(root)
  if (!previous && !inspected?.damaged) {
    let request: { id: string } | undefined
    try { request = JSON.parse(await atomicReadUtf8(join(root, 'installation/repair.request'))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (request) previous = await readInstallationTransaction(root, request.id)
  }
  await commitInstallationJson(join(root, 'installation/full-repair.json'), { root, planId, ...(inspected?.requestId ? { requestId: inspected.requestId } : {}), ...(previous ? { previousTargetId: previous.target.id } : {}), ...(offer ? { offer } : {}) })
}

export async function fullRepairActive(root?: string) {
  if (!root) return false
  let value: { root: string; planId: string; previousTargetId?: string }
  try { value = JSON.parse(await atomicReadUtf8(join(root, 'installation/full-repair.json'))) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  if (value.root !== root || !/^[a-f0-9]{64}$/.test(value.planId)) throw new Error('invalid full installation repair binding')
  return true
}

export const startupHandoffFile = (root: string) => join(root, 'installation/startup-update.json')

export async function finishFullRepair(root: string, planId: string, beforeRelease: (previous: InstallationTransaction | undefined, offer: { id: string; planId: string } | undefined) => Promise<void>) {
  const file = join(root, 'installation/full-repair.json')
  let raw: string
  try { raw = await atomicReadUtf8(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const completed = JSON.parse(await atomicReadUtf8(join(root, 'installation/last-repair.json')))
    if (completed.root !== root || completed.planId !== planId) throw new Error('full repair completion belongs to another installation')
    return
  }
  const binding = JSON.parse(raw) as { root: string; planId: string; previousTargetId?: string; offer?: { id: string; planId: string } }
  if (binding.root !== root || binding.planId !== planId || !await fullRepairActive(root)) throw new Error('full repair completion belongs to another installation')
  const previous = binding.previousTargetId && await readInstallationTransaction(root, binding.previousTargetId)
  await beforeRelease(previous || undefined, binding.offer)
  if (previous && !['applied', 'rolled-back', 'failed', 'cancelled'].includes(previous.phase)) {
    previous.phase = 'cancelled'; previous.error = `superseded by verified full installation ${planId}`
    await commitInstallationJson(join(installationDirectory(root, previous.target.id), 'record.json'), previous)
  }
  await removeInstallationFileIfPresent(startupHandoffFile(root))
  await commitInstallationJson(join(root, 'installation/last-repair.json'), { ...binding, completedAt: new Date().toISOString() })
  await removeInstallationFile(file)
  return previous
}
