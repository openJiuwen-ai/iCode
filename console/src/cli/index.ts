#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CliRegistry, CliUsageError } from '../../../framework/shared/cli/cli-registry.js'
import { registerControlCommands } from './commands.js'

export function humanOutput(value: unknown): string {
  if (typeof value === 'string') return value.endsWith('\n') ? value : `${value}\n`
  if (Array.isArray(value)) return value.length ? value.map(item => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)).join('\n') + '\n' : 'No results.\n'
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key}: ${typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)}`).join('\n') + '\n'
  return `${String(value)}\n`
}

export async function runControlCli(argv: string[], configPath?: string): Promise<void> {
  const registry = new CliRegistry()
  await registerControlCommands(registry, configPath)
  const result = await registry.run(argv, 'icode-teams-control')
  process.stdout.write(result.json ? `${JSON.stringify(result.value, null, 2)}\n` : humanOutput(result.value))
  process.exitCode = result.exitCode
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await runControlCli(process.argv.slice(2)).catch(error => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${JSON.stringify({ error: message })}\n`)
    process.exitCode = error instanceof CliUsageError ? 2 : 1
  })
}
