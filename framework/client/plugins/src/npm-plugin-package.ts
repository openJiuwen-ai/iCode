// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { valid } from 'semver'
import { cleanupStagingPath, ensureRealDirectoryChain } from '../../../shared/atomic-file/atomic-file.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { checkedManifest } from './bundle-host.js'
import { checkPluginFiles, extractPluginArchive, readPluginJson } from './npm-plugin-archive.js'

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

function pluginRegistry(registry: string): URL {
  const source = new URL(registry)
  if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || !/^https?:\/\/[^/]+(?:\/|$)/.test(registry)
    || /\/(?:\.{1,2})(?:\/|$)/.test(registry) || /[%?#\\\s]/.test(registry)
    || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(source.pathname)
    || source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)) throw new Error('invalid npm plugin registry')
  if (!source.pathname.endsWith('/')) source.pathname += '/'
  return source
}

async function registryBody(url: URL, token: string, signal: AbortSignal, metadata: boolean) {
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + token, accept: metadata ? 'application/json' : 'application/octet-stream', 'accept-encoding': 'identity' },
    signal, redirect: 'error',
  })
  if (response.status !== 200 || !response.body || (response.headers.get('content-encoding') ?? 'identity') !== 'identity') {
    await response.body?.cancel()
    throw new Error('npm plugin registry request failed (' + response.status + ')')
  }
  return response.body
}

async function registryMetadata(url: URL, token: string) {
  const body = await registryBody(url, token, AbortSignal.timeout(10_000), true)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of body) {
    if ((size += chunk.length) > 2 * 1024 * 1024) throw new Error('npm plugin metadata exceeds 2 MiB')
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

export async function publishNpmPlugin(bytes: Buffer, registry: string, token: string): Promise<{ name: string; version: string }> {
  if (!bytes.length || bytes.length > 200 * 1024 * 1024 || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('invalid npm plugin publication')
  const source = pluginRegistry(registry)
  const { readTarTextFile } = await import('../../../shared/archive/safe-tar.js')
  const metadata = JSON.parse(await readTarTextFile(bytes, 'package', 'package.json', 2 * 1024 * 1024))
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('invalid npm plugin package')
  checkedNpmPluginPackage(metadata, metadata.name, metadata.version)
  const { publishNpmPackage } = await import('../../../shared/http/npm-publish.js')
  await publishNpmPackage(metadata, bytes, { registry: source.href, token, timeout: 300_000 })
  return { name: metadata.name, version: metadata.version }
}

export async function npmPluginVersions(name: string, registry: string, token: string): Promise<Array<{
  version: string; description: string; releaseNotes: string; engines?: Record<string, string>; os?: string[]; cpu?: string[]
}>> {
  if (!packageName.test(name) || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('invalid npm plugin metadata request')
  const metadata = await registryMetadata(new URL(name.replace('/', '%2f'), pluginRegistry(registry)), token) as { name?: string; versions?: Record<string, Record<string, unknown>> }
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
  name: string; version: string; registry: string; root: string; token: string
}): Promise<NpmPluginInstallation> {
  const { name, version, token } = input
  if (typeof name !== 'string' || !packageName.test(name) || typeof version !== 'string' || !versionPattern.test(version) || valid(version) !== version) throw new Error('invalid npm plugin identity')
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('business account token is required for plugin acquisition')
  const source = pluginRegistry(input.registry)
  const metadata = await registryMetadata(new URL(name.replace('/', '%2f') + '/' + version, source), token)
  const pointer = checkedNpmPluginPackage(metadata, name, version)
  const integrity = metadata.dist?.integrity
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error('invalid npm plugin integrity')
  const tarball = new URL(name + '/-/' + name.split('/')[1] + '-' + version + '.tgz', source)
  if (metadata.dist.tarball !== tarball.href) throw new Error('npm plugin tarball must match the authorized registry and package')
  const staging = resolve(input.root, 'npm-plugins')
  await ensureRealDirectoryChain(input.root, staging, 'npm plugin staging directory')
  const workspace = await mkdtemp(join(staging, 'prepare-'))
  try {
    const signal = AbortSignal.timeout(180_000)
    const archive = join(workspace, 'archive.tgz')
    const hash = createHash('sha512')
    const body = await registryBody(tarball, token, signal, false)
    await pipeline(body, async function* (chunks) {
      let bytes = 0
      for await (const chunk of chunks) {
        if ((bytes += chunk.length) > 200 * 1024 * 1024) throw new Error('npm plugin tarball exceeds 200 MiB')
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(archive, { mode: 0o600, flags: 'wx' }), { signal })
    if ('sha512-' + hash.digest('base64') !== integrity) throw new Error('npm plugin integrity mismatch')
    const files = await extractPluginArchive(archive, workspace, signal)
    const installed = await readPluginJson(workspace, files, 'package/package.json')
    if (checkedNpmPluginPackage(installed, name, version) !== pointer) throw new Error('npm plugin manifest pointer mismatch')
    const path = 'package/' + pointer
    const manifest = checkedManifest(await readPluginJson(workspace, files, path))
    if (manifest.version !== version || manifest.sourceKind !== 'third-party' || manifest.hostApi !== '6') throw new Error('npm plugin Native manifest does not match package identity')
    await checkPluginFiles(workspace, files, posix.dirname(path), manifest, signal)
    return { workspace, directory: join(workspace, 'package'), bundleDirectory: join(workspace, posix.dirname(path)), manifest, packageName: name, version }
  } catch (error) {
    await cleanupStagingPath(workspace, error)
    throw error
  }
}
