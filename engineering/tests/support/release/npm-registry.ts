// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Server } from 'node:http'
import { runServer } from 'verdaccio'
import type { Flow } from '../../../testing/flow-test.js'
import { observedOperation } from '../../../testing/observed-operation-flow.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { githubOidcFixture } from './github-oidc.js'

export async function npmRegistryFixture(flow: Flow, options: { authenticated?: boolean, githubOidc?: boolean | Record<string, unknown>; testPublication?: boolean; disableOidcGuard?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'teams-npm-test-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'npm-artifacts', record: record => records.push(record) })
  const oidc = options.githubOidc ? await githubOidcFixture() : undefined
  const server: Server = await runServer({
    self_path: join(root, 'config.yaml'), storage: join(root, 'storage'), secret: randomBytes(16).toString('hex'),
    server: { keepAliveTimeout: 300 },
    store: { 'teams-local-storage': {} },
    auth: options.authenticated ? { htpasswd: { file: join(root, 'htpasswd'), max_users: 1 } } : {}, uplinks: {}, web: { enable: false }, teams_trusted_github_ids: options.testPublication ? [] : ['990000001', '990000002'], teams_promotion_github_ids: options.testPublication ? [] : ['990000002'],
    ...(options.testPublication ? { teams_publication_environment: 'test' } : {}),
    ...(options.disableOidcGuard ? { teams_disable_oidc_guard: true } : {}),
    ...(oidc ? { teams_github_jwks_url: oidc.jwksUrl } : {}), packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } },
    plugins: oidc ? oidc.plugins : resolve('engineering/release/registry/plugins'), middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, max_body_size: '20mb', log: { type: 'stdout', format: 'json', level: 'error' },
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test registry did not bind TCP')
  const config = { registry: `http://127.0.0.1:${address.port}/`, cache: join(root, 'cache'), noProxy: '127.0.0.1', observe: telemetry.observe,
    ...(oidc ? { githubOidcToken: async () => oidc.token(undefined, typeof options.githubOidc === 'object' ? options.githubOidc : {}) } : {}) }
  let token: string | undefined
  if (options.authenticated) {
    const response = await fetch(`${config.registry}-/user/org.couchdb.user:fixture-publisher`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'fixture-publisher', password: randomBytes(24).toString('base64url'), type: 'user', roles: [] }) })
    if (!response.ok) throw new Error(`registry fixture authentication failed: ${response.status}`)
    token = (await response.json() as { token: string }).token
    if (!token) throw new Error('registry fixture did not issue a publication token')
  }
  return { root, ...(oidc ? { oidcEnvironment: { ACTIONS_ID_TOKEN_REQUEST_URL: oidc.requestUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc.requestToken } } : {}), config: { ...config, ...(token ? { token } : {}) }, records,
    operation: <T>(name: 'publish' | 'fetch', terminal: 'ok' | 'error', body: Parameters<typeof observedOperation<T>>[3]) => observedOperation(flow, () => records,
      { name: `artifact.npm.${name}`, componentId: 'npm-artifacts', terminal,
        ...(terminal === 'ok' ? { event: `artifact.npm.${name === 'publish' ? 'published' : 'prepared'}` } : {}) }, body),
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await telemetry.shutdown()
      await oidc?.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}
