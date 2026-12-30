// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  DirectoryBindingMatchResult,
  DomainAttributionResult,
  ProjectRead,
} from '../contract.js'
import { fail, repositoryIdentity } from '../shared/validation.js'
import { resolveGitEnvironment } from './repository.js'

const execute = promisify(execFile)

async function runGitOptional(
  directory: string,
  args: string[],
  env: Record<string, string>,
): Promise<string | null> {
  try {
    const { stdout } = await execute('git', ['-C', directory, ...args], {
      env,
      timeout: 3000,
      maxBuffer: 65536,
      windowsHide: true,
    })
    return stdout.trimEnd()
  } catch (cause) {
    const err = cause as { code?: number | string; syscall?: string; path?: string }
    if (err.code === 1 || err.code === 128) return null
    if (err.code === 'ENOENT' && (err.syscall === 'spawn git' || err.path === 'git')) return null
    throw cause
  }
}

function tryNormalizeRepoIdentity(raw: string): string | null {
  let candidate = raw.trim()
  if (!candidate) return null
  if (candidate.startsWith('https://') && URL.canParse(candidate)) {
    const url = new URL(candidate)
    url.username = ''
    url.password = ''
    candidate = url.href
  }
  try {
    return repositoryIdentity(candidate)
  } catch (error) {
    if ((error as { code?: string }).code === 'invalid-repository') return null
    throw error
  }
}

async function readLocalRepoIdentity(directory: string): Promise<string | null> {
  const env = await resolveGitEnvironment()
  const top = await runGitOptional(directory, ['rev-parse', '--show-toplevel'], env)
  if (!top) return null
  const topLevel = await realpath(top)
  const rawRemote = (await runGitOptional(topLevel, ['config', '--no-includes', '--get', 'remote.origin.url'], env))?.trim() || null
  return rawRemote ? tryNormalizeRepoIdentity(rawRemote) : null
}

export async function resolveLocalProjectAttribution(options: {
  cwd: string
  explicitProjectId?: string
  explicitDomainKey?: string
  matchBindings: (cwd: string) => Promise<DirectoryBindingMatchResult>
  listProjects: () => Promise<ProjectRead[]>
}): Promise<DomainAttributionResult> {
  if (typeof options.cwd !== 'string' || !isAbsolute(options.cwd)) {
    return fail(400, 'invalid-input', '工作目录 cwd 必须为绝对路径')
  }
  const resolvedCwd = resolve(options.cwd)
  let canonicalCwd = resolvedCwd
  let cwdExists = true
  try {
    canonicalCwd = await realpath(resolvedCwd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      cwdExists = false
    } else {
      throw error
    }
  }

  const repoIdentity = cwdExists ? (await readLocalRepoIdentity(canonicalCwd)) ?? undefined : undefined

  const visibleProjects = await options.listProjects()
  const projectsById = new Map<string, ProjectRead>(visibleProjects.map(item => [item.project.projectId, item]))
  const memberProjects = visibleProjects.filter(
    entry => (entry as ProjectRead & { access?: 'member' | 'public' }).access !== 'public',
  )
  const memberProjectsById = new Map<string, ProjectRead>(
    memberProjects.map(item => [item.project.projectId, item]),
  )

  let matchedProjectId: string | null = null

  if (options.explicitProjectId) {
    if (!projectsById.has(options.explicitProjectId)) {
      return {
        contractVersion: 1,
        matched: false,
        projectId: null,
        domainKey: null,
        attributionSource: 'unbound',
        ...(repoIdentity ? { repoIdentity } : {}),
        reason: `显式指定的项目 ${options.explicitProjectId} 不存在或当前账号无权访问`,
      }
    }
    matchedProjectId = options.explicitProjectId
  } else {
    const bindingResult = await options.matchBindings(canonicalCwd)
    const visibleMatches = bindingResult.matches.filter(m => memberProjectsById.has(m.project.projectId))
    if (visibleMatches.length === 1) {
      matchedProjectId = visibleMatches[0]!.project.projectId
    } else if (visibleMatches.length > 1 && repoIdentity) {
      const narrowed = visibleMatches.filter(candidate => {
        const proj = memberProjectsById.get(candidate.project.projectId)!
        return proj.project.repositories.some(r => r.identity === repoIdentity)
      })
      if (narrowed.length === 1) {
        matchedProjectId = narrowed[0]!.project.projectId
      }
    }

    if (!matchedProjectId && repoIdentity) {
      const repoMatchedProjectIds = new Set<string>()
      for (const entry of memberProjects) {
        if (entry.project.repositories.some(r => r.identity === repoIdentity)) {
          repoMatchedProjectIds.add(entry.project.projectId)
        }
      }
      if (repoMatchedProjectIds.size === 1) {
        matchedProjectId = [...repoMatchedProjectIds][0]!
      } else if (repoMatchedProjectIds.size > 1) {
        return {
          contractVersion: 1,
          matched: false,
          projectId: null,
          domainKey: null,
          attributionSource: 'unbound',
          repoIdentity,
          reason: `当前仓库 ${repoIdentity} 同时匹配多个可见项目，请显式指定 projectId`,
        }
      }
    }

    if (!matchedProjectId) {
      return {
        contractVersion: 1,
        matched: false,
        projectId: null,
        domainKey: null,
        attributionSource: 'unbound',
        ...(repoIdentity ? { repoIdentity } : {}),
        reason: visibleMatches.length > 1
          ? '当前目录匹配多个已绑定项目，请显式指定 projectId'
          : '当前目录未绑定到任何可见项目，且未匹配到任何项目仓库',
      }
    }
  }

  if (options.explicitDomainKey) {
    return {
      contractVersion: 1,
      matched: true,
      projectId: matchedProjectId,
      domainKey: options.explicitDomainKey,
      attributionSource: 'explicit',
      ...(repoIdentity ? { repoIdentity } : {}),
      reason: `使用显式指定的领域 ${options.explicitDomainKey}`,
    }
  }

  return {
    contractVersion: 1,
    matched: true,
    projectId: matchedProjectId,
    domainKey: null,
    attributionSource: 'project-fallback',
    ...(repoIdentity ? { repoIdentity } : {}),
    reason: '已归属到项目级',
  }
}
