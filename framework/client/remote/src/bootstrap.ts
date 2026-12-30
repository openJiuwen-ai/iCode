// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  isSupportedRemoteTargetPlatform,
  isValidRemoteEndpointId,
  type RemoteClientProfile,
  type RemoteStandaloneInstallationInfo,
  type RemoteStandaloneTakeoverResult,
  type SupportedRemoteTargetPlatform,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'

export const REMOTE_CACHE_ROOT_EXPR = '$HOME/.icode-teams-remote'
export const REMOTE_RELEASES_DIR_EXPR = '$HOME/.icode-teams-remote/releases'
export const REMOTE_ENDPOINTS_DIR_EXPR = '$HOME/.icode-teams-remote/endpoints'
export const REMOTE_CLI_WRAPPER_PATH_EXPR = '$HOME/.local/bin/icode-teams'

const PROBE_BEGIN_MARKER = 'ICODE_REMOTE_PROBE_BEGIN'
const PROBE_END_MARKER = 'ICODE_REMOTE_PROBE_END'
const TAKEOVER_BEGIN_MARKER = 'ICODE_REMOTE_TAKEOVER_BEGIN'
const TAKEOVER_END_MARKER = 'ICODE_REMOTE_TAKEOVER_END'
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const INSTANCE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export interface RemoteProfileOptions {
  profile?: RemoteClientProfile
  instance?: string
}

export interface RemoteProfilePathSpec {
  profile: RemoteClientProfile
  instance?: string
  cacheRootExpr: string
  legacyCacheRootExpr: string
  releasesDirExpr: string
  endpointsDirExpr: string
  cliName: string
  cliPathExpr: string
  defaultStandaloneRootExpr?: string
  systemdUnitPrefix: string
}

export function resolveRemoteProfilePaths(options: RemoteProfileOptions = {}): RemoteProfilePathSpec {
  const profile: RemoteClientProfile = options.profile ?? 'prod'
  if (profile !== 'prod' && profile !== 'test') {
    throw new RemoteBootstrapError(`invalid remote client profile: ${String(profile)}`, 'INVALID_PROFILE')
  }
  const rawInstance = options.instance?.trim()
  let instance: string | undefined
  if (rawInstance) {
    if (!INSTANCE_PATTERN.test(rawInstance)) {
      throw new RemoteBootstrapError(`invalid remote client instance: ${rawInstance}`, 'INVALID_INSTANCE')
    }
    instance = rawInstance
  }
  const profileSuffix = profile === 'test' ? '-test' : ''
  const pathSuffix = profile === 'test' && instance === 'main'
    ? '-main'
    : `${profileSuffix}${instance ? `-${instance}` : ''}`
  const systemdUnitPrefix = `icode-teams${profileSuffix}${instance ? `-${instance}` : ''}`
  const cacheRootExpr = `$HOME/.icode-teams-remote${pathSuffix}`
  const legacyCacheRootExpr = `$HOME/.cache/icode-teams-remote${pathSuffix}`
  const cliName = `icode-teams${pathSuffix}`
  const defaultStandaloneRootExpr = instance
    ? (profile === 'test' && instance === 'main' ? '$HOME/.local/share/icode-teams-main' : undefined)
    : (profile === 'test' ? '$HOME/.icode-teams-test' : '$HOME/.icode-teams')
  return {
    profile,
    ...(instance ? { instance } : {}),
    cacheRootExpr,
    legacyCacheRootExpr,
    releasesDirExpr: `${cacheRootExpr}/releases`,
    endpointsDirExpr: `${cacheRootExpr}/endpoints`,
    cliName,
    cliPathExpr: `$HOME/.local/bin/${cliName}`,
    ...(defaultStandaloneRootExpr ? { defaultStandaloneRootExpr } : {}),
    systemdUnitPrefix,
  }
}

export class UnsupportedRemotePlatformError extends Error {
  readonly code = 'UNSUPPORTED_REMOTE_PLATFORM'
  readonly osName: string
  readonly arch: string

  constructor(osName: string, arch: string) {
    super(`unsupported remote target platform: ${osName}/${arch} (supported: linux-x64, linux-arm64)`)
    this.name = 'UnsupportedRemotePlatformError'
    this.osName = osName
    this.arch = arch
  }
}

export class RemoteBootstrapError extends Error {
  readonly code: string
  constructor(message: string, code = 'REMOTE_BOOTSTRAP_ERROR') {
    super(message)
    this.name = 'RemoteBootstrapError'
    this.code = code
  }
}

export interface RemoteBootstrapProbeOptions extends RemoteProfileOptions {
  endpointId: string
  lockTimeoutSec?: number
  excludedPlugins?: readonly string[]
}

export interface RemoteProbeResult {
  osName: string
  arch: string
  platform: SupportedRemoteTargetPlatform
  endpointId: string
  endpointDir: string
  socketPath: string
  dataDir: string
  releasesDir: string
  cachedSha256s: string[]
  currentVersion?: string
  remoteInstanceId?: string
  coreRunning: boolean
  corePid?: number
  freeDiskKb?: number
  standalone?: RemoteStandaloneInstallationInfo
}

export interface RemoteTakeoverStandaloneScriptOptions extends RemoteProfileOptions {
  endpointId: string
  standaloneRoot: string
  lockTimeoutSec?: number
  excludedPlugins: readonly string[]
}

export interface RemoteInstallArtifactSpec {
  componentId: string
  version: string
  sha256: string
  isRuntime?: boolean
}

export interface RemoteInstallScriptOptions extends RemoteProfileOptions {
  endpointId: string
  productVersion: string
  artifacts: readonly RemoteInstallArtifactSpec[]
  installCliWrapper?: boolean
  lockTimeoutSec?: number
}

export interface RemoteBatchUploadArtifactSpec {
  sha256: string
  size: number
}

export interface RemoteArtifactBatchUploadScriptOptions extends RemoteProfileOptions {
  artifacts: readonly RemoteBatchUploadArtifactSpec[]
}

export interface RemoteStartCoreScriptOptions extends RemoteProfileOptions {
  endpointId: string
  productVersion: string
  connectionToken?: string
  useExistingConnectionTokenFile?: boolean
  mode?: 'stdio-bridge' | 'daemon-uds'
  env?: Record<string, string>
  lockTimeoutSec?: number
}

export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function mapRemotePlatform(osName: string, arch: string): SupportedRemoteTargetPlatform {
  const normalizedOs = osName.trim()
  const normalizedArch = arch.trim()
  if (normalizedOs === 'Linux' && (normalizedArch === 'x86_64' || normalizedArch === 'amd64')) {
    return 'linux-x64'
  }
  if (normalizedOs === 'Linux' && (normalizedArch === 'aarch64' || normalizedArch === 'arm64')) {
    return 'linux-arm64'
  }
  throw new UnsupportedRemotePlatformError(normalizedOs, normalizedArch)
}

function assertValidEndpointId(endpointId: string): string {
  if (!isValidRemoteEndpointId(endpointId)) {
    throw new RemoteBootstrapError(`invalid remote endpointId: ${String(endpointId)}`, 'INVALID_ENDPOINT_ID')
  }
  return endpointId
}

function assertValidVersion(version: string): string {
  if (!VERSION_PATTERN.test(version)) {
    throw new RemoteBootstrapError(`invalid productVersion: ${String(version)}`, 'INVALID_PRODUCT_VERSION')
  }
  return version
}

function assertValidSha256(sha256: string): string {
  const normalized = sha256.toLowerCase()
  if (!SHA256_PATTERN.test(normalized)) {
    throw new RemoteBootstrapError(`invalid artifact sha256: ${String(sha256)}`, 'INVALID_ARTIFACT_SHA256')
  }
  return normalized
}

function assertValidComponentId(componentId: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(componentId)) {
    throw new RemoteBootstrapError(`invalid componentId: ${String(componentId)}`, 'INVALID_COMPONENT_ID')
  }
  return componentId
}

