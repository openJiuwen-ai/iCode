// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedNpmArtifactRef } from '../../../../../engineering/release/src/npm-artifact-ref.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import { checkServiceOperationRecord } from './operation-validation.js'
import { sameComponentOperation, sameInstallation } from '../../../../../framework/shared/installation/component-operation.js'

import type { ServerRevision } from '../../contracts/server-artifact.js'
import { pruneServiceProgramVersions, type ProgramRetentionResult } from '../../src/program-retention.js'
import { canonicalServerReleaseMetadata, checkedServerArchive, checkedServerRelease } from './release-validation.js'
import { checkedPluginSchema } from '../../../../../framework/shared/plugin-validation/database-schema.js'

async function regularBytes(file: string): Promise<Buffer> {
  if (!(await lstat(file)).isFile()) throw new Error('stored server revision must contain regular files')
  return readFile(file)
}

async function checkArchiveDirectory(directory: string): Promise<void> {
  if (!(await lstat(directory)).isDirectory() || !(await lstat(join(directory, '.host'))).isDirectory()) throw new Error('stored server revision must contain real directories')
}

async function checkModuleFiles(directory: string, files: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(files)) {
    if (!(await regularBytes(join(directory, name))).equals(Buffer.from(value))) throw new Error(`stored server module differs: ${name}`)
  }
}

async function checkArchivedModules(directory: string, bytes: Buffer): Promise<void> {
  await checkModuleFiles(directory, (JSON.parse(bytes.toString('utf8')) as { files: Record<string, string> }).files)
}

function checkStoredRelease(stored: ReleaseManifest, selected: ReleaseManifest): void {
  if ((stored.npmArtifact === undefined) !== (selected.npmArtifact === undefined)) {
    const ref = stored.npmArtifact === undefined ? selected.npmArtifact : stored.npmArtifact
    const snapshot = releaseSnapshotBytes(stored)
    if (!ref || ref.releaseFormat !== 2 || ref.name !== '@icode-teams/component-' + stored.componentId
      || ref.version !== stored.version || ref.description?.size !== snapshot.length
      || ref.description.sha256 !== sha256(snapshot) || !snapshot.equals(releaseSnapshotBytes(selected))) {
      throw new Error('stored server release metadata differs')
    }
    checkedNpmArtifactRef(ref)
    return
  }
  const persisted = canonicalServerReleaseMetadata({ ...selected, artifact: stored.artifact })
  if (!isDeepStrictEqual(canonicalServerReleaseMetadata(stored), persisted)) throw new Error('stored server release metadata differs')
  if (stored.artifact === selected.artifact) return
  const filename = (value: string) => typeof value === 'string' && value.length > 0 && !/[\\/\0:]/.test(value) && !['.', '..', 'release.json'].includes(value)
  const transport = (value: string) => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return !url.username && !url.password && !url.hash && url.pathname === `/artifacts/sha256/${selected.sha256}`
      && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  }
  if (!(filename(stored.artifact) || transport(stored.artifact)) || !(filename(selected.artifact) || transport(selected.artifact))
    || filename(stored.artifact) && filename(selected.artifact) && stored.artifact !== selected.artifact) throw new Error('stored server artifact identity differs')
}

async function atomicRevisionFile(file: string, bytes: string | Buffer): Promise<void> {
  const temporary = join(dirname(file), `.${basename(file)}.tmp`)
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
  await rename(temporary, file)
}

