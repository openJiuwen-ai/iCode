// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const REMOTE_TARGET_PLATFORMS = ['linux-x64', 'linux-arm64'] as const
export type SupportedRemoteTargetPlatform = (typeof REMOTE_TARGET_PLATFORMS)[number]

export type RemoteClientProfile = 'prod' | 'test'

export interface RemoteStandaloneInstallationInfo {
  profile: RemoteClientProfile
  instance?: string
  root: string
  cliPath: string
  version?: string
  running: boolean
  migratablePlugins: string[]
}

export interface RemoteStandaloneTakeoverResult {
  previousRoot: string
  backupRoot: string
  migratedPlugins: string[]
  migratedAt: string
}

export interface RemoteEndpointConnectOptions {
  takeoverStandalone?: boolean
  password?: string
  setupPasswordless?: boolean
}

export type RemoteSshAuthMode = 'key' | 'password'

export interface RemotePasswordlessSetupResult {
  status: 'configured' | 'failed'
  identityFile?: string
  reason?: string
}

export interface RemoteLocalSshKeyCandidate {
  name: string
  privateKeyPath: string
  publicKeyPath: string
  publicKey: string
}

export type RemoteStreamPriority = 'interactive' | 'stream' | 'bulk'
export type RemoteStreamKind =
  | 'forward-http'
  | 'reverse-delegation'
  | 'reverse-otlp'
  | 'reverse-desktop'
  | 'artifact-push'

export type RemoteEndpointKind = 'container' | 'linux-host'

export type RemoteEndpointColor = 'slate' | 'indigo' | 'teal' | 'amber' | 'rose' | 'emerald'

export type RemoteEndpointConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'syncing'
  | 'starting'
  | 'connected'
  | 'takeover-required'
  | 'version-mismatch'
  | 'rebuilt'
  | 'error'

export type RemoteDeployStep = 'tunnel' | 'sync' | 'start' | 'ready'

export interface RemoteSshConfig {
  host: string
  port?: number
  user?: string
  identityFile?: string
  proxyJump?: string
  sshConfigHost?: string
  authMode?: RemoteSshAuthMode
}

export interface RemoteEndpointConfig {
  id: string
  name: string
  kind: RemoteEndpointKind
  color: RemoteEndpointColor
  ssh: RemoteSshConfig
  allowAuthResolveEnv: boolean
  createdAt: string
  updatedAt: string
}

export interface RemoteEndpointInput {
  id?: string
  name: string
  kind: RemoteEndpointKind
  color: RemoteEndpointColor
  ssh: RemoteSshConfig
  allowAuthResolveEnv?: boolean
}

export interface RemoteEndpointStatus {
  config: RemoteEndpointConfig
  state: RemoteEndpointConnectionState
  deployStep?: RemoteDeployStep
  remotePlatform?: string
  remoteVersion?: string
  desiredVersion?: string
  remoteInstanceId?: string
  lastKnownInstanceId?: string
  rebuilt?: boolean
  connectedAt?: string
  lastError?: string
  latencyMs?: number
  passwordCached?: boolean
  passwordlessSetup?: RemotePasswordlessSetupResult
  standaloneDetected?: RemoteStandaloneInstallationInfo
  standaloneTakeover?: RemoteStandaloneTakeoverResult
}

export interface RemoteSshHostCandidate {
  alias: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  proxyJump?: string
}

export interface FsQuickLocation {
  label: string
  path: string
  kind: 'home' | 'root' | 'drive'
}

export interface FsListOptions {
  mode?: 'directory' | 'file'
  includeHidden?: boolean
  query?: string
}

export interface RemoteDirectoryEntry {
  name: string
  path: string
  kind: 'directory' | 'file'
  hidden?: boolean
  symlink?: boolean
}

export interface RemoteDirectoryListing {
  path: string
  parent?: string
  platform?: string
  home?: string
  roots?: FsQuickLocation[]
  entries: RemoteDirectoryEntry[]
  truncated?: boolean
  totalEntries?: number
}

export interface RemoteTerminalLaunchPayload {
  cwd: string
  command: string
  args: string[]
  env?: Record<string, string>
  toolName?: string
}

export interface RemoteRuntimeArtifactEntry {
  componentId: string
  version: string
  sha256: string
  size: number
  artifactUrl: string
  metadataSha256?: string
  signature?: string
}

export interface RemoteRuntimeManifestResponse {
  productVersion: string
  targetPlatform: string
  runtime?: RemoteRuntimeArtifactEntry
  releases: RemoteRuntimeArtifactEntry[]
}

export const REMOTE_ENDPOINT_HEADER = 'x-icode-remote-endpoint' as const
export const REMOTE_ENDPOINT_QUERY_PARAM = 'env' as const
export const LOCAL_ENDPOINT_ID = 'local' as const

export const DELEGATED_ACCOUNT_ALLOWED_ACTIONS = [
  'status',
  'request-identity',
  'invoke',
  'invoke-bound',
  'directory',
  'enterprise',
  'avatar-get',
  'avatar-image',
  'profile-get',
  'content-upload-plan',
  'content-download-plan',
] as const

export type DelegatedAccountAllowedAction = (typeof DELEGATED_ACCOUNT_ALLOWED_ACTIONS)[number]

export const DELEGATED_ACCOUNT_FORBIDDEN_ACTIONS = [
  'login',
  'logout',
  'register',
  'refresh',
  'oauth-login',
  'oauth-complete',
  'oauth-cancel',
  'claim-device',
  'check-registration',
  'market-credential',
  'profile-update',
  'profile-sync',
  'profile-confirm',
  'avatar-upload',
] as const

export const DELEGATED_AUTH_ALLOWED_ACTIONS = ['status', 'list', 'resolve-env'] as const
export type DelegatedAuthAllowedAction = (typeof DELEGATED_AUTH_ALLOWED_ACTIONS)[number]

const endpointIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/
const allowedAccountActionSet = new Set<string>(DELEGATED_ACCOUNT_ALLOWED_ACTIONS)
const allowedAuthActionSet = new Set<string>(DELEGATED_AUTH_ALLOWED_ACTIONS)
const supportedRemotePlatformSet = new Set<string>(REMOTE_TARGET_PLATFORMS)

export function isValidRemoteEndpointId(value: unknown): value is string {
  return typeof value === 'string' && value !== LOCAL_ENDPOINT_ID && endpointIdPattern.test(value)
}

export function isSupportedRemoteTargetPlatform(value: unknown): value is SupportedRemoteTargetPlatform {
  return typeof value === 'string' && supportedRemotePlatformSet.has(value)
}

export function isDelegatedAccountActionAllowed(action: unknown): action is DelegatedAccountAllowedAction {
  return typeof action === 'string' && allowedAccountActionSet.has(action)
}

export function isDelegatedAuthActionAllowed(action: unknown): action is DelegatedAuthAllowedAction {
  return typeof action === 'string' && allowedAuthActionSet.has(action)
}
