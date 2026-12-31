// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
export interface ManagedAgentInstance { adapterId: string; installation: AgentInstallation }
const validInstanceId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 4096 && !id.includes('\0') && (/^[0-9a-f-]{36}$/.test(id) || isAbsolute(id))
const checked = (value: unknown): ManagedAgentInstance[] => {
  if (!Array.isArray(value)) throw new Error('Invalid managed Agent instance records')
  const ids = new Set<string>()
  return value.map(raw => {
    const item = raw as ManagedAgentInstance, native = item?.installation
    const key = item && native ? JSON.stringify([item.adapterId, native.id]) : ''
    if (!item || !/^[a-z][a-z0-9-]*$/.test(item.adapterId) || !native || !validInstanceId(native.id) || ids.has(key)
      || typeof native.kind !== 'string' || typeof native.entry !== 'string' || !isAbsolute(native.entry) || typeof native.target !== 'string' || !isAbsolute(native.target)
      || native.configRoot !== undefined && (typeof native.configRoot !== 'string' || !isAbsolute(native.configRoot))
      || native.runtimeBindingDigest !== undefined && !/^[a-f0-9]{64}$/.test(native.runtimeBindingDigest)
      || native.version !== undefined && typeof native.version !== 'string'
      || native.appVersion !== undefined && typeof native.appVersion !== 'string'
      || native.installationIdentity !== undefined && (typeof native.installationIdentity !== 'string' || !native.installationIdentity)
      || native.engine !== undefined && (!native.engine || typeof native.engine.entry!=='string' || !isAbsolute(native.engine.entry) || typeof native.engine.target!=='string' || !isAbsolute(native.engine.target) || typeof native.engine.version !== 'string' || !native.engine.version)
      || native.configurationBinding !== undefined && (!native.configurationBinding || !['verified','teams-only'].includes(native.configurationBinding.state) || native.configurationBinding.reason!==undefined&&typeof native.configurationBinding.reason!=='string')
      || typeof native.status !== 'string' || !Number.isFinite(Date.parse(native.checkedAt))) throw new Error('Invalid managed Agent instance records')
    ids.add(key); return item
  })
}
export class AgentInstanceStore {
  constructor(private readonly dataDir: string) {}
  async list(adapterId?: string) {
    let items: ManagedAgentInstance[]
    try { items = checked(JSON.parse(await readFile(join(this.dataDir, 'agent-instances.json'), 'utf8'))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; items = [] }
    return adapterId ? items.filter(item => item.adapterId === adapterId) : items
  }
  async mutate(update: (items: ManagedAgentInstance[]) => ManagedAgentInstance[]|Promise<ManagedAgentInstance[]>) {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    const unlock = await acquireFileLock(join(this.dataDir, 'instances.lock'))
    const temp = join(this.dataDir, `instances-${randomUUID()}.tmp`)
    try {
      const items = checked(await update(await this.list()))
      await writeFile(temp, JSON.stringify(items), { flag: 'wx', mode: 0o600, flush:true })
      await rename(temp, join(this.dataDir, 'agent-instances.json'))
    } finally { await rm(temp, { force: true }); await unlock() }
  }
  async adopt(adapterId: string, inspection: Omit<AgentInstallation, 'id'>, expectedTarget: string, expectedVersion?: string) {
    if (inspection.target !== expectedTarget || expectedVersion !== undefined && inspection.version !== expectedVersion) throw new Error('Agent target or version changed; inspect it again before adoption')
    let installation!: AgentInstallation
    const canonicalTarget=await configurationPath(inspection.target)
    await this.mutate(async items => {
      const matches=new Set(items.filter(item=>item.adapterId===adapterId&&item.installation.kind===inspection.kind && (inspection.installationIdentity&&inspection.installationIdentity===item.installation.installationIdentity)).map(item=>item.installation.id))
      for(const item of items)if(item.adapterId===adapterId&&item.installation.kind===inspection.kind&&await configurationPath(item.installation.target)===canonicalTarget)matches.add(item.installation.id)
      const existing = items.find(item => item.adapterId === adapterId && matches.has(item.installation.id))
      installation = { ...inspection, id: existing?.installation.id ?? randomUUID() }
      return [...items.filter(item => item !== existing), { adapterId, installation }]
    })
    return installation
  }
  async refresh(adapterId:string,installation:AgentInstallation,expected:AgentInstallation) {
    await this.mutate(items=>{
      const previous=items.find(item=>item.adapterId===adapterId&&item.installation.id===installation.id)
      if(!previous||JSON.stringify(previous.installation)!==JSON.stringify(expected))throw new Error('Agent 接入记录在复核期间变化；旧复核结果未写入')
      return items.map(item=>item===previous?{adapterId,installation}:item)
    })
  }
  async remove(adapterId: string, id: string) {
    await this.mutate(items => {
      if (!items.some(item => item.adapterId === adapterId && item.installation.id === id)) throw new Error('Selected Agent instance is no longer managed')
      return items.filter(item => item.adapterId !== adapterId || item.installation.id !== id)
    })
  }
}
