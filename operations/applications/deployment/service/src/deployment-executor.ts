// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerDeploymentHost } from '../../../../../framework/service/business-host/src/contracts/installation.js'
import { checkIsolatedMembers, verifyIsolatedMembers } from '../../src/runtime/deployment-isolation.js'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ComponentInstallation, ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { ServiceDeploymentRequest, ServiceDeploymentRecord } from '../../contracts/service-deployment.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkInstallation, sameComponentOperation } from '../../../../../framework/shared/installation/component-operation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { hostTransactionComponents, hostTransactionOwnsWholeHost } from '../../src/runtime/deployment-plan.js'

const isService = (release: ReleaseManifest) => ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi)
const equal = (a: ComponentInstallation | null, b: ComponentInstallation | null) => a === null || b === null ? a === b
  : a.version === b.version && a.digest === b.digest && a.artifactSha256 === b.artifactSha256 && a.enabled === b.enabled
const terminal = (record: ServiceDeploymentRecord) => ['completed', 'rolled-back', 'failed'].includes(record.phase)
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
export function isCanonicalBase64(value: string): boolean {
  if (!CANONICAL_BASE64_RE.test(value)) return false
  const len = value.length
  if (len === 0) return true
  if (value.charCodeAt(len - 1) === 61 ) {
    if (value.charCodeAt(len - 2) === 61 ) {
      return (B64_ALPHABET.indexOf(value[len - 3]!) & 0x0f) === 0
    }
    return (B64_ALPHABET.indexOf(value[len - 2]!) & 0x03) === 0
  }
  return true
}
export class ServiceDeploymentExecutor {
  private records = new Map<string, ServiceDeploymentRecord>()
  private initialized?: Promise<void>
  private requests = new Map<string, Promise<ServiceDeploymentRecord>>()
  constructor(private directory: string, private host: ServerDeploymentHost) {}
  private serial(id: string, work: () => Promise<ServiceDeploymentRecord>): Promise<ServiceDeploymentRecord> {
    const previous = this.requests.get(id)
    const current = (previous ? previous.then(work, work) : Promise.resolve().then(work))
      .finally(() => { if (this.requests.get(id) === current) this.requests.delete(id) })
    this.requests.set(id, current)
    return current
  }
  private file(id: string) { return join(this.directory, `${id}.json`) }
  private async save(record: ServiceDeploymentRecord) {
    await mkdir(this.directory, { recursive: true })
    await writeFile(`${this.file(record.request.preparationId)}.tmp`, JSON.stringify(record), { mode: 0o600, flush: true })
    await rename(`${this.file(record.request.preparationId)}.tmp`, this.file(record.request.preparationId))
    this.records.set(record.request.preparationId, structuredClone(record))
  }
  private validate(request: Omit<ServiceDeploymentRequest, 'artifacts'>) {
    if (!request || !/^[a-f0-9]{64}$/.test(request.planId) || !/^[a-f0-9]{64}$/.test(request.preparationId)
      || request.action !== undefined && request.action !== 'rollback'
      || typeof request.holdUntilReleased !== 'boolean' || request.host?.role !== 'server' || sha256(Buffer.from(JSON.stringify({ planId: request.planId, host: request.host }))) !== request.preparationId) throw new Error('Service deployment preparation identity mismatch')
    checkIsolatedMembers(request.host)
    const components = request.host.components
    if (!Array.isArray(components) || components.length > 256 || new Set(components.map(item => item.release.componentId)).size !== components.length) throw new Error('invalid Service deployment component set')
    for (const item of components) {
      checkInstallation(item.baseline)
      if (isService(item.release) && !item.enabled && item.change) throw new Error('Service deployment cannot change disabled plugins')
      if (!item.enabled) continue
      for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
        const provider = components.find(candidate => candidate.release.componentId === dependency.componentId)
        if (!item.change && !provider?.change) continue
        if (!provider?.enabled && dependency.optional) continue
        if (!provider?.enabled || !dependencySatisfied(provider.release.version, dependency.range) || components.indexOf(provider) >= components.indexOf(item)) throw new Error('Service deployment final dependency is incompatible')
      }
    }
  }
  private async load() {
    if (!this.initialized) this.initialized = (async () => {
      let files: string[]
      try { files = await readdir(this.directory) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; files = [] }
      for (const file of files.filter(file => file.endsWith('.json'))) {
        const record = JSON.parse(await readFile(join(this.directory, file), 'utf8')) as ServiceDeploymentRecord
        this.validate(record.request)
        if (file !== `${record.request.preparationId}.json` || !['ready', 'switching', 'restoring', 'completed', 'rolled-back', 'failed'].includes(record.phase) || !Array.isArray(record.operations) || typeof record.admitted !== 'boolean'
          || record.activation !== undefined && record.activation !== 'cold') throw new Error('invalid Service deployment inventory')
        this.records.set(record.request.preparationId, record)
      }
    })()
    await this.initialized
  }
  private installations(record: ServiceDeploymentRecord) {
    const current = this.host.components()
    return Object.fromEntries(hostTransactionComponents(record.request.host).filter(item => isService(item.release)).map(item => [item.release.componentId, current.find(component => component.id === item.release.componentId)?.installation ?? null]))
  }
  private baseline(record: ServiceDeploymentRecord) {
    const current = this.host.components()
    const members = hostTransactionComponents(record.request.host).filter(item => isService(item.release))
    const ids = new Set(members.map(item => item.release.componentId))
    const wholeHost = hostTransactionOwnsWholeHost(record.request.host)
    verifyIsolatedMembers({ ...record.request.host, components: members,
      isolated: wholeHost ? record.request.host.isolated?.filter(item => !item.installed || item.installed.type === 'feature')
        : record.request.host.isolated?.filter(item => ids.has(item.componentId) && (!item.installed || item.installed.type === 'feature')) }, current)
    if (wholeHost && current.some(component => !members.some(item => item.release.componentId === component.id)
      && !record.request.host.isolated?.some(item => item.installed && item.componentId === component.id))) throw new Error('Service deployment baseline changed')
    if (members.some(item => !equal(current.find(component => component.id === item.release.componentId)?.installation ?? null, item.baseline ?? null))) throw new Error('Service deployment transaction baseline changed')
  }
  prepare(input: ServiceDeploymentRequest): Promise<ServiceDeploymentRecord> {
    return this.serial(input.preparationId, () => this.prepareObserved(input))
  }
  private async prepareObserved(input: ServiceDeploymentRequest): Promise<ServiceDeploymentRecord> {
    await this.load()
    this.validate(input)
    const { artifacts, ...request } = input
    const existing = this.records.get(input.preparationId)
    if (existing) { if (!isDeepStrictEqual(existing.request, request)) throw new Error('Service preparation identity was reused'); return structuredClone(existing) }
    const record: ServiceDeploymentRecord = { request: structuredClone(request), phase: 'ready', installations: {}, operations: [], admitted: false }
    this.baseline(record)
    if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) throw new Error('Service preparation artifacts are required')
    await mkdir(this.directory, { recursive: true })
    const revisions: Array<{ release: ReleaseManifest; bytes: Buffer }> = []
    for (const item of input.host.components.filter(item => item.change && isService(item.release))) {
      const encoded = artifacts[item.release.sha256]
      if (typeof encoded !== 'string') throw new Error('Service preparation artifact is missing')
      if (!isCanonicalBase64(encoded)) throw new Error('Service preparation artifact digest mismatch')
      const bytes = Buffer.from(encoded, 'base64')
      if (sha256(bytes) !== item.release.sha256) throw new Error('Service preparation artifact digest mismatch')
      this.host.validate(item.release, bytes)
      revisions.push({ release: item.release, bytes })
      const destination = join(this.directory, `${item.release.sha256}.artifact`)
      try { if (!(await readFile(destination)).equals(bytes)) throw new Error('prepared Service artifact was corrupted') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const temporary = `${destination}.${randomUUID()}.tmp`
        try { await writeFile(temporary, bytes, { mode: 0o600, flush: true }); await rename(temporary, destination) } finally { await rm(temporary, { force: true }) }
      }
    }
    if (this.host.requiresColdActivation(revisions)) {
      if (record.request.action === 'rollback') throw new Error('Service rollback does not support cold activation')
      record.activation = 'cold'
    }
    record.installations = this.installations(record); await this.save(record)
    this.host.observe.event('service.deployment.prepared', { componentId: 'teams-business-host', planId: input.planId, preparationId: input.preparationId, components: input.host.components.length })
    return structuredClone(record)
  }
  async query(id: string): Promise<ServiceDeploymentRecord> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid Service preparation ID')
    await this.load()
    const record = this.records.get(id)
    if (!record) throw Object.assign(new Error('Service deployment not found'), { status: 404 })
    return structuredClone(record)
  }
  execute(id: string): Promise<ServiceDeploymentRecord> {
    return this.serial(id, () => this.host.observe.run('service.deployment.execute', { componentId: 'teams-business-host', preparationId: id }, () => this.executeObserved(id)))
  }
  private intent(record: ServiceDeploymentRecord, componentId: string): ComponentOperationIntent {
    const item = record.request.host.components.find(item => item.release.componentId === componentId)!
    const action = record.request.action === 'rollback' ? 'rollback' : 'upgrade'
    return { id: sha256(Buffer.from(`${record.request.planId}/${componentId}`)), componentId, action, version: item.release.version, sha256: item.release.sha256,
      ...(action === 'rollback' ? {} : { guard: { changeSetId: record.request.planId, baseline: item.baseline } }) }
  }
  private restoreIntent(operation: ComponentOperationIntent): ComponentOperationIntent {
    return { id: sha256(Buffer.from(`${operation.id}/restore`)), componentId: operation.componentId, action: 'restore',
      version: operation.version, sha256: operation.sha256, guard: { ...operation.guard!, restoreOf: operation.id } }
  }
  private gatedComponents(record: ServiceDeploymentRecord) {
    return new Set([...record.request.host.components.filter(item => item.change && isService(item.release)).map(item => item.release.componentId),
      ...(record.activation === 'cold' ? this.host.components().map(component => component.id) : [])])
  }
  private async executeObserved(id: string): Promise<ServiceDeploymentRecord> {
    const record = await this.query(id)
    if (terminal(record)) return record
    const members = record.request.host.components.filter(item => item.change && isService(item.release))
    const ids = new Set(members.flatMap(item => { const intent = this.intent(record, item.release.componentId); return [intent.id, sha256(Buffer.from(`${intent.id}/restore`))] }))
    await this.host.begin(ids, this.gatedComponents(record))
    let releaseGate = false
    try {
      if (record.phase === 'ready') { this.baseline(record); record.phase = 'switching'; await this.save(record) }
      if (record.activation === 'cold') {
        const restoring = record.phase === 'restoring'
        const inputs = await Promise.all(members.map(async item => {
          const upgrade = this.intent(record, item.release.componentId)
          if (restoring) return { intent: this.restoreIntent(upgrade) }
          const bytes = await readFile(join(this.directory, `${item.release.sha256}.artifact`))
          this.host.validate(item.release, bytes)
          return { intent: upgrade, release: item.release, bytes }
        }))
        const results = await this.host.activate(inputs)
        if (results.length !== inputs.length || results.some((result, index) => !sameComponentOperation(result, inputs[index]!.intent)
          || !['completed', 'failed'].includes(result.status))) throw new Error('cold Service activation changed its frozen operation identities')
        for (const result of results) record.operations = [...record.operations.filter(operation => operation.id !== result.id), result]
        const failed = results.find(result => result.status === 'failed')
        if (restoring && failed) { record.phase = 'failed'; record.error = failed.error }
        else {
          const baseline = restoring || !!failed
          if (baseline) this.baseline(record)
          else if (members.some(item => {
            const component = this.host.components().find(current => current.id === item.release.componentId)
            return component?.health !== 'healthy' || component.version !== item.release.version || component.installation?.artifactSha256 !== item.release.sha256
          })) throw new Error('cold Service activation did not commit its complete target')
          record.phase = baseline ? 'rolled-back' : 'completed'
          if (failed) record.error = failed.error
          else if (!restoring) delete record.error
          record.installations = this.installations(record); record.admitted = !record.request.holdUntilReleased
        }
        try { await this.save(record) } catch (error) {
          if (record.phase === 'completed' || record.phase === 'rolled-back') { record.phase = restoring ? 'restoring' : 'switching'; record.admitted = false }
          throw error
        }
        releaseGate = record.admitted
        this.host.observe.event('service.deployment.settled', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: id, phase: record.phase, components: members.length })
        return structuredClone(record)
      }
      if (record.phase === 'switching') {
        const failed = new Set(record.operations.filter(operation => (operation.action === 'upgrade' || operation.action === 'rollback') && operation.status === 'failed').map(operation => operation.componentId))
        for (const item of members) {
          const intent = this.intent(record, item.release.componentId)
          const existing = record.operations.find(operation => operation.id === intent.id)
          if (existing?.status === 'completed') continue
          const dependency = checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)
            .find(candidate => candidate.host !== 'core' && failed.has(candidate.componentId))
          if (dependency) {
            const now = new Date().toISOString()
            const skipped: ComponentOperationRecord = { ...intent, status: 'failed', createdAt: now, updatedAt: now,
              error: `Service dependency failed: ${dependency.componentId}` }
            record.operations = [...record.operations.filter(operation => operation.id !== skipped.id), skipped]
            failed.add(item.release.componentId); record.error ??= skipped.error; await this.save(record)
            continue
          }
          const bytes = await readFile(join(this.directory, `${item.release.sha256}.artifact`))
          this.host.validate(item.release, bytes)
          const result = await this.host.execute(intent, item.release, bytes)
          if (!sameComponentOperation(result, intent)) throw new Error('Service operation changed its frozen identity')
          record.operations = [...record.operations.filter(operation => operation.id !== result.id), result]; await this.save(record)
          if (result.status === 'pending-confirmation') return record
          if (result.status === 'failed' || result.result?.health !== 'healthy') {
            failed.add(item.release.componentId)
            record.error ??= result.error ?? 'Service candidate is unhealthy'
            if (record.request.action !== 'rollback' && !equal(result.installation ?? item.baseline ?? null, item.baseline ?? null)) {
              const restore = this.restoreIntent(intent)
              const restored = await this.host.execute(restore)
              if (!sameComponentOperation(restored, restore)) throw new Error('Service restoration identity mismatch')
              record.operations = [...record.operations.filter(operation => operation.id !== restored.id), restored]; await this.save(record)
              if (restored.status === 'pending-confirmation') return record
              if (restored.status === 'failed') { record.error = `${record.error}; restore failed: ${restored.error}`; record.phase = 'failed'; await this.save(record); return record }
            }
          }
        }
        if (record.phase === 'switching') {
          let current = this.host.components()
          if (record.request.action !== 'rollback') for (;;) {
            let restoreId: string | undefined
            for (const component of current.filter(component => component.installation?.enabled)) for (const dependency of checkedCatalogDependencyDeclarations(component.dependencies, component.id)) {
              if (dependency.host === 'core') continue
              const provider = current.find(candidate => candidate.id === dependency.componentId)
              if (dependency.optional && (!provider || provider.installation?.enabled === false)) continue
              if (provider?.installation?.enabled && dependencySatisfied(provider.version, dependency.range)) continue
              const componentUpgrade = record.operations.find(operation => operation.action === 'upgrade' && operation.componentId === component.id)
              const providerUpgrade = record.operations.find(operation => operation.action === 'upgrade' && operation.componentId === dependency.componentId)
              const active = (upgrade: ComponentOperationRecord | undefined) => upgrade?.status === 'completed'
                && !record.operations.some(operation => operation.action === 'restore' && operation.guard?.restoreOf === upgrade.id && operation.status === 'completed')
              if (failed.has(component.id) && active(providerUpgrade)) restoreId = dependency.componentId
              else if (failed.has(dependency.componentId) && active(componentUpgrade)) restoreId = component.id
              else if (active(componentUpgrade)) restoreId = component.id
              else if (active(providerUpgrade)) restoreId = dependency.componentId
              else throw new Error(`${component.id} cannot recover a compatible Service dependency: ${dependency.componentId}@${dependency.range}`)
              break
            }
            if (!restoreId) break
            const upgrade = this.intent(record, restoreId)
            const restore = this.restoreIntent(upgrade)
            const restored = await this.host.execute(restore)
            if (!sameComponentOperation(restored, restore)) throw new Error('Service compatibility restoration identity mismatch')
            record.operations = [...record.operations.filter(operation => operation.id !== restored.id), restored]; await this.save(record)
            if (restored.status === 'pending-confirmation') return record
            if (restored.status === 'failed') { record.error = `${record.error}; restore failed: ${restored.error}`; record.phase = 'failed'; await this.save(record); return record }
            failed.add(restoreId)
            current = this.host.components()
          }
          const mismatch = hostTransactionComponents(record.request.host).filter(item => isService(item.release)).some(item => {
            const component = current.find(component => component.id === item.release.componentId)
            const actual = component?.installation ?? null
            const operation = record.operations.find(operation => (operation.action === 'upgrade' || operation.action === 'rollback') && operation.componentId === item.release.componentId)
            const restored = operation && record.operations.find(candidate => candidate.action === 'restore' && candidate.guard?.restoreOf === operation.id)?.status === 'completed'
            const expected = operation?.status === 'completed' && !restored ? item.release : undefined
            return Boolean(actual?.enabled && (component?.health !== 'healthy' || component.version !== actual.version)) || (expected
              ? actual?.artifactSha256 !== expected.sha256 || component?.version !== expected.version
              : !equal(actual, item.baseline ?? null))
          })
          if (mismatch) { record.error = `${record.error ? `${record.error}; ` : ''}Service settled component identity is invalid`; record.phase = 'failed'; await this.save(record) }
          else {
            record.phase = record.request.action === 'rollback' ? failed.size ? 'failed' : 'rolled-back' : failed.size ? 'rolled-back' : 'completed'
            record.installations = this.installations(record); record.admitted = !record.request.holdUntilReleased; await this.save(record); releaseGate = record.admitted
          }
        }
      }
      if (record.phase === 'restoring') {
        for (const upgrade of record.operations.filter(operation => operation.action === 'upgrade').reverse()) {
          if (upgrade.status === 'pending-confirmation') return record
          const original = this.intent(record, upgrade.componentId)
          const intent = this.restoreIntent(original)
          const result = await this.host.execute(intent)
          if (!sameComponentOperation(result, intent)) throw new Error('Service restoration identity mismatch')
          record.operations = [...record.operations.filter(operation => operation.id !== result.id), result]; await this.save(record)
          if (result.status === 'pending-confirmation') return record
          if (result.status === 'failed') { record.error = `${record.error}; restore failed: ${result.error}`; record.phase = 'failed'; await this.save(record); return record }
        }
        this.baseline(record); record.phase = 'rolled-back'; record.installations = this.installations(record); record.admitted = !record.request.holdUntilReleased; await this.save(record); releaseGate = record.admitted
      }
      this.host.observe.event('service.deployment.settled', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: id, phase: record.phase, components: members.length })
      return structuredClone(record)
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error)
      if (record.phase === 'ready') releaseGate = true
      await this.save(record)
      throw error
    } finally { if (releaseGate) this.host.end() }
  }
  admit(id: string): Promise<ServiceDeploymentRecord> {
    return this.serial(id, () => this.admitObserved(id))
  }
  private async admitObserved(id: string): Promise<ServiceDeploymentRecord> {
    const record = await this.query(id)
    if (!['completed', 'rolled-back'].includes(record.phase)) throw new Error('only a settled Service combination can admit business')
    if (record.admitted) return record
    if (hostTransactionComponents(record.request.host).filter(item => isService(item.release)).some(item => {
      const current = this.host.components().find(component => component.id === item.release.componentId)
      const actual = current?.installation ?? null
      const upgrade = record.operations.find(operation => operation.action === 'upgrade' && operation.componentId === item.release.componentId)
      const restored = upgrade && record.operations.find(operation => operation.action === 'restore' && operation.guard?.restoreOf === upgrade.id)?.status === 'completed'
      const target = record.phase === 'completed' || upgrade?.status === 'completed' && !restored
      return Boolean(actual?.enabled && (current?.health !== 'healthy' || current.version !== actual.version)) || (target
        ? actual?.artifactSha256 !== item.release.sha256 || current?.version !== item.release.version
        : !equal(actual, item.baseline ?? null))
    })) throw new Error('Service settled components changed before business admission')
    record.admitted = true; await this.save(record); this.host.end()
    this.host.observe.event('service.deployment.admitted', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: id, phase: record.phase })
    return structuredClone(record)
  }
  restore(id: string): Promise<ServiceDeploymentRecord> {
    return this.serial(id, () => this.host.observe.run('service.deployment.restore', { componentId: 'teams-business-host', preparationId: id }, () => this.restoreObserved(id)))
  }
  private async restoreObserved(id: string): Promise<ServiceDeploymentRecord> {
    const record = await this.query(id)
    if (record.phase === 'rolled-back') return record
    if (record.phase === 'ready') {
      record.error = 'Service preparation cancelled before execution'
      try { this.baseline(record); record.phase = 'rolled-back' }
      catch (error) { record.phase = 'failed'; record.error = error instanceof Error ? error.message : String(error) }
      record.installations = this.installations(record)
      record.admitted = true
      await this.save(record)
      this.host.observe.event('service.deployment.cancelled', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: id, phase: record.phase })
      return structuredClone(record)
    }
    if (!record.request.holdUntilReleased || record.admitted) throw new Error('released Service deployment cannot be restored by a stale Host task')
    if (record.phase === 'completed') { record.phase = 'restoring'; record.error = 'Host switch failed; restore the complete server baseline'; await this.save(record) }
    if (!['restoring', 'rolled-back', 'failed'].includes(record.phase)) throw new Error('Service deployment is not ready for coordinated Host restoration')
    return this.executeObserved(id)
  }
  private failedSettledAtBaseline(record: ServiceDeploymentRecord): boolean {
    const current = this.host.components()
    return hostTransactionComponents(record.request.host).filter(item => isService(item.release)).every(item => {
      const component = current.find(candidate => candidate.id === item.release.componentId)
      const actual = component?.installation ?? null
      const upgrade = record.operations.find(operation => operation.action === 'upgrade' && operation.componentId === item.release.componentId)
      const restored = upgrade && record.operations.find(candidate => candidate.action === 'restore' && candidate.guard?.restoreOf === upgrade.id)?.status === 'completed'
      if (upgrade?.status === 'completed' && !restored) return false
      return !(actual?.enabled && (component?.health !== 'healthy' || component.version !== actual.version)) && equal(actual, item.baseline ?? null)
    })
  }
  private async quarantine(record: ServiceDeploymentRecord): Promise<void> {
    const directory = join(this.directory, 'quarantine')
    await mkdir(directory, { recursive: true })
    await rename(this.file(record.request.preparationId), join(directory, `${record.request.preparationId}.json`))
    this.records.delete(record.request.preparationId)
    this.host.observe.event('service.deployment.quarantined', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: record.request.preparationId, message: record.error })
  }
  async recover() {
    await this.load()
    for (const record of [...this.records.values()]) {
      if (record.phase !== 'failed' || !this.failedSettledAtBaseline(record)) continue
      await this.quarantine(record)
    }
    const unrecovered = [...this.records.values()].filter(record => record.phase === 'failed')
    const interrupted = [...this.records.values()].filter(record => ['switching', 'restoring'].includes(record.phase) || ['completed', 'rolled-back'].includes(record.phase) && !record.admitted)
    if (interrupted.length + unrecovered.length > 1) throw new Error('multiple unfinished Service deployments')
    if (unrecovered.length) {
      for (const record of unrecovered) {
        this.host.observe.event('service.deployment.unrecovered', { componentId: 'teams-business-host', planId: record.request.planId, preparationId: record.request.preparationId, message: record.error })
      }
      const record = unrecovered[0]
      const members = hostTransactionComponents(record.request.host).filter(item => item.change && isService(item.release))
      await this.host.begin(new Set(members.flatMap(item => {
        const intent = this.intent(record, item.release.componentId)
        return [intent.id, sha256(Buffer.from(`${intent.id}/restore`))]
      })), this.gatedComponents(record))
      return
    }
    if (interrupted[0] && ['completed', 'rolled-back'].includes(interrupted[0].phase)) {
      const operations = new Set(interrupted[0].request.host.components.filter(item => item.change && isService(item.release)).flatMap(item => { const intent = this.intent(interrupted[0]!, item.release.componentId); return [intent.id, sha256(Buffer.from(`${intent.id}/restore`))] }))
      await this.host.begin(operations, this.gatedComponents(interrupted[0])); return
    }
    if (interrupted[0]) {
      for (const item of interrupted[0].request.host.components.filter(item => item.change && isService(item.release))) {
        const intent = this.intent(interrupted[0], item.release.componentId)
        await this.host.recoverOperation(intent.id); await this.host.recoverOperation(sha256(Buffer.from(`${intent.id}/restore`)))
      }
      await this.execute(interrupted[0].request.preparationId)
    }
  }
}
