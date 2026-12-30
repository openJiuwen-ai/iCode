// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface OfflineRegistryConfigOptions {
  dataDir?: string
  pluginsDir?: string
  htpasswdPath?: string
  listen?: string
  publicUrl?: string
  maxBodySizeMb?: number
  publicationEnvironment?: 'test' | 'main' | string
  trustedGithubIds?: string | readonly string[]
  promotionGithubIds?: string | readonly string[]
  controlUrl?: string
  logLevel?: string
  maxUsers?: number
}

export interface OfflineRegistryVerdaccioConfig {
  storage: string
  store: { 'teams-local-storage': Record<string, never> }
  auth: {
    htpasswd: {
      file: string
      max_users: number
    }
  }
  uplinks: Record<string, never>
  web: { enable: boolean }
  plugins: string
  middlewares: {
    audit: { enabled: boolean }
    'teams-publish-guard': { enabled: boolean }
  }
  teams_disable_oidc_guard: boolean
  teams_publication_environment: 'test' | 'main'
  teams_trusted_github_ids: string[]
  teams_promotion_github_ids: string[]
  teams_control_url?: string
  url_prefix?: string
  packages: Record<string, { access: string | string[]; publish: string | string[]; unpublish: string[] }>
  server: { keepAliveTimeout: number }
  max_body_size: string
  listen: string
  log: { type: string; format: string; level: string }
}

export interface BuiltOfflineRegistryConfig {
  config: OfflineRegistryVerdaccioConfig
  publicUrl: string
  listenHost: string
  listenPort: number
  htpasswdPath: string
}

export function normalizePublicUrl(rawUrl: string): string
export function parseListenAddress(rawListen: string): { host: string; port: number; listen: string }
export function parseGithubIdList(rawValue: string | readonly string[], label: string): string[]
export function buildOfflineRegistryConfig(options?: OfflineRegistryConfigOptions): BuiltOfflineRegistryConfig
export function atomicWriteFile(filePath: string, content: string | Buffer, mode?: number): Promise<void>
export function waitForRegistryContract(
  registryUrl: string,
  options?: {
    timeoutMs?: number
    intervalMs?: number
    fetchImpl?: typeof fetch
    isAlive?: () => boolean
  },
): Promise<Record<string, unknown>>
export function initLocalPublisherToken(options: {
  registryUrl: string
  tokenFile: string
  username?: string
  password?: string
  force?: boolean
  fetchImpl?: typeof fetch
}): Promise<{ username: string; tokenFile: string; token: string }>
export function runCli(argv?: string[], env?: NodeJS.ProcessEnv): Promise<number>
