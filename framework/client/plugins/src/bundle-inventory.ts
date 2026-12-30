// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NativeInventoryRestoration } from '../contracts/installation.js'
import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import type { ComponentInstallation } from '../../../shared/component-contracts/component-state.js'
import type { ComponentOperationRecord } from '../../../shared/installation-contracts/installation-state.js'
import type { BundleRevision, InstalledBundle } from '../../../shared/installation-contracts/bundle-installation.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { checkInstallationOperationRecord, sameInstallation } from '../../../shared/installation/component-operation.js'

export class BundleInventory {
  private inventoryState = new Map<string, InstalledBundle>()
  private operationState = new Map<string, ComponentOperationRecord>()
  private commits = Promise.resolve()
  constructor(private readonly inventoryFile?: string) {}

  get inventory(): ReadonlyMap<string, InstalledBundle> { return this.inventoryState }
  get operations(): ReadonlyMap<string, ComponentOperationRecord> { return this.operationState }
  waitForCommits(): Promise<void> { return this.commits }

  private async migrateLegacy(file: string, input: NativeInventoryRestoration): Promise<void> {
    let rows: unknown = []
    try { rows = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!Array.isArray(rows)) throw new Error('invalid bundle inventory')
    const snapshot = new Map<string, InstalledBundle>()
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(row.id) || snapshot.has(row.id)) throw new Error('invalid or duplicate bundle inventory id')
      const revision = async (value: { version: string; path: string; manifest: FeatureBundleManifest }): Promise<BundleRevision> => {
        if (!value || typeof value.version !== 'string' || !/^[\w.+-]+$/.test(value.version) || value.version === '..' || typeof value.path !== 'string' || !isAbsolute(value.path) || resolve(value.path) !== resolve(dirname(file), row.id, value.version)) throw new Error('invalid bundle inventory revision or path')
        const manifest = input.checkedManifest(value.manifest)
        if (manifest.id !== row.id || manifest.version !== value.version) throw new Error('bundle inventory manifest mismatch')
        const disk = JSON.parse(await readFile(resolve(value.path, 'manifest.json'), 'utf8'))
        if (JSON.stringify(disk) !== JSON.stringify(manifest)) throw new Error('bundle inventory artifact manifest mismatch')
        return { manifest, digest: basename(await input.archive.archive(manifest, value.path)) }
      }
      const current = await revision(row.current)
      const previous = row.previous === undefined ? undefined : await revision(row.previous)
      snapshot.set(row.id, { current, previous, enabled: true })
    }
    await this.persistSnapshot(snapshot)
    input.migrated(snapshot)
  }

  async readRestoration(input: NativeInventoryRestoration, legacyFile?: string): Promise<{ snapshot: Map<string, InstalledBundle>; operations: Map<string, ComponentOperationRecord> } | undefined> {
    if (!this.inventoryFile) return
    let contents: string
    try { contents = await readFile(this.inventoryFile, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!legacyFile) return
      await this.migrateLegacy(legacyFile, input)
      contents = await readFile(this.inventoryFile, 'utf8')
    }
    const rows: unknown = JSON.parse(contents)
    if (!Array.isArray(rows)) throw new Error('invalid native bundle inventory')
    const snapshot = new Map<string, InstalledBundle>()
    const operations = new Map<string, ComponentOperationRecord>()
    const inputOptions = input
    const revision = async (input: BundleRevision, market = false): Promise<BundleRevision> => {
      if (!input || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || !input.manifest || typeof input.manifest !== 'object') throw new Error('invalid native bundle revision')
      const manifest = inputOptions.checkedManifest(input.manifest)
      const directory = resolve(inputOptions.artifactRoot, input.digest)
      const revision = { manifest, digest: input.digest, ...(input.sourceSha256 === undefined ? {} : { sourceSha256: input.sourceSha256 }) }
      if (revision.sourceSha256 !== undefined && !market) {
        await inputOptions.archive.verifyPreparedRelease({ ...revision, sourceSha256: revision.sourceSha256 }, { componentId: manifest.id, version: manifest.version, hostApi: manifest.hostApi, dependencies: manifest.dependencies, sha256: revision.sourceSha256 }, inputOptions.checkedManifest)
      } else {
        if (await inputOptions.archive.archive(manifest, directory, market) !== directory) throw new Error('native bundle address mismatch')
        if (revision.sourceSha256 !== undefined) await inputOptions.archive.verifyPreparedRelease({ ...revision, sourceSha256: revision.sourceSha256 }, { componentId: manifest.id, version: manifest.version, hostApi: manifest.hostApi, dependencies: manifest.dependencies, sha256: revision.sourceSha256 }, inputOptions.checkedManifest)
      }
      return revision
    }
    type ValidatedRow = { kind: 'operation'; operation: ComponentOperationRecord } | { kind: 'bundle'; id: string; bundle: InstalledBundle }
    const validateRow = async (row: any): Promise<ValidatedRow> => {
      if (row && Object.hasOwn(row, 'operation')) {
        if (Object.keys(row).length !== 1) throw new Error('invalid native operation inventory row')
        checkInstallationOperationRecord(row.operation)
        return { kind: 'operation', operation: row.operation }
      }
      if (!row || typeof row.enabled !== 'boolean') throw new Error('invalid native bundle inventory state')
      if (row.market !== undefined && row.local !== undefined) throw new Error('invalid native plugin installation provenance')
      const selfManaged = Boolean(row.market || row.local)
      const [current, previous] = await Promise.all([
        revision(row.current, selfManaged),
        row.previous === undefined ? Promise.resolve(undefined) : revision(row.previous, selfManaged),
      ])
      const id = current.manifest.id
      if (previous && previous.manifest.id !== id) throw new Error('invalid native bundle inventory identity')
      if (row.operationId !== undefined && (typeof row.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.operationId))) throw new Error('invalid native inventory operation identity')
      if (row.market !== undefined && (!row.market || typeof row.market.name !== 'string' || !/^@teams-(?:user|group)-[a-f0-9-]+\/[a-z0-9._-]+$/.test(row.market.name)
        || typeof row.market.registry !== 'string' || !/^https?:\/\//.test(row.market.registry) || current.manifest.sourceKind !== 'third-party')) throw new Error('invalid npm plugin installation provenance')
      if (row.local !== undefined && (!row.local || typeof row.local !== 'object' || Array.isArray(row.local)
        || Object.keys(row.local).length !== 1 || typeof row.local.path !== 'string' || !isAbsolute(row.local.path) || row.local.path.includes('\0')
        || current.manifest.sourceKind !== 'third-party' || current.manifest.hostApi !== '6'
        || previous !== undefined && (previous.manifest.sourceKind !== 'third-party' || previous.manifest.hostApi !== '6'))) throw new Error('invalid local plugin installation provenance')
      return {
        kind: 'bundle',
        id,
        bundle: { current, previous, enabled: row.enabled, ...(row.market ? { market: row.market } : {}), ...(row.local ? { local: { path: row.local.path } } : {}), ...(row.operationId ? { operationId: row.operationId } : {}) },
      }
    }
    const validated: ValidatedRow[] = new Array(rows.length)
    const workerCount = Math.min(8, rows.length)
    let nextIndex = 0
    let firstError: unknown
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (firstError === undefined) {
        const index = nextIndex++
        if (index >= rows.length) return
        try { validated[index] = await validateRow(rows[index]) } catch (error) {
          if (firstError === undefined) firstError = error
          return
        }
      }
    }))
    if (firstError !== undefined) throw firstError
    for (const item of validated) {
      if (item.kind === 'operation') {
        if (operations.has(item.operation.id)) throw new Error('duplicate native operation identity')
        operations.set(item.operation.id, item.operation)
      } else {
        if (snapshot.has(item.id)) throw new Error('invalid native bundle inventory identity')
        snapshot.set(item.id, item.bundle)
      }
    }
    for (const [id, entry] of snapshot) if (entry.operationId) {
      const proof = operations.get(entry.operationId)
      if (!proof || proof.componentId !== id || proof.installation === undefined || !sameInstallation(proof.installation, this.installationOf(entry))) throw new Error('native installation operation proof mismatch')
    }
    if (new Set([...operations.values()].filter(operation => operation.status === 'pending-confirmation').map(operation => operation.componentId)).size !== [...operations.values()].filter(operation => operation.status === 'pending-confirmation').length) throw new Error('multiple unconfirmed native operations')
    return { snapshot, operations }
  }

  adoptRestored(inventory: Map<string, InstalledBundle>, operations: Map<string, ComponentOperationRecord>): void {
    this.inventoryState = inventory
    this.operationState = operations
  }

  async replaceSnapshot(snapshot: Map<string, InstalledBundle>): Promise<void> {
    await this.commits
    await this.persistSnapshot(snapshot)
    this.inventoryState = snapshot
  }

  private async persistSnapshot(snapshot: Map<string, InstalledBundle>, operations = this.operationState): Promise<void> {
    if (!this.inventoryFile) return
    await atomicWrite(this.inventoryFile, JSON.stringify([...snapshot.values(), ...[...operations.values()].map(operation => ({ operation }))]), 0o600)
  }

  async commit(id: string, candidate: InstalledBundle | undefined, operation?: ComponentOperationRecord): Promise<void> {
    const preceding = this.commits
    let release!: () => void
    this.commits = new Promise<void>(resolve => { release = resolve })
    await preceding
    try {
      const snapshot = new Map(this.inventoryState)
      const operations = new Map(this.operationState)
      if (candidate) snapshot.set(id, structuredClone({ ...candidate, operationId: operation?.id }))
      else snapshot.delete(id)
      if (operation) {
        const installation = this.installationOf(snapshot.get(id))
        operations.set(operation.id, { ...operation, status: 'pending-confirmation', updatedAt: new Date().toISOString(), installation,
          ...(installation ? { result: { id, type: 'feature', version: installation.version, health: installation.enabled ? 'healthy' : 'offline', installation } } : {}),
        })
      }
      await this.persistSnapshot(snapshot, operations)
      this.inventoryState = snapshot
      this.operationState = operations
    } finally { release() }
  }

  installationOf(entry: InstalledBundle | undefined): ComponentInstallation | null {
    return entry ? { version: entry.current.manifest.version, digest: entry.current.digest, ...(entry.current.sourceSha256 ? { artifactSha256: entry.current.sourceSha256 } : {}), enabled: entry.enabled, ...(entry.operationId ? { operationId: entry.operationId } : {}) } : null
  }

  async saveOperation(operation: ComponentOperationRecord): Promise<void> {
    const preceding = this.commits
    let release!: () => void
    this.commits = new Promise<void>(resolve => { release = resolve })
    await preceding
    try {
      const operations = new Map(this.operationState).set(operation.id, structuredClone(operation))
      await this.persistSnapshot(this.inventoryState, operations)
      this.operationState = operations
    } finally { release() }
  }
}
