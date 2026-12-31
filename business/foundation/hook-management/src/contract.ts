// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const nativeHookActions = ['hooks.capabilities', 'hooks.list', 'hooks.plan-deliveries', 'hooks.commit-deliveries', 'hooks.register', 'hooks.update', 'hooks.set-enabled', 'hooks.remove', 'hooks.repair'] as const
export type NativeHookAction = typeof nativeHookActions[number]
export const managementActions = ['hooks.query', 'hooks.check', 'hooks.restore', 'hooks.bindings', 'hooks.discard', 'hooks.executions', 'hooks.cancel'] as const
export interface HookManagementRequest {
  action: typeof managementActions[number]
  featureId?: string; executionId?: string
  tool?: NativeHookTool; repo?: string; kind?: string
  configRoot?: string
  registrationIds?: string[]
  expectedRevision?: string
}
export const nativeHookPeerActions = [...nativeHookActions, ...managementActions, 'hook.targets.list', 'hook.targets.declare', 'hook.targets.probe'] as const
export const nativeHookEditorActions = ['hook.targets.list', 'hook.native.read', 'hook.native.save', 'hook.native.remove', 'hook.orphan.remove'] as const
export type NativeHookEditorAction = typeof nativeHookEditorActions[number]
export const nativeHookDeclarationActions = ['hook.targets.declare', 'hook.targets.probe'] as const
export type NativeHookDeclarationAction = typeof nativeHookDeclarationActions[number]
export type NativeHookDeclarationRequest
  = { action: 'hook.targets.declare'; tool: 'git'; repositories: string[] }
  | { action: 'hook.targets.declare'; tool: 'chrys'; configRoot: string | null }
  | { action: 'hook.targets.probe'; tool: 'chrys'; configRoot: string }
