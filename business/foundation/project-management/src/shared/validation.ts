// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isValidConnectorId } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { isValidRoleCapabilityKey } from '@icode-teams/plugin-sdk/foundation/identity'
import {
  isProjectOverviewCardId,
  projectRepositoryValidation,
  type ProjectClientCommand,
  type ProjectCommand,
  type ProjectDefinition,
  type ProjectOverviewCardId,
  type ProjectOverviewConfig,
  type ProjectRepository,
} from '../contract.js'
import { projectCapabilities } from './built-in-capabilities.js'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { apiTokenMaxExpiryDays, apiTokenMaxScopes, isApiTokenScope, isValidProfileText } from '@icode-teams/plugin-sdk/foundation/identity'

const { fail, object, keys, text, id, revision, repositoryIdentity, checkedBranch } = projectRepositoryValidation
export { fail, object, keys, text, id, revision, repositoryIdentity, checkedBranch }

function checkedDomainKey(value: unknown, label = 'domainKey'): string {
  if (typeof value !== 'string') return fail(400, 'invalid-input', `${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed)) {
    return fail(400, 'invalid-input', `${label} must be a valid domain identifier`)
  }
  return trimmed
}

export type ProjectManagementServiceCommand =
  | ProjectCommand
  | { action: 'project.api-token.scopes'; projectId?: string }

export type ProjectManagementClientCommand =
  | Exclude<ProjectClientCommand, { action: 'blueprint.sync-local' }>
  | { action: 'project.api-token.scopes'; projectId?: string }

function normalizeRepoIdentityForMatch(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let candidate = trimmed
  if (/^https?:\/\//i.test(candidate) && URL.canParse(candidate)) {
    const url = new URL(candidate)
    if (url.search || url.hash || !url.hostname || /[\s%\\]/.test(url.pathname)) return null
    if (url.protocol === 'http:') {
      const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
      if (!path || path === '/' || path.includes('//')) return null
      const port = url.port && url.port !== '80' ? `:${url.port}` : ''
      return `${url.hostname.toLowerCase()}${port}${path.toLowerCase()}`
    }
    url.username = ''
    url.password = ''
    candidate = url.href
  }
  try {
    return repositoryIdentity(candidate).toLowerCase()
  } catch (error) {
    if ((error as { code?: string }).code !== 'invalid-repository') throw error
  }
  if (!candidate.includes('://') && !candidate.includes('@')) {
    const slashIdx = candidate.indexOf('/')
    if (slashIdx > 0) {
      const firstSeg = candidate.slice(0, slashIdx)
      if (firstSeg.includes('.') || firstSeg.includes(':')) {
        try {
          return repositoryIdentity(`https://${candidate}`).toLowerCase()
        } catch (error) {
          if ((error as { code?: string }).code !== 'invalid-repository') throw error
        }
      }
    }
  }
  return null
}

export function matchesBlueprintRepoSpec(localIdentity: string, spec: string): boolean {
  const trimmedLocal = localIdentity.trim()
  const trimmed = spec.trim()
  if (!trimmedLocal || !trimmed) return false
  const localLower = normalizeRepoIdentityForMatch(trimmedLocal)
    ?? trimmedLocal.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()
  if (!localLower) return false
  const normalizedSpec = normalizeRepoIdentityForMatch(trimmed)
  if (normalizedSpec) return localLower === normalizedSpec
  const cleaned = trimmed.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  if (!cleaned || cleaned.includes('\\') || cleaned.includes('?') || cleaned.includes('#') || cleaned.includes('@') || cleaned.includes('://')) return false
  const segments = cleaned.split('/')
  if (segments.length < 2 || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    return false
  }
  const cleanedLower = segments.join('/').toLowerCase()
  if (segments[0]!.includes('.') || segments[0]!.includes(':')) {
    return localLower === cleanedLower
  }
  const firstSlash = localLower.indexOf('/')
  if (firstSlash === -1) return false
  const localPathAfterHost = localLower.slice(firstSlash + 1)
  return localLower === cleanedLower || localPathAfterHost === cleanedLower
}

