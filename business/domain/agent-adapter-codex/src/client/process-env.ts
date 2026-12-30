// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { linuxCliSearchDirectories } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readWindowsPersistedEnvironment, resolveClientEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'

const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

export async function darwinCliSearchDirectories(environment: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const existing = (environment.PATH ?? '').split(delimiter).filter(Boolean)
  const discovered = (await linuxCliSearchDirectories(environment)).filter(dir => dir !== '/snap/bin')
  return [...new Set([...existing, '/opt/homebrew/bin', '/usr/local/bin', ...discovered])]
}

export async function extractCodexProviderEnvKeys(configRoot: string): Promise<string[]> {
  let raw: string
  try {
    raw = await readFile(join(resolve(configRoot), 'config.toml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const parsed = parseToml(raw) as Record<string, unknown>
  const keys = new Set<string>()
  const addKey = (candidate: unknown) => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (trimmed && VALID_ENV_KEY.test(trimmed)) keys.add(trimmed)
  }
  const providers = parsed.model_providers
  if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
    for (const entry of Object.values(providers as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const provider = entry as Record<string, unknown>
      addKey(provider.env_key)
      addKey(provider.bearer_token_env_var)
      const headers = provider.env_http_headers
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        for (const envName of Object.values(headers as Record<string, unknown>)) addKey(envName)
      }
    }
  }
  const defaultProvider = typeof parsed.model_provider === 'string' ? parsed.model_provider.trim() : ''
  if (!defaultProvider || defaultProvider === 'openai') {
    keys.add('OPENAI_API_KEY')
  }
  return [...keys]
}

function hasNonEmptyEnvKey(environment: NodeJS.ProcessEnv, targetKey: string): boolean {
  const upper = targetKey.toUpperCase()
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === upper && typeof value === 'string' && value.length > 0) return true
  }
  return false
}

export async function resolveCodexProviderWindowsEnv(
  configRoot: string,
  currentEnv: NodeJS.ProcessEnv,
  options: {
    platform?: NodeJS.Platform
    readWindowsPersisted?: typeof readWindowsPersistedEnvironment
  } = {},
): Promise<Record<string, string>> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return {}
  const declaredKeys = await extractCodexProviderEnvKeys(configRoot)
  const missingKeys = declaredKeys.filter(key => !hasNonEmptyEnvKey(currentEnv, key))
  if (missingKeys.length === 0) return {}
  const reader = options.readWindowsPersisted ?? readWindowsPersistedEnvironment
  const persisted = await reader(missingKeys)
  const resolved: Record<string, string> = {}
  for (const key of missingKeys) {
    const value = persisted[key]
    if (typeof value === 'string' && value.length > 0) resolved[key] = value
  }
  return resolved
}

export interface ResolveCodexProcessEnvOptions {
  platform?: NodeJS.Platform
  configRoot?: string
  readWindowsPersisted?: typeof readWindowsPersistedEnvironment
}

export async function resolveCodexProcessEnvironment(
  base?: NodeJS.ProcessEnv,
  platformOrOptions: NodeJS.Platform | ResolveCodexProcessEnvOptions = process.platform,
): Promise<NodeJS.ProcessEnv> {
  const options: ResolveCodexProcessEnvOptions = typeof platformOrOptions === 'string'
    ? { platform: platformOrOptions }
    : platformOrOptions
  const platform = options.platform ?? process.platform
  const environment = base ? { ...base } : await resolveClientEnvironment({ inherited: toolProcessEnvironment() })
  if (platform === 'win32' && options.configRoot) {
    const providerEnv = await resolveCodexProviderWindowsEnv(options.configRoot, environment, {
      platform,
      readWindowsPersisted: options.readWindowsPersisted,
    })
    return { ...environment, ...providerEnv }
  }
  if (platform !== 'darwin') return environment
  const directories = await darwinCliSearchDirectories(environment)
  return { ...environment, PATH: directories.join(delimiter) }
}
