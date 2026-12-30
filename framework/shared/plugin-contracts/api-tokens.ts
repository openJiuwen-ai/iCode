// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ApiTokenInputCondition {
  readonly path: string
  readonly equals?: string | number | boolean
  readonly notEquals?: string | number | boolean
}

export interface ApiTokenDirectActionRule {
  readonly action: string
  readonly projectIdPath?: string
  readonly when?: readonly ApiTokenInputCondition[]
}

export interface ApiTokenDelegatedActionRule {
  readonly targetComponentId: string
  readonly actions: readonly string[]
  readonly projectIdPath?: string
  readonly requireProjectIdMatch?: boolean
}

export interface ApiTokenScopeDeclaration {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly requireCredentialIdentity?: true
  readonly actions: readonly (string | ApiTokenDirectActionRule)[]
  readonly delegated?: readonly ApiTokenDelegatedActionRule[]
}

export interface ApiTokenDelegationDeclaration {
  readonly targetComponentId: string
  readonly actions: readonly string[]
  readonly projectIdPath?: string
  readonly requireProjectIdMatch?: boolean
}

export interface ApiTokenRegisteredScope extends ApiTokenScopeDeclaration {
  readonly componentId: string
  readonly sourceKind?: 'teams' | 'third-party'
}

export interface ApiTokenRegisteredDelegation extends ApiTokenDelegationDeclaration {
  readonly callerComponentId: string
  readonly sourceKind?: 'teams' | 'third-party'
}

export interface ApiTokenScopeMetadata {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly componentId: string
}

export interface ApiTokenRegistrySnapshot {
  readonly contractVersion: 1
  readonly revision: number
  readonly scopes: readonly ApiTokenRegisteredScope[]
  readonly delegations: readonly ApiTokenRegisteredDelegation[]
}

export interface ApiTokenRegistry {
  getSnapshot(): ApiTokenRegistrySnapshot
  subscribe(listener: () => void): () => void
}

export const apiTokenScopePattern = /^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9-]{0,31}$/

const COMPONENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/
const ACTION_RE = /^[a-z][a-z0-9.-]{0,127}$/
const PATH_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const THIRD_PARTY_PREFIX_RE = /^[a-z][a-z0-9-]{0,62}-$/
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

export function isValidApiTokenScopeId(value: unknown): value is string {
  return typeof value === 'string' && apiTokenScopePattern.test(value)
}

function inferredThirdPartyPrefix(componentId?: string, scopeId?: string): string | undefined {
  const candidates = [scopeId, componentId].filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (!candidates.length) return undefined
  let resolved: string | undefined
  for (const candidate of candidates) {
    const dash = candidate.indexOf('-')
    if (dash <= 0) return undefined
    const prefix = candidate.slice(0, dash + 1)
    if (!THIRD_PARTY_PREFIX_RE.test(prefix)) return undefined
    if (resolved !== undefined && resolved !== prefix) return undefined
    resolved = prefix
  }
  return resolved
}

export function isAllowedThirdPartyApiTokenScopeId(
  scopeId: string,
  identity: { prefix?: string; componentId?: string; scopeId?: string },
): boolean {
  if (!isValidApiTokenScopeId(scopeId)) return false
  const colon = scopeId.indexOf(':')
  if (colon <= 0) return false
  const namespace = scopeId.slice(0, colon)
  const prefix = identity.prefix !== undefined
    ? (THIRD_PARTY_PREFIX_RE.test(identity.prefix) ? identity.prefix : undefined)
    : inferredThirdPartyPrefix(identity.componentId, identity.scopeId)
  if (!prefix) return false
  const prefixWithoutDash = prefix.slice(0, -1)
  if (namespace === prefixWithoutDash || namespace === prefix) return true
  if (namespace.startsWith(prefix) && namespace.length > prefix.length) return true
  if (identity.componentId && identity.componentId.startsWith(prefix) && namespace === identity.componentId) return true
  return false
}

function checkedInputPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error(`invalid ${label}`)
  const segments = value.split('.')
  if (!segments.length || segments.length > 8) throw new Error(`invalid ${label}`)
  for (const segment of segments) {
    if (!PATH_SEGMENT_RE.test(segment) || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new Error(`invalid ${label}`)
    }
  }
  return value
}

function checkedRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${label}`)
  const row = value as Record<string, unknown>
  for (const key of Object.keys(row)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) throw new Error(`invalid ${label}`)
  }
  return row
}

function checkedText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`invalid ${label}`)
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > maxLength) throw new Error(`invalid ${label}`)
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) < 0x20) throw new Error(`invalid ${label}`)
  }
  return trimmed
}

function checkedCondition(value: unknown): ApiTokenInputCondition {
  const row = checkedRecord(value, 'api token input condition')
  const keys = Object.keys(row)
  if (keys.some(key => !['path', 'equals', 'notEquals'].includes(key))) {
    throw new Error('invalid api token input condition fields')
  }
  const hasEquals = Object.hasOwn(row, 'equals') && row.equals !== undefined
  const hasNotEquals = Object.hasOwn(row, 'notEquals') && row.notEquals !== undefined
  if (hasEquals === hasNotEquals) throw new Error('api token input condition requires exactly one of equals or notEquals')
  const path = checkedInputPath(row.path, 'api token input condition path')
  const operand = hasEquals ? row.equals : row.notEquals
  if (typeof operand !== 'string' && typeof operand !== 'number' && typeof operand !== 'boolean') {
    throw new Error('api token input condition operand must be a primitive')
  }
  if (typeof operand === 'number' && !Number.isFinite(operand)) {
    throw new Error('api token input condition operand must be finite')
  }
  return hasEquals ? { path, equals: operand } : { path, notEquals: operand }
}

function checkedDirectActionRule(value: unknown): string | ApiTokenDirectActionRule {
  if (typeof value === 'string') {
    if (!ACTION_RE.test(value)) throw new Error('invalid api token action')
    return value
  }
  const row = checkedRecord(value, 'api token action rule')
  if (Object.keys(row).some(key => !['action', 'projectIdPath', 'when'].includes(key))) {
    throw new Error('invalid api token action rule fields')
  }
  if (typeof row.action !== 'string' || !ACTION_RE.test(row.action)) {
    throw new Error('invalid api token action')
  }
  const projectIdPath = row.projectIdPath === undefined ? undefined : checkedInputPath(row.projectIdPath, 'api token projectIdPath')
  let when: ApiTokenInputCondition[] | undefined
  if (row.when !== undefined) {
    if (!Array.isArray(row.when) || !row.when.length || row.when.length > 8) {
      throw new Error('invalid api token action conditions')
    }
    when = row.when.map(checkedCondition)
  }
  return {
    action: row.action,
    ...(projectIdPath !== undefined ? { projectIdPath } : {}),
    ...(when !== undefined ? { when } : {}),
  }
}

function checkedDelegatedRule(value: unknown): ApiTokenDelegatedActionRule {
  const row = checkedRecord(value, 'api token delegated rule')
  if (Object.keys(row).some(key => !['targetComponentId', 'actions', 'projectIdPath', 'requireProjectIdMatch'].includes(key))) {
    throw new Error('invalid api token delegated rule fields')
  }
  if (typeof row.targetComponentId !== 'string' || !COMPONENT_ID_RE.test(row.targetComponentId)) {
    throw new Error('invalid api token delegated targetComponentId')
  }
  if (!Array.isArray(row.actions) || !row.actions.length || row.actions.length > 64) {
    throw new Error('invalid api token delegated actions')
  }
  const actions: string[] = []
  const seen = new Set<string>()
  for (const action of row.actions) {
    if (typeof action !== 'string' || !ACTION_RE.test(action) || seen.has(action)) {
      throw new Error('invalid api token delegated action')
    }
    seen.add(action)
    actions.push(action)
  }
  const projectIdPath = row.projectIdPath === undefined ? undefined : checkedInputPath(row.projectIdPath, 'api token delegated projectIdPath')
  if (row.requireProjectIdMatch !== undefined && typeof row.requireProjectIdMatch !== 'boolean') {
    throw new Error('invalid api token delegated requireProjectIdMatch')
  }
  return {
    targetComponentId: row.targetComponentId,
    actions,
    ...(projectIdPath !== undefined ? { projectIdPath } : {}),
    ...(row.requireProjectIdMatch !== undefined ? { requireProjectIdMatch: row.requireProjectIdMatch } : {}),
  }
}

export interface ApiTokenScopeValidationContext {
  sourceKind?: 'teams' | 'third-party'
  prefix?: string
  componentId?: string
  scopeId?: string
}

export function checkedApiTokenScopeDeclarations(
  value: unknown,
  context?: ApiTokenScopeValidationContext,
): ApiTokenScopeDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 32) throw new Error('invalid apiTokenScopes declaration')
  const seen = new Set<string>()
  const result: ApiTokenScopeDeclaration[] = []
  for (const item of value) {
    const row = checkedRecord(item, 'apiTokenScopes entry')
    if (Object.keys(row).some(key => !['id', 'label', 'description', 'requireCredentialIdentity', 'actions', 'delegated'].includes(key))) {
      throw new Error('invalid apiTokenScopes entry fields')
    }
    if (!isValidApiTokenScopeId(row.id) || seen.has(row.id)) {
      throw new Error('invalid or duplicate api token scope id')
    }
    if (context?.sourceKind === 'third-party' && !isAllowedThirdPartyApiTokenScopeId(row.id, context)) {
      throw new Error(`third-party api token scope id '${row.id}' must match its vendor prefix or componentId`)
    }
    seen.add(row.id)
    const label = checkedText(row.label, 'api token scope label', 64)
    const description = checkedText(row.description, 'api token scope description', 256)
    if (row.requireCredentialIdentity !== undefined && row.requireCredentialIdentity !== true) {
      throw new Error('invalid api token requireCredentialIdentity')
    }
    if (!Array.isArray(row.actions) || !row.actions.length || row.actions.length > 128) {
      throw new Error('invalid api token scope actions')
    }
    const actions = row.actions.map(checkedDirectActionRule)
    let delegated: ApiTokenDelegatedActionRule[] | undefined
    if (row.delegated !== undefined) {
      if (!Array.isArray(row.delegated) || row.delegated.length > 16) {
        throw new Error('invalid api token scope delegated rules')
      }
      delegated = row.delegated.map(checkedDelegatedRule)
      if (context?.sourceKind === 'third-party' && delegated.some(rule => rule.requireProjectIdMatch === false)) {
        throw new Error('third-party plugin must not disable requireProjectIdMatch in apiTokenScopes')
      }
    }
    result.push({
      id: row.id,
      label,
      description,
      ...(row.requireCredentialIdentity === true ? { requireCredentialIdentity: true as const } : {}),
      actions,
      ...(delegated !== undefined ? { delegated } : {}),
    })
  }
  return result
}

export function checkedApiTokenDelegationDeclarations(value: unknown): ApiTokenDelegationDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 16) throw new Error('invalid apiTokenDelegations declaration')
  return value.map(checkedDelegatedRule)
}

export function checkedApiTokenRegistrySnapshot(raw: unknown): ApiTokenRegistrySnapshot {
  const row = checkedRecord(raw, 'api token registry snapshot')
  if (Object.keys(row).sort().join(',') !== 'contractVersion,delegations,revision,scopes'
    || row.contractVersion !== 1
    || !Number.isSafeInteger(row.revision)
    || Number(row.revision) < 0
    || !Array.isArray(row.scopes)
    || !Array.isArray(row.delegations)) {
    throw new Error('invalid api token registry snapshot')
  }
  const seenScopeIds = new Set<string>()
  const scopes: ApiTokenRegisteredScope[] = []
  for (const item of row.scopes) {
    const entry = checkedRecord(item, 'registered api token scope')
    if (typeof entry.componentId !== 'string' || !COMPONENT_ID_RE.test(entry.componentId)) {
      throw new Error('invalid registered api token scope componentId')
    }
    if (entry.sourceKind !== undefined && entry.sourceKind !== 'teams' && entry.sourceKind !== 'third-party') {
      throw new Error('invalid registered api token scope sourceKind')
    }
    const { componentId, sourceKind, ...rest } = entry
    const [checked] = checkedApiTokenScopeDeclarations(
      [rest],
      sourceKind === 'third-party' ? { sourceKind, componentId } : undefined,
    )
    if (seenScopeIds.has(checked!.id)) {
      throw new Error(`duplicate api token scope id across plugins: ${checked!.id}`)
    }
    seenScopeIds.add(checked!.id)
    scopes.push({ ...checked!, componentId, ...(sourceKind !== undefined ? { sourceKind } : {}) })
  }
  const delegations: ApiTokenRegisteredDelegation[] = []
  for (const item of row.delegations) {
    const entry = checkedRecord(item, 'registered api token delegation')
    if (typeof entry.callerComponentId !== 'string' || !COMPONENT_ID_RE.test(entry.callerComponentId)) {
      throw new Error('invalid registered api token delegation callerComponentId')
    }
    if (entry.sourceKind !== undefined && entry.sourceKind !== 'teams' && entry.sourceKind !== 'third-party') {
      throw new Error('invalid registered api token delegation sourceKind')
    }
    if (entry.sourceKind === 'third-party') {
      throw new Error('third-party plugin must not declare apiTokenDelegations')
    }
    const { callerComponentId, sourceKind, ...rest } = entry
    const [checked] = checkedApiTokenDelegationDeclarations([rest])
    delegations.push({ ...checked!, callerComponentId, ...(sourceKind !== undefined ? { sourceKind } : {}) })
  }
  return structuredClone({
    contractVersion: 1 as const,
    revision: Number(row.revision),
    scopes,
    delegations,
  })
}

export function readApiTokenInputPath(input: Record<string, unknown>, path: string): unknown {
  let current: unknown = input
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    if (FORBIDDEN_PATH_SEGMENTS.has(segment) || !Object.hasOwn(current, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

export function matchApiTokenInputConditions(input: Record<string, unknown>, conditions: readonly ApiTokenInputCondition[] | undefined): boolean {
  if (!conditions || !conditions.length) return true
  for (const condition of conditions) {
    const actual = readApiTokenInputPath(input, condition.path)
    if (condition.equals !== undefined && actual !== condition.equals) return false
    if (condition.notEquals !== undefined && actual === condition.notEquals) return false
  }
  return true
}