export function checkedRepository(value: unknown): ProjectRepository {
  const repo = object(value); keys(repo, ['repositoryId', 'remoteUrl', 'identity', 'external', 'mainBranch', 'defaultBranch'])
  const repository: ProjectRepository = { repositoryId: id(repo.repositoryId), remoteUrl: text(repo.remoteUrl, 2048), identity: repositoryIdentity(repo.remoteUrl) }
  if (repo.mainBranch !== undefined) repository.mainBranch = checkedBranch(repo.mainBranch)
  if (repo.defaultBranch !== undefined) repository.defaultBranch = checkedBranch(repo.defaultBranch)
  if (repo.external !== undefined) {
    const external = object(repo.external); keys(external, ['provider', 'instance', 'repositoryId'])
    const instance = text(external.instance, 2048)
    if (!URL.canParse(instance)) return fail(400, 'invalid-repository', 'invalid external repository identity')
    const address = new URL(instance)
    if (!isValidConnectorId(external.provider) || address.username || address.password || address.search || address.hash || !['https:', 'http:'].includes(address.protocol)) return fail(400, 'invalid-repository', 'invalid external repository identity')
    repository.external = { provider: external.provider, instance, repositoryId: id(external.repositoryId) }
  }
  if (repo.identity !== repository.identity) return fail(400, 'invalid-repository', 'identity differs from remote URL')
  return repository
}

export function checkedOverviewConfig(value: unknown): ProjectOverviewConfig {
  const cfg = object(value)
  keys(cfg, ['cards', 'checklistDismissed'])
  const result: ProjectOverviewConfig = {}
  if (cfg.cards !== undefined) {
    if (!Array.isArray(cfg.cards) || cfg.cards.length > 32) return fail(400, 'invalid-input', 'invalid overview cards')
    const seen = new Set<ProjectOverviewCardId>()
    const cards: NonNullable<ProjectOverviewConfig['cards']> = []
    for (const raw of cfg.cards) {
      const entry = object(raw)
      keys(entry, ['id', 'enabled'])
      if (!isProjectOverviewCardId(entry.id) || typeof entry.enabled !== 'boolean') {
        return fail(400, 'invalid-input', 'invalid overview card entry')
      }
      if (seen.has(entry.id)) return fail(400, 'invalid-input', 'duplicate overview card entry')
      seen.add(entry.id)
      cards.push({ id: entry.id, enabled: entry.enabled })
    }
    result.cards = cards
  }
  if (cfg.checklistDismissed !== undefined) {
    if (typeof cfg.checklistDismissed !== 'boolean') return fail(400, 'invalid-input', 'invalid checklistDismissed')
    result.checklistDismissed = cfg.checklistDismissed
  }
  return result
}

