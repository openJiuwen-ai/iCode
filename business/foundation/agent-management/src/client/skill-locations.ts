// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterDescription, AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { AgentSkillLocations, AdapterSkillLocations } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-locations'
import type { AgentInstanceStore } from './instances.js'
import { isAgentAttached, type AgentAttachmentState } from './provider-state.js'

interface DiscoveryTools {
  adapters: AgentAdapterDescription[]
  call: CallClientPlugin
  records: Pick<AgentInstanceStore, 'list'>
  preferences: { read(id: string): Promise<AgentAttachmentState> }
}
const key = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
async function inspectLocation(adapter: AgentAdapterDescription, call: CallClientPlugin, attached: boolean, installation?: AgentInstallation) {
  const command = { action: 'adapter.skill-locations' }
  const reply = await call(adapter.uiBundleId, installation ? { command, installation } : command) as AdapterSkillLocations
  if (!reply || typeof reply.directory !== 'string' || !isAbsolute(reply.directory) || reply.directory.includes('\0') || ![1, 2].includes(reply.depth) ||
    !Array.isArray(reply.projects) || reply.projects.some(row => !/^\.[a-z0-9-]+\/skills?$/.test(row.relative) || ![1, 2].includes(row.depth))) throw new Error('适配器返回的 Skill 位置无效')
  const { directory, depth, projects } = reply
  let physicalPath = directory, problem: string | undefined
  try {
    physicalPath = await realpath(directory)
    if (!(await stat(physicalPath)).isDirectory()) throw new Error('Skill 位置不是文件夹')
    await access(physicalPath, constants.R_OK | constants.X_OK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!attached) return { projects }
    } else {
      if (!attached) throw error
      problem = error instanceof Error ? error.message : String(error)
    }
  }
  const instanceId = installation?.id ?? (attached ? adapter.id : undefined)
  return { projects, user: { directory, physicalPath, depth, attached, owners: [{ adapterId: adapter.id, name: adapter.name, instanceId }], problem } }
}

async function quickLocation<T>(read: Promise<T>) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('读取工具位置超时，请重试')), 1500)
  })
  try { return await Promise.race([read, timeout]) } finally { clearTimeout(timer) }
}

export async function discoverAgentSkillLocations({ adapters, call, records, preferences }: DiscoveryTools): Promise<AgentSkillLocations> {
  const users = new Map<string, AgentSkillLocations['users'][number]>()
  const projects = new Map<string, AgentSkillLocations['projects'][number]>()
  const failures: AgentSkillLocations['failures'] = []
  const results = await Promise.allSettled(adapters.map(async adapter => {
    if (!adapter.actions.includes('adapter.skill-locations')) throw new Error('适配器尚未提供 Skill 位置，请升级组件')
    const [state, instances] = await quickLocation(Promise.all([preferences.read(adapter.id), records.list(adapter.id)]))
    const candidates = instances.map(item => item.installation).filter(item => isAgentAttached(state, item.id))
    if (instances.length) return Promise.allSettled(candidates.map(item => quickLocation(inspectLocation(adapter, call, true, item))))
    if (!isAgentAttached(state, adapter.id) || state.removed.length && !state.attached.length) return []
    return Promise.allSettled([quickLocation(inspectLocation(adapter, call, state.attached.includes(adapter.id)))])
  }))
  results.forEach((batch, index) => {
    const name = adapters[index].name
    for (const result of batch.status === 'fulfilled' ? batch.value : [batch]) {
      if (result.status === 'rejected') {
        failures.push({ name, message: result.reason instanceof Error ? result.reason.message : String(result.reason) })
        continue
      }
      for (const project of result.value.projects) projects.set(project.relative, project)
      const item = result.value.user
      if (!item) continue
      const id = key(item.physicalPath), existing = users.get(id)
      if (!existing) users.set(id, item)
      else {
        existing.owners.push(...item.owners)
        existing.attached ||= item.attached
        if (item.depth > existing.depth) existing.depth = item.depth
      }
    }
  })
  return { users: [...users.values()], projects: [...projects.values()], failures }
}
