// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const taskMaterialMaxBytes = 20 * 1024 * 1024
export interface TaskMaterialScope { projectId: string; taskId: string }
export interface TaskMaterialReference { kind: 'task-material'; scope: TaskMaterialScope; materialId: string; version: number }
export interface TaskMaterialSource {
  kind: 'git-worktree' | 'git-commit'
  repositoryUrl: string
  path: string
  commit: string
  sha256: string
  verification: 'client-observed'
}
export interface TaskMaterial {
  materialId: string; version: number; name: string
  kind: 'file' | 'url' | 'reference'
  state: 'upload-pending' | 'ready' | 'published'
  createdBy: string; createdAt: string; publishedAt?: string
  removedAt?: string; removedBy?: string
  file?: { contentType: string; sizeBytes: number; sha256: string }
  sourcePath?: string
  source?: TaskMaterialSource
  url?: string
  reference?: TaskMaterialReference
}
export interface TaskMaterialLink {
  linkId: string; materialId: string; version: number; nodeId: string; roundId: string
  current: boolean
  resultId?: string; resultVersion?: 1; deliverableKey?: string; createdBy: string; createdAt: string
}
type Read<A extends string, I> = { contractVersion: 1; action: A; scope: TaskMaterialScope; input: I }
type Write<A extends string, I> = Read<A,I> & { operationId: string }
type Version = { materialId: string; version: number }
export type TaskMaterialCommand =
  | Write<'task.material.prepare', Version & { name: string; contentType: string; sizeBytes: number; sha256: string; sourcePath?: string; source?: TaskMaterialSource }>
  | Write<'task.material.reference', Version & { name: string } & ({ kind: 'url'; url: string } | { kind: 'reference'; reference: TaskMaterialReference })>
  | Write<'task.material.complete', Version>
  | Write<'task.material.publish', Version>
  | Write<'task.material.remove', Version>
  | Write<'task.material.link', Version & { linkId: string; nodeId: string; roundId: string; resultId?: string; resultVersion?: 1; deliverableKey?: string; expectedLinkId?: string }>
  | Read<'task.material.get', Version>
  | Read<'task.material.list', { limit: number; cursor?: string; nodeId?: string; query?: string; kind?: TaskMaterial['kind']; createdBy?: string }>