export const hookDeliveryActions = ['hooks.deliver'] as const
export type HookDeliveryAction = typeof hookDeliveryActions[number]
export const hookDeliveryStatuses = ['delivered', 'rejected', 'timeout'] as const
export const hookExecutionPriorities = ['urgent', 'normal', 'background'] as const
export type HookExecutionPriority = typeof hookExecutionPriorities[number]
export type HookDeliveryStatus = typeof hookDeliveryStatuses[number]
export interface HookDeliveryOutcome { status: HookDeliveryStatus; exitCode?: number; stdout?: string; stderr?: string; decision?: import('@icode-teams/plugin-sdk/host/hook-handler').HookDecision; error?: { type: string; message: string } }
export interface HookDeliveryRequest {
  action: 'hooks.deliver'; registrationId: string; event: string; payload?: unknown
  auth?: string
  deadlineMs?: number
  context?: string
}
export const nativeHookTools = ['chrys', 'codex', 'opencode', 'pi', 'dsh', 'claude-code', 'agy', 'git'] as const
export type NativeHookTool = typeof nativeHookTools[number]
export interface AdapterHookTarget { tool: 'chrys' | 'codex' | 'opencode' | 'pi' | 'dsh' | 'claude-code' | 'agy'; entry: string; target: string; configRoot: string; version: string; runtimeBindingDigest?: string }
export interface GitHookTarget { tool: 'git'; kind: string; repo: string }
export type NativeHookTarget = AdapterHookTarget | GitHookTarget
export interface NativeHookCapabilities {
  tool: NativeHookTarget['tool']; scope: 'user'; events: string[]
  operations: { list: boolean; register: boolean; update: boolean; setEnabled: boolean; remove: boolean }
  reason?: string; payload: string
}
export interface HookDeliveryDefinition {
  registrationId: string
  definition: Record<string, unknown>
  delivery: { action: string }
  priority?: HookExecutionPriority
}
export interface NativeHookRequest {
  deliveries?: HookDeliveryDefinition[]
  confirmed?: boolean
  action: NativeHookAction; target: NativeHookTarget; registrationId?: string
  definition?: Record<string, unknown>; expectedRevision?: string; enabled?: boolean
  delivery?: { action: string }
  requiresAuth?: boolean
  handler?: { path: string; interpreter?: 'node' | 'shell' | 'powershell'; argv?: string[]; timeoutMs?: number; maxWaitMs?: number; contextEnvironment?: string }
  priority?: HookExecutionPriority
  featureId?: string
}
export const hookBindingReasonCodes = ['repository-undeclared', 'repository-vanished', 'binding-changed', 'provider-unavailable'] as const
export type HookBindingReasonCode = typeof hookBindingReasonCodes[number]
export type HookBindingState = 'healthy' | 'undeclared' | 'vanished' | 'unsupported' | 'unknown'
export interface HookBindingView {
  tool: NativeHookTool
  repo?: string; kind?: string; configRoot?: string
  state: HookBindingState
  reason?: string
  revision: string
}
export interface NativeHookRegistration {
  registrationId: string; nativeId: string; owner: string; definition: Record<string, unknown>
  revision: string; source: string
  state: 'configured' | 'missing' | 'drifted' | 'conflict'
  enabled: boolean
  featureId?: string
  conflict?: string
  reasonCode?: HookBindingReasonCode
  requiresAuth?: boolean
  priority?: HookExecutionPriority
  sync?: boolean
}
export interface HookViewEntry { id: string; name: string; event: string; action: string; matcher?: string; source: string; state: string; trust?: string; details?: Record<string, unknown>; readOnly?: boolean }
export interface CodeHook { id: string; name: string; event: string; action: string; source: string; state: string; details: { line: number; code: string } }
export interface NativeHookTargetView { target: NativeHookTarget; label: string; writable: boolean; key?: string }
export interface OrphanHookEntry {
  nativeId: string
  claimedOwner: string
  registrationId: string
  target: NativeHookTarget
  key: string
  source: string
  revision: string
  writable: boolean
  event?: string
}
export interface OrphanHookRemoveResult {
  removed: string
  source: string
  backupPath: string
  revision: string
}
export interface NativeHookEditorRequest {
  action: NativeHookEditorAction; target?: NativeHookTarget; key?: string; content?: string; expectedRevision?: string; nativeId?: string
}
export interface NativeHookEditorView {
  tool: NativeHookTool; writable: boolean; key: string
  entries: HookViewEntry[]; owners: Record<string, string>; diagnostics: string[]
  content?: string; revision?: string; orphans?: OrphanHookEntry[]
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const absoluteHookHandlerPath = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
const localHandlerInterpreters = ['node', 'shell', 'powershell'] as const
function checkedHandlerDeclaration(value: unknown): void {
  if (!object(value) || Object.keys(value).some(key => !['path', 'interpreter', 'argv', 'timeoutMs', 'maxWaitMs', 'contextEnvironment'].includes(key))) throw new Error('A local Hook handler declaration is malformed')
  if (typeof value.path !== 'string' || !absoluteHookHandlerPath(value.path)) throw new Error('The local Hook handler path must be absolute')
  if (value.interpreter !== undefined && !(localHandlerInterpreters as readonly unknown[]).includes(value.interpreter)) throw new Error('The local Hook handler interpreter must be node, shell or powershell')
  if (value.argv !== undefined && (!Array.isArray(value.argv) || value.argv.length > 32 || value.argv.some(item => typeof item !== 'string' || item.length > 4096 || item.includes('\0')))) throw new Error('The local Hook handler argv must be at most 32 bounded strings')
  if (value.contextEnvironment !== undefined && (typeof value.contextEnvironment !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(value.contextEnvironment))) throw new Error('Invalid Hook context environment')
  if (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs) || (value.timeoutMs as number) <= 0 || (value.timeoutMs as number) > 600_000)) throw new Error('The local Hook handler timeout must be a positive integer up to 600000')
  if (value.maxWaitMs !== undefined && (!Number.isSafeInteger(value.maxWaitMs) || (value.maxWaitMs as number) <= 0 || (value.maxWaitMs as number) > 600_000)) throw new Error('The local Hook handler wait budget must be a positive integer up to 600000')
}
export const checkedDeliveryDeclaration = (value: unknown): value is { action: string } =>
  object(value) && Object.keys(value).length === 1 && typeof value.action === 'string' && /^[a-z][a-z0-9.-]{0,127}$/.test(value.action)
