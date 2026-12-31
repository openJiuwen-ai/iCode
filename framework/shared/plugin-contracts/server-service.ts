// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ApiTokenRegistry } from './api-tokens.js'
import type { PluginExtensionRegistry } from './extensions.js'
import type { PluginObjectStorage } from './object-storage.js'

export interface BusinessPrincipal {
  subject: string
  credentialId?: string
}

export interface PluginQueryResult<Row = Record<string, unknown>> { rows: Row[]; rowCount: number | null }
export interface PluginDatabaseIdentity {
  readonly dialect: 'postgres' | 'mysql' | 'sqlite'
  readonly schema: string
}
export interface PluginDatabaseTransaction extends PluginDatabaseIdentity { query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PluginQueryResult<Row>> }
export interface PluginDatabase extends PluginDatabaseIdentity {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[], options?: { signal?: AbortSignal }): Promise<PluginQueryResult<Row>>
  transaction<T>(body: (transaction: PluginDatabaseTransaction) => Promise<T>, options?: { signal?: AbortSignal; readOnlySnapshot?: boolean }): Promise<T>
}

export interface ServerPluginGitHub { webhookSecret?: string; tokenEncryptionKey?: string; apiBase?: string }

export interface ServerPluginCodeHub { tokenEncryptionKey?: string; allowedHosts?: string[]; allowLoopbackInstance?: boolean }

export interface ServerPluginGitCode { tokenEncryptionKey?: string; apiBase?: string }

export interface ServerPluginScm { github?: ServerPluginGitHub; codehub?: ServerPluginCodeHub; gitcode?: ServerPluginGitCode }

export interface ServerPluginConfig { dataDir: string; database?: PluginDatabase; objectStorage?: PluginObjectStorage; github?: ServerPluginGitHub; scm?: ServerPluginScm; secrets?: Readonly<Record<string, string>>; initialization?: import('./dependency-initialization.js').DependencyInitializationConfig; hasPeerPlugin?(componentId: string): boolean; apiTokenRegistry?: ApiTokenRegistry; extensions?: PluginExtensionRegistry }

export type ManagementSnapshot = () => Promise<unknown>
export interface ServerAuthorization {
  credential?: string
  supportsCredentialId?: boolean
  componentId: string
  input: unknown
  caller?: PluginCaller
}

export interface PluginCaller { componentId: string }

export interface ServerWebhookRequest {
  method: 'GET' | 'POST'
  channel: string
  query: Record<string, string>
  headers: Record<string, string>
  body: string
}
export interface ServerWebhookResponse { status: number; headers?: Record<string, string>; body?: string }
