// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DataPlatformSessionChange {
  tenant?: string
  external_session_id?: string
  format_version?: number
  user_id: string
  team_id: string
  team_path?: string[]
  model_id?: string
  created_at?: string
  updated_at?: string
  parent_external_session_id?: string
  snapshot_sha256?: string
  content_hash: string
  observed_at: string
  repository_identities: string[]
  snapshot_bytes: number
  snapshot_channel: string
  agent_tool?: string
  source_format?: string
  total_tokens?: number
  title?: string
}

export interface DataPlatformObjectRead {
  bytes: Buffer
  sourceFormat?: string
}

export interface DataPlatformSource {
  scanSince(watermark: string): Promise<Array<{ row: Record<string, unknown>; observedAt: string }>>
  readObject(sha256: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer | undefined>
  readObjectWithMetadata(sha256: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<DataPlatformObjectRead | undefined>
  callInternalFeed?(input: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>
  dispose(): Promise<void>
}

const usableText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

const malformed = (detail: string): Error => new Error(`data-platform response is malformed: ${detail}`)

export const checkedChange = (row: unknown): DataPlatformSessionChange => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw malformed('scan change is not an object')
  const change = row as Record<string, unknown>
  const requireText = (field: string): string => {
    const value = usableText(change[field])
    if (value === undefined) throw malformed(`scan change is missing ${field}`)
    return value
  }
  const optionalText = (field: string): string | undefined => {
    if (change[field] === undefined) return undefined
    const value = usableText(change[field])
    if (value === undefined) throw malformed(`scan change ${field} is not a usable string`)
    return value
  }
  const observedAt = requireText('observed_at')
  if (!Number.isFinite(Date.parse(observedAt))) throw malformed('scan change observed_at is not an ISO-8601 timestamp')
  const snapshotBytes = change.snapshot_bytes
  if (typeof snapshotBytes !== 'number' || !Number.isFinite(snapshotBytes) || snapshotBytes < 0) throw malformed('scan change snapshot_bytes is not a usable size')
  const formatVersion = change.format_version
  if (formatVersion !== undefined && (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1)) throw malformed('scan change format_version is not a usable version')
  const teamPath = change.team_path
  if (teamPath !== undefined && (!Array.isArray(teamPath) || teamPath.some(item => typeof item !== 'string'))) throw malformed('scan change team_path is not a string array')
  const repositoryIdentities = change.repository_identities
  if (!Array.isArray(repositoryIdentities) || repositoryIdentities.some(item => typeof item !== 'string' || !item)) throw malformed('scan change repository_identities is not a non-empty string array')
  const totalTokens = change.total_tokens
  if (totalTokens !== undefined && (typeof totalTokens !== 'number' || !Number.isSafeInteger(totalTokens) || totalTokens < 0)) throw malformed('scan change total_tokens is not a usable integer')
  return {
    ...(optionalText('tenant') === undefined ? {} : { tenant: optionalText('tenant') }),
    ...(optionalText('external_session_id') === undefined ? {} : { external_session_id: optionalText('external_session_id') }),
    ...(formatVersion === undefined ? {} : { format_version: formatVersion }),
    user_id: requireText('user_id'),
    team_id: requireText('team_id'),
    ...(teamPath === undefined ? {} : { team_path: teamPath }),
    ...(optionalText('model_id') === undefined ? {} : { model_id: optionalText('model_id') }),
    ...(optionalText('created_at') === undefined ? {} : { created_at: optionalText('created_at') }),
    ...(optionalText('updated_at') === undefined ? {} : { updated_at: optionalText('updated_at') }),
    ...(optionalText('parent_external_session_id') === undefined ? {} : { parent_external_session_id: optionalText('parent_external_session_id') }),
    ...(optionalText('snapshot_sha256') === undefined ? {} : { snapshot_sha256: optionalText('snapshot_sha256') }),
    content_hash: requireText('content_hash'),
    observed_at: observedAt,
    repository_identities: repositoryIdentities,
    snapshot_bytes: snapshotBytes,
    snapshot_channel: requireText('snapshot_channel'),
    ...(optionalText('agent_tool') === undefined ? {} : { agent_tool: optionalText('agent_tool') }),
    ...(optionalText('source_format') === undefined ? {} : { source_format: optionalText('source_format') }),
    ...(totalTokens === undefined ? {} : { total_tokens: totalTokens }),
    ...(optionalText('title') === undefined ? {} : { title: optionalText('title') }),
  }
}