const boundedTargetText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0')
const hookToolPattern = /^[a-z][a-z0-9-]{0,63}$/
const isValidHookTool = (value: unknown): value is NativeHookTool => typeof value === 'string' && hookToolPattern.test(value)
function checkedTarget(value: unknown): void {
  if (!object(value) || !isValidHookTool(value.tool)) throw new Error('A complete native Hook installation binding is required')
  if (value.tool === 'git') {
    if (Object.keys(value).sort().join(',') !== 'kind,repo,tool' || !boundedTargetText(value.kind) || !boundedTargetText(value.repo)) throw new Error('A complete native Hook installation binding is required')
    return
  }
  if (Object.keys(value).sort().join(',') !== (value.runtimeBindingDigest === undefined ? 'configRoot,entry,target,tool,version' : 'configRoot,entry,runtimeBindingDigest,target,tool,version')
    || value.runtimeBindingDigest !== undefined && (value.tool !== 'chrys' || typeof value.runtimeBindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.runtimeBindingDigest)) || ['entry','target','configRoot','version'].some(key => !boundedTargetText(value[key]))) throw new Error('A complete native Hook installation binding is required')
}
export function checkedNativeHookRequest(value: unknown): NativeHookRequest {
  if (!object(value) || !nativeHookActions.includes(value.action as NativeHookAction)) throw new Error('Invalid native Hook operation')
  if (value.action === 'hooks.plan-deliveries' || value.action === 'hooks.commit-deliveries') {
    checkedTarget(value.target)
    const commit = value.action === 'hooks.commit-deliveries'
    const fields = commit ? ['action', 'target', 'deliveries', 'expectedRevision', 'confirmed'] : ['action', 'target', 'deliveries']
    if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Unknown Hook group fields or forged ownership')
    if (commit && (!revision(value.expectedRevision) || value.confirmed !== undefined && value.confirmed !== true)) throw new Error('Hook group requires a valid revision and confirmation')
    if (!Array.isArray(value.deliveries) || !value.deliveries.length || value.deliveries.length > 32) throw new Error('Expected a bounded Hook delivery group')
    const ids = new Set<string>()
    for (const item of value.deliveries) {
      if (!object(item) || Object.keys(item).some(key => !['registrationId', 'definition', 'delivery', 'priority'].includes(key))
        || !object(item.definition) || typeof item.definition.event !== 'string' || !item.definition.event || Object.hasOwn(item.definition, 'id')
        || !checkedDeliveryDeclaration(item.delivery)) throw new Error('Invalid Hook delivery group member')
      const requested = checkedNativeHookRequest({ ...item, action: 'hooks.register', target: value.target })
      if (ids.has(requested.registrationId!)) throw new Error('Duplicated Hook registration id in group')
      ids.add(requested.registrationId!)
    }
    return value as unknown as NativeHookRequest
  }
  const fields = ['action', 'target', 'registrationId', 'definition', 'expectedRevision', 'enabled', 'delivery', 'requiresAuth', 'handler', 'priority', 'featureId']
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Hook ownership is supplied by the host; unknown request fields are rejected')
  checkedTarget(value.target)
  if (value.featureId !== undefined && (typeof value.featureId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.featureId))) throw new Error('Invalid Hook feature id')
  const tool = (value.target as { tool: string }).tool
  if (value.registrationId !== undefined && (typeof value.registrationId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.registrationId))) throw new Error('Invalid stable Hook registration id')
  if (value.expectedRevision !== undefined && !revision(value.expectedRevision)) throw new Error('Invalid Hook revision')
  if (value.definition !== undefined && !object(value.definition) || value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('Invalid native Hook definition or enabled state')
  if (value.delivery !== undefined && !checkedDeliveryDeclaration(value.delivery)) throw new Error('Invalid Hook delivery declaration')
  if (value.requiresAuth !== undefined && typeof value.requiresAuth !== 'boolean') throw new Error('Invalid Hook authentication declaration')
  if (value.priority !== undefined && !(hookExecutionPriorities as readonly unknown[]).includes(value.priority)) throw new Error('Invalid Hook delivery priority')
  if (value.handler !== undefined) {
    if (!['hooks.register', 'hooks.update'].includes(String(value.action))) throw new Error('A local Hook handler may only be declared when registering or updating a Hook')
    checkedHandlerDeclaration(value.handler)
  }
  if (!['hooks.capabilities','hooks.list','hooks.repair'].includes(String(value.action)) && value.registrationId === undefined) throw new Error('Stable registration id is required')
  const registering = value.action === 'hooks.register' || value.action === 'hooks.update'
  if (registering && value.definition === undefined && tool !== 'git') throw new Error('Native definition is required')
  if (registering) {
    const modes = [value.handler !== undefined, value.delivery !== undefined].filter(Boolean).length
    if (modes > 1) throw new Error('A Hook registration declares either a synchronous handler or an asynchronous delivery, not both')
    if (value.action === 'hooks.register' && modes === 0) throw new Error('A Hook registration must declare an owner handler or delivery action')
  }
  if (value.action === 'hooks.set-enabled' && value.enabled === undefined) throw new Error('Enabled state is required')
  if (['hooks.update','hooks.set-enabled','hooks.remove','hooks.repair'].includes(String(value.action)) && value.expectedRevision === undefined) throw new Error('Expected revision is required')
  return value as unknown as NativeHookRequest
}
const hookDeliveryRegistration = /^teams\.([a-z0-9][a-z0-9-]{0,127})\.([a-z0-9][a-z0-9-]{0,63})$/
export function checkedNativeHookEditorRequest(value: unknown): NativeHookEditorRequest {
  if (!object(value) || !nativeHookEditorActions.includes(value.action as NativeHookEditorAction)) throw new Error('Invalid native Hook editor operation')
  const fields = ['action', 'target', 'key', 'content', 'expectedRevision', 'nativeId']
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Hook ownership is supplied by the host; unknown request fields are rejected')
  if (value.action === 'hook.targets.list') {
    if (Object.keys(value).length !== 1) throw new Error('Hook target discovery takes no parameters')
    return value as unknown as NativeHookEditorRequest
  }
  checkedTarget(value.target)
  if (typeof value.key !== 'string' || !value.key.length || value.key.length > 128 || value.key.includes('\0')) throw new Error('A native Hook file key is required')
  if (value.action === 'hook.native.read') {
    if (Object.keys(value).length !== 3) throw new Error('Hook file reading takes only the target and file key')
  } else if (value.action === 'hook.native.save') {
    if (typeof value.content !== 'string' || !revision(value.expectedRevision) || Object.keys(value).length !== 5) throw new Error('Saving a native Hook file requires its content and current revision')
  } else if (value.action === 'hook.orphan.remove') {
    if (typeof value.nativeId !== 'string' || !hookDeliveryRegistration.test(value.nativeId) || !revision(value.expectedRevision) || Object.keys(value).length !== 5) {
      throw new Error('Removing an orphan Hook entry requires a valid teams.<owner>.<id> nativeId and current revision')
    }
  } else if (!revision(value.expectedRevision) || Object.keys(value).length !== 4) throw new Error('Removing a native Hook file requires its current revision')
  return value as unknown as NativeHookEditorRequest
}
const absoluteGitRepository = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096
  && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) && !value.includes('\0')
