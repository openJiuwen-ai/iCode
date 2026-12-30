// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpath } from 'node:fs/promises'
import { sameSkillLocation, storedSkillRoot } from '@icode-teams/plugin-sdk/node/skill-source'
import { isLibrarySource, readManagedSkillMarker } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { applicationFreshness, type ConfigurationCatalog, type ConfigurationDefinition, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'


export interface CollectResolution {
  resource?: SharedConfigurationResource
  refusal?: string
  provenance?: { target: string; nativeId: string }
  sourceSkill?: boolean
  pending?: boolean
  requiresOverwrite?: boolean
  applicationCount?: number
}

const realpathOf = async (directory: string) => {
  try { return await realpath(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return directory
    throw error
  }
}

export async function stampProvenance(dataDir: string, definition: ConfigurationDefinition, target: string, nativeId: string): Promise<{ target: string; nativeId: string } | undefined> {
  if (definition.category !== 'skill' || definition.payload.kind !== 'skill') return { target, nativeId }
  if (isLibrarySource(dataDir, definition.payload.directory)) return undefined
  if (await readManagedSkillMarker(definition.payload.directory) !== undefined) return undefined
  return { target, nativeId }
}

export interface CollectTargetInput {
  target: string
  category: string
  nativeId: string
  definition: ConfigurationDefinition
  catalog: Pick<ConfigurationCatalog, 'resources' | 'applications'>
  isAcquired?: (resourceId: string) => Promise<boolean>
}

export async function resolveCollectTarget(dataDir: string, input: CollectTargetInput): Promise<CollectResolution> {
  const { target, nativeId, definition, catalog } = input
  const definitionDirectory = definition.category === 'skill' && definition.payload.kind === 'skill' ? definition.payload.directory : undefined
  if (definitionDirectory !== undefined) {
    const marker = await readManagedSkillMarker(definitionDirectory)
    if (marker !== undefined) {
      const owner = catalog.resources.find(r => r.id === marker.resourceId)
      if (!owner) throw new Error('受管 Skill 安装副本指向已删除的资源；请先在 Agent 工具中清理该目录')
      return { resource: owner, refusal: `该目录是 Teams 安装的副本，属于资源「${owner.name}」；不能重复添加到我的资源` }
    }
  }
  const rows = catalog.applications.filter(a => a.target === target && a.category === input.category && a.nativeId === nativeId)
  if (input.category === 'mcp' && rows.some(row => row.mcpBinding)) {
    const resource = rows.length === 1 ? catalog.resources.find(card => card.id === rows[0]!.resourceId) : undefined
    return { resource, refusal: '此连接已有受管应用，请在“我的资源”中处理同步；收集不能覆盖当前应用' }
  }
  if (rows.length === 1) {
    const row = rows[0]!
    const resource = catalog.resources.find(r => r.id === row.resourceId)
    if (resource) return finishResolution(resource, dataDir, input)
  }
  const archived = catalog.resources.filter(r => r.category === input.category && r.provenance !== undefined && r.provenance.target === target && r.provenance.nativeId === nativeId)
  if (archived.length > 1) throw new Error('同一出生地址存在多张来源卡；请先移除重复卡片')
  if (archived.length === 1) return finishResolution(archived[0]!, dataDir, input)
  if (definitionDirectory !== undefined) {
    const normalized = await realpathOf(definitionDirectory)
    const siblings: SharedConfigurationResource[] = []
    for (const card of catalog.resources) {
      if (card.payload.kind !== 'skill') continue
      if (sameSkillLocation(card.payload.directory, definitionDirectory) || sameSkillLocation(await storedSkillRoot(card.payload.directory), normalized)) siblings.push(card)
    }
    if (siblings.length > 1) throw new Error('同一目录已保存多张资源卡；请先移除重复卡片')
    if (siblings.length === 1) return finishResolution(siblings[0]!, dataDir, input)
  }
  const provenance = await stampProvenance(dataDir, definition, target, nativeId)
  return { provenance, sourceSkill: provenance !== undefined && definition.category === 'skill' && definition.payload.kind === 'skill' }
}

async function finishResolution(resource: SharedConfigurationResource, dataDir: string, input: CollectTargetInput): Promise<CollectResolution> {
  const { definition, catalog, isAcquired, target, nativeId } = input
  if (resource.category !== definition.category || resource.payload.kind !== definition.payload.kind || resource.toolType !== definition.toolType) {
    throw new Error(`该条目已关联形态不同的资源「${resource.name}」；请先移除该卡或取消应用`)
  }
  if (isAcquired !== undefined && await isAcquired(resource.id)) { return { resource, refusal: '本资源来自teams，暂不支持更新' } }
  if (resource.payload.kind === 'mcp' && resource.payload.distribution) {
    return { resource, refusal: '请在“我的资源”中编辑此 MCP；Agent 中的本机连接不能覆盖共享的程序或软件包描述' }
  }
  let sourceSkill = false
  if (resource.payload.kind === 'skill' && definition.payload.kind === 'skill') {
    const managed = isLibrarySource(dataDir, resource.payload.directory)
    if ((managed && resource.provenance !== undefined) || managed !== isLibrarySource(dataDir, definition.payload.directory)) {
      throw new Error(`资源「${resource.name}」的来源目录与收编类型不匹配；请另存本地副本`)
    }
    sourceSkill = !managed
  }
  const rows = catalog.applications.filter(a => a.resourceId === resource.id)
  const outdated = rows.filter(row => applicationFreshness(resource, row) === 'outdated')
  const requiresOverwrite = outdated.some(row => row.target === target && row.category === definition.category && row.nativeId === nativeId)
  return { resource, sourceSkill, pending: outdated.length > 0, requiresOverwrite, applicationCount: rows.length }
}
