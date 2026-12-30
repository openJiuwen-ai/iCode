// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chooseLocalDirectory } from '@icode-teams/plugin-sdk/node/local-terminal'
import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { CandidateReference, DiscoveryAddition, DiscoveryApi, DiscoveryChanges, DiscoveryIdentity, DiscoveryPlan, LocationResult, SkillHit } from '../shared/skill-discovery.js'
import { discoverySettingsStore, projectLocationId, validLocationAlias } from './discovery-settings.js'
import { discoveryLocations, localLocations, projectLocations, userLocations, type LocationProviders, type LocationSource } from './discovery-locations.js'
import { customPath, discoveryId, discoveryPathKey, inspectCustomDirectory, scanSkillDirectory } from './skill-scan.js'

export const chooseSkillDirectory = (initialPath?: string) => chooseLocalDirectory(initialPath === undefined ? homedir() : customPath(initialPath))

export interface VerifiedDiscoveryCandidate {
  identity: DiscoveryIdentity
  entry: string
  physicalRoot: string
  location: LocationSource['view']
  owners?: LocationSource['owners']
  binding?: LocationSource['binding']
  requestConfirmation(key: string): string
  consumeConfirmation(id: string, key: string): void
  verifyBeforeCommit(): Promise<void>
  verifyLocalRevision(): Promise<void>
  assertCurrent(): void
}
export interface SkillDiscoveryDependencies extends LocationProviders {
  dataDir: string
  pageId?: string
  currentIdentity(): Promise<DiscoveryIdentity>
  knownRoots(keys: readonly string[]): Promise<ReadonlyMap<string, 'excluded' | { cardId: string }>>
  describe(candidate: VerifiedDiscoveryCandidate): Promise<string | null>
  add(candidate: VerifiedDiscoveryCandidate, confirmationId?: string): Promise<DiscoveryAddition>
}
interface Session {
  scope: string
  pageId?: string
  plan: DiscoveryPlan
  sources: Map<string, LocationSource>
  abort: AbortController
  results: Map<string, LocationResult>
  pending: Map<string, Promise<LocationResult>>
  refresh: boolean
}
class ProjectWithdrawn extends Error {}
const stale = () => new Error('发现范围或来源已变化，请重新查找')

export function discoverySessions() {
  return {
    sessions: new Map<string, Session>(),
    cache: new Map<string, { at: number; result: LocationResult }>(),
    confirmations: new Map<string, { id: string; key: string; expires: number }>(),
  }
}

