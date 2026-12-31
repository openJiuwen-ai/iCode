// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  checkExternalPluginDirectory,
  type ExternalPluginCheckOptions,
  type ExternalPluginCheckResult,
} from '../../../engineering/architecture/external-plugin-guard.js'

export type { ExternalPluginCheckOptions, ExternalPluginCheckResult }

export async function checkPlugin(
  pluginDir: string,
  options: ExternalPluginCheckOptions = {},
): Promise<ExternalPluginCheckResult> {
  return checkExternalPluginDirectory(resolve(pluginDir), options)
}

export function formatCheckResult(result: ExternalPluginCheckResult, jsonOutput: boolean): string {
  if (jsonOutput) {
    return JSON.stringify(result, null, 2)
  }
  if (result.ok) {
    return `OK${result.pluginId ? ` (${result.pluginId})` : ''}: 0 violations`
  }
  const lines = result.violations.map(item => {
    const location = item.line !== undefined ? `${item.file}:${item.line}` : item.file
    return `[${item.rule}] ${location}: ${item.message}`
  })
  return `FAIL${result.pluginId ? ` (${result.pluginId})` : ''}: ${result.violations.length} violation(s)\n${lines.join('\n')}`
}

export async function runCheckCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      manifest: { type: 'string' },
      'source-kind': { type: 'string' },
      prefix: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  })
  const pluginDir = positionals[0] ?? (values.manifest ? dirname(resolve(values.manifest)) : '.')
  const sourceKind = values['source-kind']
  if (sourceKind !== undefined && sourceKind !== 'teams' && sourceKind !== 'third-party') {
    throw new Error(`invalid --source-kind: ${sourceKind}; expected 'teams' or 'third-party'`)
  }
  const result = await checkPlugin(pluginDir, {
    ...(sourceKind ? { sourceKind } : {}),
    ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
  })
  const output = formatCheckResult(result, Boolean(values.json))
  if (result.ok) {
    console.log(output)
    return 0
  }
  if (values.json) {
    console.log(output)
  } else {
    console.error(output)
  }
  return 1
}
