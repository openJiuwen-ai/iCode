// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ProjectTemplateSummary } from './contract.js'

const EDGE_KINDS = new Set(['dependency', 'information', 'conditional', 'rework'])
function isValidFlowSummary(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const flow = value as { nodes?: unknown; edges?: unknown }
  if (!Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) return false
  for (const node of flow.nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false
    const entry = node as { id?: unknown; title?: unknown }
    if (typeof entry.id !== 'string' || !entry.id || typeof entry.title !== 'string' || !entry.title.trim()) return false
  }
  for (const edge of flow.edges) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return false
    const entry = edge as { from?: unknown; to?: unknown; kind?: unknown; label?: unknown }
    if (typeof entry.from !== 'string' || !entry.from || typeof entry.to !== 'string' || !entry.to || typeof entry.kind !== 'string' || !EDGE_KINDS.has(entry.kind)) return false
    if (entry.label !== undefined && typeof entry.label !== 'string') return false
  }
  return true
}

export function checkedProjectTemplateDirectory(raw: unknown, projectId: string): ProjectTemplateSummary[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid project template directory')
  const value = raw as {contractVersion?:unknown;projectId?:unknown;templates?:unknown}
  if (value.contractVersion !== 1 || value.projectId !== projectId || !Array.isArray(value.templates) || value.templates.length > 1000) throw new Error('invalid project template directory')
  const ids = new Set<string>()
  for (const item of value.templates as ProjectTemplateSummary[]) {
    if (!item || item.projectId !== projectId || typeof item.id !== 'string' || !item.id || ids.has(item.id) || typeof item.title !== 'string' || !item.title.trim() || typeof item.isDefault !== 'boolean' || !Number.isSafeInteger(item.latestRevision) || item.latestRevision < 1 || typeof item.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.manifestSha256) || item.deletedAt !== null && typeof item.deletedAt !== 'string' || item.flow !== undefined && !isValidFlowSummary(item.flow)) throw new Error('invalid project template directory entry')
    ids.add(item.id)
  }
  if (value.templates.filter(item => item.isDefault && item.deletedAt === null).length > 1) throw new Error('multiple project default templates')
  return value.templates as ProjectTemplateSummary[]
}

export async function canManageProjectTemplates(peer:CallBusinessPlugin,access:{access:unknown;teamId:string;businessOwnerId:string;capabilities:unknown;permissions:{manage:unknown}},_subject:string):Promise<boolean> {
  if(access.access!=='member')return false
  if(Array.isArray(access.capabilities)&&access.capabilities.includes('workflow.manage'))return true
  const value=await peer('team-groups-server',{action:'can-write',groupId:access.teamId}) as {revision:number;allowed:boolean;role:unknown}
  if(!value||!Number.isSafeInteger(value.revision)||value.revision<0||typeof value.allowed!=='boolean'||![null,'owner','admin','member'].includes(value.role as string|null))throw new Error('invalid team owner authorization response')
  return value.allowed&&value.role==='owner'
}
