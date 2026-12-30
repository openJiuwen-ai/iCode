// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, open, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { compareReleaseVersions, isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'
import { checkedServerReleases, serverReleaseSelectionId } from '../../../../engineering/release/src/server-release-selection.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import { checkInstallation } from '../../../../framework/shared/installation/component-operation.js'
import { checkServiceOperationRecord } from '../service/src/operation-validation.js'
import { reservedComponentRootEntries } from './service-tools.js'

type Identity = { componentId: string; version: string; sha256: string }
type InventoryRow = { componentId: string; version?: string; previousVersion?: string }
export interface ProgramRetentionResult {
  removed: string[]
  retained: string[]
  deferred: Array<{ componentId: string; protectedVersions: number; limit: 3 }>
}
const componentName = /^[a-z0-9][a-z0-9-]{0,127}$/
const digest = /^[a-f0-9]{64}$/
const hostIds = ['control-host', 'business-host'] as const

export interface HostProgramSelection {
  schemaVersion: 1
  componentId: typeof hostIds[number]
  current: Identity
  previous: Identity | null
}

export function checkedHostProgramSelection(value: unknown, componentId: string): HostProgramSelection {
  const record = value as HostProgramSelection
  if (!record || Array.isArray(record) || typeof record !== 'object'
    || Object.keys(record).sort().join(',') !== 'componentId,current,previous,schemaVersion'
    || record.schemaVersion !== 1 || !hostIds.includes(componentId as typeof hostIds[number])
    || record.componentId !== componentId) throw new Error('invalid installed Host program selection')
  const checkedIdentity = (value: Identity) => {
    if (!value || Array.isArray(value) || typeof value !== 'object'
      || Object.keys(value).sort().join(',') !== 'componentId,sha256,version') throw new Error('invalid installed Host selection identity')
    return identity(value, componentId)
  }
  const current = checkedIdentity(record.current), previous = record.previous === null ? null : checkedIdentity(record.previous)
  if (previous && (previous.version === current.version || previous.sha256 === current.sha256)) throw new Error('installed Host current and previous identities are not distinct immutable versions')
  return { schemaVersion: 1, componentId: record.componentId, current, previous }
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== resolve(path)) throw new Error(`program directory is redirected or not a directory: ${path}`)
}
async function entries(path: string) {
  try { await directory(path); return await readdir(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
async function metadataBytes(path: string): Promise<Buffer> {
  if (!(await lstat(path)).isFile() || await realpath(path) !== resolve(path)) throw new Error(`program metadata is redirected or not regular: ${path}`)
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('program metadata is not regular')
    const bytes = await handle.readFile(), after = await handle.stat()
    if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) throw new Error('program metadata changed while reading')
    return bytes
  } finally { await handle.close() }
}
async function json(path: string): Promise<any> { return JSON.parse((await metadataBytes(path)).toString('utf8')) }
async function optionalJson(path: string) {
  try { return await json(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
function identity(value: Identity, expectedId?: string): Identity {
  if (!value || typeof value.componentId !== 'string' || !componentName.test(value.componentId) || expectedId !== undefined && value.componentId !== expectedId
    || typeof value.version !== 'string' || !isReleaseVersion(value.version) || typeof value.sha256 !== 'string' || !digest.test(value.sha256)) throw new Error('invalid retained program identity')
  return { componentId: value.componentId, version: value.version, sha256: value.sha256 }
}
function add(pins: Map<string, Set<string>>, id: string, version: string) {
  if (!componentName.test(id) || !isReleaseVersion(version)) throw new Error('invalid retained program reference')
  if (!pins.has(id)) pins.set(id, new Set())
  pins.get(id)!.add(version)
}
function rows(value: unknown): InventoryRow[] {
  if (!Array.isArray(value) || value.some(item => !item || typeof item.componentId !== 'string' || !componentName.test(item.componentId)
    || item.version !== undefined && (typeof item.version !== 'string' || !isReleaseVersion(item.version))
    || item.previousVersion !== undefined && (typeof item.previousVersion !== 'string' || !isReleaseVersion(item.previousVersion)))
    || new Set(value.map(item => item.componentId)).size !== value.length) throw new Error('invalid program retention inventory')
  return value
}
async function regularTree(path: string): Promise<void> {
  const info = await lstat(path)
  if (await realpath(path) !== resolve(path)) throw new Error('program tree is redirected')
  if (info.isDirectory()) for (const name of await readdir(path)) await regularTree(join(path, name))
  else if (!info.isFile()) throw new Error('program tree contains a nonregular entry')
}
function selection(versions: Array<Identity & { path: string }>, pins: Set<string>, result: ProgramRetentionResult) {
  if (new Set(versions.map(item => item.version)).size !== versions.length) throw new Error('multiple program archives claim the same immutable version')
  const protectedVersions = versions.filter(item => pins.has(item.version))
  const keep = new Set(protectedVersions.map(item => item.path))
  for (const item of [...versions].sort((a, b) => compareReleaseVersions(b.version, a.version))) if (keep.size < 3) keep.add(item.path)
  if (protectedVersions.length > 3) result.deferred.push({ componentId: versions[0]!.componentId, protectedVersions: protectedVersions.length, limit: 3 })
  result.retained.push(...versions.filter(item => keep.has(item.path)).map(item => item.path))
  result.removed.push(...versions.filter(item => !keep.has(item.path)).map(item => item.path))
}
async function removePlanned(result: ProgramRetentionResult) {
  for (const path of result.removed) { await directory(path); await rm(path, { recursive: true }) }
  return result
}

export async function pruneServiceProgramVersions(options: {
  dataDir: string; next: InventoryRow[]; proposed: Identity[]; operations: Iterable<ComponentOperationRecord>
  scope?: 'changed' | 'all-existing'
  readRevision(componentId: string, version: string): Promise<{ release: ReleaseManifest; bytes: Buffer }>
}): Promise<ProgramRetentionResult> {
  const base = join(options.dataDir, 'server-components'), next = rows(options.next)
  const saved = options.scope === 'all-existing' ? next : await optionalJson(join(base, 'active.json'))
  const before = rows(saved === undefined ? [] : saved)
  const result: ProgramRetentionResult = { removed: [], retained: [], deferred: [] }, pins = new Map<string, Set<string>>()
  const changed = new Set([...before, ...next].map(item => item.componentId).filter(id => {
    const a = before.find(item => item.componentId === id), b = next.find(item => item.componentId === id)
    return a?.version !== b?.version || a?.previousVersion !== b?.previousVersion
  }))
  if (options.scope === 'all-existing') for (const name of await entries(base)) {
    if (reservedComponentRootEntries.has(name) || (await lstat(join(base, name))).isFile()) continue
    if (!componentName.test(name)) throw new Error('invalid Service program component directory')
    await directory(join(base, name))
    changed.add(name)
  }
  for (const item of [...before, ...next]) for (const version of [item.version, item.previousVersion]) if (version) add(pins, item.componentId, version)
  for (const operation of options.operations) {
    checkServiceOperationRecord(operation)
    if (operation.status !== 'pending-confirmation') continue
    add(pins, operation.componentId, operation.version)
    if (operation.guard?.baseline) add(pins, operation.componentId, operation.guard.baseline.version)
    if (operation.installation) add(pins, operation.componentId, operation.installation.version)
  }
  for (const name of await entries(join(base, 'deployments'))) {
    if (!name.endsWith('.json')) continue
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('invalid Service deployment record name')
    const record = await json(join(base, 'deployments', name)), request = record.request
    if (!request || request.preparationId + '.json' !== name || !digest.test(request.planId) || request.host?.role !== 'server'
      || !Array.isArray(request.host.components) || !['ready', 'switching', 'restoring', 'completed', 'rolled-back', 'failed'].includes(record.phase)
      || typeof record.admitted !== 'boolean'
      || createHash('sha256').update(JSON.stringify({ planId: request.planId, host: request.host })).digest('hex') !== request.preparationId) throw new Error('invalid Service deployment retention reference')
    const unfinished = !record.admitted || ['ready', 'switching', 'restoring', 'failed'].includes(record.phase)
    for (const member of request.host.components) {
      const target = identity(member.release)
      checkInstallation(member.baseline)
      if (unfinished) {
        add(pins, target.componentId, target.version)
        if (member.baseline) add(pins, target.componentId, member.baseline.version)
      }
    }
    for (const member of request.host.isolated ?? []) if (member.installed) {
      if (member.componentId !== member.installed.id || !isReleaseVersion(member.installed.version)) throw new Error('invalid isolated Service retention reference')
      if (unfinished && member.installed.type === 'feature') add(pins, member.componentId, member.installed.version)
    }
  }
  for (const id of [...changed].sort()) {
    const versions: Array<Identity & { path: string }> = []
    for (const version of await entries(join(base, id))) {
      if (!isReleaseVersion(version)) throw new Error('invalid Service program revision directory')
      const path = join(base, id, version)
      await directory(path)
      const revision = await options.readRevision(id, version), actual = identity(revision.release, id)
      if (actual.version !== version) throw new Error('Service program directory identity differs')
      for (const proposed of options.proposed.filter(item => item.componentId === id && item.version === version)) {
        if (identity(proposed).sha256 !== actual.sha256) throw new Error('proposed Service program artifact differs from its archive')
      }
      await regularTree(path)
      versions.push({ ...actual, path })
    }
    for (const item of [...before, ...next].filter(item => item.componentId === id)) for (const version of [item.version, item.previousVersion]) {
      if (version && !versions.some(item => item.version === version)) throw new Error('referenced Service program revision is missing')
    }
    if (versions.length) selection(versions, pins.get(id) ?? new Set(), result)
  }
  return removePlanned(result)
}

function hostIdentity(text: string, componentId: string, target: string): Identity {
  const match = /^ICODE_COMPONENT_VERSION=([^\n]+)\nICODE_COMPONENT_SHA256=([a-f0-9]{64})\n$/.exec(text)
  if (!match || target !== `releases/${match[2]}`) throw new Error('installed Host link and identity differ')
  return identity({ componentId, version: match[1]!, sha256: match[2]! }, componentId)
}
export async function pruneHostProgramVersions(options: { root: string; state: string; protectedHosts: Identity[] }): Promise<ProgramRetentionResult> {
  await directory(options.root); await directory(options.state)
  const result: ProgramRetentionResult = { removed: [], retained: [], deferred: [] }, pins = new Map<string, Set<string>>(), known = new Map<string, Identity>()
  const previousHosts: Array<{ target: string; previous: Identity; createdAt: number }> = []
  const remember = (value: Identity) => {
    const item = identity(value)
    if (!hostIds.includes(item.componentId as typeof hostIds[number])) throw new Error('invalid retained Host role')
    const key = `${item.componentId}/${item.sha256}`, prior = known.get(key)
    if (prior && prior.version !== item.version) throw new Error('retained Host metadata identity differs')
    if ([...known.values()].some(other => other.componentId === item.componentId && other.version === item.version && other.sha256 !== item.sha256)) throw new Error('retained Host version claims different immutable artifacts')
    known.set(key, item); return item
  }
  for (const item of options.protectedHosts) { remember(item); add(pins, item.componentId, item.version) }
  for (const name of (await entries(join(options.root, 'config'))).filter(name => name.endsWith('.releases.json'))) {
    if (!/^[a-f0-9]{64}\.releases\.json$/.test(name)) throw new Error('invalid frozen server selection filename')
    const releases = checkedServerReleases(await json(join(options.root, 'config', name)))
    if (`${serverReleaseSelectionId(releases)}.releases.json` !== name) throw new Error('frozen server selection identity differs')
    for (const release of releases.filter(item => hostIds.includes(item.componentId as typeof hostIds[number]))) remember(release)
  }
  for (const name of await entries(join(options.root, 'deployments'))) {
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(name)) throw new Error('invalid installed deployment directory')
    await directory(join(options.root, 'deployments', name))
    const installation = await optionalJson(join(options.root, 'deployments', name, 'server-install.json'))
    if (installation !== undefined) {
      if (!installation || ![1, 2].includes(installation.schemaVersion) || !installation.hosts
        || typeof installation.hosts !== 'object' || Array.isArray(installation.hosts)) throw new Error('invalid archived Host installation manifest')
      for (const role of ['control', 'business'] as const) {
        const id = `${role}-host`, declared = identity({ ...installation.hosts[role], componentId: id }, id)
        const bytes = await metadataBytes(join(options.root, 'deployments', name, 'bootstrap', `${id}.json`))
        const artifact = JSON.parse(bytes.toString('utf8'))
        if (createHash('sha256').update(bytes).digest('hex') !== declared.sha256 || artifact.componentId !== id || artifact.version !== declared.version
          || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('archived Host installation artifact identity differs')
        for (const [file, encoded] of Object.entries(artifact.files)) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(file) || file.includes('..') || file.includes('//') || typeof encoded !== 'string'
            || Buffer.from(encoded, 'base64').toString('base64') !== encoded) throw new Error('invalid archived Host installation artifact file')
        }
        remember(declared)
      }
    }
    for (const id of hostIds) {
      const release = await optionalJson(join(options.root, 'deployments', name, 'bootstrap', `${id}.release.json`))
      if (release !== undefined) { if (!release || release.hostApi !== 'server-host-v1') throw new Error('invalid archived Host manifest'); remember(identity(release, id)) }
    }
  }
  for (const name of await entries(join(options.root, 'host-update-operations'))) {
    if (!/^[A-Za-z0-9.-]{1,128}\.json$/.test(name)) throw new Error('invalid Host updater program reference')
    const record = await json(join(options.root, 'host-update-operations', name))
    if (!record || !['preparing', 'ready', 'applying', 'completed', 'failed', 'rolled-back', 'cancelled'].includes(record.phase)) throw new Error('invalid Host updater retention phase')
    if (record.deployment?.contractVersion !== 3) {
      if (!['completed', 'failed', 'rolled-back', 'cancelled'].includes(record.phase)) throw new Error('unfinished legacy Host updater operation requires explicit recovery')
      continue
    }
    if (`${record.deployment.id}.json` !== name
      || !Number.isFinite(Date.parse(record.deployment.createdAt)) || !Array.isArray(record.deployment.components)) throw new Error('invalid Host updater retention record')
    for (const component of record.deployment.components) for (const value of [component.from, component.to]) {
      const item = remember(identity(value, component.componentId))
      if (!['completed', 'failed', 'rolled-back', 'cancelled'].includes(record.phase)) add(pins, item.componentId, item.version)
    }
    for (const component of record.deployment.components) {
      if (record.phase === 'completed') previousHosts.push({ target: component.to.sha256, previous: identity(component.from, component.componentId), createdAt: Date.parse(record.deployment.createdAt) })
      if (record.previous?.[component.componentId]) {
        const saved = record.previous[component.componentId], item = hostIdentity(saved.identity, component.componentId, saved.target)
        if (item.version !== component.from.version || item.sha256 !== component.from.sha256) throw new Error('Host updater original rollback identity differs')
      }
    }
  }
  for (const name of (await entries(options.state)).filter(name => name.startsWith('.server-install-'))) {
    if (!/^\.server-install-[A-Za-z0-9]+$/.test(name)) throw new Error('invalid server install transaction directory')
    const record = await json(join(options.state, name, 'recovery.json'))
    if (![2, 3].includes(record.schemaVersion) || record.root !== options.root || record.state !== options.state || !record.previousComponents) throw new Error('invalid original server install retention record')
    if (record.schemaVersion === 3 && (!Array.isArray(record.affectedRoles) || !Array.isArray(record.stateScopes)
      || new Set(record.affectedRoles).size !== record.affectedRoles.length || record.affectedRoles.some((role: unknown) => !['control', 'business'].includes(String(role)))
      || record.stateScopes.length !== record.affectedRoles.length || record.stateScopes.some((scope: any, index: number) => !scope
        || Object.keys(scope).sort().join(',') !== 'kind,role,schemaVersion' || scope.schemaVersion !== 1 || scope.role !== record.affectedRoles[index]
        || scope.kind !== (scope.role === 'control' ? 'control-persistence' : 'business-program')))) throw new Error('invalid original server install snapshot scope')
    for (const role of ['control', 'business'] as const) {
      const value = record.previousComponents[role]
      if (!value || Boolean(value.current) !== Boolean(value.identity)) throw new Error('incomplete original Host rollback reference')
      let original: Identity | undefined
      if (value.current) {
        if (typeof value.identity !== 'string' || Buffer.from(value.identity, 'base64').toString('base64') !== value.identity) throw new Error('invalid original Host identity encoding')
        original = remember(hostIdentity(Buffer.from(value.identity, 'base64').toString('utf8'), `${role}-host`, value.current))
        add(pins, original.componentId, original.version)
      }
      if (record.schemaVersion === 3 && value.selection !== undefined) {
        if (typeof value.selection !== 'string' || Buffer.from(value.selection, 'base64').toString('base64') !== value.selection) throw new Error('invalid original Host selection encoding')
        const selected = checkedHostProgramSelection(JSON.parse(Buffer.from(value.selection, 'base64').toString('utf8')), `${role}-host`)
        remember(selected.current)
        if (selected.previous) {
          remember(selected.previous)
          if (original?.version === selected.current.version && original.sha256 === selected.current.sha256) add(pins, selected.componentId, selected.previous.version)
        }
      }
    }
  }
  for (const id of hostIds) {
    const base = join(options.root, 'components', id), versions: Array<Identity & { path: string }> = []
    let current: string | undefined
    try { current = await readlink(join(base, 'current')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const env = await optionalText(join(base, 'identity.env'))
    if (Boolean(current) !== Boolean(env)) throw new Error('incomplete installed Host identity')
    const savedSelection = await optionalJson(join(base, 'program-selection.json'))
    const selected = savedSelection === undefined ? undefined : checkedHostProgramSelection(savedSelection, id)
    if (selected) {
      remember(selected.current)
      if (selected.previous) remember(selected.previous)
    }
    let selectedPrevious: Identity | undefined
    if (current) {
      const item = remember(hostIdentity(env!, id, current)); add(pins, id, item.version)
      if (selected?.current.version === item.version && selected.current.sha256 === item.sha256) {
        if (selected.previous) { selectedPrevious = selected.previous; add(pins, id, selected.previous.version) }
      }
      const previous = previousHosts.filter(value => value.previous.componentId === id && value.target === item.sha256).sort((a, b) => b.createdAt - a.createdAt)[0]
      if (previous) add(pins, id, previous.previous.version)
    }
    for (const sha256 of await entries(join(base, 'releases'))) {
      if (!digest.test(sha256)) throw new Error('invalid Host program revision directory')
      const path = join(base, 'releases', sha256)
      await directory(path)
      const metadata = await optionalJson(join(path, '.program-release.json'))
      if (metadata !== undefined && (!metadata || Object.keys(metadata).sort().join(',') !== 'componentId,sha256,version')) throw new Error('invalid Host program metadata')
      const item = metadata === undefined ? known.get(`${id}/${sha256}`) : remember(identity(metadata, id))
      if (!item || item.sha256 !== sha256) throw new Error('Host program revision has no verified installed metadata')
      await regularTree(path)
      versions.push({ ...item, path })
    }
    for (const item of options.protectedHosts.filter(item => item.componentId === id)) if (!versions.some(value => value.sha256 === item.sha256)) throw new Error('target Host program revision is missing')
    if (current && !versions.some(value => `releases/${value.sha256}` === current)) throw new Error('current Host program revision is missing')
    if (selectedPrevious && !versions.some(value => value.sha256 === selectedPrevious.sha256)) throw new Error('previous Host program revision is missing')
    if (versions.length) selection(versions, pins.get(id) ?? new Set(), result)
  }
  return removePlanned(result)
}
async function optionalText(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile() || await realpath(path) !== resolve(path)) throw new Error('Host identity metadata is redirected or not regular')
    const handle = await open(path, 'r')
    try { return await handle.readFile('utf8') } finally { await handle.close() }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
