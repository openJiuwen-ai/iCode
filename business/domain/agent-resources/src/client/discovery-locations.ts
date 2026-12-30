// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { basename, isAbsolute, join } from 'node:path'
import type { AgentSkillLocations, SkillLocationOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-locations'
import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { DiscoveryBinding, DiscoveryDepth, DiscoveryIdentity, DiscoverySettings, SkillLocation } from '../shared/skill-discovery.js'
import { discoveryId, discoveryPathKey, discoveryProblem, inspectCustomDirectory } from './skill-scan.js'
import { projectLocationId, validBinding, type StoredScope } from './discovery-settings.js'

type Account = NonNullable<DiscoveryIdentity>
export interface MemberDirectories {
  contractVersion: 1
  subject: string
  serviceBindingId: string
  bindings: (Omit<DiscoveryBinding, 'lifecycleId'> & { projectName: string; lifecycleId: string | null; valid: boolean; reason?: string })[]
}
export interface LocationProviders {
  agentsRoot: string
  agents(): Promise<AgentSkillLocations>
  projects(identity: Account, bindings?: DiscoveryBinding[]): Promise<MemberDirectories>
}
export interface LocationSource {
  view: SkillLocation
  roots: { directory: string; depth: DiscoveryDepth; optional: boolean }[]
  owners?: SkillLocationOwner[]
  binding?: DiscoveryBinding
  defaultSelected?: boolean
}
async function sharedLocation(providers: LocationProviders): Promise<LocationSource> {
  const path = join(providers.agentsRoot, 'skills'), physicalPath = join(await physicalSharedSkillRoot(providers.agentsRoot), 'skills')
  const id = discoveryId('user', discoveryPathKey(physicalPath))
  return { view: { id, path, physicalPath, kind: 'shared', name: '用户共享目录' }, roots: [{ directory: path, depth: 2, optional: true }], defaultSelected: true }
}
export function userLocations(providers: LocationProviders) {
  const shared = sharedLocation(providers)
  return Promise.allSettled([shared, providers.agents()] as const).then(([base, tools]) => {
    const issues: string[] = [], users = new Map<string, LocationSource>()
    if (base.status === 'fulfilled') users.set(base.value.view.id, base.value)
    else issues.push('用户共享目录 · ' + discoveryProblem(base.reason))
    const projectDirs = new Map<string, DiscoveryDepth>([['.agents/skills', 2], ['.agent/skills', 2]])
    if (tools.status === 'fulfilled') {
      for (const item of tools.value.users) {
        if (!isAbsolute(item.directory) || !isAbsolute(item.physicalPath) || !item.owners.length || ![1, 2].includes(item.depth)) throw new Error('Agent 发现位置无效')
        const id = discoveryId('user', discoveryPathKey(item.physicalPath))
        if (users.has(id)) continue
        users.set(id, {
          view: { id, path: item.directory, physicalPath: item.physicalPath, kind: 'agent', name: [...new Set(item.owners.map(owner => owner.name))].join('、'), problem: item.problem },
          owners: item.owners, defaultSelected: item.attached === true, roots: [{ directory: item.directory, depth: item.depth, optional: true }],
        })
      }
      for (const { relative, depth } of tools.value.projects) {
        if (!/^\.[a-z0-9-]+\/skills?$/.test(relative) || ![1, 2].includes(depth)) throw new Error('Agent 项目发现范围无效')
        if (!projectDirs.has(relative)) projectDirs.set(relative, depth)
      }
      for (const failure of tools.value.failures) issues.push(failure.name + ' · ' + failure.message)
    } else issues.push('无法读取工具位置 · ' + discoveryProblem(tools.reason))
    return { users, projectDirs, issues: [...new Set(issues)] }
  })
}

export async function projectLocations(providers: LocationProviders, identity: Account, bindings?: DiscoveryBinding[]) {
  const reply = await providers.projects(identity, bindings)
  if (reply.contractVersion !== 1 || reply.subject !== identity.subject || reply.serviceBindingId !== identity.serviceBindingId || !Array.isArray(reply.bindings)) throw new Error('项目身份或绑定响应无效')
  const projects = new Map<string, { view: SkillLocation; binding: DiscoveryBinding }>()
  for (const row of reply.bindings) {
    if (typeof row.valid !== 'boolean') throw new Error('项目权限回复无效')
    if (!row.lifecycleId || (!row.valid && row.reason !== 'directory-inaccessible' && row.reason !== 'directory-missing')) continue
    const binding = { projectId: row.projectId, bindingId: row.bindingId, revision: row.revision, lifecycleId: row.lifecycleId, root: row.root }
    if (!validBinding(binding) || typeof row.projectName !== 'string') throw new Error('项目目录绑定无效')
    const id = projectLocationId(binding)
    if (bindings && !bindings.some(item => projectLocationId(item) === id)) continue
    projects.set(id, { binding, view: {
      id, projectId: row.projectId, path: row.root, physicalPath: row.root, name: row.projectName, kind: 'project',
      ...(!row.valid ? { problem: '项目目录暂不可读' } : {}),
    } })
  }
  return projects
}

function savedCustom({ path, physicalPath, alias }: StoredScope['custom'][number]): LocationSource {
  const view: SkillLocation = { kind: 'custom', id: discoveryId('custom', discoveryPathKey(path)), name: basename(path), path, physicalPath, ...(alias ? { alias } : {}) }
  return { view, roots: [{ directory: path, depth: 2, optional: false }] }
}

export async function localLocations(providers: LocationProviders, record: StoredScope) {
  const sources = new Map<string, LocationSource>()
  const issues: string[] = []
  if (record.users.length) {
    try {
      const shared = await sharedLocation(providers)
      if (record.users.includes(shared.view.id)) sources.set(shared.view.id, shared)
    } catch (error) { issues.push('用户共享目录 · ' + discoveryProblem(error)) }
  }
  for (const item of record.custom) {
    if (!item.selected) continue
    const row = savedCustom(item)
    sources.set(row.view.id, row)
  }
  const settings: DiscoverySettings = {
    revision: record.revision, locations: [...sources.values()].map(row => row.view), selected: [...sources.keys()], issues, projectsUnavailable: false,
  }
  return { sources, settings }
}

export async function customLocations(items: StoredScope['custom']): Promise<LocationSource[]> {
  return Promise.all(items.map(async ({ path, physicalPath, alias }) => {
    let view: SkillLocation
    try {
      view = await inspectCustomDirectory(path)
      if (discoveryPathKey(view.physicalPath) !== discoveryPathKey(physicalPath)) throw new Error('目录指向已变化，请移除位置后重新添加')
    } catch (error) {
      view = { kind: 'custom', id: discoveryId('custom', discoveryPathKey(path)), name: basename(path), path, physicalPath, problem: discoveryProblem(error) }
    }
    if (alias) view.alias = alias
    return { view, roots: [{ directory: path, depth: 2, optional: false }] }
  }))
}

export async function discoveryLocations(providers: LocationProviders, identity: DiscoveryIdentity, record: StoredScope, all: boolean, tools: ReturnType<typeof userLocations>) {
  const bindings = all ? undefined : record.projects
  const project: ReturnType<typeof projectLocations> = identity && (all || record.projects.length) ? projectLocations(providers, identity, bindings) : Promise.resolve(new Map())
  const [agents, custom, [result]] = await Promise.all([tools, all ? customLocations(record.custom) : record.custom.filter(item => item.selected).map(savedCustom), Promise.allSettled([project])])
  const issues = [...agents.issues]
  const newUserLocations = [...agents.users.keys()].filter(id => !record.knownUsers.includes(id)).length
  const sources = new Map(agents.users)
  if (result.status === 'rejected') issues.push('暂时无法核实项目权限，请重试')
  else {
    for (const [id, row] of result.value) sources.set(id, { ...row, roots: [...agents.projectDirs].map(([path, depth]) => ({ directory: join(row.binding.root, path), depth, optional: true })) })
    if (record.projects.some(item => !result.value.has(projectLocationId(item)))) issues.push('部分项目绑定已变化，请重新选择')
  }
  for (const row of custom) sources.set(row.view.id, row)
  if (record.users.some(id => !sources.has(id)) && !agents.issues.length) issues.push('已选工具位置已变化，请重新选择')
  const selected = [...record.users, ...record.projects.map(projectLocationId), ...record.custom.filter(item => item.selected).map(item => discoveryId('custom', discoveryPathKey(item.path)))].filter(id => sources.has(id))
  if (!all) for (const id of sources.keys()) if (!selected.includes(id)) sources.delete(id)
  const settings: DiscoverySettings = {
    newUserLocations, revision: record.revision, locations: [...sources.values()].map(row => row.view), selected, issues, projectsUnavailable: result.status === 'rejected',
  }
  return { sources, settings }
}
