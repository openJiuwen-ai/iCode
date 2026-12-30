// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCliValues } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'

const errors: Record<string, string> = {
  'invalid-input': 'A CLI parameter or stored client configuration file is invalid.',
  'result-unknown': 'Unable to read the local client configuration state.',
}

export const clientConfigCliContributions: PluginCliContribution[] = [
  {
    id: 'client-config-read',
    action: 'client-config-cli.read',
    effect: 'read',
    inputContract: 'client-configuration.read.input.v1',
    outputContract: 'client-configuration.read.result.v1',
    definition: {
      path: ['client-config', 'read'],
      description: 'Read current saved client environment configuration and revision (read-only; saving requires a local browser session)',
      options: [],
    },
    output: { kind: 'record' },
    documentation: {
      summary: 'Read current saved client environment configuration and revision',
      inputSchema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      outputSchema: {
        description: 'An ok value is ClientConfigurationState { revision, saved?: { serverUrl, businessUrl } }.',
        type: 'object',
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: { type: 'object' },
          error: { type: 'object' },
        },
        required: ['status'],
      },
      examples: [{ description: 'Read current client configuration', values: {} }],
      errors,
    },
  },
]

const readContribution = clientConfigCliContributions[0]!

export async function executeClientConfigCli(
  input: unknown,
  readState: () => Promise<unknown>,
): Promise<PluginCliResult> {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid client-config CLI request')
    const envelope = input as { action?: unknown; values?: unknown }
    if (Object.keys(envelope).sort().join(',') !== 'action,values' || envelope.action !== readContribution.action) {
      throw new Error('Unknown client-config CLI action')
    }
    checkedCliValues(readContribution.definition, envelope.values)
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid input' } }
  }
  try {
    return { status: 'ok', value: await readState() }
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'Failed to read client configuration'
    return { status: 'unknown', error: { code: 'result-unknown', message } }
  }
}
