// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { publicationEnabled } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'

const issuer = 'https://token.actions.githubusercontent.com'
const audience = 'icode-teams-publication'
const repository = 'example/teams'
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

async function localRegistryPlugins() {
  const plugins = resolve('engineering/release/registry/plugins')
  if (publicationEnabled) return { plugins, dispose: async () => {} }
  const root = resolve('coverage')
  await mkdir(root, { recursive: true })
  const fixture = await mkdtemp(join(root, 'oidc-registry-'))
  const dispose = () => rm(fixture, { recursive: true, force: true })
  try {
    const copy = join(fixture, 'plugins')
    await cp(plugins, copy, { recursive: true })
    const identity = { publicationEnabled: true, publicationRepository: 'example/teams',
      publicationRepositoryId: '456', publicationSubjectPrefix: 'repo:example@123/teams@456' }
    await writeFile(join(copy, 'verdaccio-teams-publish-guard/publication-identity.cjs'),
      `module.exports = Object.freeze(${JSON.stringify(identity)})\n`)
    return { plugins: copy, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export async function githubOidcFixture(): Promise<{
  plugins: string
  jwksUrl: string
  requestUrl: string
  requestToken: string
  token: (actorId?: string, overrides?: Record<string, unknown>) => string
  close: () => Promise<void>
}> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'fixture-github-actions-key'
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  const token = (actorId = '990000001', overrides: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000)
    const header = encode({ alg: 'RS256', kid, typ: 'JWT' })
    const payload = encode({ iss: issuer, aud: audience, sub: 'repo:example@123/teams@456:ref:refs/heads/main', repository, repository_id: '456',
      workflow_ref: `${repository}/.github/workflows/publish-release.yml@refs/heads/main`, ref: 'refs/heads/main', event_name: 'workflow_dispatch',
      actor_id: actorId, run_id: '1', run_attempt: '1', iat: now, nbf: now - 1, exp: now + 300, ...overrides })
    return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`
  }
  const requestToken = 'fixture-actions-oidc-request'
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/jwks') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })); return }
    if (url.pathname === '/token' && request.headers.authorization === `Bearer ${requestToken}` && url.searchParams.get('audience') === audience) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: token() })); return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('OIDC fixture did not bind')
  const origin = `http://127.0.0.1:${address.port}`
  const registry = await localRegistryPlugins()
  return { plugins: registry.plugins, jwksUrl: `${origin}/jwks`, requestUrl: `${origin}/token`, requestToken, token,
    async close() {
      server.closeAllConnections()
      try { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
      finally { await registry.dispose() }
    } }
}
