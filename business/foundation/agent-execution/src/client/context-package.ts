// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkPreparationPresentationPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { checkedPreparationPresentation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/preparation-presentation'
import type { WorkHistoryEntry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-history'
import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { acquireProcessLock, tryAcquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { contextPackageLimits as limits, type ContextPackageCommand, type ContextPackageManifest, type ContextPackagePlan, type ContextPackageReceipt, type ContextLoadObservation, type ContextPackageEntry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { checkedWorkReportSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import type { BuiltinSkillBasis, BuiltinSkillPin } from './builtin-skill-basis.js'
import { checkedBusinessCliCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const id = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 256 && !v.includes('\0')
const nativeInstanceId = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 8192 && !v.includes('\0')
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)])) : v
const canonical = (v: unknown) => JSON.stringify(normalize(v))
const requestDigest = (plan: ContextPackagePlan, resume?: { sessionId: string; cwd: string }, directOpen?: true) =>
  digest(canonical(directOpen ? { plan, resume, directOpen: true } : resume ? { plan, resume } : plan))
const inlineBytes = (manifest: ContextPackageManifest) => Buffer.from(canonical(manifest.inlineContext.value))
const materials = (manifest: ContextPackageManifest): ContextPackageManifest['materials'] => {
  const bytes = inlineBytes(manifest)
  return [{ id: 'business-context', version: manifest.inlineContext.version, sha256: digest(bytes), bytes: bytes.length, mediaType: 'application/json', required: true, reference: {} }, ...manifest.materials]
}
const nativeFragmentType = 'application/x-icode-session-json-fragment'
const nativeReaderId = 'shared-native-session'
const textual = (mediaType: string) => ['application/json', 'application/x-ndjson', 'text/plain', 'text/markdown'].includes(mediaType)
type Material = ContextPackageManifest['materials'][number]
type ReaderMaterial = Pick<Material, 'id' | 'version' | 'bytes' | 'mediaType' | 'required'> & { parts: Material[] }
function readerMaterials(manifest: ContextPackageManifest): ReaderMaterial[] {
  const fragments = manifest.materials.filter(material => material.mediaType === nativeFragmentType)
  if (fragments.length && (!manifest.continuedFrom || fragments.some(material => !material.required || material.version !== manifest.version))) throw new Error('Invalid native session fragment sequence')
  const output: ReaderMaterial[] = materials(manifest).filter(material => material.mediaType !== nativeFragmentType).map(material => ({ ...material, parts: [material] }))
  if (fragments.length) output.push({ id: nativeReaderId, version: manifest.version, bytes: fragments.reduce((sum, part) => sum + part.bytes, 0), mediaType: 'application/json', required: true, parts: fragments })
  return output
}
function checkedManifest(manifest: ContextPackageManifest) {
  if (!manifest || Buffer.byteLength(canonical(manifest)) > limits.maxManifestBytes || Object.keys(manifest).filter(key => !['continuedFrom', 'cliCapability', 'preparationPresentation'].includes(key)).sort().join(',') !== 'contractVersion,inlineContext,materials,packageId,version' || manifest.contractVersion !== 1 || !id(manifest.packageId) || !id(manifest.version)
    || manifest.continuedFrom !== undefined && (!manifest.continuedFrom || Object.keys(manifest.continuedFrom).sort().join(',') !== 'checkpoint,sourceRevision,streamId' || !id(manifest.continuedFrom.streamId) || !id(manifest.continuedFrom.checkpoint) || !Number.isSafeInteger(manifest.continuedFrom.sourceRevision) || manifest.continuedFrom.sourceRevision < 1)
    || !manifest.inlineContext || Object.keys(manifest.inlineContext).sort().join(',') !== 'value,version' || !id(manifest.inlineContext.version) || !manifest.inlineContext.value || typeof manifest.inlineContext.value !== 'object' || Array.isArray(manifest.inlineContext.value) || Buffer.byteLength(canonical(manifest.inlineContext.value)) > 32768
    || !Array.isArray(manifest.materials) || manifest.materials.length >= limits.maxMaterials) throw new Error('Invalid context package manifest')
  if (manifest.cliCapability !== undefined) checkedBusinessCliCapability(manifest.cliCapability)
  if (manifest.preparationPresentation !== undefined) checkedPreparationPresentation(manifest.preparationPresentation)
  const ids = new Set<string>(); let bytes = 0
  for (const material of manifest.materials) {
    if (!material || Object.keys(material).sort().join(',') !== 'bytes,id,mediaType,reference,required,sha256,version' || !id(material.id) || ['business-context', nativeReaderId].includes(material.id) || ids.has(material.id) || !id(material.version) || !/^[a-f0-9]{64}$/.test(material.sha256) || !Number.isSafeInteger(material.bytes) || material.bytes < 0 || !id(material.mediaType) || typeof material.required !== 'boolean' || !material.reference || typeof material.reference !== 'object' || Array.isArray(material.reference) || Buffer.byteLength(canonical(material.reference)) > 16384) throw new Error('Invalid context package material')
    ids.add(material.id); bytes += material.bytes
  }
  if (bytes + inlineBytes(manifest).length > limits.maxBytes) throw new Error('capacity-exceeded: context package byte budget')
  readerMaterials(manifest)
}
function planAuthorityId(plan: ContextPackagePlan | undefined, businessComponentId: string): string {
  if (!plan || !plan.owner || plan.owner.environment !== 'local' || !nativeInstanceId(plan.owner.instanceId) || !id(plan.owner.adapterId) || !plan.directory || !id(plan.directory.bindingId) || !Number.isSafeInteger(plan.directory.expectedRevision) || plan.directory.expectedRevision < 1 || !plan.configuration || typeof plan.configuration !== 'object' || Array.isArray(plan.configuration)) throw new Error('Invalid context package plan')
  if (plan.businessContextId !== undefined) {
    if (!id(plan.businessContextId) || Object.keys(plan).sort().join(',') !== 'businessContextId,configuration,directory,manifest,owner' || plan.directory.kind !== 'local' || Object.keys(plan.directory).sort().join(',') !== 'bindingId,expectedRevision,kind' || !plan.manifest.cliCapability) throw new Error('Invalid local business context plan')
    return plan.businessContextId
  }
  if (businessComponentId === 'session-management') {
    if (plan.projectId !== undefined && plan.sessionShareId === undefined) {
      if (!id(plan.projectId) || Object.keys(plan).sort().join(',') !== 'configuration,directory,manifest,owner,projectId' || Object.keys(plan.directory).sort().join(',') !== 'bindingId,expectedRevision') throw new Error('Invalid project context package plan')
      return plan.projectId
    }
    if (!id(plan.sessionShareId) || Object.keys(plan).sort().join(',') !== 'configuration,directory,manifest,owner,sessionShareId' || plan.directory.kind !== 'local' || Object.keys(plan.directory).sort().join(',') !== 'bindingId,expectedRevision,kind') throw new Error('Invalid personal context package plan')
    return plan.sessionShareId
  }
  if (!/^[a-z][a-z0-9-]{0,127}$/.test(businessComponentId) || !id(plan.projectId) || Object.keys(plan).sort().join(',') !== 'configuration,directory,manifest,owner,projectId' || Object.keys(plan.directory).sort().join(',') !== 'bindingId,expectedRevision') throw new Error('Invalid context package plan')
  return plan.projectId
}
export type ContextPackageEntryBase = Omit<ContextPackageEntry, 'operation' | 'materialId' | 'acknowledgedToken'>
export interface ContextPackageInventoryItem {
  id: string
  version: string
  bytes: number
  mediaType: string
  required: boolean
}
export interface NativeContextCallbacks {
  checkpoint(observation: ContextLoadObservation, options?: { skipAuthorize?: boolean }): Promise<ContextPackageReceipt>
  read(entry: ContextPackageEntry): Promise<unknown>
  bindInline?(
    base: ContextPackageEntryBase,
    shouldInline: (materials: ContextPackageInventoryItem[]) => boolean,
    options?: { skipAuthorize?: boolean },
  ): Promise<{ materials: ContextPackageInventoryItem[]; inline: boolean; pages?: unknown[] }>
  confirmBatch?(
    base: ContextPackageEntryBase,
    acknowledgements?: Record<string, string>,
  ): Promise<ContextPackageReceipt>
}
export interface NativeContextPreparationBasis {
  preflightRequestSha256: string
  configurationProof: { roleFingerprint: string; modelFingerprint: string }
  builtinSkills: BuiltinSkillPin[]
}
export interface ContextPackagePorts {
  authorize(resourceId: string, businessComponentId: string, plan?: ContextPackagePlan): Promise<ContextPackageReceipt['authority']>
  directory(plan: ContextPackagePlan, snapshotRoot?: string): Promise<string>
  content(reference: Record<string, unknown>, expected: { bytes: number; sha256: string }): Promise<{ bytes: number; sha256: string; body: AsyncIterable<Uint8Array> }>
  capabilities(plan: ContextPackagePlan): Promise<{ contextPackage: boolean; mechanism?: 'native' | 'business-cli'; reason?: string; nativePreparation?: boolean }>
  builtinBasis?(plan: ContextPackagePlan): Promise<BuiltinSkillBasis[]>
  preflight?(input: { plan: ContextPackagePlan; cwd: string; builtinBasis: BuiltinSkillBasis[] }): Promise<NativeContextPreparationBasis | void>
  load(input: { requestId: string; manifestSha256: string; plan: ContextPackagePlan; cwd: string; materials: Array<{ id: string; path: string }>; builtinBasis?: BuiltinSkillBasis[]; nativePreparationBasis?: NativeContextPreparationBasis; callbacks?: NativeContextCallbacks; resume?: { sessionId: string; cwd: string }; directOpen?: true }): Promise<ContextLoadObservation>
  get(input: { requestId: string; manifestSha256: string; plan: ContextPackagePlan; cwd: string; builtinBasis?: BuiltinSkillBasis[]; nativePreparationBasis?: NativeContextPreparationBasis; callbacks?: NativeContextCallbacks; resume?: { sessionId: string; cwd: string }; directOpen?: true }): Promise<ContextLoadObservation>
  review?(input: { requestId: string; manifestSha256: string; plan: ContextPackagePlan; cwd: string; builtinBasis?: BuiltinSkillBasis[]; nativePreparationBasis?: NativeContextPreparationBasis; callbacks?: NativeContextCallbacks; resume?: { sessionId: string; cwd: string }; directOpen?: true; confirmedNative?: { sessionId: string; cwd: string } }): Promise<ContextLoadObservation>
  verifyNative?(plan: ContextPackagePlan, native: { sessionId: string; cwd: string }, preparation?: boolean): Promise<void>
}
interface Saved { contractVersion: 1; businessComponentId: string; plan: ContextPackagePlan; requestSha256: string; receipt: ContextPackageReceipt; resume?: { sessionId: string; cwd: string }; directOpen?: true; nativeBootstrap?: true; builtinBasis?: BuiltinSkillBasis[]; nativePreparationBasis?: NativeContextPreparationBasis; preparedMaterialIds?: string[]; reads?: Record<string, { offset: number; pending?: { end: number; token: string }; lastAck?: string; signature: string }> }
async function atomic(file: string, value: unknown) {
  const staged = file + '.' + randomUUID()
  try { const h = await open(staged, 'wx', 0o600); try { await h.writeFile(JSON.stringify(value)); await h.sync() } finally { await h.close() }; await rename(staged, file) }
  finally { await rm(staged, { force: true }) }
}
async function savedAt(file: string): Promise<Saved | undefined> {
  let info
  try { info = await lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.size > limits.maxManifestBytes * 8) throw new Error('Corrupt context package receipt')
  const saved = JSON.parse(await readFile(file, 'utf8')) as Saved
  if (saved.contractVersion !== 1 || saved.receipt?.contractVersion !== 1 || !id(saved.receipt.requestId)) throw new Error('Corrupt context package receipt')
  if (saved.directOpen !== undefined && (saved.directOpen !== true || !saved.resume || saved.businessComponentId !== 'team-collaboration' || !isPlainObject(saved.plan?.manifest?.inlineContext?.value?.sessionImport))) throw new Error('Corrupt direct-open continuation target')
  if (saved.resume !== undefined && (!saved.resume || Object.keys(saved.resume).sort().join(',') !== 'cwd,sessionId' || !id(saved.resume.sessionId) || saved.resume.cwd !== saved.receipt.directory || requestDigest(saved.plan, saved.resume, saved.directOpen) !== saved.requestSha256)) throw new Error('Corrupt exact native continuation target')
  const legacy = saved.plan.directory as typeof saved.plan.directory & { repositoryId?: string }
  if (saved.plan.projectId && legacy.repositoryId !== undefined) {
    if (!id(legacy.repositoryId) || requestDigest(saved.plan, saved.resume, saved.directOpen) !== saved.requestSha256) throw new Error('Corrupt legacy context directory reference')
    delete legacy.repositoryId
    saved.requestSha256 = requestDigest(saved.plan, saved.resume, saved.directOpen)
  }
  checkedManifest(saved.receipt.manifest)
  if (digest(canonical(saved.receipt.manifest)) !== saved.receipt.manifestSha256 || canonical(saved.plan.manifest) !== canonical(saved.receipt.manifest)) throw new Error('Corrupt context package manifest')
  return saved
}
export async function allOriginalContextRecords(dataDir: string, authority: ContextPackageReceipt['authority'], sessionIds: Set<string>) {
  const base = join(dataDir, 'context-packages')
  let partitions: string[]
  try { partitions = await readdir(base) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const baseInfo = await lstat(base)
  if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw new Error('Original context partition root is unsafe')
  const result: Saved[] = []
  for (const partitionName of partitions.filter(name => /^[a-f0-9]{64}$/.test(name)).sort()) {
    const partition = join(base, partitionName)
    const directoryInfo = await lstat(partition)
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Original context partition is unsafe')
    const files = await readdir(partition)
    if (files.length > 10000) throw new Error('Original context receipt inspection exceeds its limit')
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
      const saved = await savedAt(join(partition, file))
      if (!saved || !/^[a-z][a-z0-9-]{0,127}$/.test(saved.businessComponentId)) throw new Error('Original context receipt ownership differs')
      const expectedPartition = digest(canonical([saved.receipt.authority.serviceBinding, saved.receipt.authority.subject, saved.receipt.authority.deviceId, saved.businessComponentId]))
      if (partitionName !== expectedPartition || file !== digest(saved.receipt.requestId) + '.json') throw new Error('Original context receipt ownership differs')
      if (canonical(saved.receipt.authority) !== canonical(authority)) continue
      if (!saved.receipt.native || !sessionIds.has(saved.receipt.native.sessionId)) continue
      if (saved.requestSha256 !== requestDigest(saved.plan, saved.resume, saved.directOpen) || saved.receipt.native.cwd !== saved.receipt.directory || canonical(saved.receipt.owner) !== canonical(saved.plan.owner) || !['loaded', 'inherited'].includes(saved.receipt.context) || saved.receipt.start !== 'started') throw new Error('Original business context receipt is incomplete or corrupt')
      planAuthorityId(saved.plan, saved.businessComponentId)
      result.push(saved)
    }
  }
  return result
}
export async function originalContextRecords(dataDir: string, businessComponentId: string, authority: ContextPackageReceipt['authority'], sessionIds: Set<string>) {
  const partition = join(dataDir, 'context-packages', digest(canonical([authority.serviceBinding, authority.subject, authority.deviceId, businessComponentId])))
  let files: string[]
  try { files = await readdir(partition) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const directoryInfo = await lstat(partition)
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Original context partition is unsafe')
  if (files.length > 10000) throw new Error('Original context receipt inspection exceeds its limit')
  const result: Saved[] = []
  for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
    const saved = await savedAt(join(partition, file))
    if (!saved || saved.businessComponentId !== businessComponentId || canonical(saved.receipt.authority) !== canonical(authority) || file !== digest(saved.receipt.requestId) + '.json') throw new Error('Original context receipt ownership differs')
    if (!saved.receipt.native || !sessionIds.has(saved.receipt.native.sessionId)) continue
    if (saved.requestSha256 !== requestDigest(saved.plan, saved.resume, saved.directOpen) || saved.receipt.native.cwd !== saved.receipt.directory || canonical(saved.receipt.owner) !== canonical(saved.plan.owner) || !['loaded', 'inherited'].includes(saved.receipt.context) || saved.receipt.start !== 'started') throw new Error('Original business context receipt is incomplete or corrupt')
    planAuthorityId(saved.plan, businessComponentId)
    result.push(saved)
  }
  return result
}
export async function contextWorkHistory(dataDir: string, businessComponentId: string, authority: ContextPackageReceipt['authority'], projectId: string): Promise<WorkHistoryEntry[]> {
  const directory = join(dataDir, 'context-packages', digest(canonical([authority.serviceBinding, authority.subject, authority.deviceId, businessComponentId])))
  let files: string[]
  try { files = await readdir(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  if (files.length > 10000) throw new Error('Context history exceeds the local inspection limit')
  const entries: WorkHistoryEntry[] = []
  for (const file of files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort()) {
    const saved = await savedAt(join(directory, file))
    if (!saved || saved.businessComponentId !== businessComponentId || canonical(saved.receipt.authority) !== canonical(authority)) throw new Error('Context history ownership mismatch')
    if (saved.plan.projectId !== projectId) continue
    const r = saved.receipt, value = saved.plan.manifest.inlineContext.value
    if (file !== digest(r.requestId) + '.json' || r.successfulAt !== undefined && !Number.isFinite(Date.parse(r.successfulAt))) throw new Error('Context history success evidence is invalid')
    if (typeof value.taskId !== 'string' || value.nodeId !== undefined && typeof value.nodeId !== 'string') throw new Error('Task context history scope is invalid')
    entries.push({ kind: 'context', projectId, taskId: value.taskId, ...(typeof value.nodeId === 'string' ? { nodeId: value.nodeId } : {}), requestId: r.requestId, owner: r.owner, native: r.native, successfulAt: r.successfulAt, ready: (r.context === 'loaded' || r.context === 'inherited') && r.start === 'started' && r.association.status === 'linked', ...(r.association.status === 'linked' ? { associationId: r.association.id } : {}) })
  }
  return entries
}
export class ContextPackages {
  constructor(private readonly dataDir: string, private readonly ports: ContextPackagePorts) {}
  async call(businessComponentId: string, command: ContextPackageCommand, authority: ContextPackageReceipt['authority']): Promise<ContextPackageReceipt> {
    if (!id(businessComponentId) || !command || !id(command.requestId) || !id(authority.subject) || !id(authority.deviceId) || !authority.serviceBinding || command.expectedAuthority?.subject !== authority.subject || command.expectedAuthority.serviceBinding !== authority.serviceBinding) throw new Error('Context package authority mismatch')
    const allowed = command.action === 'context.prepare' ? ['action', 'requestId', 'expectedAuthority', 'plan', 'resume', 'directOpen'] : command.action === 'context.link' ? ['action', 'requestId', 'expectedAuthority', 'associationId'] : ['context.load', 'context.get'].includes(command.action) ? ['action', 'requestId', 'expectedAuthority', ...(command.action === 'context.get' ? ['review'] : [])] : []
    if (!allowed.length || Object.keys(command).some(k => !allowed.includes(k)) || command.action === 'context.get' && command.review !== undefined && command.review !== true || command.action === 'context.prepare' && command.directOpen !== undefined && command.directOpen !== true) throw new Error('Invalid context package command')
    const partition = join(this.dataDir, 'context-packages', digest(canonical([authority.serviceBinding, authority.subject, authority.deviceId, businessComponentId])))
    await mkdir(partition, { recursive: true, mode: 0o700 })
    const file = join(partition, digest(command.requestId) + '.json')
    const readOwned = async () => {
      const saved = await savedAt(file)
      if (saved && (saved.businessComponentId !== businessComponentId || saved.receipt.requestId !== command.requestId || canonical(saved.receipt.authority) !== canonical(authority))) throw new Error('Context package receipt ownership mismatch')
      return saved
    }
    const authorityFor = (plan: ContextPackagePlan) => {
      const authorityId = planAuthorityId(plan, businessComponentId)
      checkedManifest(plan.manifest)
      checkPreparationPresentationPlan(plan, businessComponentId)
      if (plan.manifest.cliCapability && !plan.manifest.cliCapability.capability.startsWith(`${businessComponentId}.`)) throw new Error('Context CLI capability belongs to another Owner')
      return async () => {
        if (canonical(await this.ports.authorize(authorityId, businessComponentId, plan)) !== canonical(authority)) throw new Error('Context package authority changed')
      }
    }
    const selectDirectory = async (plan: ContextPackagePlan, saved?: Saved, resumeCwd?: string) => {
      const selected = await this.ports.directory(plan, saved?.receipt.directory ?? resumeCwd)
      if (!isAbsolute(selected) || !(await lstat(selected)).isDirectory() || await realpath(selected) !== selected) throw new Error('Invalid recipient context directory')
      if (saved && selected !== saved.receipt.directory) throw new Error('Recipient context directory changed')
      return selected
    }
    if (command.action === 'context.get' && !command.review) {
      const saved = await readOwned()
      if (saved && (saved.receipt.context === 'loaded' || saved.receipt.context === 'inherited') && saved.receipt.start === 'started') {
        const authorize = authorityFor(saved.plan)
        await authorize()
        if (saved.nativeBootstrap) await selectDirectory(saved.plan, saved)
        const latest = await readOwned()
        if (!latest || latest.requestSha256 !== saved.requestSha256 || latest.receipt.manifestSha256 !== saved.receipt.manifestSha256
          || latest.nativeBootstrap !== saved.nativeBootstrap || latest.receipt.context !== saved.receipt.context || latest.receipt.start !== 'started' || latest.receipt.directory !== saved.receipt.directory
          || canonical(latest.receipt.native) !== canonical(saved.receipt.native) || canonical(latest.receipt.owner) !== canonical(saved.receipt.owner)) throw new Error('Confirmed context receipt changed during authorization')
        return latest.receipt
      }
    }
    const lockPath = file + '.lock'
    const release = tryAcquireProcessLock(lockPath)
    try {
      let saved = await readOwned()
      const plan = command.action === 'context.prepare' ? command.plan : saved?.plan
      if (!plan) throw new Error('Invalid context package plan')
      const authorize = authorityFor(plan)
      const needsEntryDirectory = command.action === 'context.prepare' || command.action === 'context.load' || command.action === 'context.get' && Boolean(saved?.nativeBootstrap)
      let selectedDirectory: string | undefined
      if (needsEntryDirectory) {
        const [, dir] = await Promise.all([
          authorize(),
          selectDirectory(plan, saved, command.action === 'context.prepare' ? command.resume?.cwd : undefined),
        ])
        selectedDirectory = dir
      } else {
        await authorize()
      }
      let needsExitAuthorize = false
      const nativeOperation = async (operation: (callbacks: NativeContextCallbacks) => Promise<ContextLoadObservation>) => {
        needsExitAuthorize = true
        await atomic(file, saved)
        let active = true
        let innerQueue: Promise<unknown> = Promise.resolve()
        const serializeInner = <T>(fn: () => Promise<T>): Promise<T> => {
          const next = innerQueue.then(async () => {
            if (!active) throw new Error('Context native operation is no longer active')
            return await fn()
          })
          innerQueue = next.then(() => undefined, () => undefined)
          return next
        }
        const callbacks: NativeContextCallbacks = {
          checkpoint: (observation, options) => serializeInner(async () => {
            if (!options?.skipAuthorize) await authorize()
            const latest = await savedAt(file)
            if (!latest || latest.requestSha256 !== saved!.requestSha256 || canonical(latest.receipt.authority) !== canonical(authority)) throw new Error('Context native checkpoint identity changed')
            this.observe(latest, observation)
            latest.receipt.updatedAt = new Date().toISOString(); await atomic(file, latest)
            return latest.receipt
          }),
          read: entry => serializeInner(() => this.entryInternal(entry, authority, lockPath)),
          bindInline: (base, shouldInline, options) => serializeInner(() => this.bindInline(base, authority, shouldInline, { ...options, heldLockPath: lockPath })),
          confirmBatch: (base, acknowledgements) => serializeInner(() => this.confirmBatch(base, acknowledgements, authority, { heldLockPath: lockPath })),
        }
        let observation: ContextLoadObservation | undefined, failure: unknown
        try { observation = await operation(callbacks) } catch (error) { failure = error }
        finally {
          await innerQueue
          active = false
        }
        const latest = await savedAt(file)
        if (!latest || latest.requestSha256 !== saved!.requestSha256 || canonical(latest.receipt.authority) !== canonical(authority)) throw new Error('Context native receipt identity changed')
        saved = latest
        if (observation) { try { this.observe(saved, observation) } catch (error) { failure = error } }
        if (failure) {
          saved.receipt.diagnostic = failure instanceof Error ? failure.message : String(failure)
          if (failure instanceof Error && (failure as { code?: unknown }).code === 'basis-changed') {
            saved.receipt.diagnosticCode = 'basis-changed'
          } else {
            delete saved.receipt.diagnosticCode
          }
        }
      }
      if (command.action === 'context.prepare') {
        if (command.resume !== undefined && (!command.resume || Object.keys(command.resume).sort().join(',') !== 'cwd,sessionId' || !id(command.resume.sessionId) || command.resume.cwd !== selectedDirectory || businessComponentId !== 'team-collaboration')) throw new Error('Invalid exact native continuation target')
        if (command.directOpen === true && (!command.resume || businessComponentId !== 'team-collaboration' || !isPlainObject(plan.manifest.inlineContext.value.sessionImport))) {
          throw new Error('directOpen requires a team-collaboration resume continuation with sessionImport context')
        }
        const requestSha256 = requestDigest(plan, command.resume, command.directOpen)
        if (saved && saved.requestSha256 !== requestSha256) throw new Error('request-conflict: context package request already pins different materials')
        if (!saved) {
          const directory = selectedDirectory!
          const builtinBasis = this.ports.builtinBasis ? await this.ports.builtinBasis(plan) : undefined
          saved = { contractVersion: 1, businessComponentId, plan, requestSha256, ...(command.resume ? { resume: command.resume } : {}), ...(command.directOpen ? { directOpen: true as const } : {}), ...(builtinBasis ? { builtinBasis } : {}), receipt: { contractVersion: 1, requestId: command.requestId, authority, manifestSha256: digest(canonical(plan.manifest)), manifest: plan.manifest, preparation: 'preparing', context: 'not-loaded', start: 'not-started', association: { status: 'not-linked' }, directory, owner: plan.owner, updatedAt: new Date().toISOString() } }
          await atomic(file, saved)
        }
        if (saved.receipt.preparation !== 'prepared') {
          const directory = file + '.materials'
          await mkdir(directory, { recursive: true, mode: 0o700 })
          try {
            let downloads = 0
            saved.preparedMaterialIds ??= []
            for (const material of materials(plan.manifest)) {
              if (saved.preparedMaterialIds.includes(material.id)) continue
              const isInline = material.id === 'business-context'
              if (!isInline && downloads++ >= 1) break
              if (!isInline) needsExitAuthorize = true
              const destination = join(directory, digest(material.id)), temporary = destination + '.' + randomUUID()
              const response = isInline
                ? { bytes: material.bytes, sha256: material.sha256, body: (async function* () { yield inlineBytes(plan.manifest) })() }
                : await this.ports.content(material.reference, material)
              if (response.bytes !== material.bytes || response.sha256 !== material.sha256) throw new Error('digest-mismatch: context content descriptor changed')
              let length = 0; const hash = createHash('sha256'), handle = await open(temporary, 'wx', 0o600)
              try {
                for await (const chunk of response.body) {
                  if (!(chunk instanceof Uint8Array) || chunk.byteLength > limits.maxChunkBytes || length + chunk.byteLength > material.bytes) throw new Error('capacity-exceeded: context content stream exceeded its pinned budget')
                  hash.update(chunk); length += chunk.byteLength; await handle.writeFile(chunk)
                }
                if (length !== material.bytes) throw new Error('content-missing: context content stream ended early')
                if (hash.digest('hex') !== material.sha256) throw new Error('digest-mismatch: context content bytes changed')
                await handle.sync(); await handle.close(); if (!isInline) { await authorize(); needsExitAuthorize = false } await rename(temporary, destination)
              } finally { await handle.close(); await rm(temporary, { force: true }) }
              saved.preparedMaterialIds.push(material.id)
              saved.receipt.preparation = 'preparing'
              await atomic(file, saved)
            }
            saved.receipt.preparation = saved.preparedMaterialIds.length === materials(plan.manifest).length ? 'prepared' : 'preparing'; delete saved.receipt.diagnostic; delete saved.receipt.diagnosticCode
          } catch (error) { saved.receipt.preparation = 'failed'; saved.receipt.diagnostic = error instanceof Error ? error.message : String(error) }
        }
      } else {
        if (!saved) throw new Error('Context package was not prepared for this account and device')
        if (command.action === 'context.link') {
          if (!id(command.associationId) || !['loaded', 'inherited'].includes(saved.receipt.context) || saved.receipt.start !== 'started' || !saved.receipt.native) throw new Error('Only a loaded or inherited, started context may be linked')
          if (saved.receipt.association.status === 'linked' && saved.receipt.association.id !== command.associationId) throw new Error('request-conflict: continuation already linked')
          saved.receipt.association = { status: 'linked', id: command.associationId }
        } else if (command.action === 'context.load' && saved.receipt.context === 'not-loaded') {
          if (saved.receipt.preparation !== 'prepared') throw new Error('content-missing: all pinned context materials must be prepared')
          const capability = await this.ports.capabilities(plan)
          if (!capability.contextPackage) { saved.receipt.context = 'unsupported'; saved.receipt.diagnostic = capability.reason ?? 'unsupported-capability: adapter cannot confirm context ingestion' }
          else {
            const cwd = selectedDirectory!
            const pinned = materials(plan.manifest), files = pinned.map(m => ({ id: m.id, path: join(file + '.materials', digest(m.id)) }))
            for (let i = 0; i < files.length; i++) await this.verifyMaterial(files[i].path, pinned[i])
            if (capability.nativePreparation && this.ports.preflight) {
              if (!saved.builtinBasis) throw new Error('Context request has no frozen official Skill selection')
              try {
                const pinnedBasis = await this.ports.preflight({ plan, cwd, builtinBasis: saved.builtinBasis })
                if (pinnedBasis) saved.nativePreparationBasis = pinnedBasis
              } catch (error) {
                if (error instanceof Error && (error as { code?: string }).code === 'basis-changed') {
                  saved.receipt.context = 'failed'
                  saved.receipt.start = 'failed'
                  saved.receipt.diagnosticCode = 'basis-changed'
                } else {
                  delete saved.receipt.diagnosticCode
                }
                saved.receipt.diagnostic = error instanceof Error ? error.message : String(error)
                await authorize(); saved.receipt.updatedAt = new Date().toISOString(); await atomic(file, saved); return saved.receipt
              }
            }
            if (capability.nativePreparation) saved.nativeBootstrap = true
            saved.receipt.mechanism = capability.mechanism ?? 'native'
            saved.receipt.context = capability.mechanism === 'business-cli' ? 'awaiting-read' : 'unknown'; saved.receipt.start = 'unknown'; await atomic(file, saved)
            await nativeOperation(async callbacks => this.ports.load({ requestId: command.requestId, manifestSha256: saved!.receipt.manifestSha256, plan, cwd, materials: files, ...(saved!.builtinBasis ? { builtinBasis: saved!.builtinBasis } : {}), ...(saved!.nativePreparationBasis ? { nativePreparationBasis: saved!.nativePreparationBasis } : {}), callbacks, ...(saved!.resume ? { resume: saved!.resume } : {}), ...(saved!.directOpen ? { directOpen: true } : {}) }))
          }
        } else if (command.action === 'context.get' && command.review) {
          const hasConfirmedNative = (saved.receipt.context === 'loaded' || saved.receipt.context === 'inherited') && saved.receipt.start === 'started'
          if ((!saved.nativeBootstrap && !hasConfirmedNative) || !this.ports.review) throw new Error('This context has no incomplete native session to review')
          let confirmedNative: { sessionId: string; cwd: string } | undefined
          if ((saved.receipt.context === 'loaded' || saved.receipt.context === 'inherited') && saved.receipt.start === 'started') {
            const native = saved.receipt.native
            if (!native || !id(native.sessionId) || native.cwd !== saved.receipt.directory
              || (saved.receipt.context === 'loaded' && !['native-context-ack', 'business-cli-read-confirmation'].includes(saved.receipt.loadingEvidence ?? ''))
              || (saved.receipt.context === 'inherited' && (!saved.directOpen || saved.receipt.loadingEvidence !== undefined))
              || canonical(saved.receipt.owner) !== canonical(plan.owner) || saved.requestSha256 !== requestDigest(plan, saved.resume, saved.directOpen)) throw new Error('Corrupt confirmed native context receipt')
            confirmedNative = { sessionId: native.sessionId, cwd: native.cwd }
          }
          delete saved.receipt.nativeReview; await atomic(file, saved)
          await nativeOperation(async callbacks => this.ports.review!({ requestId: command.requestId, manifestSha256: saved!.receipt.manifestSha256, plan, cwd: saved!.receipt.directory, ...(saved!.builtinBasis ? { builtinBasis: saved!.builtinBasis } : {}), ...(saved!.nativePreparationBasis ? { nativePreparationBasis: saved!.nativePreparationBasis } : {}), callbacks, ...(saved!.resume ? { resume: saved!.resume } : {}), ...(saved!.directOpen ? { directOpen: true } : {}), ...(confirmedNative ? { confirmedNative } : {}) }))
        } else if ((saved.receipt.mechanism !== 'business-cli' || saved.nativeBootstrap) && ['context.load', 'context.get'].includes(command.action) && (saved.receipt.context === 'unknown' || saved.receipt.start === 'unknown')) {
          await nativeOperation(async callbacks => this.ports.get({ requestId: command.requestId, manifestSha256: saved!.receipt.manifestSha256, plan, cwd: saved!.receipt.directory, ...(saved!.builtinBasis ? { builtinBasis: saved!.builtinBasis } : {}), ...(saved!.nativePreparationBasis ? { nativePreparationBasis: saved!.nativePreparationBasis } : {}), callbacks, ...(saved!.resume ? { resume: saved!.resume } : {}), ...(saved!.directOpen ? { directOpen: true } : {}) }))
        }
      }
      if (needsExitAuthorize) await authorize()
      saved!.receipt.updatedAt = new Date().toISOString(); await atomic(file, saved)
      return saved!.receipt
    } finally { release() }
  }
  private observe(saved: Saved, result: ContextLoadObservation) {
    const r = saved.receipt
    const resetNotStarted = result?.context === 'not-loaded' && result?.start === 'not-started'
    const failedBeforeCreate = result?.context === 'failed' && result?.start === 'failed' && !result.native && !result.nativePreparation
    if (resetNotStarted) {
      if (!saved.nativeBootstrap || r.native || saved.reads || r.context === 'loaded' || r.context === 'inherited' || r.start === 'started'
        || (r.nativePreparation && r.nativePreparation.stage !== 'create-unknown')) {
        throw new Error('Cannot reset a context preparation that already has native progress')
      }
    }
    if (failedBeforeCreate && (r.native || saved.reads || r.context === 'loaded' || r.context === 'inherited' || r.start === 'started'
      || (r.nativePreparation && r.nativePreparation.stage !== 'create-unknown'))) {
      throw new Error('Cannot fail a context preparation that already has native progress')
    }
    if (result?.context === 'inherited' && !saved.directOpen) {
      throw new Error('Inherited context observation is only permitted for directOpen continuations')
    }
    if (!result || result.requestId !== r.requestId || result.manifestSha256 !== r.manifestSha256
      || !['not-loaded', 'unknown', 'loaded', 'inherited', 'failed'].includes(result.context)
      || !['not-started', 'unknown', 'started', 'failed'].includes(result.start)
      || (result.context === 'not-loaded') !== (result.start === 'not-started')
      || result.context === 'loaded' && (result.evidence?.kind !== 'native-context-ack' || result.evidence.packageSha256 !== r.manifestSha256 || !result.native)
      || result.context === 'inherited' && (result.evidence !== undefined || !result.native || !saved.resume || result.native.sessionId !== saved.resume.sessionId)
      || result.start === 'started' && !result.native || result.native && (!id(result.native.sessionId) || result.native.cwd !== r.directory)
      || r.native && result.native && canonical(result.native) !== canonical(r.native)) throw new Error('Invalid native context loading observation')
    if (result.handoff) {
      if (typeof result.handoff.message !== 'string' || result.handoff.message.length > 4096
        || result.handoff.instructions !== undefined && (typeof result.handoff.instructions !== 'string' || result.handoff.instructions.length > 16384)
        || result.handoff.kind !== undefined && !['terminal-requested', 'manual-required'].includes(result.handoff.kind)) throw new Error('Invalid context terminal handoff')
    }
    if (r.start !== 'started' && result.start === 'started' && result.native && !r.successfulAt) r.successfulAt = new Date().toISOString()
    r.context = r.context === 'loaded' && result.context === 'unknown' ? 'loaded' : r.context === 'inherited' && result.context === 'unknown' ? 'inherited' : r.mechanism === 'business-cli' && result.context === 'unknown' ? 'awaiting-read' : result.context
    r.start = r.start === 'started' && result.start === 'unknown' ? 'started' : result.start
    if (result.native) r.native = result.native
    if (resetNotStarted || failedBeforeCreate) delete r.nativePreparation
    if (result.nativePreparation) {
      if (!['create-unknown', 'created', 'send-unknown', 'attention', 'prepared', 'open-unknown', 'opened'].includes(result.nativePreparation.stage) || result.nativePreparation.diagnostic !== undefined && typeof result.nativePreparation.diagnostic !== 'string') throw new Error('Invalid native context preparation state')
      r.nativePreparation = result.nativePreparation
    }
    if (result.nativeReview) { if (result.nativeReview.status !== 'opened') throw new Error('Invalid native context review state'); r.nativeReview = result.nativeReview }
    if (result.context === 'loaded') r.loadingEvidence = 'native-context-ack'
    if (result.handoff) r.handoff = result.handoff
    if (result.diagnostic !== undefined) {
      if (typeof result.diagnostic !== 'string' || !result.diagnostic || result.diagnostic.length > 4096) throw new Error('Invalid native context diagnostic')
      r.diagnostic = result.diagnostic
      if (result.diagnosticCode !== undefined) {
        if (result.diagnosticCode !== 'basis-changed') throw new Error('Invalid native context diagnosticCode')
        r.diagnosticCode = result.diagnosticCode
      } else delete r.diagnosticCode
    } else {
      delete r.diagnostic
      delete r.diagnosticCode
    }
  }
  private async readPageInLock(saved: Saved, file: string, materialId: unknown, acknowledgedToken?: string) {
    const r = saved.receipt
    const material = readerMaterials(r.manifest).find(m => m.id === materialId), read = typeof materialId === 'string' ? saved.reads![digest(materialId)] : undefined
    if (!material || !read) throw new Error('Unknown pinned context material')
    if (acknowledgedToken !== undefined && acknowledgedToken !== read.lastAck) {
      if (!read.pending || acknowledgedToken !== read.pending.token) throw new Error('Context page acknowledgement does not match')
      read.offset = read.pending.end; read.lastAck = read.pending.token; delete read.pending
    }
    const signatures = JSON.parse(read.signature) as unknown[]
    if (!Array.isArray(signatures) || signatures.length !== material.parts.length || !Number.isSafeInteger(read.offset) || read.offset < 0 || read.offset > material.bytes) throw new Error('Corrupt context reader position')
    if (!textual(material.mediaType)) {
      if (material.parts.length !== 1) throw new Error('Invalid binary context material')
      const part = material.parts[0], path = join(file + '.materials', digest(part.id))
      if (JSON.stringify(await this.verifyMaterial(path, part)) !== JSON.stringify(signatures[0])) throw new Error('digest-mismatch: prepared context material changed after binding')
      if (read.offset < material.bytes) read.pending ??= { end: material.bytes, token: randomUUID() }
      return { requestId: r.requestId, manifestSha256: r.manifestSha256, materialId: material.id, version: material.version, mediaType: material.mediaType, bytes: material.bytes, sha256: part.sha256,
        ...(read.pending ? { localFile: path, acknowledge: read.pending.token } : {}), complete: read.offset === material.bytes }
    }
    const buffer = Buffer.alloc(Math.min(32768, material.bytes - read.offset))
    let position = 0, filled = 0
    for (let index = 0; index < material.parts.length && filled < buffer.length; index++) {
      const part = material.parts[index], end = position + part.bytes
      if (end > read.offset) {
        const handle = await open(join(file + '.materials', digest(part.id)), constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const info = await handle.stat()
          if (!info.isFile() || JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs]) !== JSON.stringify(signatures[index])) throw new Error('digest-mismatch: prepared context material changed after binding')
          const offset = Math.max(0, read.offset - position), length = Math.min(part.bytes - offset, buffer.length - filled)
          const { bytesRead } = await handle.read(buffer, filled, length, offset)
          if (bytesRead !== length) throw new Error('content-missing: pinned context page unavailable')
          filled += bytesRead
        } finally { await handle.close() }
      }
      position = end
    }
    if (filled !== buffer.length) throw new Error('content-missing: pinned context stream ended early')
    let end = filled
    if (read.offset + end < material.bytes) { let start = end - 1; while (start >= 0 && (buffer[start] & 0xc0) === 0x80) start--; if (start >= 0 && buffer[start] >= 0xc0) { const width = buffer[start] < 0xe0 ? 2 : buffer[start] < 0xf0 ? 3 : 4; if (end - start < width) end = start } }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end))
    if (end) read.pending ??= { end: read.offset + end, token: randomUUID() }
    return { requestId: r.requestId, manifestSha256: r.manifestSha256, materialId: material.id, version: material.version, offset: read.offset, nextOffset: read.offset + end, text, ...(read.pending ? { acknowledge: read.pending.token } : {}), complete: read.offset === material.bytes }
  }
  private async withAuthorizedReaderLock<T>(
    input: ContextPackageEntryBase,
    authority: ContextPackageReceipt['authority'],
    run: (saved: Saved, file: string, native: { sessionId: string; cwd: string }) => Promise<T>,
    options?: { skipAuthorize?: boolean; heldLockPath?: string },
  ): Promise<T> {
    if (!input || !id(input.componentId) || !id(input.requestId)) throw new Error('Invalid context package CLI locator')
    const source = checkedWorkReportSource(input.source)
    const partition = join(this.dataDir, 'context-packages', digest(canonical([authority.serviceBinding, authority.subject, authority.deviceId, input.componentId])))
    const file = join(partition, digest(input.requestId) + '.json')
    const lockPath = file + '.lock'
    const release = options?.heldLockPath === lockPath ? undefined : await acquireProcessLock(lockPath)
    try {
      const saved = await savedAt(file), r = saved?.receipt
      if (!saved || !r || saved.businessComponentId !== input.componentId || r.requestId !== input.requestId || canonical(r.authority) !== canonical(authority) || canonical(source.owner) !== canonical(r.owner) || source.cwd !== r.directory || r.preparation !== 'prepared' || r.mechanism !== 'business-cli') throw new Error('Context package is unavailable for this reader')
      if (!options?.skipAuthorize && canonical(await this.ports.authorize(planAuthorityId(saved.plan, input.componentId), input.componentId, saved.plan)) !== canonical(authority)) throw new Error('Context reader authority changed')
      if (!this.ports.verifyNative) throw new Error('Native context session verification is unavailable')
      const native = { sessionId: source.sessionId, cwd: source.cwd }
      await this.ports.verifyNative(saved.plan, native, !!saved.nativeBootstrap && !r.nativeReview)
      if (saved.nativeBootstrap && !r.native) throw new Error('Native preparation identity must be saved before reading')
      if (r.native && canonical(r.native) !== canonical(native)) throw new Error('Context package belongs to another native session')
      const result = await run(saved, file, native)
      r.updatedAt = new Date().toISOString(); await atomic(file, saved)
      return result
    } finally { release?.() }
  }
  private async bindInline(
    base: ContextPackageEntryBase,
    authority: ContextPackageReceipt['authority'],
    shouldInline: (materials: ContextPackageInventoryItem[]) => boolean,
    options?: { skipAuthorize?: boolean; heldLockPath?: string },
  ): Promise<{ materials: ContextPackageInventoryItem[]; inline: boolean; pages?: unknown[] }> {
    return this.withAuthorizedReaderLock(base, authority, async (saved, file, native) => {
      const r = saved.receipt
      if (!saved.reads) {
        const reads: NonNullable<Saved['reads']> = {}
        for (const material of readerMaterials(r.manifest)) {
          const signatures = []
          for (const part of material.parts) signatures.push(await this.verifyMaterial(join(file + '.materials', digest(part.id)), part))
          reads[digest(material.id)] = { offset: 0, signature: JSON.stringify(signatures) }
        }
        saved.reads = reads; r.native = native; if (!saved.nativeBootstrap) r.start = 'started'
      }
      const inventory = readerMaterials(r.manifest).map(({ id, version, bytes, mediaType, required }) => ({ id, version, bytes, mediaType, required }))
      const inline = shouldInline(inventory)
      if (!inline) return { materials: inventory, inline: false }
      const pages = []
      for (const item of inventory.filter(entry => entry.required)) {
        pages.push(await this.readPageInLock(saved, file, item.id))
      }
      return { materials: inventory, inline: true, pages }
    }, options)
  }
  private async confirmBatch(
    base: ContextPackageEntryBase,
    acknowledgements: Record<string, string> | undefined,
    authority: ContextPackageReceipt['authority'],
    options?: { heldLockPath?: string },
  ): Promise<ContextPackageReceipt> {
    return this.withAuthorizedReaderLock(base, authority, async (saved, file) => {
      const r = saved.receipt
      if (!r.native || !saved.reads) throw new Error('Bind the exact native session before reading context')
      for (const [materialId, acknowledgedToken] of Object.entries(acknowledgements ?? {})) {
        const page = await this.readPageInLock(saved, file, materialId, acknowledgedToken) as { complete?: boolean }
        if (page.complete !== true) throw new Error('Read and acknowledge the remaining pages before confirming this material')
      }
      if (readerMaterials(r.manifest).some(m => m.required && (saved.reads![digest(m.id)]?.offset !== m.bytes || saved.reads![digest(m.id)]?.pending))) throw new Error('content-missing: acknowledge every page of each required material before confirming')
      r.context = 'loaded'; r.loadingEvidence = 'business-cli-read-confirmation'
      if (saved.nativeBootstrap && r.nativeReview?.status === 'opened') r.start = 'started'
      return r
    }, options)
  }
  async entry(input: ContextPackageEntry, authority: ContextPackageReceipt['authority']): Promise<unknown> {
    return this.entryInternal(input, authority)
  }
  private async entryInternal(input: ContextPackageEntry, authority: ContextPackageReceipt['authority'], heldLockPath?: string): Promise<unknown> {
    if (!input || !id(input.componentId) || !id(input.requestId) || !['bind', 'read', 'confirm'].includes(input.operation)) throw new Error('Invalid context package CLI locator')
    const fields = ['componentId', 'requestId', 'source', 'operation', ...(input.operation === 'read' ? ['materialId', 'acknowledgedToken'] : [])]
    if (Object.keys(input).some(k => !fields.includes(k))) throw new Error('Invalid context package CLI fields')
    return this.withAuthorizedReaderLock(input, authority, async (saved, file, native) => {
      const r = saved.receipt
      if (input.operation === 'bind') {
        if (!saved.reads) {
          const reads: NonNullable<Saved['reads']> = {}
          for (const material of readerMaterials(r.manifest)) {
            const signatures = []
            for (const part of material.parts) signatures.push(await this.verifyMaterial(join(file + '.materials', digest(part.id)), part))
            reads[digest(material.id)] = { offset: 0, signature: JSON.stringify(signatures) }
          }
          saved.reads = reads; r.native = native; if (!saved.nativeBootstrap) r.start = 'started'
        }
        return { requestId: r.requestId, manifestSha256: r.manifestSha256, materials: readerMaterials(r.manifest).map(({ id, version, bytes, mediaType, required }) => ({ id, version, bytes, mediaType, required })), native: r.native }
      }
      if (!r.native || !saved.reads) throw new Error('Bind the exact native session before reading context')
      if (input.operation === 'read') {
        return this.readPageInLock(saved, file, input.materialId, input.acknowledgedToken)
      }
      if (readerMaterials(r.manifest).some(m => m.required && (saved.reads![digest(m.id)]?.offset !== m.bytes || saved.reads![digest(m.id)]?.pending))) throw new Error('content-missing: acknowledge every page of each required material before confirming')
      r.context = 'loaded'; r.loadingEvidence = 'business-cli-read-confirmation'
      if (saved.nativeBootstrap && r.nativeReview?.status === 'opened') r.start = 'started'
      return r
    }, heldLockPath ? { heldLockPath } : undefined)
  }
  private async verifyMaterial(path: string, material: ContextPackageManifest['materials'][number]) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size !== material.bytes) throw new Error('content-missing: pinned local material changed')
      const hash = createHash('sha256'), buffer = Buffer.alloc(limits.maxChunkBytes)
      let offset = 0
      while (offset < info.size) { const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset); if (!bytesRead) throw new Error('content-missing'); hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead }
      const after = await file.stat()
      if (hash.digest('hex') !== material.sha256 || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('digest-mismatch: pinned local material changed')
      return [info.dev, info.ino, info.size, info.mtimeMs]
    } finally { await file.close() }
  }
}