function checkedExcludedPlugins(values: readonly string[] | undefined): string[] {
  if (values === undefined) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || !PLUGIN_ID_PATTERN.test(value)) {
      throw new RemoteBootstrapError(`invalid excluded migration plugin id: ${String(value)}`, 'INVALID_EXCLUDED_PLUGIN')
    }
    if (!seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function buildPlatformGuardLines(): string[] {
  return [
    'OS_NAME="$(uname -s)"',
    'ARCH_NAME="$(uname -m)"',
    'case "${OS_NAME}:${ARCH_NAME}" in',
    '  Linux:x86_64|Linux:amd64)',
    '    TARGET_PLATFORM="linux-x64"',
    '    ;;',
    '  Linux:aarch64|Linux:arm64)',
    '    TARGET_PLATFORM="linux-arm64"',
    '    ;;',
    '  *)',
    '    printf \'UNSUPPORTED_REMOTE_PLATFORM:%s:%s\\n\' "$OS_NAME" "$ARCH_NAME" >&2',
    '    exit 22',
    '    ;;',
    'esac',
  ]
}

function buildAtomicLockLines(lockTimeoutSec: number): string[] {
  const maxAttempts = Math.max(1, Math.min(300, Math.floor(lockTimeoutSec)))
  return [
    'LOCK_DIR="$ENDPOINT_DIR/bootstrap.lock"',
    'LOCK_ACQUIRED=0',
    'cleanup_lock() {',
    '  if [ "$LOCK_ACQUIRED" = "1" ]; then',
    '    rm -rf "$LOCK_DIR"',
    '  fi',
    '}',
    'trap cleanup_lock EXIT INT TERM',
    'LOCK_ATTEMPT=0',
    'while ! mkdir "$LOCK_DIR" 2>/dev/null; do',
    '  if [ -f "$LOCK_DIR/pid" ]; then',
    '    LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"',
    '    if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then',
    '      rm -rf "$LOCK_DIR"',
    '      continue',
    '    fi',
    '  fi',
    '  LOCK_ATTEMPT=$((LOCK_ATTEMPT + 1))',
    `  if [ "$LOCK_ATTEMPT" -ge ${maxAttempts} ]; then`,
    '    printf \'BOOTSTRAP_LOCK_TIMEOUT:%s\\n\' "$LOCK_DIR" >&2',
    '    exit 23',
    '  fi',
    '  sleep 1',
    'done',
    'LOCK_ACQUIRED=1',
    'printf \'%s\\n\' "$$" > "$LOCK_DIR/pid"',
  ]
}

function buildSha256VerifyFunctionLines(): string[] {
  return [
    'verify_sha256() {',
    '  FILE_PATH="$1"',
    '  EXPECTED_SHA="$2"',
    '  if command -v sha256sum >/dev/null 2>&1; then',
    '    ACTUAL_SHA="$(sha256sum "$FILE_PATH" | awk \'{print $1}\')"',
    '  elif command -v shasum >/dev/null 2>&1; then',
    '    ACTUAL_SHA="$(shasum -a 256 "$FILE_PATH" | awk \'{print $1}\')"',
    '  elif command -v openssl >/dev/null 2>&1; then',
    '    ACTUAL_SHA="$(openssl dgst -sha256 "$FILE_PATH" | awk \'{print $NF}\')"',
    '  else',
    '    printf \'SHA256_TOOL_MISSING\\n\' >&2',
    '    exit 24',
    '  fi',
    '  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then',
    '    printf \'SHA256_MISMATCH:%s:%s:%s\\n\' "$FILE_PATH" "$EXPECTED_SHA" "$ACTUAL_SHA" >&2',
    '    exit 25',
    '  fi',
    '}',
  ]
}

export function buildRemoteBootstrapProbeScript(options: RemoteBootstrapProbeOptions): string {
  const endpointId = assertValidEndpointId(options.endpointId)
  const lockTimeoutSec = options.lockTimeoutSec ?? 30
  const profilePaths = resolveRemoteProfilePaths(options)

  const lines = [
    'set -eu',
    'umask 077',
    ...buildPlatformGuardLines(),
    `ENDPOINT_ID=${posixSingleQuote(endpointId)}`,
    `TARGET_PROFILE=${posixSingleQuote(profilePaths.profile)}`,
    `TARGET_INSTANCE=${posixSingleQuote(profilePaths.instance ?? '')}`,
    `CLI_PATH="${profilePaths.cliPathExpr}"`,
    `DEFAULT_STANDALONE_ROOT=${profilePaths.defaultStandaloneRootExpr ? `"${profilePaths.defaultStandaloneRootExpr}"` : '""'}`,
    `CACHE_ROOT="${profilePaths.cacheRootExpr}"`,
    `LEGACY_CACHE_ROOT="${profilePaths.legacyCacheRootExpr}"`,
    'RELEASES_DIR="$CACHE_ROOT/releases"',
    'ENDPOINT_DIR="$CACHE_ROOT/endpoints/$ENDPOINT_ID"',
    'DATA_DIR="$ENDPOINT_DIR/data"',
    'SOCKET_PATH="$ENDPOINT_DIR/core.sock"',
    'mkdir -p "$RELEASES_DIR" "$ENDPOINT_DIR"',
    'chmod 700 "$CACHE_ROOT" "$ENDPOINT_DIR"',
    ...buildAtomicLockLines(lockTimeoutSec),
    'if [ -d "$LEGACY_CACHE_ROOT" ] && [ ! -L "$LEGACY_CACHE_ROOT" ]; then',
    '  LEGACY_RELEASES_DIR="$LEGACY_CACHE_ROOT/releases"',
    '  if [ -d "$LEGACY_RELEASES_DIR" ] && [ ! -L "$LEGACY_RELEASES_DIR" ]; then',
    '    for L_ENTRY in "$LEGACY_RELEASES_DIR"/*; do',
    '      [ -f "$L_ENTRY" ] && [ ! -L "$L_ENTRY" ] || continue',
    '      L_BASE="$(basename "$L_ENTRY")"',
    '      if [ "${#L_BASE}" -eq 64 ]; then',
    '        case "$L_BASE" in',
    '          *[!0-9a-f]*) ;;',
    '          *)',
    '            if [ ! -e "$RELEASES_DIR/$L_BASE" ]; then',
    '              mv "$L_ENTRY" "$RELEASES_DIR/$L_BASE"',
    '            fi',
    '            ;;',
    '        esac',
    '      fi',
    '    done',
    '  fi',
    '  LEGACY_ENDPOINT_DIR="$LEGACY_CACHE_ROOT/endpoints/$ENDPOINT_ID"',
    '  LEGACY_DATA_DIR="$LEGACY_ENDPOINT_DIR/data"',
    '  if [ -d "$LEGACY_ENDPOINT_DIR" ] && [ ! -L "$LEGACY_ENDPOINT_DIR" ]; then',
    '    if [ ! -f "$DATA_DIR/remote-instance-id.json" ] && [ ! -f "$DATA_DIR/remote-instance-id" ] && [ ! -d "$DATA_DIR/plugins" ]; then',
    '      if [ -f "$LEGACY_ENDPOINT_DIR/core.pid" ]; then',
    '        LEGACY_PID="$(tr -d \'\\r\\n\' < "$LEGACY_ENDPOINT_DIR/core.pid")"',
    '        if [ -n "$LEGACY_PID" ] && [ "$LEGACY_PID" != "$$" ] && kill -0 "$LEGACY_PID" 2>/dev/null; then',
    '          kill -TERM "$LEGACY_PID" 2>/dev/null || true',
    '          WAIT_I=0',
    '          while kill -0 "$LEGACY_PID" 2>/dev/null && [ "$WAIT_I" -lt 10 ]; do',
    '            WAIT_I=$((WAIT_I + 1))',
    '            sleep 1',
    '          done',
    '          if kill -0 "$LEGACY_PID" 2>/dev/null; then',
    '            kill -KILL "$LEGACY_PID" 2>/dev/null || true',
    '            sleep 1',
    '          fi',
    '        fi',
    '      fi',
    '      if [ -d "$LEGACY_DATA_DIR" ] && [ ! -L "$LEGACY_DATA_DIR" ]; then',
    '        if [ ! -e "$DATA_DIR" ]; then',
    '          mv "$LEGACY_DATA_DIR" "$DATA_DIR"',
    '        elif rmdir "$DATA_DIR" 2>/dev/null; then',
    '          mv "$LEGACY_DATA_DIR" "$DATA_DIR"',
    '        fi',
    '      fi',
    '      rm -f "$LEGACY_ENDPOINT_DIR/core.sock" "$LEGACY_ENDPOINT_DIR/core.pid" "$LEGACY_ENDPOINT_DIR/connection.token" "$LEGACY_ENDPOINT_DIR/running-version" "$LEGACY_ENDPOINT_DIR/current-version"',
    '      rm -rf "$LEGACY_ENDPOINT_DIR/bootstrap.lock"',
    '      rmdir "$LEGACY_ENDPOINT_DIR" 2>/dev/null || true',
    '      rmdir "$LEGACY_CACHE_ROOT/endpoints" 2>/dev/null || true',
    '      rmdir "$LEGACY_RELEASES_DIR" 2>/dev/null || true',
    '      rmdir "$LEGACY_CACHE_ROOT" 2>/dev/null || true',
    '    fi',
    '  fi',
    'fi',
    'mkdir -p "$DATA_DIR"',
    'chmod 700 "$DATA_DIR"',
    'CACHED_SHAS=""',
    'for ENTRY in "$RELEASES_DIR"/*; do',
    '  [ -e "$ENTRY" ] || continue',
    '  BASE="$(basename "$ENTRY")"',
    '  case "$BASE" in',
    '    *.tmp|*.partial|versions)',
    '      continue',
    '      ;;',
    '  esac',
    '  if [ "${#BASE}" -eq 64 ]; then',
    '    case "$BASE" in',
    '      *[!0-9a-f]*) ;;',
    '      *)',
    '        if [ -f "$ENTRY" ] || [ -f "$ENTRY/artifact" ]; then',
    '          if [ -z "$CACHED_SHAS" ]; then',
    '            CACHED_SHAS="$BASE"',
    '          else',
    '            CACHED_SHAS="${CACHED_SHAS},${BASE}"',
    '          fi',
    '        fi',
    '        ;;',
    '    esac',
    '  fi',
    'done',
    'CURRENT_VERSION=""',
    'if [ -f "$ENDPOINT_DIR/current-version" ]; then',
    '  CURRENT_VERSION="$(tr -d \'\\r\\n\' < "$ENDPOINT_DIR/current-version")"',
    'fi',
    'REMOTE_INSTANCE_ID=""',
    'if [ -f "$DATA_DIR/remote-instance-id" ]; then',
    '  REMOTE_INSTANCE_ID="$(tr -d \'\\r\\n\' < "$DATA_DIR/remote-instance-id")"',
    'fi',
    'CORE_RUNNING="0"',
    'CORE_PID=""',
    'if [ -f "$ENDPOINT_DIR/core.pid" ]; then',
    '  CANDIDATE_PID="$(tr -d \'\\r\\n\' < "$ENDPOINT_DIR/core.pid")"',
    '  if [ -n "$CANDIDATE_PID" ] && kill -0 "$CANDIDATE_PID" 2>/dev/null && [ -S "$SOCKET_PATH" ]; then',
    '    CORE_RUNNING="1"',
    '    CORE_PID="$CANDIDATE_PID"',
    '  fi',
    'fi',
    'FREE_DISK_KB="$(df -Pk "$CACHE_ROOT" 2>/dev/null | awk \'NR==2 {print $4}\' || true)"',
    'STANDALONE_DETECTED="0"',
    'STANDALONE_ROOT=""',
    'STANDALONE_PROFILE=""',
    'STANDALONE_INSTANCE=""',
    'STANDALONE_VERSION=""',
    'STANDALONE_RUNNING="0"',
    'STANDALONE_PLUGINS=""',
    'CANDIDATE_STANDALONE_ROOT=""',
    'if [ -f "$CLI_PATH" ] && [ ! -L "$CLI_PATH" ]; then',
    '  MGMT_B64="$(sed -n \'2s/^# icode-teams-management://p\' "$CLI_PATH" 2>/dev/null || true)"',
    '  if [ -n "$MGMT_B64" ]; then',
    '    MGMT_META="$(printf \'%s\' "$MGMT_B64" | base64 -d 2>/dev/null || printf \'%s\' "$MGMT_B64" | base64 -D 2>/dev/null || true)"',
    '    MGMT_PREFIX=\'{"root":"\'',
    '    MGMT_SUFFIX=\'","profile":"\'$TARGET_PROFILE\'"}\'',
    '    case "$MGMT_META" in',
    '      "$MGMT_PREFIX"*"$MGMT_SUFFIX")',
    '        ESCAPED_ROOT="${MGMT_META#"$MGMT_PREFIX"}"',
    '        ESCAPED_ROOT="${ESCAPED_ROOT%"$MGMT_SUFFIX"}"',
    '        CANDIDATE_STANDALONE_ROOT="$(printf \'%s\' "$ESCAPED_ROOT" | sed \'s/\\\\\\(["\\\\]\\)/\\1/g\')"',
    '        ;;',
    '    esac',
    '  fi',
    'fi',
    'if [ -z "$CANDIDATE_STANDALONE_ROOT" ] && [ -n "$DEFAULT_STANDALONE_ROOT" ] && [ -d "$DEFAULT_STANDALONE_ROOT/state" ]; then',
    '  if [ -f "$DEFAULT_STANDALONE_ROOT/state/client-management.json" ] || [ -f "$DEFAULT_STANDALONE_ROOT/state/client.env" ]; then',
    '    CANDIDATE_STANDALONE_ROOT="$DEFAULT_STANDALONE_ROOT"',
    '  fi',
    'fi',
    'if [ -n "$CANDIDATE_STANDALONE_ROOT" ] && [ -d "$CANDIDATE_STANDALONE_ROOT/state" ]; then',
    '  HOME_REAL="$(cd "$HOME" && pwd -P)"',
    '  CANDIDATE_REAL="$(cd "$CANDIDATE_STANDALONE_ROOT" 2>/dev/null && pwd -P || true)"',
    '  if [ -n "$CANDIDATE_REAL" ] && [ "$CANDIDATE_REAL" != "/" ] && [ "$CANDIDATE_REAL" != "$HOME_REAL" ]; then',
    '    ENV_PROFILE=""',
    '    ENV_INSTANCE=""',
    '    if [ -r "$CANDIDATE_REAL/state/client.env" ]; then',
    '      ENV_PROFILE="$(sed -n \'s/^ICODE_PROFILE=//p\' "$CANDIDATE_REAL/state/client.env" | head -n 1 | tr -d \'\\r\\n"\'\'\')"',
    '      ENV_INSTANCE="$(sed -n \'s/^ICODE_INSTALL_INSTANCE=//p\' "$CANDIDATE_REAL/state/client.env" | head -n 1 | tr -d \'\\r\\n"\'\'\')"',
    '    fi',
    '    if [ -z "$ENV_PROFILE" ]; then',
    '      if [ "$CANDIDATE_REAL" = "$HOME_REAL/.icode-teams-test" ]; then',
    '        ENV_PROFILE="test"',
    '      else',
    '        ENV_PROFILE="prod"',
    '      fi',
    '    fi',
    '    if [ "$ENV_PROFILE" = "$TARGET_PROFILE" ] && [ "$ENV_INSTANCE" = "$TARGET_INSTANCE" ]; then',
    '      STANDALONE_DETECTED="1"',
    '      STANDALONE_ROOT="$CANDIDATE_REAL"',
    '      STANDALONE_PROFILE="$ENV_PROFILE"',
    '      STANDALONE_INSTANCE="$ENV_INSTANCE"',
    '      if [ -r "$STANDALONE_ROOT/state/product-release.json" ]; then',
    '        STANDALONE_VERSION="$(sed -n \'s/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$STANDALONE_ROOT/state/product-release.json" | head -n 1 || true)"',
    '      fi',
    '      if [ -z "$STANDALONE_VERSION" ] && [ -r "$STANDALONE_ROOT/state/platform.json" ]; then',
    '        STANDALONE_VERSION="$(sed -n \'s/.*"currentVersion"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$STANDALONE_ROOT/state/platform.json" | head -n 1 || true)"',
    '      fi',
    '      if [ -r "$STANDALONE_ROOT/state/core-instance.json" ]; then',
    '        SA_PID="$(sed -n \'s/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$STANDALONE_ROOT/state/core-instance.json" | head -n 1 || true)"',
    '        if [ -n "$SA_PID" ] && kill -0 "$SA_PID" 2>/dev/null; then',
    '          STANDALONE_RUNNING="1"',
    '        fi',
    '      fi',
    '      if [ "$STANDALONE_RUNNING" = "0" ] && [ -d "$STANDALONE_ROOT/state/runners" ]; then',
    '        for RUNNER_FILE in "$STANDALONE_ROOT/state/runners"/*.json; do',
    '          [ -f "$RUNNER_FILE" ] || continue',
    '          R_PID="$(sed -n \'s/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$RUNNER_FILE" | head -n 1 || true)"',
    '          if [ -n "$R_PID" ] && kill -0 "$R_PID" 2>/dev/null; then',
    '            STANDALONE_RUNNING="1"',
    '            break',
    '          fi',
    '        done',
    '      fi',
    '      if [ -d "$STANDALONE_ROOT/state/plugins" ]; then',
    '        for P_DIR in "$STANDALONE_ROOT/state/plugins"/*; do',
    '          [ -d "$P_DIR/data" ] || continue',
    '          P_ID="$(basename "$P_DIR")"',
    ...(checkedExcludedPlugins(options.excludedPlugins).length > 0
      ? [
          '          case "$P_ID" in',
          `            ${checkedExcludedPlugins(options.excludedPlugins).join('|')})`,
          '              continue',
          '              ;;',
          '          esac',
        ]
      : []),
    '          if [ -z "$STANDALONE_PLUGINS" ]; then',
    '            STANDALONE_PLUGINS="$P_ID"',
    '          else',
    '            STANDALONE_PLUGINS="${STANDALONE_PLUGINS},${P_ID}"',
    '          fi',
    '        done',
    '      fi',
    '    fi',
    '  fi',
    'fi',
    `printf '${PROBE_BEGIN_MARKER}\\n'`,
    'printf \'os=%s\\n\' "$OS_NAME"',
    'printf \'arch=%s\\n\' "$ARCH_NAME"',
    'printf \'platform=%s\\n\' "$TARGET_PLATFORM"',
    'printf \'endpointId=%s\\n\' "$ENDPOINT_ID"',
    'printf \'endpointDir=%s\\n\' "$ENDPOINT_DIR"',
    'printf \'socketPath=%s\\n\' "$SOCKET_PATH"',
    'printf \'dataDir=%s\\n\' "$DATA_DIR"',
    'printf \'releasesDir=%s\\n\' "$RELEASES_DIR"',
    'printf \'cachedSha256s=%s\\n\' "$CACHED_SHAS"',
    'printf \'currentVersion=%s\\n\' "$CURRENT_VERSION"',
    'printf \'remoteInstanceId=%s\\n\' "$REMOTE_INSTANCE_ID"',
    'printf \'coreRunning=%s\\n\' "$CORE_RUNNING"',
    'printf \'corePid=%s\\n\' "$CORE_PID"',
    'printf \'freeDiskKb=%s\\n\' "$FREE_DISK_KB"',
    'printf \'standaloneDetected=%s\\n\' "$STANDALONE_DETECTED"',
    'printf \'standaloneRoot=%s\\n\' "$STANDALONE_ROOT"',
    'printf \'standaloneProfile=%s\\n\' "$STANDALONE_PROFILE"',
    'printf \'standaloneInstance=%s\\n\' "$STANDALONE_INSTANCE"',
    'printf \'standaloneCliPath=%s\\n\' "$CLI_PATH"',
    'printf \'standaloneVersion=%s\\n\' "$STANDALONE_VERSION"',
    'printf \'standaloneRunning=%s\\n\' "$STANDALONE_RUNNING"',
    'printf \'standaloneMigratablePlugins=%s\\n\' "$STANDALONE_PLUGINS"',
    `printf '${PROBE_END_MARKER}\\n'`,
  ]
  return `${lines.join('\n')}\n`
}

export function parseRemoteProbeOutput(stdout: string, options?: { excludedPlugins?: readonly string[] }): RemoteProbeResult {
  const beginIndex = stdout.indexOf(PROBE_BEGIN_MARKER)
  const endIndex = stdout.indexOf(PROBE_END_MARKER)
  if (beginIndex < 0 || endIndex < 0 || endIndex <= beginIndex) {
    throw new RemoteBootstrapError('remote probe output missing expected delimiters', 'INVALID_PROBE_OUTPUT')
  }

  const section = stdout.slice(beginIndex + PROBE_BEGIN_MARKER.length, endIndex).trim()
  const fields = new Map<string, string>()
  for (const line of section.split(/\r?\n/)) {
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    fields.set(line.slice(0, eqIndex).trim(), line.slice(eqIndex + 1).trim())
  }

  const osName = fields.get('os') ?? ''
  const arch = fields.get('arch') ?? ''
  const platformRaw = fields.get('platform') ?? ''
  if (!isSupportedRemoteTargetPlatform(platformRaw)) {
    throw new UnsupportedRemotePlatformError(osName || 'unknown', arch || 'unknown')
  }

  const endpointId = assertValidEndpointId(fields.get('endpointId') ?? '')
  const endpointDir = fields.get('endpointDir') ?? ''
  const socketPath = fields.get('socketPath') ?? ''
  const dataDir = fields.get('dataDir') ?? ''
  const releasesDir = fields.get('releasesDir') ?? ''
  if (!endpointDir || !socketPath || !dataDir || !releasesDir) {
    throw new RemoteBootstrapError('remote probe output missing required paths', 'INVALID_PROBE_OUTPUT')
  }

  const cachedRaw = fields.get('cachedSha256s') ?? ''
  const cachedSha256s = cachedRaw
    ? cachedRaw.split(',').map((item) => item.trim().toLowerCase()).filter((item) => SHA256_PATTERN.test(item))
    : []

  const coreRunning = fields.get('coreRunning') === '1'
  const corePidRaw = fields.get('corePid') ?? ''
  const corePid = /^\d+$/.test(corePidRaw) ? Number(corePidRaw) : undefined
  const freeDiskRaw = fields.get('freeDiskKb') ?? ''
  const freeDiskKb = /^\d+$/.test(freeDiskRaw) ? Number(freeDiskRaw) : undefined

  const currentVersion = fields.get('currentVersion') || undefined
  const remoteInstanceId = fields.get('remoteInstanceId') || undefined

  let standalone: RemoteStandaloneInstallationInfo | undefined
  if (fields.get('standaloneDetected') === '1') {
    const standaloneRoot = fields.get('standaloneRoot') ?? ''
    const standaloneProfileRaw = fields.get('standaloneProfile') ?? ''
    const standaloneCliPath = fields.get('standaloneCliPath') ?? ''
    const standaloneInstance = fields.get('standaloneInstance') || undefined
    const standaloneVersion = fields.get('standaloneVersion') || undefined
    const standaloneRunning = fields.get('standaloneRunning') === '1'
    const rawPlugins = fields.get('standaloneMigratablePlugins') ?? ''
    const excluded = new Set(checkedExcludedPlugins(options?.excludedPlugins))
    const migratablePlugins = rawPlugins
      ? rawPlugins
          .split(',')
          .map((item) => item.trim())
          .filter((item) => PLUGIN_ID_PATTERN.test(item) && !excluded.has(item))
      : []
    if (standaloneRoot && (standaloneProfileRaw === 'prod' || standaloneProfileRaw === 'test')) {
      standalone = {
        profile: standaloneProfileRaw,
        ...(standaloneInstance ? { instance: standaloneInstance } : {}),
        root: standaloneRoot,
        cliPath: standaloneCliPath,
        ...(standaloneVersion ? { version: standaloneVersion } : {}),
        running: standaloneRunning,
        migratablePlugins,
      }
    }
  }

  return {
    osName,
    arch,
    platform: platformRaw,
    endpointId,
    endpointDir,
    socketPath,
    dataDir,
    releasesDir,
    cachedSha256s,
    ...(currentVersion ? { currentVersion } : {}),
    ...(remoteInstanceId ? { remoteInstanceId } : {}),
    coreRunning,
    ...(corePid !== undefined ? { corePid } : {}),
    ...(freeDiskKb !== undefined ? { freeDiskKb } : {}),
    ...(standalone ? { standalone } : {}),
  }
}

export function buildRemoteTakeoverStandaloneScript(options: RemoteTakeoverStandaloneScriptOptions): string {
  const endpointId = assertValidEndpointId(options.endpointId)
  const profilePaths = resolveRemoteProfilePaths(options)
  const lockTimeoutSec = options.lockTimeoutSec ?? 60
  const excludedPlugins = checkedExcludedPlugins(options.excludedPlugins)
  if (excludedPlugins.length === 0) {
    throw new RemoteBootstrapError('standalone takeover requires at least one excluded credential plugin', 'INVALID_EXCLUDED_PLUGIN')
  }
  const standaloneRoot = options.standaloneRoot.trim()
  if (!standaloneRoot.startsWith('/') || /[\0\r\n]/.test(standaloneRoot)) {
    throw new RemoteBootstrapError(`invalid standalone root path: ${String(options.standaloneRoot)}`, 'INVALID_STANDALONE_ROOT')
  }

  const lines = [
    'set -eu',
    'umask 077',
    ...buildPlatformGuardLines(),
    `ENDPOINT_ID=${posixSingleQuote(endpointId)}`,
    `TARGET_PROFILE=${posixSingleQuote(profilePaths.profile)}`,
    `TARGET_INSTANCE=${posixSingleQuote(profilePaths.instance ?? '')}`,
    `SYSTEMD_PREFIX=${posixSingleQuote(profilePaths.systemdUnitPrefix)}`,
    `CLI_PATH="${profilePaths.cliPathExpr}"`,
    `CACHE_ROOT="${profilePaths.cacheRootExpr}"`,
    'ENDPOINT_DIR="$CACHE_ROOT/endpoints/$ENDPOINT_ID"',
    'DATA_DIR="$ENDPOINT_DIR/data"',
    `STANDALONE_INPUT=${posixSingleQuote(standaloneRoot)}`,
    'mkdir -p "$ENDPOINT_DIR" "$DATA_DIR" "$DATA_DIR/plugins"',
    'chmod 700 "$ENDPOINT_DIR" "$DATA_DIR" "$DATA_DIR/plugins"',
    ...buildAtomicLockLines(lockTimeoutSec),
    'HOME_REAL="$(cd "$HOME" && pwd -P)"',
    'if [ ! -d "$STANDALONE_INPUT/state" ]; then',
    '  printf \'STANDALONE_ROOT_MISSING:%s\\n\' "$STANDALONE_INPUT" >&2',
    '  exit 31',
    'fi',
    'STANDALONE_ROOT="$(cd "$STANDALONE_INPUT" && pwd -P)"',
    'if [ "$STANDALONE_ROOT" = "/" ] || [ "$STANDALONE_ROOT" = "$HOME_REAL" ]; then',
    '  printf \'UNSAFE_STANDALONE_ROOT:%s\\n\' "$STANDALONE_ROOT" >&2',
    '  exit 31',
    'fi',
    'if [ ! -f "$STANDALONE_ROOT/state/client-management.json" ] && [ ! -f "$STANDALONE_ROOT/state/client.env" ]; then',
    '  printf \'NOT_A_STANDALONE_INSTALLATION:%s\\n\' "$STANDALONE_ROOT" >&2',
    '  exit 31',
    'fi',
    'SERVICE_MANAGER="native"',
    'if [ -f "$STANDALONE_ROOT/state/client-management.json" ] && [ -x "$STANDALONE_ROOT/runtime/bin/node" ] && [ -f "$STANDALONE_ROOT/app/dist/deploy/platform-command.js" ]; then',
    '  if [ -n "$TARGET_INSTANCE" ]; then export ICODE_INSTALL_INSTANCE="$TARGET_INSTANCE"; fi',
    '  ICODE_INSTALLER_SHA256="$("$STANDALONE_ROOT/runtime/bin/node" "$STANDALONE_ROOT/app/dist/deploy/platform-command.js" "$STANDALONE_ROOT" client-installer --pin)"',
    '  export ICODE_INSTALLER_SHA256',
    '  SERVICE_MANAGER="$("$STANDALONE_ROOT/runtime/bin/node" "$STANDALONE_ROOT/app/dist/deploy/platform-command.js" "$STANDALONE_ROOT" client-installer deploy/management-install.js service-manager "$STANDALONE_ROOT" "$TARGET_PROFILE")"',
    '  "$STANDALONE_ROOT/runtime/bin/node" "$STANDALONE_ROOT/app/dist/deploy/platform-command.js" "$STANDALONE_ROOT" client-installer deploy/management-install.js stop "$STANDALONE_ROOT" "$TARGET_PROFILE"',
    '  if [ "$SERVICE_MANAGER" = "node" ]; then',
    '    "$STANDALONE_ROOT/runtime/bin/node" "$STANDALONE_ROOT/app/dist/deploy/platform-command.js" "$STANDALONE_ROOT" client-installer deploy/management-install.js shutdown-supervisor "$STANDALONE_ROOT" "$TARGET_PROFILE"',
    '  fi',
    'fi',
    'if [ "$SERVICE_MANAGER" != "node" ]; then',
    '  if [ "$(id -u)" -eq 0 ]; then',
    '    UNIT_DIR="/etc/systemd/system"',
    '    SYSTEMCTL_CMD="systemctl"',
    '  else',
    '    UNIT_DIR="$HOME/.config/systemd/user"',
    '    SYSTEMCTL_CMD="systemctl --user"',
    '  fi',
    '  HAS_SYSTEMD_UNIT="0"',
    '  for UNIT_ROLE in gateway client core ui daemon; do',
    '    if [ -f "$UNIT_DIR/${SYSTEMD_PREFIX}-${UNIT_ROLE}.service" ]; then',
    '      HAS_SYSTEMD_UNIT="1"',
    '      break',
    '    fi',
    '  done',
    '  if [ "$HAS_SYSTEMD_UNIT" = "1" ]; then',
    '    if command -v systemctl >/dev/null 2>&1; then',
    '      for UNIT_ROLE in gateway client core ui daemon; do',
    '        UNIT_NAME="${SYSTEMD_PREFIX}-${UNIT_ROLE}.service"',
    '        if [ -f "$UNIT_DIR/$UNIT_NAME" ]; then',
    '          $SYSTEMCTL_CMD disable --now "$UNIT_NAME" >/dev/null 2>&1 || true',
    '          rm -f "$UNIT_DIR/$UNIT_NAME"',
    '        fi',
    '      done',
    '      $SYSTEMCTL_CMD daemon-reload >/dev/null 2>&1 || true',
    '    else',
    '      for UNIT_ROLE in gateway client core ui daemon; do',
    '        rm -f "$UNIT_DIR/${SYSTEMD_PREFIX}-${UNIT_ROLE}.service"',
    '      done',
    '    fi',
    '  fi',
    'fi',
    'if [ -r "$STANDALONE_ROOT/state/core-instance.json" ]; then',
    '  SA_PID="$(sed -n \'s/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$STANDALONE_ROOT/state/core-instance.json" | head -n 1 || true)"',
    '  if [ -n "$SA_PID" ] && [ "$SA_PID" != "$$" ] && kill -0 "$SA_PID" 2>/dev/null; then',
    '    kill -TERM "$SA_PID" 2>/dev/null || true',
    '    WAIT_I=0',
    '    while kill -0 "$SA_PID" 2>/dev/null && [ "$WAIT_I" -lt 10 ]; do',
    '      WAIT_I=$((WAIT_I + 1))',
    '      sleep 1',
    '    done',
    '    if kill -0 "$SA_PID" 2>/dev/null; then',
    '      kill -KILL "$SA_PID" 2>/dev/null || true',
    '      sleep 1',
    '    fi',
    '  fi',
    'fi',
    'if [ -d "$STANDALONE_ROOT/state/runners" ]; then',
    '  for RUNNER_FILE in "$STANDALONE_ROOT/state/runners"/*.json; do',
    '    [ -f "$RUNNER_FILE" ] || continue',
    '    R_PID="$(sed -n \'s/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$RUNNER_FILE" | head -n 1 || true)"',
    '    if [ -n "$R_PID" ] && [ "$R_PID" != "$$" ] && kill -0 "$R_PID" 2>/dev/null; then',
    '      kill -TERM "$R_PID" 2>/dev/null || true',
    '      WAIT_I=0',
    '      while kill -0 "$R_PID" 2>/dev/null && [ "$WAIT_I" -lt 10 ]; do',
    '        WAIT_I=$((WAIT_I + 1))',
    '        sleep 1',
    '      done',
    '      if kill -0 "$R_PID" 2>/dev/null; then',
    '        kill -KILL "$R_PID" 2>/dev/null || true',
    '      fi',
    '    fi',
    '  done',
    'fi',
    'MIGRATED_PLUGINS=""',
    'if [ -d "$STANDALONE_ROOT/state/plugins" ]; then',
    '  for P_DIR in "$STANDALONE_ROOT/state/plugins"/*; do',
    '    [ -d "$P_DIR/data" ] || continue',
    '    P_ID="$(basename "$P_DIR")"',
    '    case "$P_ID" in',
    `      ${[...excludedPlugins, '.*', '*"/"*'].join('|')})`,
    '        continue',
    '        ;;',
    '    esac',
    '    DEST_PLUGIN_DIR="$DATA_DIR/plugins/$P_ID"',
    '    DEST_DATA_DIR="$DEST_PLUGIN_DIR/data"',
    '    if [ -d "$DEST_DATA_DIR" ]; then',
    '      continue',
    '    fi',
    '    mkdir -p "$DEST_PLUGIN_DIR"',
    '    chmod 700 "$DEST_PLUGIN_DIR"',
    '    STAGE_DATA="$DEST_PLUGIN_DIR/data.migrating.$$"',
    '    rm -rf "$STAGE_DATA"',
    '    cp -R "$P_DIR/data" "$STAGE_DATA"',
    '    find "$STAGE_DATA" -type f -name \'*.lock\' -exec rm -f {} + 2>/dev/null || true',
    '    find "$STAGE_DATA" -type l -exec rm -f {} + 2>/dev/null || true',
    '    chmod 700 "$STAGE_DATA"',
    '    mv "$STAGE_DATA" "$DEST_DATA_DIR"',
    '    if [ -z "$MIGRATED_PLUGINS" ]; then',
    '      MIGRATED_PLUGINS="$P_ID"',
    '    else',
    '      MIGRATED_PLUGINS="${MIGRATED_PLUGINS},${P_ID}"',
    '    fi',
    '  done',
    'fi',
    'if [ -f "$CLI_PATH" ] && [ ! -L "$CLI_PATH" ] && grep -q \'^# icode-teams-management:\' "$CLI_PATH" 2>/dev/null; then',
    '  rm -f "$CLI_PATH"',
    'fi',
    'MIGRATED_AT="$(date -u \'+%Y-%m-%dT%H:%M:%SZ\')"',
    'BACKUP_STAMP="$(date -u \'+%Y%m%dT%H%M%SZ\')"',
    'BACKUP_ROOT="${STANDALONE_ROOT}.standalone-backup-${BACKUP_STAMP}"',
    'if [ -e "$BACKUP_ROOT" ]; then',
    '  BACKUP_ROOT="${BACKUP_ROOT}.$$"',
    'fi',
    'mv "$STANDALONE_ROOT" "$BACKUP_ROOT"',
    'JSON_PREV_ROOT="$(printf \'%s\' "$STANDALONE_ROOT" | sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g\')"',
    'JSON_BACKUP_ROOT="$(printf \'%s\' "$BACKUP_ROOT" | sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g\')"',
    'RECORD_TMP="$DATA_DIR/standalone-migration.json.tmp.$$"',
    'printf \'{"previousRoot":"%s","backupRoot":"%s","migratedPlugins":"%s","migratedAt":"%s"}\\n\' "$JSON_PREV_ROOT" "$JSON_BACKUP_ROOT" "$MIGRATED_PLUGINS" "$MIGRATED_AT" > "$RECORD_TMP"',
    'chmod 600 "$RECORD_TMP"',
    'mv "$RECORD_TMP" "$DATA_DIR/standalone-migration.json"',
    `printf '${TAKEOVER_BEGIN_MARKER}\\n'`,
    'printf \'previousRoot=%s\\n\' "$STANDALONE_ROOT"',
    'printf \'backupRoot=%s\\n\' "$BACKUP_ROOT"',
    'printf \'migratedPlugins=%s\\n\' "$MIGRATED_PLUGINS"',
    'printf \'migratedAt=%s\\n\' "$MIGRATED_AT"',
    `printf '${TAKEOVER_END_MARKER}\\n'`,
  ]
  return `${lines.join('\n')}\n`
}

export function parseRemoteTakeoverOutput(stdout: string, options?: { excludedPlugins?: readonly string[] }): RemoteStandaloneTakeoverResult {
  const beginIndex = stdout.indexOf(TAKEOVER_BEGIN_MARKER)
  const endIndex = stdout.indexOf(TAKEOVER_END_MARKER)
  if (beginIndex < 0 || endIndex < 0 || endIndex <= beginIndex) {
    throw new RemoteBootstrapError('remote takeover output missing expected delimiters', 'INVALID_TAKEOVER_OUTPUT')
  }
  const section = stdout.slice(beginIndex + TAKEOVER_BEGIN_MARKER.length, endIndex).trim()
  const fields = new Map<string, string>()
  for (const line of section.split(/\r?\n/)) {
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    fields.set(line.slice(0, eqIndex).trim(), line.slice(eqIndex + 1).trim())
  }
  const previousRoot = fields.get('previousRoot') ?? ''
  const backupRoot = fields.get('backupRoot') ?? ''
  const migratedAt = fields.get('migratedAt') ?? ''
  if (!previousRoot || !backupRoot || !migratedAt) {
    throw new RemoteBootstrapError('remote takeover output missing required fields', 'INVALID_TAKEOVER_OUTPUT')
  }
  const rawPlugins = fields.get('migratedPlugins') ?? ''
  const excluded = new Set(checkedExcludedPlugins(options?.excludedPlugins))
  const migratedPlugins = rawPlugins
    ? rawPlugins
        .split(',')
        .map((item) => item.trim())
        .filter((item) => PLUGIN_ID_PATTERN.test(item) && !excluded.has(item))
    : []
  return {
    previousRoot,
    backupRoot,
    migratedPlugins,
    migratedAt,
  }
}

export function buildRemoteInstallScript(options: RemoteInstallScriptOptions): string {
  const endpointId = assertValidEndpointId(options.endpointId)
  const productVersion = assertValidVersion(options.productVersion)
  const lockTimeoutSec = options.lockTimeoutSec ?? 60
  const installCliWrapper = options.installCliWrapper ?? true
  const profilePaths = resolveRemoteProfilePaths(options)

  if (options.artifacts.length === 0) {
    throw new RemoteBootstrapError('remote install requires at least one artifact', 'EMPTY_ARTIFACTS')
  }

  const verifiedSpecs = options.artifacts
    .map((spec) => ({
      componentId: assertValidComponentId(spec.componentId),
      version: assertValidVersion(spec.version),
      sha256: assertValidSha256(spec.sha256),
      isRuntime: Boolean(spec.isRuntime),
    }))
    .sort((a, b) => Number(b.isRuntime) - Number(a.isRuntime))

  const lines: string[] = [
    'set -eu',
    'umask 077',
    ...buildPlatformGuardLines(),
    ...buildSha256VerifyFunctionLines(),
    `ENDPOINT_ID=${posixSingleQuote(endpointId)}`,
    `PRODUCT_VERSION=${posixSingleQuote(productVersion)}`,
    `CACHE_ROOT="${profilePaths.cacheRootExpr}"`,
    'RELEASES_DIR="$CACHE_ROOT/releases"',
    'VERSIONS_DIR="$RELEASES_DIR/versions"',
    'TARGET_VERSION_DIR="$VERSIONS_DIR/$PRODUCT_VERSION"',
    'STAGING_DIR="$VERSIONS_DIR/${PRODUCT_VERSION}.tmp.$$"',
    'ENDPOINT_DIR="$CACHE_ROOT/endpoints/$ENDPOINT_ID"',
    'DATA_DIR="$ENDPOINT_DIR/data"',
    'mkdir -p "$RELEASES_DIR" "$VERSIONS_DIR" "$ENDPOINT_DIR" "$DATA_DIR"',
    'chmod 700 "$ENDPOINT_DIR" "$DATA_DIR"',
    ...buildAtomicLockLines(lockTimeoutSec),
    'rm -rf "$STAGING_DIR"',
    'mkdir -p "$STAGING_DIR/components"',
    'check_rel_path_within_root() {',
    '  _base="$1"',
    '  _rel="$2"',
    '  case "$_rel" in',
    '    /*) return 1 ;;',
    '  esac',
    '  _combined="$_rel"',
    '  if [ -n "$_base" ] && [ "$_base" != "." ]; then',
    '    _combined="$_base/$_rel"',
    '  fi',
    '  _depth=0',
    '  _old_ifs="$IFS"',
    '  IFS="/"',
    '  set -f',
    '  for _seg in $_combined; do',
    '    case "$_seg" in',
    '      ""|.) ;;',
    '      ..)',
    '        _depth=$((_depth - 1))',
    '        if [ "$_depth" -lt 0 ]; then',
    '          set +f',
    '          IFS="$_old_ifs"',
    '          return 1',
    '        fi',
    '        ;;',
    '      *)',
    '        _depth=$((_depth + 1))',
    '        ;;',
    '    esac',
    '  done',
    '  set +f',
    '  IFS="$_old_ifs"',
    '  return 0',
    '}',
    'verify_tar_safe() {',
    '  _tar_file="$1"',
    '  tar -tzf "$_tar_file" | while IFS= read -r _entry; do',
    '    case "$_entry" in',
    '      /*|..|../*|*/..|*/../*)',
    '        printf \'UNSAFE_TAR_PATH:%s\\n\' "$_entry" >&2',
    '        exit 29',
    '        ;;',
    '    esac',
    '  done',
    '  tar -tvzf "$_tar_file" | while IFS= read -r _line; do',
    '    case "$_line" in',
    '      l*|h*)',
    '        set -- $_line',
    '        _perms="$1"',
    '        _rest="${_line#* }"',
    '        _rest="$(printf \'%s\' "$_line" | sed -E \'s/^[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+//\')"',
    '        case "$_perms" in',
    '          l*)',
    '            case "$_rest" in',
    '              *" -> "*)',
    '                _member="${_rest% -> *}"',
    '                _target="${_rest#* -> }"',
    '                ;;',
    '              *)',
    '                printf \'UNSAFE_TAR_LINK:%s\\n\' "$_line" >&2',
    '                exit 29',
    '                ;;',
    '            esac',
    '            _member="${_member#./}"',
    '            _parent="$(dirname "$_member")"',
    '            if ! check_rel_path_within_root "$_parent" "$_target"; then',
    '              printf \'UNSAFE_TAR_LINK:%s\\n\' "$_line" >&2',
    '              exit 29',
    '            fi',
    '            ;;',
    '          h*)',
    '            case "$_rest" in',
    '              *" link to "*)',
    '                _target="${_rest#* link to }"',
    '                ;;',
    '              *" -> "*)',
    '                _target="${_rest#* -> }"',
    '                ;;',
    '              *)',
    '                printf \'UNSAFE_TAR_LINK:%s\\n\' "$_line" >&2',
    '                exit 29',
    '                ;;',
    '            esac',
    '            if ! check_rel_path_within_root "" "$_target"; then',
    '              printf \'UNSAFE_TAR_LINK:%s\\n\' "$_line" >&2',
    '              exit 29',
    '            fi',
    '            ;;',
    '        esac',
    '        ;;',
    '    esac',
    '  done',
    '}',
  ]

  for (const spec of verifiedSpecs) {
    const destExpr = spec.isRuntime
      ? '"$STAGING_DIR/runtime"'
      : `"$STAGING_DIR/components/${spec.componentId}"`
    lines.push(
      `ARTIFACT_FILE="$RELEASES_DIR/${spec.sha256}"`,
      'if [ ! -f "$ARTIFACT_FILE" ]; then',
      `  printf 'MISSING_CACHED_ARTIFACT:%s:%s\\n' ${posixSingleQuote(spec.componentId)} ${posixSingleQuote(spec.sha256)} >&2`,
      '  rm -rf "$STAGING_DIR"',
      '  exit 26',
      'fi',
      `verify_sha256 "$ARTIFACT_FILE" ${posixSingleQuote(spec.sha256)}`,
      `mkdir -p ${destExpr}`,
    )
    if (spec.isRuntime) {
      lines.push(
        'verify_tar_safe "$ARTIFACT_FILE"',
        `tar -xzf "$ARTIFACT_FILE" -C ${destExpr}`,
        'if [ ! -x "$STAGING_DIR/runtime/bin/node" ]; then',
        '  NESTED_NODE="$(find "$STAGING_DIR/runtime" -maxdepth 3 -path \'*/bin/node\' -type f 2>/dev/null | head -n 1 || true)"',
        '  if [ -n "$NESTED_NODE" ]; then',
        '    NESTED_ROOT="$(dirname "$(dirname "$NESTED_NODE")")"',
        '    NESTED_REL="${NESTED_ROOT#"$STAGING_DIR/runtime/"}"',
        '    if [ -n "$NESTED_REL" ] && [ "$NESTED_REL" != "$NESTED_ROOT" ]; then',
        '      mv "$STAGING_DIR/runtime" "$STAGING_DIR/runtime.nested.$$"',
        '      mv "$STAGING_DIR/runtime.nested.$$/$NESTED_REL" "$STAGING_DIR/runtime"',
        '      rm -rf "$STAGING_DIR/runtime.nested.$$"',
        '    fi',
        '  fi',
        'fi',
      )
    } else {
      lines.push(
        'FIRST_BYTE="$(head -c 1 "$ARTIFACT_FILE" 2>/dev/null || true)"',
        'if [ "$FIRST_BYTE" = "{" ]; then',
        '  NODE_EXTRACT_BIN="$STAGING_DIR/runtime/bin/node"',
        '  if [ ! -x "$NODE_EXTRACT_BIN" ]; then',
        '    NODE_EXTRACT_BIN="$(command -v node || true)"',
        '  fi',
        '  if [ -z "$NODE_EXTRACT_BIN" ]; then',
        `    printf 'MISSING_NODE_FOR_JSON_ARTIFACT:%s\\n' ${posixSingleQuote(spec.componentId)} >&2`,
        '    rm -rf "$STAGING_DIR"',
        '    exit 28',
        '  fi',
        `  "$NODE_EXTRACT_BIN" -e 'const fs=require("node:fs"),path=require("node:path");const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const out=path.resolve(process.argv[2]);const safe=k=>{if(typeof k!=="string"||k.startsWith("/")||k.includes("\\\\")||k.split("/").some(p=>!p||p==="."||p===".."))throw new Error("unsafe artifact path: "+k);const t=path.resolve(out,k);if(!t.startsWith(out+path.sep))throw new Error("escaped artifact path: "+k);return t;};if(!a||typeof a!=="object")throw new Error("invalid component artifact envelope");if(a.type==="skill"&&Array.isArray(a.files)){fs.writeFileSync(path.join(out,"artifact.json"),fs.readFileSync(process.argv[1]));for(const entry of a.files){if(!entry||typeof entry.path!=="string"||typeof entry.content!=="string")throw new Error("invalid skill file entry");const t=safe(entry.path);fs.mkdirSync(path.dirname(t),{recursive:true});fs.writeFileSync(t,Buffer.from(entry.content,"base64"));if(entry.executable)fs.chmodSync(t,0o755);}}else if(a.manifest&&typeof a.manifest==="object"&&!Array.isArray(a.manifest)&&a.files&&typeof a.files==="object"&&!Array.isArray(a.files)){fs.writeFileSync(path.join(out,"manifest.json"),JSON.stringify(a.manifest));for(const [k,v] of Object.entries(a.files)){if(typeof v!=="string")throw new Error("invalid feature file entry: "+k);const t=safe(k);fs.mkdirSync(path.dirname(t),{recursive:true});fs.writeFileSync(t,Buffer.from(v,"utf8"));}}else if(a.files&&typeof a.files==="object"&&!Array.isArray(a.files)){for(const [k,v] of Object.entries(a.files)){if(typeof v!=="string")throw new Error("invalid platform file entry: "+k);const t=safe(k);fs.mkdirSync(path.dirname(t),{recursive:true});fs.writeFileSync(t,Buffer.from(v,"base64"));}}else{throw new Error("invalid component artifact envelope");}' "$ARTIFACT_FILE" ${destExpr}`,
        'else',
        '  verify_tar_safe "$ARTIFACT_FILE"',
        `  tar -xzf "$ARTIFACT_FILE" -C ${destExpr}`,
        'fi',
      )
    }
  }

  lines.push(
    'if [ ! -d "$TARGET_VERSION_DIR" ]; then',
    '  mv "$STAGING_DIR" "$TARGET_VERSION_DIR"',
    'else',
    '  rm -rf "$STAGING_DIR"',
    'fi',
    'VERSION_TMP="$ENDPOINT_DIR/current-version.tmp.$$"',
    'printf \'%s\\n\' "$PRODUCT_VERSION" > "$VERSION_TMP"',
    'mv "$VERSION_TMP" "$ENDPOINT_DIR/current-version"',
  )

  if (installCliWrapper) {
    lines.push(
      'BIN_DIR="$HOME/.local/bin"',
      'mkdir -p "$BIN_DIR"',
      `CLI_NAME=${posixSingleQuote(profilePaths.cliName)}`,
      'WRAPPER_TMP="$BIN_DIR/${CLI_NAME}.tmp.$$"',
      'cat > "$WRAPPER_TMP" <<\'ICODE_WRAPPER_EOF\'',
      '#!/bin/sh',
      `# icode-teams-remote-headless:${profilePaths.profile}${profilePaths.instance ? `:${profilePaths.instance}` : ''}`,
      'set -eu',
      `DEFAULT_ENDPOINT_ID=${posixSingleQuote(endpointId)}`,
      `CACHE_ROOT="${profilePaths.cacheRootExpr}"`,
      'ENDPOINT_ID="${ICODE_REMOTE_ENDPOINT_ID:-$DEFAULT_ENDPOINT_ID}"',
      'ENDPOINT_DIR="$CACHE_ROOT/endpoints/$ENDPOINT_ID"',
      'SOCK="${ICODE_REMOTE_SOCKET:-$ENDPOINT_DIR/core.sock}"',
      'if [ ! -S "$SOCK" ]; then',
      '  printf \'icode-teams remote core is not connected (socket missing: %s). Reconnect your desktop client.\\n\' "$SOCK" >&2',
      '  exit 1',
      'fi',
      'VER_FILE="$ENDPOINT_DIR/current-version"',
      'if [ ! -f "$VER_FILE" ]; then',
      '  printf \'icode-teams remote runtime version metadata missing: %s\\n\' "$VER_FILE" >&2',
      '  exit 1',
      'fi',
      'VER="$(tr -d \'\\r\\n\' < "$VER_FILE")"',
      'VER_DIR="$CACHE_ROOT/releases/versions/$VER"',
      'NODE_BIN="$VER_DIR/runtime/bin/node"',
      'if [ -f "$VER_DIR/components/client-cli/cli/index.js" ]; then',
      '  CLI_ENTRY="$VER_DIR/components/client-cli/cli/index.js"',
      'else',
      '  CLI_ENTRY="$VER_DIR/components/client-cli/index.js"',
      'fi',
      'if [ ! -x "$NODE_BIN" ] || [ ! -f "$CLI_ENTRY" ]; then',
      '  printf \'icode-teams remote CLI runtime incomplete under %s\\n\' "$VER_DIR" >&2',
      '  exit 1',
      'fi',
      'export ICODE_CLIENT_MODE="remote-headless"',
      `export ICODE_PROFILE=${posixSingleQuote(profilePaths.profile)}`,
      ...(profilePaths.instance ? [`export ICODE_INSTALL_INSTANCE=${posixSingleQuote(profilePaths.instance)}`] : []),
      'export ICODE_REMOTE_ENDPOINT_ID="$ENDPOINT_ID"',
      'export ICODE_REMOTE_SOCKET="$SOCK"',
      'export ICODE_REMOTE_CORE_SOCKET="$SOCK"',
      'if [ -z "${ICODE_LOCAL_CREDENTIAL:-}" ] && [ -f "$ENDPOINT_DIR/connection.token" ]; then',
      '  ICODE_LOCAL_CREDENTIAL="$(tr -d \'\\r\\n\' < "$ENDPOINT_DIR/connection.token")"',
      '  export ICODE_LOCAL_CREDENTIAL',
      'fi',
      'exec "$NODE_BIN" "$CLI_ENTRY" "$@"',
      'ICODE_WRAPPER_EOF',
      'chmod 755 "$WRAPPER_TMP"',
      'mv "$WRAPPER_TMP" "$BIN_DIR/$CLI_NAME"',
    )
  }

  lines.push('printf \'ICODE_REMOTE_INSTALL_OK:%s:%s\\n\' "$ENDPOINT_ID" "$PRODUCT_VERSION"')
  return `${lines.join('\n')}\n`
}

export function buildRemoteStartCoreScript(options: RemoteStartCoreScriptOptions): string {
  const endpointId = assertValidEndpointId(options.endpointId)
  const productVersion = assertValidVersion(options.productVersion)
  const mode = options.mode ?? 'stdio-bridge'
  const lockTimeoutSec = options.lockTimeoutSec ?? 30
  const profilePaths = resolveRemoteProfilePaths(options)

  const extraEnvLines: string[] = []
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new RemoteBootstrapError(`invalid remote environment variable name: ${key}`, 'INVALID_ENV_KEY')
      }
      extraEnvLines.push(`export ${key}=${posixSingleQuote(value)}`)
    }
  }

  const tokenLines: string[] = []
  if (options.connectionToken) {
    tokenLines.push(
      'TOKEN_TMP="$ENDPOINT_DIR/connection.token.tmp.$$"',
      `printf '%s' ${posixSingleQuote(options.connectionToken)} > "$TOKEN_TMP"`,
      'chmod 600 "$TOKEN_TMP"',
      'mv "$TOKEN_TMP" "$ENDPOINT_DIR/connection.token"',
      'export ICODE_REMOTE_CONNECTION_TOKEN_FILE="$ENDPOINT_DIR/connection.token"',
    )
  } else if (options.useExistingConnectionTokenFile) {
    tokenLines.push(
      'if [ ! -f "$ENDPOINT_DIR/connection.token" ]; then',
      '  printf \'MISSING_CONNECTION_TOKEN_FILE:%s\\n\' "$ENDPOINT_DIR/connection.token" >&2',
      '  exit 27',
      'fi',
      'chmod 600 "$ENDPOINT_DIR/connection.token"',
      'export ICODE_REMOTE_CONNECTION_TOKEN_FILE="$ENDPOINT_DIR/connection.token"',
    )
  }

  const lines: string[] = [
    'set -eu',
    'umask 077',
    ...buildPlatformGuardLines(),
    `ENDPOINT_ID=${posixSingleQuote(endpointId)}`,
    `PRODUCT_VERSION=${posixSingleQuote(productVersion)}`,
    `CACHE_ROOT="${profilePaths.cacheRootExpr}"`,
    'VER_DIR="$CACHE_ROOT/releases/versions/$PRODUCT_VERSION"',
    'ENDPOINT_DIR="$CACHE_ROOT/endpoints/$ENDPOINT_ID"',
    'DATA_DIR="$ENDPOINT_DIR/data"',
    'SOCKET_PATH="$ENDPOINT_DIR/core.sock"',
    'PID_FILE="$ENDPOINT_DIR/core.pid"',
    'NODE_BIN="$VER_DIR/runtime/bin/node"',
    'if [ -f "$VER_DIR/components/client-core/core/index.js" ]; then',
    '  CORE_ENTRY="$VER_DIR/components/client-core/core/index.js"',
    'else',
    '  CORE_ENTRY="$VER_DIR/components/client-core/index.js"',
    'fi',
    'if [ ! -x "$NODE_BIN" ] || [ ! -f "$CORE_ENTRY" ]; then',
    '  printf \'REMOTE_RUNTIME_NOT_INSTALLED:%s\\n\' "$VER_DIR" >&2',
    '  exit 27',
    'fi',
    'mkdir -p "$ENDPOINT_DIR" "$DATA_DIR"',
    'chmod 700 "$ENDPOINT_DIR" "$DATA_DIR"',
    ...buildAtomicLockLines(lockTimeoutSec),
    'if [ -f "$PID_FILE" ]; then',
    '  OLD_PID="$(tr -d \'\\r\\n\' < "$PID_FILE")"',
    '  OLD_VER=""',
    '  if [ -f "$ENDPOINT_DIR/running-version" ]; then',
    '    OLD_VER="$(tr -d \'\\r\\n\' < "$ENDPOINT_DIR/running-version")"',
    '  fi',
    ...(mode === 'stdio-bridge'
      ? [
          '  if [ -n "$OLD_PID" ] && [ "$OLD_PID" != "$$" ] && kill -0 "$OLD_PID" 2>/dev/null; then',
          '    kill -TERM "$OLD_PID" 2>/dev/null || true',
          '    WAIT_I=0',
          '    while kill -0 "$OLD_PID" 2>/dev/null && [ "$WAIT_I" -lt 10 ]; do',
          '      WAIT_I=$((WAIT_I + 1))',
          '      sleep 1',
          '    done',
          '    if kill -0 "$OLD_PID" 2>/dev/null; then',
          '      kill -KILL "$OLD_PID" 2>/dev/null || true',
          '      sleep 1',
          '    fi',
          '  fi',
        ]
      : [
          '  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null && [ "$OLD_VER" != "$PRODUCT_VERSION" ]; then',
          '    kill -TERM "$OLD_PID" 2>/dev/null || true',
          '    WAIT_I=0',
          '    while kill -0 "$OLD_PID" 2>/dev/null && [ "$WAIT_I" -lt 15 ]; do',
          '      WAIT_I=$((WAIT_I + 1))',
          '      sleep 1',
          '    done',
          '  fi',
        ]),
    'fi',
    'VER_TMP="$ENDPOINT_DIR/running-version.tmp.$$"',
    'printf \'%s\\n\' "$PRODUCT_VERSION" > "$VER_TMP"',
    'mv "$VER_TMP" "$ENDPOINT_DIR/running-version"',
    ...tokenLines,
    'export ICODE_CLIENT_MODE="remote-headless"',
    `export ICODE_PROFILE=${posixSingleQuote(profilePaths.profile)}`,
    ...(profilePaths.instance ? [`export ICODE_INSTALL_INSTANCE=${posixSingleQuote(profilePaths.instance)}`] : []),
    'export ICODE_REMOTE_ENDPOINT_ID="$ENDPOINT_ID"',
    'export ICODE_REMOTE_ENDPOINT_DIR="$ENDPOINT_DIR"',
    `export ICODE_REMOTE_CLI_PATH="$HOME/.local/bin/"${posixSingleQuote(profilePaths.cliName)}`,
    'export ICODE_REMOTE_SOCKET="$SOCKET_PATH"',
    'export ICODE_REMOTE_CORE_SOCKET="$SOCKET_PATH"',
    'export ICODE_DATA_DIR="$DATA_DIR"',
    'export ICODE_REMOTE_PRODUCT_VERSION="$PRODUCT_VERSION"',
    'export ICODE_REMOTE_COMPONENTS_DIR="$VER_DIR/components"',
    ...extraEnvLines,
    ...(mode === 'stdio-bridge'
      ? [
          'PID_TMP="$PID_FILE.tmp.$$"',
          'printf \'%s\\n\' "$$" > "$PID_TMP"',
          'mv "$PID_TMP" "$PID_FILE"',
        ]
      : []),
    'cleanup_lock',
    'LOCK_ACQUIRED=0',
    'umask 0077',
  ]

  if (mode === 'stdio-bridge') {
    lines.push('exec "$NODE_BIN" "$CORE_ENTRY" --headless-remote --stdio-mux --socket "$SOCKET_PATH" --data-dir "$DATA_DIR"')
  } else {
    lines.push(
      'nohup "$NODE_BIN" "$CORE_ENTRY" --headless-remote --socket "$SOCKET_PATH" --data-dir "$DATA_DIR" >> "$ENDPOINT_DIR/core.log" 2>&1 &',
      'NEW_PID="$!"',
      'PID_TMP="$PID_FILE.tmp.$$"',
      'printf \'%s\\n\' "$NEW_PID" > "$PID_TMP"',
      'mv "$PID_TMP" "$PID_FILE"',
      'printf \'ICODE_REMOTE_CORE_STARTED:%s:%s\\n\' "$ENDPOINT_ID" "$NEW_PID"',
    )
  }

  return `${lines.join('\n')}\n`
}

