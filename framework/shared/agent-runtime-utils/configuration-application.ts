// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isManagedCategory, type ConfigurationDocument, type ConfigurationPort, type ConfigurationResource, type ManagedCategory, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { authorizedMcpWrite, type McpWrite } from './mcp-ownership.js'
import { configurationPath } from './configuration-path.js'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export async function answerConfigurationApplication(port: ConfigurationPort, request: Record<string, unknown>): Promise<unknown> {
  if (request.action !== 'configuration.application' || typeof request.operation !== 'string') throw new Error('Invalid configuration application request')
  const keys = Object.keys(request).sort().join(',')
  const category = (): ManagedCategory => {
    if (typeof request.category !== 'string' || !isManagedCategory(request.category as ManagedCategory)) throw new Error('无效配置类别')
    return request.category as ManagedCategory
  }
  const document = (): ConfigurationDocument => { if (!record(request.document)) throw new Error('无效配置文档'); return request.document as unknown as ConfigurationDocument }
  const content = (): string => { if (typeof request.content !== 'string') throw new Error('无效配置内容'); return request.content }
  if (request.operation === 'describe') {
    if (!['action,operation', 'action,category,operation'].includes(keys)) throw new Error('Invalid configuration application request')
    const requestedCategory = request.category !== undefined ? category() : undefined
    await port.prepareForOperation?.('describe', requestedCategory)
    if (port.applicationTargetKind === 'file' && requestedCategory === 'mcp') await port.list('mcp')
    return { toolType: port.toolType, target: port.target, categories: port.categories, hasDefinition: !!port.definition, ...(port.applicationTargetKind ? { applicationTargetKind: port.applicationTargetKind } : {}), ...(requestedCategory !== undefined ? { applicationTargets: port.applicationTargets?.(requestedCategory) ?? [] } : {}) }
  }
  if (request.operation === 'list') {
    if (keys !== (request.referenceVersion === 2 ? 'action,category,operation,referenceVersion' : 'action,category,operation') || request.referenceVersion !== undefined && request.referenceVersion !== 2) throw new Error('Invalid configuration application request')
    if (request.referenceVersion === 2 && category() !== 'mcp') throw new Error('MCP 核对版本只能用于 MCP 清单')
    const resources = await port.list(category(), undefined, request.referenceVersion === 2), diagnostics = [...port.issues?.(category()) ?? []]
    if (category() === 'mcp' && request.referenceVersion !== 2) diagnostics.push('MCP 程序保护核对需要版本 2；请升级配套 Agent 管理')
    return { resources, complete: diagnostics.length === 0, diagnostics, ...(request.referenceVersion === 2 ? { referenceVersion: 2 } : {}) }
  }
  if(request.operation==='read'){
    if(keys!=='action,category,operation,resource'||!record(request.resource))throw new Error('Invalid configuration application read')
    const targetCategory = category()
    await port.prepareForOperation?.('read', targetCategory)
    return {document:await port.read(targetCategory,request.resource as unknown as ConfigurationResource)}
  }
  if (request.operation === 'draft') {
    const expected = ['action', 'category', 'operation', 'resource', ...(request.applicationTarget === undefined ? [] : ['applicationTarget']), ...(request.destinationNativeId === undefined ? [] : ['destinationNativeId'])].sort().join(',')
    if (keys !== expected || !record(request.resource) || request.applicationTarget !== undefined && typeof request.applicationTarget !== 'string'
      || request.destinationNativeId !== undefined && (typeof request.destinationNativeId !== 'string' || !request.destinationNativeId || category() === 'skill')) throw new Error('Invalid configuration application request')
    const targetCategory = category()
    await port.prepareForOperation?.('draft', targetCategory)
    if (!port.applyDefinition) throw new Error('当前适配器尚未提供此类资源的应用能力')
    let destination: ConfigurationDocument | undefined
    if (typeof request.destinationNativeId === 'string') {
      destination = await port.read(category(), { id: request.destinationNativeId, name: request.destinationNativeId, scope: '' })
      if (destination.resource.id !== request.destinationNativeId) throw new Error('原生目标标识已变化，请重新读取')
      if (destination.readOnly || destination.resource.readOnly) throw new Error('所选原生目标只读')
    }
    return { document: await port.applyDefinition(category(), request.resource as unknown as SharedConfigurationResource, destination, request.applicationTarget as string | undefined) }
  }
  if (request.operation === 'validate') {
    if (keys !== 'action,category,content,document,operation') throw new Error('Invalid configuration application request')
    await port.validate(category(), document(), content())
    return { valid: true }
  }
  if (request.operation === 'save') {
    if (request.mcpWrite !== undefined) {
      if (keys !== 'action,category,content,document,mcpWrite,operation' || category() !== 'mcp' || !record(request.mcpWrite)) throw new Error('无效 MCP 接管请求')
      return authorizedMcpWrite(request.mcpWrite as unknown as McpWrite, 'save', document(), async () => ({ document: await port.save('mcp', document(), content()) }))
    }
    if (keys !== 'action,category,content,document,operation') throw new Error('Invalid configuration application request')
    return { document: await port.save(category(), document(), content()) }
  }
  if (request.operation === 'definition') {
    if (keys !== 'action,category,content,document,operation') throw new Error('Invalid configuration application request')
    return { definition: port.definition ? await port.definition(category(), document(), content()) : null }
  }
  if (request.operation === 'reference-scope') {
    if (keys !== 'action,operation,referenceVersion' || request.referenceVersion !== 2 || !port.mcpReferenceScope) throw new Error('MCP 目标核对需要升级配套适配器')
    const scope = await port.mcpReferenceScope()
    if (!scope || !['configRoot', 'mcpFile'].includes(scope.source) || typeof scope.path !== 'string' || !scope.path) throw new Error('MCP 适配器未返回实际配置位置')
    return { referenceVersion: 2, source: scope.source, root: await configurationPath(scope.path) }
  }
  if (request.operation === 'removal-plan' || request.operation === 'remove') {
    const removing = request.operation === 'remove'
    if (request.mcpWrite !== undefined && (!removing || category() !== 'mcp' || !record(request.mcpWrite))) throw new Error('无效 MCP 取消请求')
    if (keys !== (removing ? request.mcpWrite !== undefined ? 'action,category,expectedRevision,mcpWrite,operation,resource' : 'action,category,expectedRevision,operation,resource' : 'action,category,operation,resource') || !record(request.resource)
      || removing && (typeof request.expectedRevision !== 'string' || !request.expectedRevision)) throw new Error('Invalid configuration application request')
    const target = category()
    if (target === 'skill') throw new Error('Skill 应用须通过资源目录取消，不执行原生删除')
    await port.prepareForOperation?.('remove', target)
    const resource = request.resource as unknown as ConfigurationResource
    const document = await port.read(target, resource)
    if (document.resource.id !== resource.id) throw new Error('原生目标标识已变化，请重新读取')
    if (typeof document.revision !== 'string' || !document.revision) throw new Error('原生配置缺少有效修订，无法安全取消应用')
    if (!port.remove || port.canRemove?.(target, document) === false) throw new Error('此目标当前状态不支持取消该应用（如默认模型、最后一个模型或内置资源）；请先在 Agent 原生配置中调整')
    if (!removing) return { revision: document.revision }
    if (document.revision !== request.expectedRevision) return { removed: false, changed: true }
    const change = request.mcpWrite !== undefined
      ? await authorizedMcpWrite(request.mcpWrite as unknown as McpWrite, 'remove', document, () => port.remove!(target, document))
      : await port.remove(target, document)
    return { removed: true, change }
  }
  throw new Error('Invalid configuration application request')
}
