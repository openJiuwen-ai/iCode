// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CliCommandDefinition } from '../cli/cli.js'

export interface PluginCliActionDocumentation {
  summary: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  examples: Array<{ description: string; values: Record<string, unknown> }>
  errors: Record<string, string>
}
export interface PluginCliDocumentation extends PluginCliActionDocumentation {
  actions?: Record<string, PluginCliActionDocumentation>
}

export interface PluginCliOutput {
  kind: 'table' | 'record' | 'text' | 'raw'
  path?: string
  columns?: string[]
  metadata?: string[]
  actions?: Record<string, PluginCliOutput>
}

export interface PluginCliContribution {
  id: string
  definition: CliCommandDefinition
  action: string
  effect: 'read' | 'write'
  requiresRevision?: boolean
  inputContract: string
  outputContract: string
  documentation?: PluginCliDocumentation
  output?: PluginCliOutput
}
export interface PluginCliCommand extends PluginCliContribution { componentId: string; componentVersion: string }

export interface PluginCliBinding { componentId: string; reference: unknown }
export interface PluginCliGrant {
  componentId: string
  commandId: string
  actions?: string[]
  inputContract?: string
  outputContract?: string
  fixedValues?: Record<string, string | number | boolean>
}
export interface PluginCliScope {
  contractVersion: 1
  revision: string
  mode?: 'default-context' | 'restricted'
  defaultValues?: Record<string, string | number | boolean>
  commands: PluginCliGrant[]
}
export const pluginCliBindingHeader = 'x-icode-cli-binding'

export type PluginCliResult =
  | { status: 'ok'; value: unknown }
  | { status: 'rejected' | 'unknown'; error: { code: 'permission-denied' | 'invalid-input' | 'not-found' | 'revision-conflict' | 'unsupported' | 'result-unknown' | 'allocation-conflict'; message: string; details?: Record<string, unknown> } }