const MAX_USTAR_FILE_BYTES = 0o77777777777

export function buildRemoteArtifactBatchUploadScript(
  options: RemoteArtifactBatchUploadScriptOptions,
): string {
  if (!Array.isArray(options.artifacts) || options.artifacts.length === 0) {
    throw new RemoteBootstrapError('batch upload requires at least one artifact', 'INVALID_ARTIFACT_BATCH')
  }
  const profilePaths = resolveRemoteProfilePaths(options)
  const seen = new Set<string>()
  const validated: Array<{ sha256: string; size: number }> = []
  for (const entry of options.artifacts) {
    const sha256 = assertValidSha256(entry.sha256)
    if (seen.has(sha256)) {
      throw new RemoteBootstrapError(`duplicate artifact sha256 in upload batch: ${sha256}`, 'DUPLICATE_ARTIFACT_SHA256')
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > MAX_USTAR_FILE_BYTES) {
      throw new RemoteBootstrapError(`invalid artifact size for ${sha256}: ${String(entry.size)}`, 'INVALID_ARTIFACT_SIZE')
    }
    seen.add(sha256)
    validated.push({ sha256, size: entry.size })
  }

  const lines = [
    'set -eu',
    'umask 077',
    `DIR="${profilePaths.releasesDirExpr}"`,
    'mkdir -p "$DIR"',
    'STAGE_DIR="$DIR/.batch-upload.tmp.$$"',
    'cleanup_upload() {',
    '  rm -rf "$STAGE_DIR"',
    '  rm -f "$DIR"/*.tmp.$$',
    '}',
    'trap cleanup_upload EXIT',
    'trap \'cleanup_upload; exit 143\' TERM',
    'trap \'cleanup_upload; exit 130\' INT',
    'trap \'cleanup_upload; exit 129\' HUP',
    'mkdir -p "$STAGE_DIR"',
    'chmod 700 "$STAGE_DIR"',
    'tar -xf - -C "$STAGE_DIR"',
    ...buildSha256VerifyFunctionLines(),
    'verify_staged_artifact() {',
    '  EXPECTED_SHA="$1"',
    '  EXPECTED_SIZE="$2"',
    '  SRC="$STAGE_DIR/$EXPECTED_SHA"',
    '  if [ ! -f "$SRC" ] || [ -L "$SRC" ]; then',
    '    printf \'UPLOAD_ARTIFACT_MISSING:%s\\n\' "$EXPECTED_SHA" >&2',
    '    exit 31',
    '  fi',
    '  ACTUAL_SIZE="$(wc -c < "$SRC" | tr -d \'[:space:]\')"',
    '  if [ "$ACTUAL_SIZE" != "$EXPECTED_SIZE" ]; then',
    '    printf \'UPLOAD_SIZE_MISMATCH:%s:%s:%s\\n\' "$EXPECTED_SHA" "$EXPECTED_SIZE" "$ACTUAL_SIZE" >&2',
    '    exit 32',
    '  fi',
    '  verify_sha256 "$SRC" "$EXPECTED_SHA"',
    '  chmod 600 "$SRC"',
    '}',
    'commit_staged_artifact() {',
    '  EXPECTED_SHA="$1"',
    '  SRC="$STAGE_DIR/$EXPECTED_SHA"',
    '  TMP="$DIR/$EXPECTED_SHA.tmp.$$"',
    '  DST="$DIR/$EXPECTED_SHA"',
    '  mv "$SRC" "$TMP"',
    '  mv "$TMP" "$DST"',
    '}',
    ...validated.map((entry) => `verify_staged_artifact ${posixSingleQuote(entry.sha256)} ${posixSingleQuote(String(entry.size))}`),
    ...validated.map((entry) => `commit_staged_artifact ${posixSingleQuote(entry.sha256)}`),
  ]

  return `${lines.join('\n')}\n`
}