export function checkedNativeHookDeclarationRequest(value: unknown): NativeHookDeclarationRequest {
  if (!object(value) || !nativeHookDeclarationActions.includes(value.action as NativeHookDeclarationAction)) throw new Error('Invalid native Hook target declaration')
  if (value.action === 'hook.targets.probe') {
    if (value.tool !== 'chrys' || Object.keys(value).sort().join(',') !== 'action,configRoot,tool') throw new Error('An iCode configuration root probe takes exactly the tool and the root')
    if (typeof value.configRoot !== 'string' || !absoluteGitRepository(value.configRoot)) throw new Error('The probed iCode configuration root must be an absolute bounded path')
    return value as unknown as NativeHookDeclarationRequest
  }
  if (value.tool === 'git') {
    if (Object.keys(value).sort().join(',') !== 'action,repositories,tool') throw new Error('Only git Hook repositories can be declared')
    if (!Array.isArray(value.repositories) || value.repositories.length > 64 || value.repositories.some(item => !absoluteGitRepository(item))) throw new Error('Declared git repositories must be absolute bounded paths')
    return value as unknown as NativeHookDeclarationRequest
  }
  if (value.tool === 'chrys') {
    if (Object.keys(value).sort().join(',') !== 'action,configRoot,tool') throw new Error('An iCode configuration root declaration takes exactly the tool and the root')
    if (value.configRoot !== null && !absoluteGitRepository(value.configRoot)) throw new Error('The declared iCode configuration root must be an absolute bounded path')
    return value as unknown as NativeHookDeclarationRequest
  }
  throw new Error('Only git Hook repositories and the iCode configuration root can be declared')
}
// eslint-disable-next-line no-control-regex
const controlCharacters = /[\u0000-\u001f\u007f]/
export function checkedHookDeliveryRequest(value: unknown): HookDeliveryRequest {
  if (!object(value) || !hookDeliveryActions.includes(value.action as HookDeliveryAction)) throw new Error('Invalid Hook delivery action')
  const fields = ['action', 'registrationId', 'event', 'payload', 'auth', 'deadlineMs', 'context']
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Hook delivery carried unknown request fields')
  if (typeof value.registrationId !== 'string' || !hookDeliveryRegistration.test(value.registrationId)) throw new Error('A stable teams Hook registration id is required')
  if (typeof value.event !== 'string' || !value.event.length || value.event.length > 128 || controlCharacters.test(value.event)) throw new Error('A Hook event name is required')
  if (value.auth !== undefined && (typeof value.auth !== 'string' || value.auth.length > 4096 || value.auth.includes('\0'))) throw new Error('Hook delivery auth must be a bounded string')
  if (value.deadlineMs !== undefined && (typeof value.deadlineMs !== 'number' || !Number.isSafeInteger(value.deadlineMs) || value.deadlineMs <= 0 || value.deadlineMs > 600_000)) throw new Error('Hook delivery deadline must be a positive integer in milliseconds')
  if (value.context !== undefined && (typeof value.context !== 'string' || !value.context || value.context.length > 4096 || value.context.includes('\0'))) throw new Error('Invalid Hook invocation context')
  return value as unknown as HookDeliveryRequest
}

