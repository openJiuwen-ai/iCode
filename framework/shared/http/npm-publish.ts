// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { valid } from 'semver'
import { artifactRequest, boundedResponse } from './artifact-request.js'

export type RegistryAuthScheme = 'Basic' | 'Bearer'

export function formatAuthorizationHeader(token: string | undefined, authScheme: RegistryAuthScheme = 'Bearer'): string | undefined {
  if (authScheme !== 'Basic' && authScheme !== 'Bearer') throw new Error('invalid registry authScheme')
  if (token === undefined) return undefined
  const trimmed = token.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) throw new Error('invalid registry authorization token')
  return authScheme + ' ' + trimmed
}

interface PublicationTarget {
  registry: string
  token?: string
  authScheme?: RegistryAuthScheme
  githubOidcToken?: () => Promise<string>
  noProxy?: string
  timeout?: number
  publicErrors?: readonly string[]
}

export async function putNpmVersion(target: PublicationTarget, input: {
  name: string
  version: string
  entry: object
  filename: string
  bytes: Buffer
  tags?: string[]
  access?: 'public'
  description?: string
}) {
  const { name, version, entry, filename, bytes, tags, access, description } = input
  if (!URL.canParse(target.registry)) throw new Error('invalid npm publication target')
  const registry = new URL(target.registry)
  if (!['https:', 'http:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash || !registry.pathname.endsWith('/') || !/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error('invalid npm publication target')
  }
  const url = new URL(name.replace('/', '%2f'), registry)
  const document = { _id: name, name, description, access, versions: { [version]: entry },
    ...(tags?.length ? { 'dist-tags': Object.fromEntries(tags.map(tag => [tag, version])) } : {}) }
  const prefix = Buffer.from(JSON.stringify(document).slice(0, -1) + ',"_attachments":{' + JSON.stringify(filename)
    + ':{"content_type":"application/octet-stream","length":' + bytes.length + ',"data":"')
  const suffix = Buffer.from('"}}}')
  async function* body() {
    yield prefix
    const block = 48 * 1024
    for (let offset = 0; offset < bytes.length; offset += block) {
      yield Buffer.from(bytes.toString('base64', offset, offset + block), 'ascii')
    }
    yield suffix
  }
  const authorization = formatAuthorizationHeader(target.token, target.authScheme)
  const oidc = await target.githubOidcToken?.()
  if (target.githubOidcToken && !oidc?.trim()) throw new Error('empty GitHub Actions OIDC token')
  const response = await artifactRequest(url, {
    connections: 12, noProxy: target.noProxy, timeout: target.timeout ?? 60_000, body: body(),
    headers: {
      'content-type': 'application/json', 'content-length': String(prefix.length + 4 * Math.ceil(bytes.length / 3) + suffix.length),
      ...(authorization ? { authorization } : {}), ...(oidc ? { 'x-teams-github-oidc': oidc } : {}),
    },
  })
  if (response.ok) {
    await boundedResponse(response, 64 * 1024)
    return { status: response.status }
  }
  let detail = ''
  if (target.publicErrors && response.headers.get('content-type')?.includes('application/json')) {
    const message = (await boundedResponse(response, 64 * 1024)).toString('utf8')
    const reason = target.publicErrors.find(value => message.includes(JSON.stringify(value)))
    if (reason) detail = ' ' + reason
  } else await response.body?.cancel()
  return { status: response.status, detail }
}

export async function publishNpmPackage(manifest: {
  name: string; version: string; private?: boolean; description?: string; tag?: string; dist?: object
}, bytes: Buffer, target: PublicationTarget & { defaultTag?: string }) {
  if (manifest.private) throw Object.assign(new Error('cannot publish a private npm package'), { code: 'EPRIVATE' })
  const { name, version } = manifest
  const tag = manifest.tag || target.defaultTag || 'latest'
  if (valid(version) !== version || version.includes('+')) throw Object.assign(new Error('invalid npm publication version'), { code: 'EBADSEMVER' })
  if (typeof tag !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tag)) throw new Error('invalid publication tag')
  if (!URL.canParse(target.registry)) throw new Error('invalid npm publication target')
  const filename = name + '-' + version + '.tgz'
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const dist = { ...manifest.dist, integrity, shasum: createHash('sha1').update(bytes).digest('hex'),
    tarball: new URL(name + '/-/' + filename, target.registry).href }
  const entry = { ...manifest, _id: name + '@' + version, _nodeVersion: process.versions.node, dist }
  const result = await putNpmVersion(target, { name, version, filename, entry, bytes, tags: [tag], access: 'public', description: manifest.description })
  if (![200, 201].includes(result.status)) {
    throw Object.assign(new Error('npm publish failed (' + result.status + ')' + (result.detail ?? '')),
      { code: 'E' + result.status, statusCode: result.status })
  }
  return integrity
}
