// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { VersionRef, WorkflowManifest } from './contract.js'

import { checkedTemplateDirectoryQuery, type TemplateDirectoryQuery } from './contract.js'
export { checkedTemplateDirectoryQuery, hasTemplateDirectoryQuery } from './contract.js'
export type { TemplateDirectoryQuery } from './contract.js'

const builtinTemplateDisplayNames: Record<string, string> = {
  'builtin.task.default': '通用任务',
  'builtin.task.feature': '功能开发',
  'builtin.task.bug': '问题修复',
}

export function builtinTemplateDisplayTitle(templateId: string, fallbackTitle: string): string {
  return builtinTemplateDisplayNames[templateId] ?? fallbackTitle
}

export interface SharedTemplateScope { teamId?: string; projectId?: string }
export interface SharedTemplateVersion { contractVersion: 1; template: VersionRef; revision: number; ownerId: string; source: string; manifest: WorkflowManifest; publishedAt: string }
export interface SharedTemplateRead extends SharedTemplateVersion { seriesRevision: number }
export interface SharedTemplateSummary { template: VersionRef; revision: number; seriesRevision: number; ownerId: string; title: string; manifestSha256: string; builtin?: boolean }
export function currentTemplateSummaries<T extends { template:VersionRef; revision:number; seriesRevision:number }>(entries: readonly T[]): T[] {
  const groups = new Map<string, T[]>()
  for (const entry of entries) {
    if (!entry.template || typeof entry.template.id !== 'string' || !entry.template.id || typeof entry.template.version !== 'string' || !entry.template.version || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || !Number.isSafeInteger(entry.seriesRevision) || entry.seriesRevision < entry.revision) throw new Error('模板目录修订无效')
    const group = groups.get(entry.template.id) ?? []
    if (group.some(item => item.seriesRevision !== entry.seriesRevision || item.revision === entry.revision || item.template.version === entry.template.version)) throw new Error('模板目录版本或修订冲突')
    group.push(entry); groups.set(entry.template.id, group)
  }
  return [...groups.values()].map(group => {
    const current = group.filter(item => item.revision === item.seriesRevision)
    if (current.length !== 1) throw new Error('模板目录缺少当前发布版本')
    return current[0]!
  })
}
export type SharedTemplateCommand =
  | ({ action: 'shared.template.list'; scope: SharedTemplateScope } & TemplateDirectoryQuery)
  | { action: 'shared.template.authoring-access'; scope: SharedTemplateScope; templateId: string }
  | { action: 'shared.template.read'; scope: SharedTemplateScope; template: VersionRef }
  | { action: 'shared.template.digest'; scope: SharedTemplateScope; template: VersionRef }
  | { action: 'shared.template.publish'; scope: SharedTemplateScope; template: VersionRef; expectedRevision: number; operationId: string; source: string; manifest: WorkflowManifest }

export function checkedSharedTemplateCommand(value: unknown): SharedTemplateCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid shared template command')
  const command = value as Record<string, unknown>, scope = command.scope as Record<string, unknown>
  const identifier = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).some(key => !['teamId', 'projectId'].includes(key)) || scope.teamId !== undefined && !identifier(scope.teamId) || scope.projectId !== undefined && (!identifier(scope.projectId) || !identifier(scope.teamId))) throw new Error('invalid shared template scope')
  const keys: Record<string, string[]> = { 'shared.template.authoring-access': ['action', 'scope', 'templateId'], 'shared.template.list': ['action', 'scope'], 'shared.template.read': ['action', 'scope', 'template'], 'shared.template.digest': ['action', 'scope', 'template'], 'shared.template.publish': ['action', 'scope', 'template', 'expectedRevision', 'operationId', 'source', 'manifest'] }
  if (command.action === 'shared.template.digest' && !scope.projectId) throw new Error('template digest requires a project scope')
  if (typeof command.action !== 'string' || !keys[command.action] || Object.keys(command).sort().join(',') !== [...keys[command.action], ...(command.action === 'shared.template.list' ? ['query', 'offset', 'limit', 'versions', 'taskType'].filter(key => Object.hasOwn(command, key)) : [])].sort().join(',')) throw new Error('invalid shared template action')
  if (command.action === 'shared.template.list') checkedTemplateDirectoryQuery(command)
  if (command.action === 'shared.template.authoring-access' && (!identifier(command.templateId) || Object.keys(scope).length)) throw new Error('authoring access requires a shared definition identity')
  if (command.action !== 'shared.template.list' && command.action !== 'shared.template.authoring-access') {
    const template = command.template as Record<string, unknown>
    if (!template || typeof template !== 'object' || Array.isArray(template) || Object.keys(template).sort().join(',') !== 'id,version' || !identifier(template.id) || typeof template.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(template.version)) throw new Error('invalid template reference')
  }
  if (command.action === 'shared.template.publish' && (!identifier(command.operationId) || !Number.isSafeInteger(command.expectedRevision) || Number(command.expectedRevision) < 0 || typeof command.source !== 'string' || !command.source || command.source.length > 262144 || !command.manifest || typeof command.manifest !== 'object' || Array.isArray(command.manifest))) throw new Error('invalid shared template publication')
  return command as unknown as SharedTemplateCommand
}

export async function mayCreateSharedDefinition(peer: CallBusinessPlugin, subject: string): Promise<boolean> {
  const groups = await peer('team-groups-server', { action:'visible-groups' }) as { revision?:unknown; groups?:Array<{id?:unknown;myRole?:unknown}> }
  if (!groups || (!Number.isSafeInteger(groups.revision) || Number(groups.revision) < 0) || !Array.isArray(groups.groups) || groups.groups.some(group => !group || typeof group.id !== 'string' || !['owner','admin','member'].includes(String(group.myRole)))) throw new Error('invalid team authorization response')
  if (groups.groups.some(group => group.myRole === 'owner')) return true
  const result = await peer('project-management-server', { action:'project.list' }) as {contractVersion?:unknown;projects?:Array<{subject?:unknown;project?:{teamId?:unknown;businessOwnerId?:unknown};permissions?:{write?:unknown}}>}
  if (!result || result.contractVersion !== 1 || !Array.isArray(result.projects) || result.projects.some(item => !item || item.subject !== subject || !item.project || typeof item.project.teamId !== 'string' || typeof item.project.businessOwnerId !== 'string' || typeof item.permissions?.write !== 'boolean')) throw new Error('invalid project authorization response')
  return result.projects.some(item => item.permissions!.write === true && item.project!.businessOwnerId === subject && groups.groups!.some(group => group.id === item.project!.teamId))
}
