// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface RemoteIdentityChangeEvent {
  reason: 'login' | 'logout' | 'switch' | 'disconnected' | 'reconnected'
  userId?: string
  username?: string
}

export interface RemoteDelegationBridge {
  readonly endpointId: string
  readonly mode: 'remote-headless'
  callAccount(input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
  callAuth(input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
  onIdentityChanged?(listener: (event: RemoteIdentityChangeEvent) => void): () => void
}

export interface RemoteDesktopTerminalOption {
  id: string
  name: string
}

export interface RemoteDesktopTerminalList {
  platform: string
  terminals: RemoteDesktopTerminalOption[]
  selectedTerminal?: string
  terminalError?: string
}

export interface RemoteDesktopLaunchRequest {
  cwd: string
  command: string
  args: string[]
  env?: Record<string, string>
  toolName?: string
  terminal?: string
}

export const sharedRemoteToolKeys = [
  'PATH', 'NVM_DIR', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
] as const

export interface RemoteToolEnvironment {
  generation: number
  attempt: number
  state: 'ready' | 'failed' | 'unsupported'
  shell?: 'bash' | 'zsh'
  failure?: 'timeout' | 'invalid' | 'startup'
  values: Readonly<Record<string, string>>
}

export interface RemoteDesktopCapabilities {
  toolEnvironment?(refresh?: boolean): Promise<RemoteToolEnvironment>
  readonly endpointId: string
  listTerminals(): Promise<RemoteDesktopTerminalList>
  selectTerminal(terminalId: string): Promise<void>
  launchTerminal(request: RemoteDesktopLaunchRequest): Promise<{ launched: boolean; commandLine?: string; message?: string }>
  chooseDirectory(initialPath?: string): Promise<string | undefined>
  openUrl?(url: string): Promise<void>
  notify?(title: string, body?: string): Promise<void>
}

const ACTIVE_REMOTE_DESKTOP_SYMBOL = Symbol.for('icode.teams.activeRemoteDesktop')

export function getActiveRemoteDesktop(): RemoteDesktopCapabilities | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[ACTIVE_REMOTE_DESKTOP_SYMBOL] as RemoteDesktopCapabilities | undefined
}

export function setActiveRemoteDesktop(desktop: RemoteDesktopCapabilities | undefined): void {
  const host = globalThis as Record<PropertyKey, unknown>
  if (desktop) host[ACTIVE_REMOTE_DESKTOP_SYMBOL] = desktop
  else delete host[ACTIVE_REMOTE_DESKTOP_SYMBOL]
}