export function createSkillDiscovery(deps: SkillDiscoveryDependencies, state = discoverySessions()) {
  const { sessions, cache, confirmations } = state
  function cancel(id: string) {
    const session = sessions.get(id)
    session?.abort.abort()
    sessions.delete(id)
  }
  function invalidate() {
    cache.clear()
    confirmations.clear()
    for (const id of sessions.keys()) cancel(id)
  }

  function forIdentity(identity: DiscoveryIdentity): DiscoveryApi {
    const store = discoverySettingsStore(deps.dataDir, identity, () => deps.currentIdentity())
    async function inventory(all: boolean) {
      let record = await store.read()
      const tools = userLocations(deps)
      if (!record) {
        const { users, issues } = await tools
        if (!users.size && issues.length) throw new Error(issues.join('，'))
        record = await store.change(0, async () => ({
          knownUsers: [...users.keys()], users: [...users.values()].filter(source => source.defaultSelected).map(source => source.view.id), projects: [], custom: [],
        }))
      }
      const locations = await discoveryLocations(deps, identity, record, all, tools)
      await store.verify()
      return locations
    }
    async function save(changes: DiscoveryChanges) {
      const { revision, selected, custom, priorSelected, aliases } = changes
      if (!Array.isArray(priorSelected) || !priorSelected.every(id => typeof id === 'string') || !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(selected) || new Set(selected).size !== selected.length ||
          !Array.isArray(custom) || new Set(custom.map(path => discoveryPathKey(customPath(path)))).size !== custom.length) throw new Error('发现位置设置无效')
      const ids = new Set(custom.map(path => discoveryId('custom', discoveryPathKey(path))))
      if (aliases !== undefined && (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) ||
        Object.entries(aliases).some(([id, name]) => !ids.has(id) || !validLocationAlias(name)))) throw new Error('自定义目录名称无效，请使用 1 至 64 个字符')
      const next = await store.change(revision, async previous => {
        if (!previous) throw stale()
        const tools = await userLocations(deps)
        const { sources, settings } = await discoveryLocations(deps, identity, previous, true, Promise.resolve(tools))
        const changed = new Set([...priorSelected, ...selected])
        const users = previous.users.filter(id => tools.issues.length && !tools.users.has(id) && !changed.has(id))
        const projects = previous.projects.filter(row => settings.projectsUnavailable && !changed.has(projectLocationId(row)))
        const paths = new Map(previous.custom.map(row => [discoveryPathKey(row.path), row]))
        const remaining = new Set(selected)
        const saved = await Promise.all(custom.map(async input => {
          const path = customPath(input), key = discoveryPathKey(path)
          const id = discoveryId('custom', key), checked = remaining.delete(id)
          const prior = paths.get(key)
          const alias = aliases === undefined ? prior?.alias : aliases[id]
          const { physicalPath } = prior && (!checked || prior.selected) ? prior : await inspectCustomDirectory(path)
          if (prior && discoveryPathKey(prior.physicalPath) !== discoveryPathKey(physicalPath)) throw stale()
          return { path, physicalPath, selected: checked, ...(alias ? { alias } : {}) }
        }))
        for (const id of remaining) {
          const source = sources.get(id)
          if (!source || source.view.kind === 'custom' || (source.view.problem && !settings.selected.includes(id))) throw stale()
          if (source.binding) projects.push(source.binding)
          else users.push(id)
        }
        if (new Set(saved.map(item => discoveryPathKey(item.physicalPath))).size !== saved.length) throw new Error('该自定义位置已在列表中')
        const visibleUsers = [...sources.values()].filter(row => row.view.kind === 'agent' || row.view.kind === 'shared')
        const knownUsers = [...new Set([...previous.knownUsers, ...visibleUsers.map(row => row.view.id)])]
        return { users, knownUsers, projects, custom: saved }
      })
      for (const [id, session] of sessions) if (session.scope === store.scope) cancel(id)
      cache.clear()
      await store.verify()
      return { revision: next.revision }
    }
    async function sessionFor(id: string) {
      const session = sessions.get(id)
      if (!session || session.scope !== store.scope || session.pageId !== deps.pageId || (await store.read())?.revision !== session.plan.revision) throw stale()
      session.abort.signal.throwIfAborted()
      return session
    }
    function withdraw(id: string, message: string): never {
      for (const session of sessions.values()) {
        if (session.scope !== store.scope) continue
        session.sources.delete(id)
        session.results.delete(id)
      }
      for (const [key, cached] of cache) if (cached.result.locationId === id) cache.delete(key)
      throw new ProjectWithdrawn(message)
    }
    async function verifySource(source: LocationSource) {
      const { view, binding } = source
      if (binding) {
        if (!identity) throw stale()
        const projects = await projectLocations(deps, identity, [binding]).catch(() => withdraw(view.id, '暂时无法核实项目权限，请重新查找'))
        const project = projects.get(projectLocationId(binding))
        if (!project) withdraw(view.id, '项目绑定或访问权限已变化，请重新选择位置')
        if (project.view.problem) throw new Error(project.view.problem)
      }
      if (view.kind === 'custom' && discoveryPathKey((await inspectCustomDirectory(view.path)).physicalPath) !== discoveryPathKey(view.physicalPath)) throw stale()
      if (view.kind === 'shared' && discoveryPathKey(join(await physicalSharedSkillRoot(deps.agentsRoot), 'skills')) !== discoveryPathKey(view.physicalPath)) throw stale()
      if (view.kind === 'agent') {
        const current = (await userLocations(deps)).users.get(view.id)
        if (!current || current.view.path !== view.path || JSON.stringify(current.owners) !== JSON.stringify(source.owners)) throw stale()
        if (current.view.problem) throw new Error(current.view.problem)
      }
    }
    async function discover(session: Session, locationId: string) {
      const source = session.sources.get(locationId)
      if (!source || !session.plan.selected.includes(locationId)) throw stale()
      session.results.delete(locationId)
      const { signal } = session.abort
      await verifySource(source)
      await sessionFor(session.plan.planId)
      signal.throwIfAborted()
      const key = discoveryId(session.scope, session.plan.revision, locationId, source.roots)
      const cached = cache.get(key)
      let raw: LocationResult
      if (!session.refresh && cached && Date.now() - cached.at < 60_000) raw = cached.result
      else {
        const directories = []
        for (const root of source.roots) directories.push(await scanSkillDirectory({ ...root, locationId, signal }))
        raw = { locationId, directories }
        await sessionFor(session.plan.planId)
        if (directories.every(row => !row.problems.length && !row.truncated)) cache.set(key, { at: Date.now(), result: raw })
        else cache.delete(key)
      }
      signal.throwIfAborted()
      const known = await deps.knownRoots([...new Set(raw.directories.flatMap(dir => dir.hits.map(hit => hit.rootKey)))])
      if (source.binding) await verifySource(source)
      const visible = { locationId, directories: raw.directories.map(dir => ({ ...dir, hits: dir.hits.flatMap(hit => {
        const state = known.get(hit.rootKey)
        return state === 'excluded' ? [] : [state ? { ...hit, cardId: state.cardId } : hit]
      }) })) }
      await sessionFor(session.plan.planId)
      if (session.sources.get(locationId) !== source) throw stale()
      session.results.set(locationId, visible)
      return structuredClone(visible)
    }
    async function verified(reference: CandidateReference) {
      const { planId, revision, candidateId, locationId } = reference
      const session = await sessionFor(planId)
      const source = session.sources.get(locationId)
      const findHit = (): SkillHit | undefined => session.results.get(locationId)?.directories.flatMap(dir => dir.hits).find(hit => hit.candidateId === candidateId)
      const hit = findHit()
      if (!source || !hit || revision !== session.plan.revision) throw stale()
      const checkedSource = source, entry = hit.entry, expected = hit.rootKey, checkedHit = hit
      function assertCurrent() {
        if (session.abort.signal.aborted || session.sources.get(locationId) !== checkedSource || findHit() !== checkedHit) throw stale()
      }
      async function check() {
        await sessionFor(planId)
        await verifySource(checkedSource)
        const physical = await realpath(entry)
        if (discoveryPathKey(physical) !== expected) throw stale()
        await sessionFor(planId)
        assertCurrent()
        return physical
      }
      const physicalRoot = await check()
      const confirmationKey = discoveryId(store.scope, deps.pageId ?? planId, revision, candidateId, locationId, source.binding, source.owners)
      return {
        identity, entry: hit.entry, physicalRoot, location: source.view, owners: source.owners, binding: source.binding,
        requestConfirmation(key: string) {
          assertCurrent()
          const id = randomUUID()
          const now = Date.now()
          for (const [ref, pending] of confirmations) if (pending.expires <= now) confirmations.delete(ref)
          if (!confirmations.has(confirmationKey) && confirmations.size >= 500) throw new Error('待确认项过多，请先处理已有提醒')
          confirmations.set(confirmationKey, { id, key, expires: now + 300_000 })
          return id
        },
        consumeConfirmation(id: string, key: string) {
          assertCurrent()
          const pending = confirmations.get(confirmationKey)
          if (!pending || pending.id !== id) throw new Error('风险确认已失效，请重新添加')
          confirmations.delete(confirmationKey)
          if (pending.key !== key || pending.expires <= Date.now()) throw new Error('文件已变化或确认已过期，请重新添加')
        },
        async verifyBeforeCommit() { await check() },
        async verifyLocalRevision() {
          if (await store.localRevision() !== revision) throw stale()
          assertCurrent()
        },
        assertCurrent,
      }
    }
    return {
      async settings() { return (await inventory(true)).settings },
      async choose(initialPath) {
        await store.verify()
        const picked = await chooseSkillDirectory(initialPath)
        await store.verify()
        return picked.cancelled ? undefined : picked.cwd
      },
      async inspect(path) {
        await store.verify()
        const row = await inspectCustomDirectory(path)
        await store.verify()
        return row
      },
      save,
      async plan(refresh, stage) {
        if (typeof stage === 'object') {
          const session = await sessionFor(stage.resume)
          if (!session.plan.pending || session.refresh !== refresh) throw stale()
          const { sources, settings } = await inventory(false)
          await sessionFor(stage.resume)
          if (!session.plan.pending || session.plan.revision !== settings.revision) throw stale()
          session.plan = { ...settings, planId: stage.resume }
          for (const [id, previous] of session.sources) {
            if (JSON.stringify(sources.get(id)) === JSON.stringify(previous)) sources.set(id, previous)
            else session.results.delete(id)
          }
          session.sources = sources
          return structuredClone(session.plan)
        }
        const record = stage === 'local' ? await store.read() : undefined
        const local = record && await localLocations(deps, record)
        const pending = !!local?.sources.size
        const disabled = record && !record.users.length && !record.projects.length && !record.custom.some(item => item.selected)
        const { sources, settings } = local && (pending || disabled) ? local : await inventory(false)
        await store.verify()
        const plan = { ...settings, pending, planId: randomUUID() }
        for (const [key, cached] of cache) if (Date.now() - cached.at >= 60_000) cache.delete(key)
        while (sessions.size >= 32) cancel(sessions.keys().next().value!)
        sessions.set(plan.planId, { plan, sources, scope: store.scope, pageId: deps.pageId, refresh, abort: new AbortController(), results: new Map(), pending: new Map() })
        return structuredClone(plan)
      },
      async cancel(id) {
        const session = sessions.get(id)
        if (session?.scope === store.scope && session.pageId === deps.pageId) cancel(id)
      },
      async scan(id, locationId) {
        const session = await sessionFor(id)
        let request = session.pending.get(locationId)
        if (!request) {
          request = discover(session, locationId).catch(error => {
            if (error instanceof ProjectWithdrawn) return { locationId, directories: [], withdrawn: error.message }
            throw error
          }).finally(() => session.pending.delete(locationId))
          session.pending.set(locationId, request)
        }
        return request
      },
      async describe(reference) {
        const candidate = await verified(reference)
        const description = await deps.describe(candidate)
        await candidate.verifyBeforeCommit()
        return description
      },
      async add(reference, confirmationId) {
        try {
          const candidate = await verified(reference)
          const result = await deps.add(candidate, confirmationId)
          if (result.state !== 'added') await store.verify()
          return result
        } catch (error) {
          if (error instanceof ProjectWithdrawn) return { state: 'failed', message: error.message, rediscover: true, withdrawn: true }
          throw error
        }
      },
    }
  }
  return { forIdentity, invalidate }
}
