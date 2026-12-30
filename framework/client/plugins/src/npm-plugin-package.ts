// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { atomicRemoveIfPresent, cleanupStagingPath } from '../../../shared/atomic-file/atomic-file.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'

const run = promisify(execFile)
const packageName = /^@(?:teams-user|teams-group)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/[a-z0-9][a-z0-9._-]*$/
const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

export function checkedNpmPluginPackage(value: unknown, expectedName: string, expectedVersion: string): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid npm plugin package')
  const metadata = value as Record<string, unknown>
  if (typeof expectedName !== 'string' || !packageName.test(expectedName) || typeof expectedVersion !== 'string' || !versionPattern.test(expectedVersion)
    || metadata.name !== expectedName || metadata.version !== expectedVersion) throw new Error('npm plugin package identity mismatch')
  const pointer = metadata.icodeTeams
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)
    || Object.keys(pointer).length !== 1 || typeof (pointer as { manifest?: unknown }).manifest !== 'string') throw new Error('npm plugin manifest pointer is required')
  const path = (pointer as { manifest: string }).manifest
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('invalid npm plugin manifest path')
  return path
}

export interface NpmPluginInstallation {
  workspace: string
  directory: string
  bundleDirectory: string
  manifest: FeatureBundleManifest
  packageName: string
  version: string
}

export async function publishNpmPlugin(bytes: Buffer, registry: string, token: string): Promise<{ name: string; version: string }> {
  if (!bytes.length || bytes.length > 200 * 1024 * 1024 || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('invalid npm plugin publication')
  const source = new URL(registry)
  if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.search || source.hash
    || source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)) throw new Error('invalid npm plugin registry')
  const { readTarTextFile } = await import('../../../shared/archive/safe-tar.js')
  const { publish } = await import('libnpmpublish')
  const metadata = JSON.parse(await readTarTextFile(bytes, 'package', 'package.json', 2 * 1024 * 1024))
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('invalid npm plugin package')
  checkedNpmPluginPackage(metadata, metadata.name, metadata.version)
  const authKey = `${source.href.replace(/^https?:/, '').replace(/\/?$/, '/')}:_authToken`
  await publish(metadata, bytes, { registry: source.href, [authKey]: token, access: 'public' })
  return { name: metadata.name, version: metadata.version }
}

export async function npmPluginVersions(name: string, registry: string, token: string): Promise<Array<{
  version: string; description: string; releaseNotes: string; engines?: Record<string, string>; os?: string[]; cpu?: string[]
}>> {
  if (!packageName.test(name) || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('invalid npm plugin metadata request')
  const source = new URL(registry)
  if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.search || source.hash
    || source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)) throw new Error('invalid npm plugin registry')
  const response = await fetch(new URL(name.replace('/', '%2f'), source.href.endsWith('/') ? source.href : source.href + '/'), {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  })
  if (!response.ok || !response.body) throw new Error(`npm plugin metadata request failed (${response.status})`)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new Error('npm plugin metadata exceeds 2 MiB')
    chunks.push(Buffer.from(chunk))
  }
  const metadata = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as { name?: string; versions?: Record<string, Record<string, unknown>> }
  if (metadata.name !== name || !metadata.versions || typeof metadata.versions !== 'object') throw new Error('npm plugin metadata has a different identity')
  return Object.entries(metadata.versions).filter(([version, info]) => versionPattern.test(version) && info?.version === version && info?.name === name)
    .map(([version, info]) => {
      const details = info.icodeTeams as { releaseNotes?: unknown } | undefined
      return { version, description: typeof info.description === 'string' ? info.description.slice(0, 2048) : '',
        releaseNotes: typeof details?.releaseNotes === 'string' ? details.releaseNotes.slice(0, 4096) : '',
        ...(info.engines && typeof info.engines === 'object' ? { engines: info.engines as Record<string, string> } : {}),
        ...(Array.isArray(info.os) ? { os: info.os as string[] } : {}), ...(Array.isArray(info.cpu) ? { cpu: info.cpu as string[] } : {}) }
    })
}

export async function prepareNpmPlugin(input: {
  name: string; version: string; registry: string; root: string; pnpm: string; token: string
}): Promise<NpmPluginInstallation> {
  if (!packageName.test(input.name) || !versionPattern.test(input.version)) throw new Error('invalid npm plugin identity')
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.token)) throw new Error('business account token is required for plugin acquisition')
  const source = new URL(input.registry)
  if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.hash || source.search) throw new Error('invalid npm plugin registry')
  if (source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)) throw new Error('npm plugin registry must use HTTPS')
  const directory = resolve(input.root, 'npm-plugins', input.name.slice(1).replace('/', sep), input.version, randomUUID())
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let primaryError: unknown
  try {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'teams-plugin-installation', version: '0.0.0', private: true }), { mode: 0o600, flag: 'wx' })
    await writeFile(join(directory, '.npmrc'), `${source.href.replace(/^https?:/, '')}:_authToken=${input.token}\n`, { mode: 0o600, flag: 'wx' })
    await run(/\.[cm]js$/.test(input.pnpm) ? process.execPath : input.pnpm, [...(/\.[cm]js$/.test(input.pnpm) ? [input.pnpm] : []),
      'add', `${input.name}@${input.version}`, '--dir', directory, '--save-exact', '--ignore-scripts', '--registry', source.href], {
      timeout: 180_000, maxBuffer: 1024 * 1024, env: { ...process.env, npm_config_fund: 'false', npm_config_audit: 'false' },
    })
    const installed = resolve(directory, 'node_modules', ...input.name.split('/'))
    const installedRoot = await realpath(installed)
    const metadata = JSON.parse(await readFile(join(installedRoot, 'package.json'), 'utf8'))
    const pointer = checkedNpmPluginPackage(metadata, input.name, input.version)
    const manifestPath = await realpath(join(installedRoot, pointer))
    if (!manifestPath.startsWith(installedRoot + sep)) throw new Error('npm plugin manifest escapes its package')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as FeatureBundleManifest
    if (manifest.version !== input.version || manifest.sourceKind !== 'third-party' || manifest.hostApi !== '6') throw new Error('npm plugin Native manifest does not match package identity')
    await atomicRemoveIfPresent(join(directory, '.npmrc'))
    const packageDirectory = resolve(directory, 'node_modules', ...input.name.split('/'))
    return { workspace: directory, directory: packageDirectory, bundleDirectory: resolve(packageDirectory, dirname(pointer)), manifest, packageName: input.name, version: input.version }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) await cleanupStagingPath(directory, primaryError)
  }
}
