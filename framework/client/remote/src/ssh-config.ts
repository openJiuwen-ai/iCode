// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RemoteSshHostCandidate } from '../../../shared/remote-tunnel/contracts/tunnel.js'

export interface SshConfigPathOptions {
  homeDir?: string
  platform?: NodeJS.Platform
}

export function defaultSshConfigPath(options: SshConfigPathOptions = {}): string {
  const home = options.homeDir ?? homedir()
  return join(home, '.ssh', 'config')
}

function stripInlineComment(line: string): string {
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === '#' && !inQuotes) {
      return line.slice(0, i)
    }
  }
  return line
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function splitDirective(line: string): [string, string] | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/.exec(trimmed)
  if (!match) return null
  const key = match[1]!.toLowerCase()
  const rawValue = match[2]!.trim()
  if (!rawValue) return null
  return [key, rawValue]
}

function tokenizeHostPatterns(rawValue: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i]!
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (!inQuotes && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return tokens
}

function isWildcardOrNegatedPattern(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?') || pattern.startsWith('!')
}

export function parseSshConfig(content: string): RemoteSshHostCandidate[] {
  const candidatesByAlias = new Map<string, RemoteSshHostCandidate>()
  let activeTargets: RemoteSshHostCandidate[] = []

  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const clean = stripInlineComment(rawLine).trim()
    if (!clean) continue
    const directive = splitDirective(clean)
    if (!directive) continue
    const [key, rawValue] = directive

    if (key === 'match') {
      activeTargets = []
      continue
    }

    if (key === 'host') {
      const patterns = tokenizeHostPatterns(rawValue)
      const nextTargets: RemoteSshHostCandidate[] = []
      for (const pattern of patterns) {
        if (!pattern || isWildcardOrNegatedPattern(pattern)) continue
        let candidate = candidatesByAlias.get(pattern)
        if (!candidate) {
          candidate = { alias: pattern }
          candidatesByAlias.set(pattern, candidate)
        }
        nextTargets.push(candidate)
      }
      activeTargets = nextTargets
      continue
    }

    if (activeTargets.length === 0) continue

    const value = unquote(rawValue)
    if (!value) continue

    for (const candidate of activeTargets) {
      switch (key) {
        case 'hostname':
          if (candidate.hostName === undefined) candidate.hostName = value
          break
        case 'user':
          if (candidate.user === undefined) candidate.user = value
          break
        case 'port': {
          if (candidate.port === undefined && /^\d+$/.test(value)) {
            const parsedPort = Number(value)
            if (Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
              candidate.port = parsedPort
            }
          }
          break
        }
        case 'identityfile':
          if (candidate.identityFile === undefined) candidate.identityFile = value
          break
        case 'proxyjump':
          if (candidate.proxyJump === undefined && value.toLowerCase() !== 'none') {
            candidate.proxyJump = value
          }
          break
        default:
          break
      }
    }
  }

  return [...candidatesByAlias.values()]
}

export async function readSshConfigCandidates(configPath = defaultSshConfigPath()): Promise<RemoteSshHostCandidate[]> {
  let content: string
  try {
    content = await readFile(configPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
  return parseSshConfig(content)
}