export async function readServerInstallations(dataDir: string, validateRelease: (release: ReleaseManifest, bytes: Buffer) => unknown) {
  const operations = new Map<string, ComponentOperationRecord>()
  const pendingOperations = new Map<string, string>()
  const proofs = new Map<string, ComponentOperationRecord>()
  const name = /^[a-z0-9][a-z0-9-]{0,127}$/
  const state = JSON.parse(await readFile(join(dataDir, 'server-components', 'active.json'), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '[]'
    throw error
  })) as Array<{ componentId: string; version?: string; previousVersion?: string; operation?: ComponentOperationRecord }>
  if (!Array.isArray(state) || state.some(item => !item || typeof item.componentId !== 'string' || !name.test(item.componentId)
    || (item.version === undefined ? item.previousVersion !== undefined || item.operation?.action !== 'restore' || item.operation.installation !== null
      : typeof item.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version))
    || item.previousVersion !== undefined && (typeof item.previousVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.previousVersion)))) throw new Error('invalid server component inventory')
  if (new Set(state.map(item => item.componentId)).size !== state.length) throw new Error('duplicate server component inventory entry')
  const operationDirectory = join(dataDir, 'server-components', 'operations')
  let operationFiles: string[]
  try { operationFiles = await readdir(operationDirectory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    operationFiles = []
  }
  for (const file of operationFiles.filter(file => file.endsWith('.json'))) {
    const operation = JSON.parse(await readFile(join(operationDirectory, file), 'utf8')) as ComponentOperationRecord
    checkServiceOperationRecord(operation)
    if (file !== `${operation.id}.json`) throw new Error('invalid component operation record filename')
    operations.set(operation.id, operation)
    if (operation.status === 'pending-confirmation') {
      if (pendingOperations.has(operation.componentId)) throw new Error('multiple unconfirmed component operations')
      pendingOperations.set(operation.componentId, operation.id)
    }
  }
  for (const item of state) if (item.operation) {
    checkServiceOperationRecord(item.operation)
    const recorded = operations.get(item.operation.id)
    if (!recorded || !sameComponentOperation(recorded, item.operation) || (item.operation.guard ? item.operation.installation === undefined : item.operation.status !== 'completed')
      || item.operation.componentId !== item.componentId
      || (item.version === undefined ? item.operation.installation !== null || item.operation.result !== undefined
        : item.operation.result?.id !== item.componentId || item.operation.result.version !== item.version)) throw new Error('invalid component operation commit proof')
    if (recorded.status !== 'pending-confirmation' && item.operation.guard && (recorded.installation === undefined || !sameInstallation(recorded.installation, item.operation.installation!))) throw new Error('terminal operation does not match its installation commit proof')
    proofs.set(item.componentId, recorded.status === 'pending-confirmation' ? item.operation : recorded)
  }
  const readRevision = async (componentId: string, version: string): Promise<ServerRevision> => {
    const directory = join(dataDir, 'server-components', componentId, version, '.host')
    await checkArchiveDirectory(join(directory, '..'))
    const release = JSON.parse((await regularBytes(join(directory, 'release.json'))).toString('utf8')) as ReleaseManifest
    const bytes = await regularBytes(join(directory, 'artifact.json'))
    if (release.componentId !== componentId || release.version !== version) throw new Error('server inventory release mismatch')
    validateRelease(release, bytes)
    return { release, bytes }
  }
  const revisions = await Promise.all(state.filter(item => item.version !== undefined).map(async item => ({
    componentId: item.componentId,
      current: await readRevision(item.componentId, item.version!),
    previous: item.previousVersion ? await readRevision(item.componentId, item.previousVersion) : undefined,
  })))
  for (const item of revisions) {
    await checkArchivedModules(join(dataDir, 'server-components', item.componentId, item.current.release.version), item.current.bytes)
    if (item.previous) await checkArchivedModules(join(dataDir, 'server-components', item.componentId, item.previous.release.version), item.previous.bytes)
    const proof = proofs.get(item.componentId)
    if (proof && (proof.guard ? proof.installation?.digest : proof.sha256) !== item.current.release.sha256) throw new Error('component operation artifact proof mismatch')
  }
  return { operations, pendingOperations, proofs, revisions, snapshot: state }
}

export class ServerInstallationInventory {
  private operationState = new Map<string, ComponentOperationRecord>()
  private pendingState = new Map<string, string>()
  private proofState = new Map<string, ComponentOperationRecord>()
  private commits = Promise.resolve()
  private retainedPrograms?: ProgramRetentionResult
  constructor(private readonly dataDir: string) {}

  get operations(): ReadonlyMap<string, ComponentOperationRecord> { return this.operationState }
  get pendingOperations(): ReadonlyMap<string, string> { return this.pendingState }
  get proofs(): ReadonlyMap<string, ComponentOperationRecord> { return this.proofState }
  get programRetention(): ProgramRetentionResult | undefined { return this.retainedPrograms }

  async restore(validateRelease: (release: ReleaseManifest, bytes: Buffer) => unknown) {
    this.operationState.clear()
    this.pendingState.clear()
    this.proofState.clear()
    this.retainedPrograms = undefined
    const inventory = await readServerInstallations(this.dataDir, validateRelease)
    this.retainedPrograms = await pruneServiceProgramVersions({ dataDir: this.dataDir, scope: 'all-existing', next: inventory.snapshot,
      proposed: inventory.revisions.flatMap(item => [item.current.release, ...(item.previous ? [item.previous.release] : [])]),
      operations: inventory.operations.values(), readRevision: (id, version) => this.readRevision(id, version, checkedServerArchive),
    })
    this.operationState = inventory.operations
    this.pendingState = inventory.pendingOperations
    this.proofState = inventory.proofs
    return inventory.revisions
  }

  async serializeCommit(work: () => Promise<void>): Promise<void> {
    const preceding = this.commits
    let release!: () => void
    this.commits = new Promise<void>(resolve => { release = resolve })
    await preceding
    try { await work() } finally { release() }
  }

  installationProof(id: string, candidate: ServerRevision | undefined, healthy: () => boolean, operation: ComponentOperationRecord): ComponentOperationRecord {
    const installation = candidate ? { version: candidate.release.version, digest: candidate.release.sha256, artifactSha256: candidate.release.sha256, enabled: true, operationId: operation.id } : null
    return { ...operation, status: operation.guard ? 'pending-confirmation' : 'completed', updatedAt: new Date().toISOString(), installation,
      ...(candidate ? { result: { id, type: 'feature', version: candidate.release.version, health: healthy() ? 'healthy' : 'critical', installation: installation! } } : {}),
    }
  }

