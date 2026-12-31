// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir, lstat, rm } from 'node:fs/promises'
import { join, resolve, isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import type { EnvironmentPlugins } from '../../../../operations/applications/deployment/contracts/environment-plugins.js'

export const acceptanceRegistry = 'http://127.0.0.1:18749/'
export const acceptanceIntakeRequest = { values: { 'features.feishuCollection': false, 'features.refinement': false } } as const

export function acceptancePlugins(): EnvironmentPlugins {
  return {
    disabled: [],
    config: {},
  }
}
export function pinnedCommit(value: string): string {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('acceptance requires a complete immutable commit SHA')
  return value
}
export async function acceptanceHarnessCommit(): Promise<string> {
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
    cwd: import.meta.dirname, encoding: 'utf8', timeout: 10_000,
  })
  return pinnedCommit(stdout.trim())
}

export function verifyOwnerGraphPublication(transport: {
  schema: number; sourceCommit: string; productCommit: string
  producer: { run: string; attempt: string; harness: string }
  scenario: { id: string; ref: string; components: unknown[] }
}, sourceCommit: string, env: NodeJS.ProcessEnv = process.env) {
  if (transport?.schema !== 1 || transport.sourceCommit !== pinnedCommit(sourceCommit)
    || transport.productCommit !== pinnedCommit(env.TARGET_COMMIT!)
    || transport.producer?.harness !== pinnedCommit(env.GITHUB_SHA!)
    || !env.GITHUB_RUN_ID || transport.producer.run !== env.GITHUB_RUN_ID
    || !env.GITHUB_RUN_ATTEMPT || transport.producer.attempt !== env.GITHUB_RUN_ATTEMPT
    || transport.scenario?.id !== 'ee04-ee05' || transport.scenario.ref !== 'acceptance/owner-graph'
    || !Array.isArray(transport.scenario.components) || !transport.scenario.components.length) {
    throw new Error('Owner graph publication is not bound to this checkout, workflow and product target')
  }
}

export function consecutiveSources(baseline: string, target: string): void {
  pinnedCommit(baseline); pinnedCommit(target)
  if (baseline === target) throw new Error('consecutive acceptance requires two different source commits')
}
export function requireDisposableRunner(environment = process.env): void {
  if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('release acceptance requires a disposable GitHub-hosted VM; never run system installation on a workstation or shared runner')
  }
}
type RunnerVerifier = (command: string, args: string[], options: {
  env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number;
}) => Promise<unknown>

export async function requireClientRunner(environment = process.env, platform: NodeJS.Platform = process.platform,
  verify: RunnerVerifier = promisify(execFile)): Promise<void> {
  if (platform !== 'win32') {
    requireDisposableRunner(environment)
    return
  }
  if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'self-hosted'
    || environment.RUNNER_OS !== 'Windows' || environment.RUNNER_ARCH !== 'X64'
    || ['GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB', 'GITHUB_SHA',
      'RUNNER_NAME', 'ICODE_RUNNER_ENVIRONMENT', 'ICODE_WINDOWS_JOB_RECEIPT']
      .some(key => !environment[key]?.trim())) {
    throw new Error('Windows client acceptance requires a bound qualified exclusive runner job')
  }
  await verify('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    resolve('engineering/ci/self-hosted/windows-job.ps1'), '-Operation', 'Verify', '-NativeInstall',
    '-Receipt', environment.ICODE_WINDOWS_JOB_RECEIPT!], { env: environment, timeout: 30_000, maxBuffer: 1024 * 1024 })
}

export async function treeDigests(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const path = join(root, name), info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error('acceptance transport cannot contain symbolic links')
    if (info.isDirectory()) continue
    if (!info.isFile()) throw new Error('acceptance transport must contain regular files')
    result[name.replaceAll('\\', '/')] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return result
}

export async function cleanupNativeClientRegistries(work: string): Promise<void> {
  if (!work || !isAbsolute(work)) throw new Error('native registry cleanup requires its absolute owned work directory')
  const results = await Promise.allSettled(['fresh', 'upgrade'].map(async phase => {
    const parent = join(work, phase)
    let owner
    try { owner = await lstat(parent) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (!owner.isDirectory() || owner.isSymbolicLink()) throw new Error('native registry cleanup refused an unexpected phase directory')
    const directory = join(parent, 'registry-copy')
    let entry
    try { entry = await lstat(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('native registry cleanup refused an unexpected storage entry')
    await rm(directory, { recursive: true })
  }))
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (failures.length) throw new AggregateError(failures, 'native registry storage cleanup failed')
}
