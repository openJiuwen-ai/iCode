// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PackageBuildContext } from './context.js'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { pipeline } from 'node:stream/promises'
import fetchArtifact from 'make-fetch-happen'
import { extract } from 'tar'

const goVersion = 'go1.27.1'
const goArchives: Record<string, string> = {
  'linux-amd64.tar.gz': '63d339f0da5ab53635a56f2490a7984dfe12dfcff22ad749f63edaf590168445',
  'linux-arm64.tar.gz': '3450b45a3f9ee8568792736a5c5e70a1f2e9b36c35a8f74958c03e51d7d92bec',
  'darwin-amd64.tar.gz': '8f8f52c6649542cf027bbc9b9c68d1ec042f9f34808a40413f0b8b3f66f3caa4',
  'darwin-arm64.tar.gz': 'ee215d57e0ec269c60cc9ceca68e6bda321ba9ee5afe24f4b0988703c2d87d12',
  'windows-amd64.zip': 'a3911b5e0e1b1053f25ed0675f4c1c6aad1e2bfcf253df2b9be4caabd2edd95d',
  'windows-arm64.zip': '13b69b87bb0e83f96bc68560a8cace7f0343b1e03469f1110ea18d17e3234069',
}

const runners = [
  { goos: 'linux', goarch: 'amd64', directory: 'linux-x64', source: 'linux-process-runner.go', file: 'process-runner' },
  { goos: 'linux', goarch: 'arm64', directory: 'linux-arm64', source: 'linux-process-runner.go', file: 'process-runner' },
  { goos: 'windows', goarch: 'amd64', directory: 'win32-x64', source: 'windows-control-pipe.go', file: 'control-pipe.exe' },
  { goos: 'darwin', goarch: 'arm64', directory: 'darwin-arm64/ProcessRunner.app/Contents/MacOS', source: 'darwin-process-runner.go', file: 'process-runner' },
  { goos: 'darwin', goarch: 'amd64', directory: 'darwin-x64/ProcessRunner.app/Contents/MacOS', source: 'darwin-process-runner.go', file: 'process-runner' },
]

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[name]?.trim()
  if (direct) return direct
  if (platform !== 'win32') return undefined
  const expected = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === expected && value?.trim()) return value.trim()
  }
  return undefined
}

export function goToolchainCachePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDirectory?: string,
): string {
  const path = platform === 'win32' ? win32 : posix
  const explicit = envValue(env, 'ICODE_GO_TOOLCHAIN_CACHE', platform)
  if (explicit) return path.resolve(explicit)
  const runnerToolCache = envValue(env, 'RUNNER_TOOL_CACHE', platform)
  if (runnerToolCache) return path.resolve(runnerToolCache, 'icode-teams-go')
  const xdgCacheHome = envValue(env, 'XDG_CACHE_HOME', platform)
  if (xdgCacheHome) return path.resolve(xdgCacheHome, 'icode-teams', 'teams-go')
  if (platform === 'win32') {
    const localAppData = envValue(env, 'LOCALAPPDATA', platform)
    if (localAppData) return path.resolve(localAppData, 'icode-teams', 'teams-go')
  }
  const home = (homeDirectory !== undefined
    ? homeDirectory
    : envValue(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? homedir()).trim()
  if (!home) throw new Error('Cannot resolve Go toolchain cache directory: set ICODE_GO_TOOLCHAIN_CACHE')
  if (platform === 'win32') return path.resolve(home, 'AppData', 'Local', 'icode-teams', 'teams-go')
  if (platform === 'darwin') return path.resolve(home, 'Library', 'Caches', 'icode-teams', 'teams-go')
  return path.resolve(home, '.cache', 'icode-teams', 'teams-go')
}

export async function buildClientProcessRunners(
  context: PackageBuildContext,
  options?: { outputRoot?: string; onlyCurrentHostLinux?: boolean; onlyWindowsControlPipe?: boolean },
) {
  const outputRoot = options?.outputRoot ?? 'dist'
  const hostArch = process.arch === 'x64' ? 'amd64' : process.arch
  const selectedRunners = options?.onlyWindowsControlPipe
    ? runners.filter(item => item.goos === 'windows' && item.goarch === 'amd64' && item.file === 'control-pipe.exe')
    : options?.onlyCurrentHostLinux
      ? runners.filter(item => item.goos === 'linux' && item.goarch === hostArch)
      : runners
  const builds = context.has('client-installer')
    ? selectedRunners.map(item => ({ ...item, directory: join('deploy', item.directory), source: join('framework/client/installation/src/native', item.source) }))
    : []
  if (context.has('client-core') && !options?.onlyCurrentHostLinux && !options?.onlyWindowsControlPipe) builds.push({
    goos: 'windows', goarch: 'amd64', directory: 'core',
    source: 'framework/shared/plugin-isolation/windows-usage.go', file: 'windows-usage.exe',
  })
  if (!builds.length) return
  const windows = process.platform === 'win32'
  const platform = windows ? 'windows' : process.platform
  const architecture = process.arch === 'x64' ? 'amd64' : process.arch
  const archive = platform + '-' + architecture + (windows ? '.zip' : '.tar.gz')
  const digest = goArchives[archive]
  if (!digest) throw new Error(`unsupported build host for Teams process runners: ${platform}-${architecture}`)
  const temporary = await mkdtemp(join(tmpdir(), 'teams-go-build-'))
  try {
    const filename = goVersion + '.' + archive
    const download = await fetchArtifact('https://go.dev/dl/' + filename, {
      cache: 'force-cache',
      cachePath: goToolchainCachePath(),
      integrity: 'sha256-' + Buffer.from(digest, 'hex').toString('base64'),
      compress: false,
      timeout: 120_000,
      retry: { retries: 1 },
    })
    if (download.status !== 200) throw new Error(`Go toolchain download failed for ${filename} (${download.status})`)
    const archivePath = join(temporary, filename)
    await pipeline(download.body, createWriteStream(archivePath, { flags: 'wx' }))
    const checksum = createHash('sha256')
    for await (const chunk of createReadStream(archivePath)) checksum.update(chunk)
    if (checksum.digest('hex') !== digest) throw new Error(`Go toolchain checksum mismatch for ${filename}`)
    if (windows) execFileSync('tar.exe', ['-xf', archivePath, '-C', temporary], { stdio: 'inherit' })
    else await extract({ file: archivePath, cwd: temporary, preservePaths: false, strict: true, codecs: [] })

    const goRoot = join(temporary, 'go')
    const go = join(goRoot, 'bin', windows ? 'go.exe' : 'go')
    const exec = promisify(execFile)
    await mkdir(outputRoot, { recursive: true })
    await Promise.all(builds.map(async ({ goos, goarch, directory, source, file }) => {
      const targetDir = join(outputRoot, directory)
      await mkdir(targetDir, { recursive: true })
      await exec(go, ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=',
        '-o', join(targetDir, file), source], {
        env: { ...process.env, GOROOT: goRoot, GOTOOLCHAIN: 'local', GOENV: 'off', GOFLAGS: '', GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' },
      })
    }))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
