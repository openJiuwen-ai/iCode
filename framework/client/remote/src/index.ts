// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export {
  ArtifactSyncError,
  computeArtifactDiff,
  ensureLocalArtifactCache,
  fetchRemoteRuntimeManifest,
  pushArtifactOverStream,
  syncRemoteArtifacts,
  validateRemoteRuntimeManifest,
  type ArtifactPushReceipt,
  type ArtifactSyncResult,
  type EnsureLocalArtifactCacheOptions,
  type FetchRemoteRuntimeManifestOptions,
  type PushArtifactOptions,
  type SyncRemoteArtifactsOptions,
} from './artifact-sync.js'

export {
  buildRemoteArtifactBatchUploadScript,
  buildRemoteBootstrapProbeScript,
  buildRemoteInstallScript,
  buildRemoteStartCoreScript,
  buildRemoteTakeoverStandaloneScript,
  mapRemotePlatform,
  parseRemoteProbeOutput,
  parseRemoteTakeoverOutput,
  posixSingleQuote,
  REMOTE_CACHE_ROOT_EXPR,
  REMOTE_CLI_WRAPPER_PATH_EXPR,
  REMOTE_ENDPOINTS_DIR_EXPR,
  REMOTE_RELEASES_DIR_EXPR,
  resolveRemoteProfilePaths,
  RemoteBootstrapError,
  UnsupportedRemotePlatformError,
  type RemoteArtifactBatchUploadScriptOptions,
  type RemoteBatchUploadArtifactSpec,
  type RemoteBootstrapProbeOptions,
  type RemoteInstallArtifactSpec,
  type RemoteInstallScriptOptions,
  type RemoteProbeResult,
  type RemoteProfileOptions,
  type RemoteProfilePathSpec,
  type RemoteStartCoreScriptOptions,
  type RemoteTakeoverStandaloneScriptOptions,
} from './bootstrap.js'

export {
  createDelegationRouter,
  DELEGATION_ROUTES,
  type DelegationDesktopHandlers,
  type DelegationOtlpRelayResponse,
  type DelegationRequestContext,
  type DelegationRouter,
  type DelegationRouterOptions,
} from './delegation-router.js'

export {
  buildMacTerminalAppleScriptArgs,
  buildNonMacTerminalLaunchPlan,
  buildPosixSshLaunchScript,
  buildWindowsPowerShellArgs,
  buildWindowsSshLaunchScript,
  buildWindowsTerminalCmdLauncher,
  createDesktopTerminalBridge,
  discoverMacDesktopTerminals,
  discoverNonMacDesktopTerminals,
  readDesktopTerminalPreference,
  resolveAgentManagementPreferenceDir,
  writeDesktopTerminalPreference,
  type DesktopTerminalBridgeOptions,
  type DesktopTerminalDispatchMeta,
  type DesktopTerminalFileSystem,
  type DiscoveredDesktopTerminal,
} from './desktop-terminal.js'

export {
  createRemoteEndpointManager,
  pushArtifactsOverSsh,
  RemoteEndpointManager,
  RemoteEndpointManagerError,
  type AttachTestTransportMeta,
  type ForwardHttpRequest,
  type ForwardHttpResponse,
  type RemoteEndpointManagerDelegationHooks,
  type RemoteEndpointManagerOptions,
  type SshBatchArtifactInput,
} from './endpoint-manager.js'

export {
  createRemoteEndpointStore,
  RemoteEndpointStoreError,
  type RemoteEndpointRebuildCheck,
  type RemoteEndpointStore,
  type RemoteEndpointStoreDocument,
} from './endpoint-store.js'

export {
  buildRemoteInstallAuthorizedKeyScript,
  createSshAskpassSession,
  defaultSshDir,
  ensureLocalSshKeyPair,
  isSshAuthFailureStderr,
  isValidSshPublicKeyLine,
  listLocalSshKeys,
  type LocalSshKeyOptions,
  type SshAskpassSession,
} from './ssh-auth.js'

export {
  defaultSshConfigPath,
  parseSshConfig,
  readSshConfigCandidates,
  type SshConfigPathOptions,
} from './ssh-config.js'

export {
  buildSshInteractiveCommand,
  buildSshTransportArgs,
  createSshStdioTransport,
  resolveSshBinary,
  SshTransportError,
  type SshAskpassConfig,
  type SshInteractiveCommand,
  type SshInteractiveCommandOptions,
  type SshStdioTransport,
  type SshTransportOptions,
  type Transport,
} from './ssh-transport.js'