export interface TaskMaterialReceipt { contractVersion: 1; operationId: string; material: TaskMaterial; link?: TaskMaterialLink; changeSequence?: number }
export interface TaskMaterialUploadReceipt { contractVersion: 1; operationId: string; material: TaskMaterial; transfer: 'uploaded' | 'already-present' | 'already-verified' }
export interface TaskMaterialList { contractVersion: 1; materials: TaskMaterial[]; links: TaskMaterialLink[]; nextCursor: string | null; hasMore: boolean }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\p{Cc}\p{Cs}]/u.test(v)
const exact = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k))
const version = (v: Record<string, unknown>) => text(v.materialId) && Number.isSafeInteger(v.version) && (v.version as number) > 0
export function checkedTaskMaterialReference(value: unknown): TaskMaterialReference {
  if (!object(value) || !exact(value,['kind','scope','materialId','version']) || value.kind !== 'task-material' || !object(value.scope) || !exact(value.scope,['projectId','taskId']) || !text(value.scope.projectId) || !text(value.scope.taskId) || !version(value)) throw new Error('Invalid task material reference')
  return value as unknown as TaskMaterialReference
}
const safeSourcePath = (v: unknown): v is string => text(v, 512) && !v.includes('\\') && !v.startsWith('/') && !/:\/\//.test(v) && !v.split('/').some(segment => !segment || segment === '.' || segment === '..')
export function checkedTaskMaterialSource(value: unknown): TaskMaterialSource {
  if (!object(value) || !exact(value, ['kind','repositoryUrl','path','commit','sha256','verification']) || !['git-worktree','git-commit'].includes(String(value.kind)) || !safeSourcePath(value.path) || value.verification !== 'client-observed' || !text(value.repositoryUrl, 2048) || typeof value.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('Invalid client-observed material source')
  const url = new URL(value.repositoryUrl)
  if (!['https:','ssh:'].includes(url.protocol) || url.password || url.username && !(url.protocol === 'ssh:' && url.username === 'git') || url.search || url.hash) throw new Error('Repository source requires a credential-free HTTPS or SSH URL')
  return value as unknown as TaskMaterialSource
}
const deliverableKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v)
export function checkedTaskMaterialCommand(value: unknown): TaskMaterialCommand {
  if (!object(value) || !exact(value,['contractVersion','action','scope','input','operationId']) || value.contractVersion !== 1 || !object(value.scope) || !exact(value.scope,['projectId','taskId']) || !text(value.scope.projectId) || !text(value.scope.taskId) || !object(value.input)) throw new Error('Invalid task material command')
  const v = value.input, read = value.action === 'task.material.get' || value.action === 'task.material.list'
  if (read ? value.operationId !== undefined : !text(value.operationId)) throw new Error('Invalid task material operation identity')
  if (value.action === 'task.material.list') {
    if (!exact(v,['limit','cursor','nodeId','query','kind','createdBy']) || !Number.isSafeInteger(v.limit) || (v.limit as number) < 1 || (v.limit as number) > 100 || v.cursor !== undefined && !text(v.cursor,2048) || v.nodeId !== undefined && !text(v.nodeId) || v.query !== undefined && (!text(v.query,240) || !v.query.trim()) || v.kind !== undefined && !['file','url','reference'].includes(String(v.kind)) || v.createdBy !== undefined && !text(v.createdBy)) throw new Error('Invalid material page')
  } else {
    if (!version(v)) throw new Error('Invalid material version')
    if (value.action === 'task.material.prepare') {
      if (!exact(v,['materialId','version','name','contentType','sizeBytes','sha256','sourcePath','source']) || !text(v.name,255) || /[/\\]/.test(v.name) || !text(v.contentType,128) || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(v.contentType) || !Number.isSafeInteger(v.sizeBytes) || (v.sizeBytes as number) < 0 || (v.sizeBytes as number) > taskMaterialMaxBytes || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256) || v.sourcePath !== undefined && !safeSourcePath(v.sourcePath)) throw new Error('File materials require a safe name, media type, SHA-256 and at most 20 MiB')
      if (v.source !== undefined) {
        const source = checkedTaskMaterialSource(v.source)
        if (v.sourcePath !== source.path || v.sha256 !== source.sha256) throw new Error('Material source must identify the uploaded bytes and sourcePath')
      } else if (v.sourcePath !== undefined) throw new Error('sourcePath requires a checked repository source; omit it for temporary files')
    } else if (value.action === 'task.material.reference') {
      if (!text(v.name,255) || !exact(v,['materialId','version','name','kind',...(v.kind === 'url' ? ['url'] : ['reference'])])) throw new Error('Invalid material reference')
      if (v.kind === 'url') { if (!text(v.url,4096)) throw new Error('Invalid source URL'); const url = new URL(v.url); if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw new Error('Only credential-free HTTP(S) source links are supported') }
      else if (v.kind === 'reference') checkedTaskMaterialReference(v.reference)
      else throw new Error('Invalid material reference kind')
    } else if (value.action === 'task.material.link') {
      if (!exact(v,['materialId','version','linkId','nodeId','roundId','resultId','resultVersion','deliverableKey','expectedLinkId']) || !text(v.linkId) || !text(v.nodeId) || !text(v.roundId) || v.expectedLinkId !== undefined && !text(v.expectedLinkId) || (v.resultId !== undefined || v.resultVersion !== undefined) && (!text(v.resultId) || v.resultVersion !== 1) || v.deliverableKey !== undefined && !deliverableKey(v.deliverableKey)) throw new Error('Invalid material association')
    } else if (!['task.material.get','task.material.complete','task.material.publish','task.material.remove'].includes(String(value.action)) || !exact(v,['materialId','version'])) throw new Error('Unknown task material action')
  }
  return value as unknown as TaskMaterialCommand
}
