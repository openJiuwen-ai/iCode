// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
export interface McpImportForm {
  type: 'auto' | 'http' | 'npm' | 'pypi' | 'mcpb' | 'bundle'
  name: string
  description?: string
  config?: string
  serverName?: string
  url?: string
  packageName?: string
  packageVersion?: string
  runtime?: 'node' | 'python' | 'binary'
  entry?: string
  platform?: 'win32' | 'linux' | 'darwin'
  arch?: 'x64' | 'arm64'
  platforms?: Array<'win32' | 'linux' | 'darwin'>
  runtimeVersion?: string
  upstreamVersion?: string
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
}
export interface McpImportPreview {
  contractVersion: 1
  localId?: string
  token?: string
  form: McpImportForm
  definition: ConfigurationDefinition
  format: string
  fileCount: number
  bytes: number
  filePaths?: string[]
  notice?: string
  additionalBytes?: number
  requirements: string
  reviewedHash: string
  catalogRevision: string | null
}
export type McpImportCommand = { action: 'local.mcp.upload'; filePath: string; fileName: string }
  | { action: 'local.mcp.preview'; token?: string; localId?: string; expectedResourceRevision?: string; form: McpImportForm }
  | { action: 'local.mcp.confirm'; token?: string; localId?: string; form: McpImportForm; reviewedHash: string; expectedRevision: string | null; operationId: string }
  | { action: 'local.mcp.status'; operationId: string }
  | { action: 'local.mcp.reconcile'; pinId: string }
  | { action: 'local.mcp.abandon'; pinId: string; expectedKey: string; confirmedStopped: true; confirmedKeep: true }
  | { action: 'local.mcp.cleanup-plan'; installationId: string }
  | { action: 'local.mcp.installation-dates' }
  | { action: 'local.mcp.check-runtime'; localId: string; expectedInstallationId: string }
  | { action: 'local.mcp.reinstall'; localId: string; expectedRevision: string; expectedInstallationId: string }
  | { action: 'local.mcp.complete-acquisition'; localId: string; operationId: string }
  | { action: 'local.mcp.cleanup'; installationId: string; expectedKey: string }