  adoptProofs(proofs: Map<string, ComponentOperationRecord>): void { this.proofState = proofs }

  async persistSnapshot(loaded: ReadonlyMap<string, ServerRevision>, previous: ReadonlyMap<string, ServerRevision>, proofs: ReadonlyMap<string, ComponentOperationRecord>): Promise<void> {
    for (const { release, bytes } of [...loaded.values(), ...previous.values()]) checkedServerRelease(release, bytes, checkedPluginSchema)
    const file = join(this.dataDir, 'server-components', 'active.json')
    const value: Array<{ componentId: string; version?: string; previousVersion?: string; operation?: ComponentOperationRecord }> = [...loaded.entries()].map(([componentId, bundle]) => ({ componentId, version: bundle.release.version, previousVersion: previous.get(componentId)?.release.version,
      ...(proofs.has(componentId) ? { operation: proofs.get(componentId) } : {}),
    }))
    for (const [componentId, operation] of proofs) if (!loaded.has(componentId)) value.push({ componentId, operation })
    await mkdir(join(this.dataDir, 'server-components'), { recursive: true })
    this.retainedPrograms = await pruneServiceProgramVersions({ dataDir: this.dataDir, next: value,
      proposed: [...loaded.values(), ...previous.values()].map(({ release }) => release), operations: this.operationState.values(),
      readRevision: (id, version) => this.readRevision(id, version, checkedServerArchive),
    })
    await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600, flush: true })
    await rename(`${file}.tmp`, file)
  }

  async saveOperation(operation: ComponentOperationRecord): Promise<void> {
    const directory = join(this.dataDir, 'server-components', 'operations')
    await mkdir(directory, { recursive: true })
    const file = join(directory, `${operation.id}.json`)
    await writeFile(`${file}.tmp`, JSON.stringify(operation), { mode: 0o600, flush: true })
    await rename(`${file}.tmp`, file)
    this.operationState.set(operation.id, operation)
    if (operation.status === 'pending-confirmation') this.pendingState.set(operation.componentId, operation.id)
    else if (this.pendingState.get(operation.componentId) === operation.id) this.pendingState.delete(operation.componentId)
  }

  async readRevision(componentId: string, version: string, validateRelease: (release: ReleaseManifest, bytes: Buffer) => unknown): Promise<ServerRevision> {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('invalid server revision identity')
    const directory = join(this.dataDir, 'server-components', componentId, version, '.host')
    await checkArchiveDirectory(join(directory, '..'))
    const release = JSON.parse((await regularBytes(join(directory, 'release.json'))).toString('utf8')) as ReleaseManifest
    const bytes = await regularBytes(join(directory, 'artifact.json'))
    if (release.componentId !== componentId || release.version !== version) throw new Error('server archive identity mismatch')
    validateRelease(release, bytes)
    await checkArchivedModules(join(directory, '..'), bytes)
    return { release, bytes }
  }

  async retainedArtifact(release: ReleaseManifest, bytes: Buffer): Promise<Buffer | undefined> {
    let stored: Buffer | undefined
    try { stored = await regularBytes(join(this.dataDir, 'server-components', release.componentId, release.version, '.host', 'artifact.json')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (stored && !stored.equals(bytes)) throw new Error('server release version already contains different bytes')
    if (stored) {
      const directory = join(this.dataDir, 'server-components', release.componentId, release.version)
      await checkArchiveDirectory(directory)
      checkStoredRelease(JSON.parse((await regularBytes(join(directory, '.host', 'release.json'))).toString('utf8')) as ReleaseManifest, release)
      await checkArchivedModules(directory, bytes)
    }
    return stored
  }

  async prepareFiles(directory: string, release: ReleaseManifest, files: Record<string, string>, bytes: Buffer): Promise<void> {
    const present = await lstat(directory).then(info => {
      if (!info.isDirectory()) throw new Error('stored server revision must be a directory')
      return true
    }, error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error })
    if (present) {
      await checkArchiveDirectory(directory)
      const stored = JSON.parse((await regularBytes(join(directory, '.host', 'release.json'))).toString('utf8')) as ReleaseManifest
      checkStoredRelease(stored, release)
      if (!(await regularBytes(join(directory, '.host', 'artifact.json'))).equals(bytes)) throw new Error('stored server artifact differs')
      await checkModuleFiles(directory, files)
      return
    }
    await mkdir(dirname(directory), { recursive: true })
    if ((await readdir(dirname(directory))).some(name => name.startsWith(`.${basename(directory)}.prepare-`))) throw new Error('incomplete server revision staging requires explicit recovery')
    const staging = await mkdtemp(join(dirname(directory), `.${basename(directory)}.prepare-`))
    try {
      await mkdir(join(staging, '.host'))
      for (const [name, value] of Object.entries(files)) await atomicRevisionFile(join(staging, name), value)
      await atomicRevisionFile(join(staging, '.host', 'release.json'), JSON.stringify(release))
      await atomicRevisionFile(join(staging, '.host', 'artifact.json'), bytes)
      await rename(staging, directory)
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
}