export function definition(value: unknown): ProjectDefinition & { repositories: ProjectRepository[] } {
  const v = object(value); keys(v, ['name', 'description', 'businessOwnerId', 'visibility', 'repositories', 'resources', 'overviewConfig'])
  const name = text(v.name, 120)
  const businessOwnerId = id(v.businessOwnerId)
  if (v.visibility !== 'team' && v.visibility !== 'public') return fail(400, 'invalid-input', 'invalid project visibility')
  if (typeof v.description !== 'string' || v.description.length > 4096 || v.description.includes('\0')) return fail(400, 'invalid-input', 'invalid description')
  const raw = v.repositories === undefined ? [] : v.repositories
  if (!Array.isArray(raw) || raw.length > 100) return fail(400, 'invalid-repository', 'expected up to 100 repositories')
  const repositories = raw.map(checkedRepository)
  if (new Set(repositories.map(r => r.repositoryId)).size !== raw.length || new Set(repositories.map(r => r.identity)).size !== raw.length) return fail(400, 'invalid-repository', 'duplicate repository')
  if (!Array.isArray(v.resources) || v.resources.length > 200) return fail(400, 'invalid-input', 'invalid resources')
  const resources = v.resources.map(raw => {
    const r = object(raw), resourceId = id(r.resourceId), title = text(r.title, 200)
    if (r.kind === 'document' || r.kind === 'system') {
      keys(r, ['resourceId', 'kind', 'title', 'url'])
      const address = text(r.url, 2048)
      if (!URL.canParse(address)) return fail(400, 'invalid-resource', 'invalid resource URL')
      const url = new URL(address)
      if (url.protocol !== 'https:' || url.username || url.password) return fail(400, 'invalid-resource', 'expected HTTPS resource URL without credentials')
      return { resourceId, kind: r.kind, title, url: url.href }
    }
    if (r.kind === 'agents' || r.kind === 'repository-skill') {
      keys(r, ['resourceId', 'kind', 'title', 'repositoryId', 'path'])
      const path = text(r.path, 1024)
      if (!repositories.some(repo => repo.repositoryId === r.repositoryId) || path.startsWith('/') || path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..') || /^[A-Za-z]:/.test(path)) return fail(400, 'invalid-resource', 'expected path within project repository')
      return { resourceId, kind: r.kind, title, repositoryId: id(r.repositoryId), path }
    }
    if (r.kind === 'shared-skill') {
      keys(r, ['resourceId', 'kind', 'title', 'resource'])
      const s = object(r.resource); keys(s, ['resourceId', 'version', 'sha256'])
      const sha256 = text(s.sha256, 64)
      if (!/^[a-f0-9]{64}$/.test(sha256)) return fail(400, 'invalid-resource', 'invalid content digest')
      return { resourceId, kind: r.kind, title, resource: { resourceId: id(s.resourceId), version: text(s.version), sha256 } }
    }
    return fail(400, 'invalid-resource', 'unsupported resource kind')
  }) as ProjectDefinition['resources']
  if (new Set(resources.map(r => r.resourceId)).size !== resources.length) return fail(400, 'invalid-resource', 'duplicate resource identity')
  const overviewConfig = v.overviewConfig === undefined ? undefined : checkedOverviewConfig(v.overviewConfig)
  return {
    name,
    description: v.description,
    businessOwnerId,
    visibility: v.visibility,
    repositories,
    resources,
    ...(overviewConfig !== undefined ? { overviewConfig } : {}),
  }
}
function checkLifecycleId(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return fail(400, 'invalid-input', 'invalid binding lifecycle')
}

function checkBindingSnapshots(value: unknown) {
  if (!Array.isArray(value)) return fail(400, 'invalid-input', 'expected binding snapshots')
  const seen = new Set<string>()
  for (const item of value) {
    const binding = object(item)
    keys(binding, ['projectId', 'bindingId', 'revision', 'root', 'lifecycleId'])
    const key = JSON.stringify([id(binding.projectId), id(binding.bindingId)])
    if (seen.has(key)) return fail(400, 'invalid-input', 'duplicate binding snapshot')
    seen.add(key)
    revision(binding.revision, 1)
    text(binding.root, 4096)
    checkLifecycleId(binding.lifecycleId)
  }
}


export function command(
  value: unknown,
  options?: { declaredCapabilities?: readonly string[] },
): ProjectManagementClientCommand {
  const v = object(value), action = text(v.action)
  const fields: Record<string, string[]> = {
    'workspace.inspect': ['teamId', 'root', 'expectedIdentity'], 'workspace.create': ['teamId', 'operationId', 'root', 'canonicalRoot', 'fingerprint', 'definition', 'expectedIdentity'],
    'project.creation-check': ['teamId', 'operationId'], 'project.authority': [], 'project.membership': ['projectId', 'subjects'], 'project.access.resolve': ['projectId'], 'project.members.check': ['projectId', 'memberIds'], 'project.members.search': ['projectId', 'query', 'limit', 'cursor'], 'project.list': ['teamId'], 'project.search': ['teamId', 'query', 'limit', 'cursor'], 'project.launch-view': ['projectId'], 'project.get': ['projectId'], 'project.star': ['projectId', 'starred'], 'project.resources': ['projectId', 'resourceIds'],
    'project.create': ['operationId', 'projectId', 'teamId', 'definition'], 'project.update': ['operationId', 'projectId', 'expectedRevision', 'definition'],
    'project.roles.get': ['projectId'],
    'project.roles.create': ['operationId', 'projectId', 'expectedRevision', 'roleId', 'name', 'description', 'capabilities'],
    'project.roles.update': ['operationId', 'projectId', 'expectedRevision', 'roleId', 'name', 'description', 'capabilities'],
    'project.roles.delete': ['operationId', 'projectId', 'expectedRevision', 'roleId'],
    'project.roles.assign': ['operationId', 'projectId', 'expectedRevision', 'userId', 'roleIds'],
    'project.roles.import': ['operationId', 'projectId', 'expectedRevision', 'sourceProjectId'],
    'project.grants.list': ['projectId'],
    'project.grants.upsert': ['operationId', 'projectId', 'expectedRevision', 'granteeKind', 'granteeId', 'roleIds'],
    'project.grants.revoke': ['operationId', 'projectId', 'expectedRevision', 'granteeKind', 'granteeId'],
    'project.api-token.scopes': ['projectId'],
    'project.api-token.list': ['projectId'],
    'project.api-token.create': ['projectId', 'name', 'scopes', 'expiresInDays'],
    'project.api-token.revoke': ['projectId', 'tokenId'],
    'ai-guide.read': ['projectId', 'path', 'fileId', 'expectedIdentity'],
    'domain.resolve-attribution': ['cwd', 'touchedFiles', 'explicitProjectId', 'explicitDomainKey'],
    'binding.inventory': [], 'binding.remove': ['projectId', 'operationId', 'bindingId', 'expectedRevision', 'expectedSelectionRevision'], 'binding.list': ['projectId'], 'binding.selected': ['projectId'], 'binding.match': ['cwd'], 'binding.repository-resolve': ['projectId', 'repositoryId', 'bindingId', 'revision', 'root'], 'binding.set': ['projectId', 'operationId', 'bindingId', 'expectedRevision', 'root', 'expectedSelectionRevision', 'requireCanonical'],
    'binding.select': ['projectId', 'operationId', 'bindingId', 'expectedRevision'],
    'binding.member-list': ['expectedIdentity', 'bindings'],
    'binding.verify-snapshot': ['projectId', 'bindingId', 'revision', 'root', 'expectedLifecycleId'],
    'binding.resolve': ['projectId', 'bindingId', 'expectedRevision', 'expectedRoot', 'expectedLifecycleId'],
  }
  fields['workspace.reconcile'] = fields['workspace.create']!
  if (!Object.hasOwn(fields, action)) return fail(400, 'unsupported-action', action)
  keys(v, ['action', ...fields[action]!, ...(action.startsWith('binding.') || action === 'domain.resolve-attribution' ? ['expectedIdentity'] : [])])
  if (v.expectedIdentity !== undefined) {
    try { v.expectedIdentity = checkedClientRequestIdentity(v.expectedIdentity) }
    catch { return fail(400, 'invalid-input', 'invalid expected project directory identity') }
  }
  const optionalFields: Record<string, Set<string>> = {
    'project.creation-check': new Set(['operationId']),
    'project.list': new Set(['teamId']),
    'project.members.search': new Set(['query', 'cursor']),
    'project.search': new Set(['teamId', 'query', 'cursor']),
    'project.resources': new Set(['resourceIds']),
    'project.api-token.scopes': new Set(['projectId']),
    'ai-guide.read': new Set(['path', 'fileId']),
    'domain.resolve-attribution': new Set(['touchedFiles', 'explicitProjectId', 'explicitDomainKey']),
    'binding.member-list': new Set(['bindings']),
    'binding.verify-snapshot': new Set(['expectedLifecycleId']),
    'binding.resolve': new Set(['bindingId', 'expectedRevision', 'expectedRoot', 'expectedLifecycleId']),
    'binding.set': new Set(['requireCanonical', 'expectedSelectionRevision']),
  }
  const allowedCapabilities = new Set<string>(projectCapabilities)
  for (const cap of options?.declaredCapabilities ?? []) {
    if (isValidRoleCapabilityKey(cap)) allowedCapabilities.add(cap)
  }
  for (const key of fields[action]!) {
    if (v[key] === undefined && optionalFields[action]?.has(key)) continue
    if (key === 'expectedIdentity') {
      if (!v.expectedIdentity) return fail(400, 'invalid-input', action === 'binding.member-list' ? 'member list requires a fixed identity' : action === 'ai-guide.read' ? 'AI guide requires a fixed identity' : 'workspace requires a fixed identity')
    }
    else if (key === 'bindings') checkBindingSnapshots(v[key])
    else if (key === 'expectedLifecycleId') checkLifecycleId(v[key])
    else if (key === 'expectedRoot') text(v[key], 4096)
    else if (key === 'definition') {
      const raw = object(v[key])
      if (action.startsWith('project.') && Object.hasOwn(raw, 'repository') && !Object.hasOwn(raw, 'repositories')) {
        const { repository, ...rest } = raw; v[key] = definition({ ...rest, repositories: [repository] })
      } else v[key] = definition(raw)
    }
    else if (key === 'expectedRevision' || key === 'revision' || key === 'expectedSelectionRevision') revision(v[key], action === 'project.update' || key === 'revision' ? 1 : 0)
    else if (key === 'capabilities') {
      if (
        !Array.isArray(v[key])
        || v[key].length > allowedCapabilities.size
        || !v[key].every(cap => isValidRoleCapabilityKey(cap) && allowedCapabilities.has(cap))
      ) return fail(400, 'invalid-input', 'invalid project capabilities')
      const set = new Set<string>(v[key] as string[])
      const builtIn = projectCapabilities.filter(cap => set.has(cap))
      const extra = [...set].filter(cap => !projectCapabilities.includes(cap as typeof projectCapabilities[number])).sort()
      v[key] = [...builtIn, ...extra]
    }
    else if (key === 'granteeKind') {
      if (v[key] !== 'team' && v[key] !== 'user') return fail(400, 'invalid-input', 'invalid granteeKind')
    }
    else if (key === 'roleIds') {
      if (!Array.isArray(v[key]) || v[key].length > 20) return fail(400, 'invalid-input', 'invalid role selection')
      v[key] = [...new Set((v[key] as unknown[]).map(id))].sort()
    }
    else if (key === 'name' && action.startsWith('project.roles.')) text(v[key], 40)
    else if (key === 'name' && action === 'project.api-token.create') {
      if (typeof v[key] !== 'string') return fail(400, 'invalid-input', 'invalid api token name')
      const trimmed = (v[key] as string).trim()
      if (!isValidProfileText(trimmed, 1, 128)) return fail(400, 'invalid-input', 'invalid api token name')
      v[key] = trimmed
    }
    else if (key === 'scopes' && action === 'project.api-token.create') {
      if (!Array.isArray(v[key]) || v[key].length < 1 || v[key].length > apiTokenMaxScopes || !v[key].every(isApiTokenScope)) {
        return fail(400, 'invalid-input', 'invalid api token scopes')
      }
      v[key] = [...new Set(v[key] as string[])].sort()
    }
    else if (key === 'expiresInDays' && action === 'project.api-token.create') {
      if (!Number.isSafeInteger(v[key]) || (v[key] as number) < 1 || (v[key] as number) > apiTokenMaxExpiryDays) {
        return fail(400, 'invalid-input', `expiresInDays must be an integer between 1 and ${apiTokenMaxExpiryDays}`)
      }
    }
    else if (key === 'tokenId' && action === 'project.api-token.revoke') {
      if (typeof v[key] !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v[key] as string)) {
        return fail(400, 'invalid-input', 'invalid api token id')
      }
    }
    else if (key === 'description' && action.startsWith('project.roles.')) {
      if (typeof v[key] !== 'string' || v[key].length > 200 || v[key].includes('\0')) return fail(400, 'invalid-input', 'invalid role description')
    }
    else if (key === 'explicitDomainKey') {
      v[key] = checkedDomainKey(v[key], key)
    }
    else if (key === 'touchedFiles' && action === 'domain.resolve-attribution') {
      if (!Array.isArray(v[key]) || v[key].length > 200) return fail(400, 'invalid-input', `invalid ${key}`)
      v[key] = (v[key] as unknown[]).map(item => text(item, 512))
    }
    else if (key === 'resourceIds' || key === 'subjects' || key === 'memberIds') { if (!Array.isArray(v[key]) || v[key].length > 200) return fail(400, 'invalid-input', 'invalid resource selection'); v[key].forEach(id) }
    else if (['project.search', 'project.members.search'].includes(action) && key === 'limit') { if (!Number.isSafeInteger(v[key]) || Number(v[key]) < 1 || Number(v[key]) > (action === 'project.members.search' ? 100 : 200)) return fail(400, 'invalid-input', 'invalid page limit') }
    else if (['project.search', 'project.members.search'].includes(action) && key === 'query') text(v[key], action === 'project.members.search' ? 128 : 240)
    else if (['project.search', 'project.members.search'].includes(action) && key === 'cursor') { if (typeof v[key] !== 'string' || v[key].length > 4096 || !/^[A-Za-z0-9_-]+$/.test(v[key])) return fail(400, 'invalid-input', 'invalid page cursor') }
    else if (key === 'starred' && action === 'project.star') {
      if (typeof v[key] !== 'boolean') return fail(400, 'invalid-input', 'starred must be a boolean')
    }
    else if (key === 'requireCanonical') { if (v[key] !== true) return fail(400, 'invalid-input', 'expected canonical root check') }
    else if (key === 'fileId' && action === 'ai-guide.read') {
      if (!v.path || v.path === 'AGENTS.md' || typeof v[key] !== 'string' || !/^[a-f0-9]{64}$/.test(v[key])) {
        return fail(400, 'invalid-input', '无效的 Skill 文件引用')
      }
    }
    else if (key === 'path' && action === 'ai-guide.read') {
      const path = text(v[key], 512)
      if (path !== 'AGENTS.md' && !/^\.agents?\/skills\/(?!\.{1,2}\/)[^/\\:\p{Cc}]+\/SKILL\.md$/u.test(path)) {
        return fail(400, 'invalid-input', '无效的 AI 指南路径')
      }
    }
    else if (key === 'root' || key === 'canonicalRoot' || key === 'repositoryIdentity' || key === 'cwd') text(v[key], 4096)
    else id(v[key])
  }
  if (v.expectedLifecycleId !== undefined || v.expectedRoot !== undefined) {
    if (!v.expectedIdentity || !v.expectedLifecycleId || !v.bindingId) return fail(400, 'invalid-input', 'binding verification requires a fixed identity, binding and lifecycle')
    if (action === 'binding.resolve') {
      revision(v.expectedRevision, 1)
      text(v.expectedRoot, 4096)
    }
  }
  return v as unknown as ProjectManagementClientCommand
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}'
  const result = JSON.stringify(value)
  if (result === undefined) throw new Error('Expected JSON value')
  return result
}

export function projectLaunchInput(value: unknown): ProjectManagementClientCommand {
  const input = object(value)
  const aliases: Record<string, string> = { 'launch.authority': 'project.authority', 'launch.project': 'project.get', 'launch.directory-resolve': 'binding.resolve', 'launch.directory-verify': 'binding.verify-snapshot', 'launch.repository-resolve': 'binding.repository-resolve' }
  if (typeof input.action !== 'string' || !Object.hasOwn(aliases, input.action)) return fail(400, 'unsupported-action', 'Project launch preparation action is not declared')
  return command({ ...input, action: aliases[input.action] })
}
