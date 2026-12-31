// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'

interface SingleInstanceCliSpec {
  command: string
  overrideEnvKeys: readonly string[]
  extraCandidates?: (environment: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string[]
}

function envValue(environment: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return environment[name]
  const values = Object.entries(environment)
    .filter(([key, value]) => key.toUpperCase() === name.toUpperCase() && value !== undefined)
    .map(([, value]) => value!)
  return values[0]
}

function hasAnyOverride(environment: NodeJS.ProcessEnv, keys: readonly string[], platform: NodeJS.Platform): boolean {
  return keys.some(key => {
    const value = envValue(environment, key, platform)
    return value !== undefined && value.trim().length > 0
  })
}

const SINGLE_INSTANCE_CLI_SPECS: Readonly<Record<string, SingleInstanceCliSpec>> = {
  opencode: {
    command: 'opencode',
    overrideEnvKeys: ['ICODE_OPENCODE_COMMAND'],
    extraCandidates: (environment, platform) => {
      if (platform !== 'linux') return []
      return [join(environment.HOME || homedir(), '.opencode', 'bin', 'opencode')]
    },
  },
  'claude-code': {
    command: 'claude',
    overrideEnvKeys: ['ICODE_CLAUDE_COMMAND'],
    extraCandidates: (environment, platform) => {
      if (platform !== 'win32') return []
      const paths: string[] = []
      const userProfile = envValue(environment, 'USERPROFILE', platform)?.trim()
      if (userProfile) {
        paths.push(join(userProfile, '.local', 'bin', 'claude.exe'))
        paths.push(join(userProfile, '.local', 'bin', 'claude.cmd'))
      }
      const appData = envValue(environment, 'APPDATA', platform)?.trim()
      if (appData) paths.push(join(appData, 'npm', 'claude.cmd'))
      return paths
    },
  },
  dsh: {
    command: 'dsh',
    overrideEnvKeys: ['ICODE_DSH_COMMAND'],
    extraCandidates: (environment, platform) => {
      const paths: string[] = []
      if (platform === 'win32') {
        const localAppData = envValue(environment, 'LOCALAPPDATA', platform)?.trim()
        if (localAppData) paths.push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
        const programFiles = envValue(environment, 'ProgramFiles', platform)?.trim()
        if (programFiles) paths.push(join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
      } else if (platform === 'darwin') {
        const home = envValue(environment, 'HOME', platform)?.trim()
        if (home) {
          paths.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
          paths.push(join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
        }
      }
      return paths
    },
  },
  agy: {
    command: 'agy',
    overrideEnvKeys: ['ICODE_AGY_COMMAND'],
  },
  pi: {
    command: 'pi',
    overrideEnvKeys: ['ICODE_PI_COMMAND', 'ICODE_PI_SCRIPT'],
  },
}

function isAbsentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function checkWindowsPathCandidates(command: string, environment: NodeJS.ProcessEnv): Promise<'found' | 'absent' | 'unknown'> {
  const names = (envValue(environment, 'PATHEXT', 'win32') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
    .map(ext => command + ext.toLowerCase())
  const dirs = (envValue(environment, 'PATH', 'win32') ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      try {
        const target = await realpath(candidate)
        if (!(await stat(target)).isFile()) return 'unknown'
        await access(target, constants.F_OK)
        return 'found'
      } catch (error) {
        if (isAbsentError(error)) continue
        return 'unknown'
      }
    }
  }
  return 'absent'
}

export async function isSingleInstanceCliAbsent(
  adapterId: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const spec = SINGLE_INSTANCE_CLI_SPECS[adapterId]
  if (!spec) return false
  if (hasAnyOverride(environment, spec.overrideEnvKeys, platform)) return false

  if (platform === 'win32') {
    const pathStatus = await checkWindowsPathCandidates(spec.command, environment)
    if (pathStatus !== 'absent') return false
  } else {
    try {
      await resolveCliEntry(spec.command, environment)
      return false
    } catch (error) {
      if (!isAbsentError(error)) return false
    }
  }

  for (const extra of spec.extraCandidates?.(environment, platform) ?? []) {
    try {
      const target = await realpath(extra)
      if (!(await stat(target)).isFile()) return false
      await access(target, platform === 'win32' ? constants.F_OK : constants.X_OK)
      return false
    } catch (error) {
      if (isAbsentError(error)) continue
      return false
    }
  }

  return true
}