export function checkedHookManagementRequest(value: unknown): HookManagementRequest {
  if (!object(value) || !managementActions.includes(value.action as HookManagementRequest['action'])) throw new Error('Invalid Hook management action')
  if (Object.keys(value).some(key => !['action', 'featureId', 'executionId', 'tool', 'repo', 'kind', 'configRoot', 'registrationIds', 'expectedRevision'].includes(key))) throw new Error('Hook ownership is supplied by the host')
  if (value.featureId !== undefined && (typeof value.featureId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.featureId))) throw new Error('Invalid Hook feature id')
  if (value.executionId !== undefined && (typeof value.executionId !== 'string' || !/^[a-z0-9-]{1,128}$/.test(value.executionId))) throw new Error('Invalid Hook execution id')
  if (value.tool !== undefined && !isValidHookTool(value.tool)) throw new Error('Invalid Hook binding tool')
  if (value.repo !== undefined && !boundedTargetText(value.repo)) throw new Error('Invalid Hook repository binding')
  if (value.kind !== undefined && !boundedTargetText(value.kind)) throw new Error('Invalid Hook binding kind')
  if (value.configRoot !== undefined && !boundedTargetText(value.configRoot)) throw new Error('Invalid Hook configuration root binding')
  if (value.registrationIds !== undefined && (!Array.isArray(value.registrationIds) || value.registrationIds.length > 64
    || value.registrationIds.some(item => typeof item !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item)))) throw new Error('Invalid Hook registration id selection')
  if (value.expectedRevision !== undefined && !revision(value.expectedRevision)) throw new Error('Invalid Hook revision')
  if (value.action === 'hooks.cancel' && value.executionId === undefined) throw new Error('Hook execution id is required')
  if (value.action === 'hooks.discard' && (value.expectedRevision === undefined || (value.tool === 'git'
    ? value.repo === undefined || value.kind === undefined
    : value.tool !== 'chrys' || value.configRoot === undefined))) throw new Error('Discarding a dead Hook binding requires its git repository and hook kind, or its declared iCode configuration root, plus the current ledger revision')
  return value as unknown as HookManagementRequest
}
