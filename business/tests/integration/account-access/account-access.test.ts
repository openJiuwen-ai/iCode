// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { setImmediate } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import { businessTest, caseTest, flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { startCore as startCoreRuntime } from '../../../../framework/client/core/src/runtime.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { readPlatformUiHostCapabilities } from '../../../../framework/client/installation/src/platform-component-store.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { packAccountAccess } from '../../../foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { BUSINESS_TRANSPORT_UNREACHABLE_CODE, checkedApiTokenCommand } from '../../../foundation/account-access/src/contract.js'
import { authorizeApiToken } from '../../../foundation/account-access/src/service/api-tokens.js'
import type { ApiTokenRegistry, ApiTokenRegistrySnapshot } from '../../../../framework/shared/plugin-contracts/api-tokens.js'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'

const supportedHostApis = Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]]))
async function startCore(options: Parameters<typeof startCoreRuntime>[0]) {
  if (!options.dataDir) throw new Error('The account Core fixture requires its own data directory')
  await installClientPlatformFixture(options.dataDir, {}, supportedHostApis)
  return startCoreRuntime(options)
}

const rotationReply = (input: any, session: { userId: string; accessToken: string; refreshToken: string; accessExpiresAt?: number }) => {
  Object.assign(session, { accessToken: input.nextAccessToken, refreshToken: input.nextRefreshToken, accessExpiresAt: session.accessExpiresAt ?? Date.now() + 900_000 })
  return { operationId: input.operationId, userId: session.userId, accessExpiresAt: session.accessExpiresAt }
}

function createMutableApiTokenRegistry(initial: Omit<ApiTokenRegistrySnapshot, 'contractVersion' | 'revision'>): {
  registry: ApiTokenRegistry
  update(next: Omit<ApiTokenRegistrySnapshot, 'contractVersion' | 'revision'>): void
} {
  let snapshot: ApiTokenRegistrySnapshot = {
    contractVersion: 1,
    revision: 1,
    scopes: initial.scopes,
    delegations: initial.delegations,
  }
  const listeners = new Set<() => void>()
  return {
    registry: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    update(next) {
      snapshot = {
        contractVersion: 1,
        revision: snapshot.revision + 1,
        scopes: next.scopes,
        delegations: next.delegations,
      }
      for (const listener of listeners) listener()
    },
  }
}

caseTest('environment token authorization requires credential-aware dispatch and restricts project delegation', {
  category: 'unit', reason: 'Exercise legacy host requests and invalid peer calls that the current host cannot generate.',
}, async () => {
  const row = {
    id: 'credential-1', user_id: 'owner', project_id: 'project-1', scopes: ['env:maintain'],
    revoked_at: null, expires_at: new Date(Date.now() + 60_000), last_used_at: new Date(),
  }
  const db: PluginDatabase = {
    dialect: 'postgres', schema: 'account_access',
    async query<Row>() { return { rows: [row as Row], rowCount: 1 } },
    async transaction() { throw new Error('unexpected transaction') },
  }
  const { registry } = createMutableApiTokenRegistry({
    scopes: [{
      id: 'env:maintain',
      label: 'Environment Maintain',
      description: 'Maintain project environments',
      componentId: 'environment-management-server',
      requireCredentialIdentity: true,
      actions: ['env.list'],
      delegated: [{ targetComponentId: 'project-management-server', actions: ['project.access.resolve'] }],
    }],
    delegations: [],
  })
  const credential = `ict_${randomBytes(32).toString('base64url')}`
  const direct = { credential, componentId: 'environment-management-server', input: { action: 'env.list', projectId: row.project_id } }
  await checkpoint.rejects(authorizeApiToken(db, direct), { status: 403 })
  await checkpoint.rejects(authorizeApiToken(db, direct, registry), { status: 403 })
  checkpoint.deepEqual(
    await authorizeApiToken(db, { ...direct, supportsCredentialId: true }, registry),
    { subject: row.user_id, credentialId: row.id },
  )
  const peer = { credential, componentId: 'project-management-server', caller: { componentId: direct.componentId }, supportsCredentialId: true }
  const input = { action: 'project.access.resolve', projectId: row.project_id }
  await checkpoint.rejects(authorizeApiToken(db, { ...peer, input }), { status: 403 })
  checkpoint.deepEqual(await authorizeApiToken(db, { ...peer, input }, registry), { subject: row.user_id, credentialId: row.id })
  await checkpoint.rejects(authorizeApiToken(db, { ...peer, input: { ...input, projectId: 'project-2' } }, registry), { status: 403 })
  await checkpoint.rejects(authorizeApiToken(db, { ...peer, input: { ...input, action: 'project.blueprint.get' } }, registry), { status: 403 })
})

caseTest('dynamic API token engine evaluates custom scopes, input conditions, projectIdPath, credential identity and delegated rules from live registry', {
  category: 'unit', reason: 'Exercises every rule primitive of the dynamic API token authorization engine against synthetic plugin declarations without host dependencies.',
}, async () => {
  const tokenRow = {
    id: 'token-row-1',
    user_id: 'user-1',
    project_id: 'proj-alpha',
    scopes: ['synth:read', 'synth:lease'],
    revoked_at: null as Date | null,
    expires_at: new Date(Date.now() + 60_000),
    last_used_at: null as Date | null,
  }
  let touchCount = 0
  const db: PluginDatabase = {
    dialect: 'postgres',
    schema: 'account_access',
    async query<Row>(sql: string) {
      if (sql.includes('UPDATE')) {
        touchCount += 1
        tokenRow.last_used_at = new Date()
        return { rows: [], rowCount: 1 }
      }
      return { rows: [tokenRow as Row], rowCount: 1 }
    },
    async transaction() { throw new Error('unexpected transaction') },
  }
  const { registry } = createMutableApiTokenRegistry({
    scopes: [
      {
        id: 'synth:read',
        label: 'Synthetic Read',
        description: 'Read synthetic resources',
        componentId: 'synthetic-plugin-server',
        actions: [
          'synth.item.list',
          { action: 'synth.evidence.resolve', projectIdPath: 'reference.projectId' },
          { action: 'synth.deep.read', projectIdPath: 'context.scope.projectId' },
        ],
        delegated: [
          { targetComponentId: 'target-meta-server', actions: ['meta.inspect'] },
          { targetComponentId: 'target-global-server', actions: ['global.ping'], requireProjectIdMatch: false },
        ],
      },
      {
        id: 'synth:lease',
        label: 'Synthetic Lease',
        description: 'Lease ephemeral synthetic resources',
        componentId: 'synthetic-plugin-server',
        requireCredentialIdentity: true,
        actions: [
          {
            action: 'synth.env.create',
            when: [
              { path: 'definition.category', equals: 'ephemeral' },
              { path: 'governanceMode', notEquals: true },
            ],
          },
        ],
      },
      {
        id: 'synth:maintain',
        label: 'Synthetic Maintain',
        description: 'Maintain synthetic resources in governance mode',
        componentId: 'synthetic-plugin-server',
        requireCredentialIdentity: true,
        actions: [
          {
            action: 'synth.env.create',
            when: [
              { path: 'definition.category', equals: 'ephemeral' },
              { path: 'governanceMode', equals: true },
            ],
          },
        ],
      },
      {
        id: 'third-party:read',
        label: 'Synthetic Third Party',
        description: 'Third-party scope attempting cross-project delegation',
        componentId: 'third-party-plugin-server',
        sourceKind: 'third-party',
        actions: ['tp.read'],
        delegated: [
          { targetComponentId: 'target-meta-server', actions: ['meta.inspect'] },
          { targetComponentId: 'target-global-server', actions: ['global.ping'], requireProjectIdMatch: false },
        ],
      },
    ],
    delegations: [
      {
        callerComponentId: 'target-meta-server',
        targetComponentId: 'directory-server',
        actions: ['membership.resolve'],
        requireProjectIdMatch: false,
      },
      {
        callerComponentId: 'target-meta-server',
        targetComponentId: 'default-isolated-server',
        actions: ['isolated.read'],
      },
      {
        callerComponentId: 'target-meta-server',
        targetComponentId: 'audit-server',
        actions: ['audit.write'],
        requireProjectIdMatch: true,
      },
      {
        callerComponentId: 'third-party-plugin-server',
        targetComponentId: 'audit-server',
        actions: ['audit.write'],
        requireProjectIdMatch: true,
        sourceKind: 'third-party',
      },
    ],
  })
  const credential = `ict_${randomBytes(32).toString('base64url')}`

  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.item.list', projectId: 'proj-alpha' },
    }, registry),
    { subject: 'user-1' },
  )
  checkpoint.equal(touchCount, 1)

  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.item.list', projectId: 'proj-other' },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'other-plugin-server',
      input: { action: 'synth.item.list', projectId: 'proj-alpha' },
    }, registry),
    { status: 403 },
  )

  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.evidence.resolve', reference: { projectId: 'proj-alpha' } },
    }, registry),
    { subject: 'user-1' },
  )
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.deep.read', context: { scope: { projectId: 'proj-alpha' } } },
    }, registry),
    { subject: 'user-1' },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.evidence.resolve', reference: { projectId: 'proj-other' } },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.evidence.resolve', projectId: 'proj-alpha' },
    }, registry),
    { status: 403 },
  )

  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'ephemeral' } },
    }, registry),
    { status: 403 },
  )
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      supportsCredentialId: true,
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'ephemeral' } },
    }, registry),
    { subject: 'user-1', credentialId: 'token-row-1' },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      supportsCredentialId: true,
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'persistent' } },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      supportsCredentialId: true,
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'ephemeral' }, governanceMode: true },
    }, registry),
    { status: 403 },
  )

  tokenRow.scopes = ['synth:lease', 'synth:maintain']
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      supportsCredentialId: true,
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'ephemeral' }, governanceMode: true },
    }, registry),
    { subject: 'user-1', credentialId: 'token-row-1' },
  )
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'synthetic-plugin-server',
      supportsCredentialId: true,
      input: { action: 'synth.env.create', projectId: 'proj-alpha', definition: { category: 'ephemeral' }, governanceMode: false },
    }, registry),
    { subject: 'user-1', credentialId: 'token-row-1' },
  )

  tokenRow.scopes = ['synth:read']
  tokenRow.last_used_at = null
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'target-meta-server',
      caller: { componentId: 'synthetic-plugin-server' },
      input: { action: 'meta.inspect', projectId: 'proj-alpha' },
    }, registry),
    { subject: 'user-1' },
  )
  checkpoint.equal(touchCount, 1)
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'target-meta-server',
      caller: { componentId: 'synthetic-plugin-server' },
      input: { action: 'meta.inspect', projectId: 'proj-other' },
    }, registry),
    { status: 403 },
  )
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'target-global-server',
      caller: { componentId: 'synthetic-plugin-server' },
      input: { action: 'global.ping' },
    }, registry),
    { subject: 'user-1' },
  )

  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'directory-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'membership.resolve', userId: 'user-1' },
    }, registry),
    { subject: 'user-1' },
  )
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'audit-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'audit.write', projectId: 'proj-alpha' },
    }, registry),
    { subject: 'user-1' },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'audit-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'audit.write', projectId: 'proj-other' },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'audit-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'audit.write' },
    }, registry),
    { status: 403 },
  )

  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'default-isolated-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'isolated.read', projectId: 'proj-alpha' },
    }, registry),
    { subject: 'user-1' },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'default-isolated-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'isolated.read', projectId: 'proj-other' },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'default-isolated-server',
      caller: { componentId: 'target-meta-server' },
      input: { action: 'isolated.read' },
    }, registry),
    { status: 403 },
  )

  tokenRow.scopes = ['third-party:read']
  checkpoint.deepEqual(
    await authorizeApiToken(db, {
      credential,
      componentId: 'target-meta-server',
      caller: { componentId: 'third-party-plugin-server' },
      input: { action: 'meta.inspect', projectId: 'proj-alpha' },
    }, registry),
    { subject: 'user-1' },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'target-global-server',
      caller: { componentId: 'third-party-plugin-server' },
      input: { action: 'global.ping' },
    }, registry),
    { status: 403 },
  )
  await checkpoint.rejects(
    authorizeApiToken(db, {
      credential,
      componentId: 'audit-server',
      caller: { componentId: 'third-party-plugin-server' },
      input: { action: 'audit.write', projectId: 'proj-alpha' },
    }, registry),
    { status: 403 },
  )
})

caseTest('account-access server manages dynamic api-token.scopes, validates live registration on create, and preserves list/revoke after plugin removal', {
  category: 'unit', reason: 'Runs the packed account-access-server and account-access client against an in-memory SQLite plugin database and a live mutable ApiTokenRegistry to verify dynamic metadata, create validation, trimmed scope handling, and client forwarding.',
}, async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'icode-dynamic-api-tokens-'))
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  const bindSqlite = (values: unknown[] = []) => values.map(value => value instanceof Date ? value.getTime() : value)
  const executeSqlite = <Row>(sql: string, params: unknown[] = []) => {
    const stmt = sqlite.prepare(sql)
    if (stmt.columns().length) {
      const rows = stmt.all(...(bindSqlite(params) as never[])) as Row[]
      return { rows, rowCount: rows.length }
    }
    const result = stmt.run(...(bindSqlite(params) as never[]))
    return { rows: [] as Row[], rowCount: Number(result.changes) }
  }
  const db: PluginDatabase = {
    dialect: 'sqlite',
    schema: 'account_access',
    async query<Row>(sql: string, params?: unknown[]) {
      return executeSqlite<Row>(sql, params)
    },
    async transaction<T>(body: (tx: import('../../../../framework/shared/plugin-contracts/server-service.js').PluginDatabaseTransaction) => Promise<T>) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = await body({
          dialect: 'sqlite',
          schema: 'account_access',
          async query<Row>(sql: string, params?: unknown[]) {
            return executeSqlite<Row>(sql, params)
          },
        })
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        if (sqlite.isTransaction) sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
  const { context } = observedTestContext('account-dynamic-api-tokens')
  const { registry, update } = createMutableApiTokenRegistry({
    scopes: [
      {
        id: 'zeta:admin',
        label: 'Zeta Admin',
        description: 'Administer zeta plugin',
        componentId: 'zeta-server',
        actions: ['zeta.config.put'],
      },
      {
        id: 'alpha:read',
        label: 'Alpha Read',
        description: 'Read alpha items',
        componentId: 'alpha-server',
        actions: ['alpha.item.get'],
      },
    ],
    delegations: [],
  })
  t.after(async () => {
    await context.fiber.dispose()
    sqlite.close()
    await rm(root, { recursive: true, force: true })
  })

  const packedServer = await packAccountService('4.0.24', join(root, 'account-server.json'))
  const serverModule = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packedServer.files['server.js']!).toString('base64')}`)
  await context.plugin(serverModule.default, { dataDir: join(root, 'server-data'), database: db, apiTokenRegistry: registry })
  const service = context.get('account-access-server') as {
    authorize(request: unknown, signal?: AbortSignal): Promise<{ subject: string; credentialId?: string } | null>
    call(input: unknown, principal?: { subject: string }, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
  }

  const registered = await service.call({ action: 'register', username: 'tokowner', password: 'password-123' }) as { userId: string; accessToken: string }
  const principal = { subject: registered.userId }
  const pmCaller = { componentId: 'project-management-server' }

  await checkpoint.rejects(service.call({ action: 'api-token.scopes' }), { status: 401 })
  await checkpoint.rejects(service.call({ action: 'api-token.scopes', extra: true }, principal), { status: 400 })
  const expectedInitialScopes = {
    scopes: [
      { id: 'alpha:read', label: 'Alpha Read', description: 'Read alpha items', componentId: 'alpha-server' },
      { id: 'zeta:admin', label: 'Zeta Admin', description: 'Administer zeta plugin', componentId: 'zeta-server' },
    ],
  }
  checkpoint.deepEqual(await service.call({ action: 'api-token.scopes' }, principal), expectedInitialScopes)
  checkpoint.deepEqual(await service.call({ action: 'api-token.scopes' }, principal, undefined, pmCaller), expectedInitialScopes)

  checkpoint.throws(() => checkedApiTokenCommand({
    action: 'api-token.create',
    name: 'Too Many',
    projectId: 'proj-1',
    scopes: Array.from({ length: 33 }, (_, index) => `scope-${index}:read`),
    expiresInDays: 30,
  }), { status: 400 })
  await checkpoint.rejects(
    service.call({ action: 'api-token.create', name: 'No Authority', projectId: 'proj-1', scopes: ['unknown:read'], expiresInDays: 30 }, principal),
    { status: 403 },
  )
  await checkpoint.rejects(
    service.call({ action: 'api-token.create', name: 'Unregistered', projectId: 'proj-1', scopes: ['alpha:read', 'unregistered:write'], expiresInDays: 30 }, principal, undefined, pmCaller),
    (error: unknown) => (error as { status?: number }).status === 400 && /api token scope is not registered: unregistered:write/.test((error as Error).message),
  )

  const created = await service.call(
    { action: 'api-token.create', name: 'Alpha CI', projectId: 'proj-1', scopes: ['alpha:read'], expiresInDays: 30 },
    principal,
    undefined,
    pmCaller,
  ) as { id: string; token: string; scopes: string[]; revokedAt: string | null }
  checkpoint.deepEqual(created.scopes, ['alpha:read'])
  checkpoint.equal(created.revokedAt, null)

  checkpoint.deepEqual(
    await service.authorize({
      credential: created.token,
      componentId: 'alpha-server',
      supportsCredentialId: true,
      input: { action: 'alpha.item.get', projectId: 'proj-1' },
    }),
    { subject: registered.userId, credentialId: created.id },
  )

  update({
    scopes: [
      {
        id: 'beta:write',
        label: 'Beta Write',
        description: 'Write beta records',
        componentId: 'beta-server',
        actions: ['beta.record.put'],
      },
      {
        id: 'zeta:admin',
        label: 'Zeta Admin',
        description: 'Administer zeta plugin',
        componentId: 'zeta-server',
        actions: ['zeta.config.put'],
      },
    ],
    delegations: [],
  })

  const updatedScopes = await service.call({ action: 'api-token.scopes' }, principal)
  checkpoint.deepEqual(updatedScopes, {
    scopes: [
      { id: 'beta:write', label: 'Beta Write', description: 'Write beta records', componentId: 'beta-server' },
      { id: 'zeta:admin', label: 'Zeta Admin', description: 'Administer zeta plugin', componentId: 'zeta-server' },
    ],
  })

  await checkpoint.rejects(
    service.call({ action: 'api-token.create', name: 'Trimmed Scope', projectId: 'proj-1', scopes: ['alpha:read'], expiresInDays: 30 }, principal, undefined, pmCaller),
    (error: unknown) => (error as { status?: number }).status === 400 && /api token scope is not registered: alpha:read/.test((error as Error).message),
  )

  const personalList = await service.call({ action: 'api-token.list', projectId: 'proj-1' }, principal) as { items: Array<{ id: string; scopes: string[]; revokedAt: string | null }> }
  checkpoint.equal(personalList.items.length, 1)
  checkpoint.equal(personalList.items[0]!.id, created.id)
  checkpoint.deepEqual(personalList.items[0]!.scopes, ['alpha:read'])

  const projectList = await service.call({ action: 'api-token.project-list', projectId: 'proj-1' }, principal, undefined, pmCaller) as { items: Array<{ id: string; scopes: string[] }> }
  checkpoint.equal(projectList.items.length, 1)
  checkpoint.deepEqual(projectList.items[0]!.scopes, ['alpha:read'])

  await checkpoint.rejects(
    service.authorize({
      credential: created.token,
      componentId: 'alpha-server',
      supportsCredentialId: true,
      input: { action: 'alpha.item.get', projectId: 'proj-1' },
    }),
    { status: 403 },
  )

  const clientServer = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const parsed = JSON.parse(body) as { input: unknown }
    try {
      const auth = req.headers.authorization?.replace(/^Bearer /, '')
      const verified = await service.authorize({ credential: auth, componentId: 'account-access-server', input: parsed.input })
      const output = await service.call(parsed.input, verified ?? undefined)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(output))
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (error as Error).message }))
    }
  })
  await new Promise<void>(resolve => clientServer.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise<void>(resolve => { clientServer.close(() => resolve()); clientServer.closeAllConnections() })
  })
  const origin = `http://127.0.0.1:${(clientServer.address() as { port: number }).port}`
  const clientDataDir = join(root, 'client-data')
  await mkdir(clientDataDir)
  await writeFile(join(clientDataDir, 'session.json'), JSON.stringify({
    businessUrl: origin,
    username: 'tokowner',
    session: { userId: registered.userId, accessToken: registered.accessToken, refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + 900_000 },
  }), { mode: 0o600 })
  const packedClient = await packAccountAccess('1.0.0', join(root, 'account-client.json'))
  const clientModule = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packedClient.files['business.js']!).toString('base64')}`)
  await context.plugin(clientModule.default, { dataDir: clientDataDir, businessUrl: origin })
  const client = context.get('account-access') as { call(input: unknown): Promise<any> }

  checkpoint.deepEqual(await client.call({ action: 'api-token.scopes' }), updatedScopes)
  const clientList = await client.call({ action: 'api-token.list', projectId: 'proj-1' }) as { items: Array<{ id: string; scopes: string[] }> }
  checkpoint.equal(clientList.items.length, 1)
  checkpoint.deepEqual(clientList.items[0]!.scopes, ['alpha:read'])

  const revoked = await client.call({ action: 'api-token.revoke', tokenId: created.id }) as { id: string; scopes: string[]; revokedAt: string | null }
  checkpoint.equal(revoked.id, created.id)
  checkpoint.deepEqual(revoked.scopes, ['alpha:read'])
  checkpoint.ok(revoked.revokedAt !== null)
})

caseTest('business transport failures retain native cause evidence without replay or credential disclosure', {
  category: 'unit', reason: 'Runs the packed production account plugin against a real disconnected HTTP socket; distinguishes transport failure evidence from a normal business refusal without changing either failure.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'account-transport-evidence-'))
  const { context, records } = observedTestContext('account-transport-evidence')
  const session = { userId: 'transport-owner', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
  const privateBody = 'private-request-body-must-not-enter-telemetry'
  let requests = 0, disconnect = true
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    requests++
    if (disconnect) { request.socket.destroy(); return }
    if (requests >= 3 && requests <= 6) { response.writeHead([502, 401, 403, 200][requests - 3]!, { 'content-type': 'text/html' }).end('<html>private gateway details</html>'); return }
    response.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"explicit business refusal"}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await context.fiber.dispose()
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  await writeFile(join(root, 'session.json'), JSON.stringify({ businessUrl: origin, username: 'owner', session }), { mode: 0o600 })
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir: root, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown): Promise<unknown> }
  const input = { action: 'invoke', componentId: 'business-example', input: { action: 'tasks.list', privateBody } }
  let nativeCauseCode: string | undefined
  await checkpoint.rejects(account.call(input), (error: unknown) => {
    checkpoint.ok(error instanceof TypeError)
    checkpoint.match(error.message, /fetch failed/)
    checkpoint.equal((error as { code?: unknown }).code, BUSINESS_TRANSPORT_UNREACHABLE_CODE)
    nativeCauseCode = (error.cause as NodeJS.ErrnoException)?.code
    checkpoint.ok(nativeCauseCode)
    return true
  })
  checkpoint.equal(requests, 1, 'a transport failure is not retried')
  await waitFor(() => records.find(record => record.name === 'account.request.transport-failed'), Boolean, 'production transport diagnostic')
  const failures = records.filter(record => record.name === 'account.request.transport-failed')
  checkpoint.equal(failures.length, 1)
  checkpoint.equal(failures[0]!.attributes?.['request.component'], 'business-example')
  checkpoint.equal(failures[0]!.attributes?.['request.action'], 'tasks.list')
  checkpoint.ok(String(failures[0]!.attributes?.['error.cause.codes']).split(',').includes(nativeCauseCode!))
  const diagnostic = JSON.stringify(failures[0])
  for (const secret of [session.accessToken, session.refreshToken, privateBody, origin]) checkpoint.equal(diagnostic.includes(secret), false)
  disconnect = false
  await checkpoint.rejects(account.call(input), (error: unknown) => {
    checkpoint.ok(error instanceof Error)
    checkpoint.match(error.message, /business request failed \(403\): explicit business refusal/)
    checkpoint.notEqual((error as { code?: unknown }).code, BUSINESS_TRANSPORT_UNREACHABLE_CODE)
    return true
  })
  checkpoint.equal(requests, 2)
  checkpoint.equal(records.filter(record => record.name === 'account.request.transport-failed').length, 1, 'an HTTP refusal is not relabelled as a transport failure')
  const circular: Record<string, unknown> = { action: 'tasks.list' }
  circular.self = circular
  await checkpoint.rejects(account.call({ ...input, input: circular }), /circular/i)
  checkpoint.equal(requests, 2, 'invalid serialization never dispatches a request')
  const { classifyBusinessFailure } = await import('../../../../framework/shared/plugin-contracts/calls.js')
  for (const upstreamStatus of [502, 401, 403, 200]) {
    const before: number = requests
    await checkpoint.rejects(account.call(input), (error: Error & { upstreamStatus?: number }) => {
      checkpoint.equal(error.message, `business request failed (502): invalid JSON response (upstream HTTP ${upstreamStatus})`)
      checkpoint.equal(error.upstreamStatus, upstreamStatus)
      checkpoint.equal(classifyBusinessFailure(error).kind, 'server')
      checkpoint.equal(classifyBusinessFailure(new Error(error.message)).kind, 'server')
      return true
    })
    checkpoint.equal(requests, before + 1, 'invalid gateway responses must not trigger renewal or replay')
  }
  checkpoint.equal(records.filter(record => record.name === 'account.request.transport-failed').length, 1, 'local input errors are not relabelled as transport failures')
})

for (const expired of [false, true]) {
caseTest(`content credentials require the host boundary and current identity${expired ? ' after renewal' : ''}`, {
  category: 'unit', reason: 'Loads the production account module with persisted identity and real HTTP renewal; verifies the internal credential boundary independently of the Core streaming transport tests.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-content-identity-'))
  const { context } = observedTestContext('account-content-identity')
  const original = { userId: 'content-owner', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + (expired ? -1000 : 900_000) }
  const refreshed = { ...original, accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
  let renewals = 0
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const value = JSON.parse(body)
    if (request.url !== '/business/account-access-server/call' || value.input?.action !== 'refresh' || value.input.refreshToken !== original.refreshToken) {
      response.writeHead(400).end('{}'); return
    }
    renewals++
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(rotationReply(value.input, refreshed)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    try { await context.fiber.dispose() }
    finally {
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
      await rm(root, { recursive: true, force: true })
    }
  })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const dataDir = join(root, 'data')
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'session.json'), JSON.stringify({ businessUrl: origin, username: 'owner', session: original }))
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown, callPlugin?: unknown, caller?: unknown, request?: unknown): Promise<unknown> }
  const identity = { contractVersion: 1, subject: original.userId, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(origin).href).digest('hex') }
  const trusted = { expectedIdentity: identity, hostOperation: 'content-credential' }
  const input = { action: 'content-credential' }
  await checkpoint.rejects(account.call(input), /requires a bound host operation/)
  await checkpoint.rejects(account.call(input, undefined, undefined, { expectedIdentity: identity }), /requires a bound host operation/)
  await checkpoint.rejects(account.call(input, undefined, { componentId: 'business-example' }, trusted), /requires a bound host operation/)
  await checkpoint.rejects(account.call({ ...input, hostOperation: 'content-credential' }, undefined, undefined, trusted), /requires a bound host operation/)
  await checkpoint.rejects(account.call(input, undefined, undefined, { ...trusted, expectedIdentity: { ...identity, subject: 'other-owner' } }), /account-request-identity-changed/)
  await checkpoint.rejects(account.call(input, undefined, undefined, { ...trusted, expectedIdentity: { ...identity, serviceBindingId: 'sha256:' + 'f'.repeat(64) } }), /account-request-identity-changed/)
  checkpoint.equal(renewals, 0, 'rejected boundaries never renew or expose credentials')
  checkpoint.deepEqual(await account.call(input, undefined, undefined, trusted), { businessUrl: origin, accessToken: expired ? refreshed.accessToken : original.accessToken, identity })
  checkpoint.equal(renewals, expired ? 1 : 0)
})
}

caseTest('content downloads bind the current account, verify bytes and release only private peer receipts', {
  category: 'unit', reason: 'Exercises the production packed account peer and real HTTP stream with digest mismatch and identity refusal; the server authorization boundary is verified in content transport integration.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-content-download-'))
  const { context } = observedTestContext('account-content-download')
  const bytes = Buffer.from('shared immutable context\n'), sha256 = createHash('sha256').update(bytes).digest('hex')
  const session = { userId: 'content-owner', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
  let requests = 0, corrupt = false
  let acceptedEncoding: string | undefined
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    requests++
    if (request.url !== '/business/team-collaboration-server/content' || request.headers.authorization !== `Bearer ${session.accessToken}`) { response.writeHead(403).end(); return }
    acceptedEncoding = request.headers['accept-encoding']
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'x-icode-content-sha256': corrupt ? 'f'.repeat(64) : sha256 }).end(bytes)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await context.fiber.dispose()
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  await writeFile(join(root, 'session.json'), JSON.stringify({ businessUrl: origin, session, username: 'owner' }))
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir: root, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown, peer?: unknown, caller?: unknown, context?: unknown): Promise<unknown> }
  const expectedIdentity = { contractVersion: 1, subject: session.userId, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(origin).href).digest('hex') }
  const input = { action: 'content.download', expectedIdentity, componentId: 'team-collaboration-server', reference: { taskId: 'fixed-task' }, sha256, sizeBytes: bytes.length }
  const caller = { componentId: 'agent-execution' }
  await checkpoint.rejects(account.call(input), /require an authorized content consumer peer/)
  await checkpoint.rejects(account.call(input, undefined, { componentId: 'unrelated-plugin' }), /require an authorized content consumer peer/)
  await checkpoint.rejects(account.call({ ...input, expectedIdentity: { ...expectedIdentity, subject: 'other' } }, undefined, caller), /account-request-identity-changed/)
  checkpoint.equal(requests, 0)
  const receipt = await account.call(input, undefined, caller) as { sha256: string; path: string; downloadId: string }
  checkpoint.equal(acceptedEncoding, 'identity')
  checkpoint.equal(receipt.sha256, sha256)
  checkpoint.deepEqual(await readFile(receipt.path), bytes)
  await checkpoint.rejects(account.call({ action: 'content.release', expectedIdentity, downloadId: '../session.json' }, undefined, caller), /invalid content receipt/)
  await account.call({ action: 'content.release', expectedIdentity, downloadId: receipt.downloadId }, undefined, caller)
  await checkpoint.rejects(readFile(receipt.path), /ENOENT/)
  const dataCaller = { componentId: 'data-platform' }
  await checkpoint.rejects(account.call({ ...input, timeoutMs: 999 }, undefined, dataCaller), /invalid content download timeout/)
  const dataReceipt = await account.call({ ...input, timeoutMs: 6000 }, undefined, dataCaller) as { path: string; downloadId: string }
  await account.call({ action: 'content.release', expectedIdentity, downloadId: dataReceipt.downloadId }, undefined, caller)
  checkpoint.deepEqual(await readFile(dataReceipt.path), bytes, 'Another allowed peer cannot release the data-platform receipt')
  await account.call({ action: 'content.release', expectedIdentity, downloadId: dataReceipt.downloadId }, undefined, dataCaller)
  await checkpoint.rejects(readFile(dataReceipt.path), /ENOENT/)
  corrupt = true
  await checkpoint.rejects(account.call(input, undefined, caller), /content-changed/)
  checkpoint.equal(requests, 3)
})

caseTest('account content upload streams local files to the business host and enforces peer allowlist, identity and digest', { category: 'unit', reason: 'Verifies peer allowlist, bound identity fencing, streaming sha256 verification and HTTP error propagation for content.upload without a full Host.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'account-content-upload-'))
  const { context } = observedTestContext('account-content-upload')
  const session = { userId: 'owner-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }
  const payload = Buffer.from('streamed-content-upload-body')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const filePath = join(root, 'upload.bin')
  await writeFile(filePath, payload, { mode: 0o600 })
  let requests = 0, status = 200, lastHeader = '', lastBody = Buffer.alloc(0)
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requests++
    if (request.url !== '/business/data-platform-server/content-upload' || request.headers.authorization !== `Bearer ${session.accessToken}`) {
      response.writeHead(403).end('{"code":"permission-denied"}'); return
    }
    lastHeader = String(request.headers['x-icode-content-reference'] ?? '')
    lastBody = Buffer.concat(chunks)
    if (status !== 200) { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'content-changed' })); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ uploaded: true, sizeBytes: lastBody.length, sha256 }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await context.fiber.dispose()
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  await writeFile(join(root, 'session.json'), JSON.stringify({ businessUrl: origin, session, username: 'owner' }))
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir: root, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown, peer?: unknown, caller?: unknown, context?: unknown): Promise<unknown> }
  const expectedIdentity = { contractVersion: 1, subject: session.userId, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(origin).href).digest('hex') }
  const input = { action: 'content.upload', expectedIdentity, componentId: 'data-platform-server', reference: { publicationId: 'pub-1' }, path: filePath, sha256, sizeBytes: payload.length }
  await checkpoint.rejects(account.call(input, undefined, { componentId: 'unrelated-plugin' }), /require an authorized content consumer peer/)
  await checkpoint.rejects(account.call({ ...input, expectedIdentity: { ...expectedIdentity, subject: 'other' } }, undefined, { componentId: 'data-platform' }), /account-request-identity-changed/)
  checkpoint.equal(requests, 0)
  for (const peerId of ['data-platform', 'agent-resources', 'team-collaboration']) {
    const receipt = await account.call(input, undefined, { componentId: peerId }) as { uploaded: boolean; sizeBytes: number; sha256: string }
    checkpoint.deepEqual(receipt, { uploaded: true, sizeBytes: payload.length, sha256 })
    checkpoint.deepEqual(lastBody, payload)
    checkpoint.deepEqual(JSON.parse(Buffer.from(lastHeader, 'base64url').toString('utf8')), { publicationId: 'pub-1' })
  }
  await checkpoint.rejects(account.call({ ...input, sha256: '0'.repeat(64) }, undefined, { componentId: 'data-platform' }), /digest mismatch/)
  status = 409
  await checkpoint.rejects(account.call(input, undefined, { componentId: 'data-platform' }), /content upload failed \(409\): content-changed/)
})

caseTest('account content.transfer.upload and content.transfer.download follow deployment direct/proxy plans with Content-MD5 and read-side SHA-256 verification', { category: 'unit', reason: 'Verifies unified account-access direct OBS and proxy transfer paths without silent mode fallback.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'account-content-transfer-'))
  const { context } = observedTestContext('account-content-transfer')
  const session = { userId: 'owner-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }
  const payload = Buffer.from('unified-direct-transfer-body-payload')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const md5 = createHash('md5').update(payload).digest('base64')
  const filePath = join(root, 'upload.bin')
  await writeFile(filePath, payload, { mode: 0o600 })
  let obsBody: Buffer | undefined
  let obsPutCalls = 0, obsGetCalls = 0, proxyUploads = 0, proxyDownloads = 0
  let proxyEncoding: string | undefined
  let mode: 'direct' | 'proxy' = 'direct'
  const obsServer = createServer(async (request, response) => {
    if (request.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const c of request) chunks.push(Buffer.from(c))
      const body = Buffer.concat(chunks)
      if (request.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) {
        response.writeHead(400).end('BadDigest'); return
      }
      obsPutCalls++
      obsBody = body
      response.writeHead(200).end()
      return
    }
    if (request.method === 'GET' && obsBody) {
      obsGetCalls++
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(obsBody.length) })
      response.end(obsBody)
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => obsServer.listen(0, '127.0.0.1', resolve))
  const obsOrigin = `http://127.0.0.1:${(obsServer.address() as { port: number }).port}`
  const hostServer = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const c of request) chunks.push(Buffer.from(c))
    const raw = Buffer.concat(chunks)
    if (request.url === '/business/data-platform-server/content-upload-plan') {
      const body = JSON.parse(raw.toString('utf8')) as { contentMd5Base64?: string }
      checkpoint.equal(body.contentMd5Base64, md5)
      if (mode === 'direct') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          mode: 'direct', sizeBytes: payload.length, sha256, contentType: 'application/octet-stream', contentMd5Base64: md5,
          ticket: { key: 'k1', url: `${obsOrigin}/k1`, method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-md5': md5 }, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
        }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ mode: 'proxy', sizeBytes: payload.length, sha256, contentType: 'application/octet-stream', contentMd5Base64: md5 }))
      return
    }
    if (request.url === '/business/data-platform-server/content-upload') {
      proxyUploads++
      obsBody = raw
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ uploaded: true, sizeBytes: raw.length, sha256 }))
      return
    }
    if (request.url === '/business/data-platform-server/content-download-plan') {
      if (mode === 'direct') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          mode: 'direct', sizeBytes: payload.length, sha256, contentType: 'application/octet-stream',
          ticket: { key: 'k1', url: `${obsOrigin}/k1`, method: 'GET', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200] },
        }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ mode: 'proxy', sizeBytes: payload.length, sha256, contentType: 'application/octet-stream' }))
      return
    }
    if (request.url === '/business/data-platform-server/content' && obsBody) {
      proxyEncoding = request.headers['accept-encoding']
      proxyDownloads++
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(obsBody.length), 'x-icode-content-sha256': sha256 }).end(obsBody)
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => hostServer.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await context.fiber.dispose()
    await new Promise<void>(resolve => hostServer.close(() => resolve()))
    await new Promise<void>(resolve => obsServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${(hostServer.address() as { port: number }).port}`
  await writeFile(join(root, 'session.json'), JSON.stringify({ businessUrl: origin, session, username: 'owner' }))
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir: root, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown, peer?: unknown, caller?: unknown, context?: unknown): Promise<unknown> }
  const expectedIdentity = { contractVersion: 1, subject: session.userId, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(origin).href).digest('hex') }
  const caller = { componentId: 'project-management' }

  const upDirect = await account.call({ action: 'content.transfer.upload', expectedIdentity, componentId: 'data-platform-server', reference: { id: 'obj-1' }, path: filePath, sha256, sizeBytes: payload.length }, undefined, caller) as { mode: string; contentMd5Base64: string }
  checkpoint.equal(upDirect.mode, 'direct')
  checkpoint.equal(upDirect.contentMd5Base64, md5)
  checkpoint.equal(obsPutCalls, 1)
  checkpoint.equal(proxyUploads, 0)
  const dlDirect = await account.call({ action: 'content.transfer.download', expectedIdentity, componentId: 'data-platform-server', reference: { id: 'obj-1' }, sha256, sizeBytes: payload.length }, undefined, caller) as { mode: string; path: string; sha256: string }
  checkpoint.equal(dlDirect.mode, 'direct')
  checkpoint.equal(obsGetCalls, 1)
  checkpoint.equal(proxyDownloads, 0)
  checkpoint.deepEqual(await readFile(dlDirect.path), payload)

  mode = 'proxy'
  const upProxy = await account.call({ action: 'content.transfer.upload', expectedIdentity, componentId: 'data-platform-server', reference: { id: 'obj-1' }, path: filePath, sha256, sizeBytes: payload.length }, undefined, caller) as { mode: string }
  checkpoint.equal(upProxy.mode, 'proxy')
  checkpoint.equal(proxyUploads, 1)
  const dlProxy = await account.call({ action: 'content.transfer.download', expectedIdentity, componentId: 'data-platform-server', reference: { id: 'obj-1' }, sha256, sizeBytes: payload.length }, undefined, caller) as { mode: string; path: string }
  checkpoint.equal(dlProxy.mode, 'proxy')
  checkpoint.equal(proxyDownloads, 1)
  checkpoint.equal(proxyEncoding, 'identity')
  checkpoint.deepEqual(await readFile(dlProxy.path), payload)
})

caseTest('AccountContentCache transferUpload and transferDownload enforce stream cleanup, tail TOCTOU guard, object-exists error code, and ticket validation', { category: 'unit', reason: 'Guards client-core against ERR_INVALID_STATE on early 409/412 rejection, withholds tail chunk until pass-2 hash/stat verification passes, distinguishes upstream object-exists 409 from local 409, and rejects malformed direct tickets.' }, async t => {
  const { AccountContentCache } = await import('../../../foundation/account-access/src/client/content-cache.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-content-cache-hardening-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'content cache cleanup failed')
  })
  const cache = new AccountContentCache(join(root, 'cache'))
  const identity = { contractVersion: 1 as const, subject: 'u-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const bigPayload = Buffer.alloc(192 * 1024, 0x5a)
  const bigSha = createHash('sha256').update(bigPayload).digest('hex')
  const bigMd5 = createHash('md5').update(bigPayload).digest('base64')
  const bigFile = join(root, 'big.bin')
  await writeFile(bigFile, bigPayload)

  const rejectServer = createServer((req, res) => {
    res.writeHead(409, { 'content-type': 'text/plain', connection: 'close' }).end('exists')
    req.resume()
  })
  await new Promise<void>(resolve => rejectServer.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => rejectServer.close(() => resolve())))
  const rejectUrl = `http://127.0.0.1:${(rejectServer.address() as { port: number }).port}/put`
  await checkpoint.rejects(
    cache.transferUpload(
      identity, 'team-collaboration',
      { componentId: 'team-collaboration-server', reference: { id: '1' }, path: bigFile, sha256: bigSha, sizeBytes: bigPayload.length },
      async () => new Response(JSON.stringify({
        mode: 'direct', sizeBytes: bigPayload.length, sha256: bigSha, contentType: 'application/octet-stream', contentMd5Base64: bigMd5,
        ticket: { key: 'k', url: rejectUrl, method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-md5': bigMd5 }, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
      }), { status: 200 }),
      async () => { throw new Error('proxy unused') },
      () => {},
    ),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'object-exists',
  )

  let mutatedBytesReceived = 0
  const sinkServer = createServer((req, res) => {
    void (async () => {
      try {
        for await (const chunk of req) mutatedBytesReceived += (chunk as Buffer).length
        res.writeHead(200).end('ok')
      } catch {
      }
    })()
  })
  await new Promise<void>(resolve => sinkServer.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => sinkServer.close(() => resolve())))
  const sinkUrl = `http://127.0.0.1:${(sinkServer.address() as { port: number }).port}/put`
  const mutFile = join(root, 'mut.bin')
  await writeFile(mutFile, bigPayload)
  await checkpoint.rejects(
    cache.transferUpload(
      identity, 'team-collaboration',
      { componentId: 'team-collaboration-server', reference: { id: '2' }, path: mutFile, sha256: bigSha, sizeBytes: bigPayload.length },
      async () => {
        const tampered = Buffer.from(bigPayload)
        tampered[0] = 0x00
        await writeFile(mutFile, tampered)
        return new Response(JSON.stringify({
          mode: 'direct', sizeBytes: bigPayload.length, sha256: bigSha, contentType: 'application/octet-stream', contentMd5Base64: bigMd5,
          ticket: { key: 'k', url: sinkUrl, method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
        }), { status: 200 })
      },
      async () => { throw new Error('proxy unused') },
      () => {},
    ),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === undefined,
  )
  checkpoint.ok(mutatedBytesReceived < bigPayload.length, 'final tail chunk must not be transmitted when pass-2 verification fails')

  for (const badTicket of [
    { key: 'k', url: 'file:///etc/passwd', method: 'PUT', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
    { key: 'k', url: 'https://user:pass@obs.example/obj', method: 'PUT', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
    { key: 'k', url: 'https://obs.example/obj#frag', method: 'PUT', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], body: { kind: 'raw' } },
    { key: 'k', url: 'https://obs.example/obj', method: 'PUT', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [500], body: { kind: 'raw' } },
    { key: 'k', url: 'https://obs.example/', method: 'POST', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [201], body: { kind: 'multipart-form', fileField: 'file', fields: { 'bad\r\nname': 'v' } } },
  ]) {
    await checkpoint.rejects(
      cache.transferUpload(
        identity, 'team-collaboration',
        { componentId: 'team-collaboration-server', reference: { id: 'bad' }, path: bigFile, sha256: bigSha, sizeBytes: bigPayload.length },
        async () => new Response(JSON.stringify({
          mode: 'direct', sizeBytes: bigPayload.length, sha256: bigSha, contentType: 'application/octet-stream', contentMd5Base64: bigMd5, ticket: badTicket,
        }), { status: 200 }),
        async () => { throw new Error('proxy unused') },
        () => {},
      ),
      (err: unknown) => (err as { status?: number }).status === 502,
    )
  }
  await checkpoint.rejects(
    cache.transferDownload(
      identity, 'team-collaboration',
      { componentId: 'team-collaboration-server', reference: { id: 'bad' }, sha256: bigSha, sizeBytes: bigPayload.length },
      async () => new Response(JSON.stringify({
        mode: 'direct', sizeBytes: bigPayload.length, sha256: bigSha, contentType: 'application/octet-stream',
        ticket: { key: 'k', url: 'https://user:pass@obs.example/obj', method: 'GET', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200] },
      }), { status: 200 }),
      async () => { throw new Error('proxy unused') },
      () => {},
    ),
    (err: unknown) => (err as { status?: number }).status === 502,
  )
})

for (const pending of [true, false]) {
flowTest(pending ? 'first business login automatically registers a pending device' : 'business login automatically refreshes an installed device binding', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-enroll-'))
  const nodeId = '11111111-1111-4111-8111-111111111111'
  const session = { userId: 'business-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }
  const refreshedSession = { ...session, accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43) }
  const claimToken = 'c'.repeat(43)
  let rejectBinding = true
  let holdBinding = true
  let bindingReached!: () => void
  const waitForBinding = new Promise<void>(resolve => { bindingReached = resolve })
  let releaseBinding!: () => void
  const bindingGate = new Promise<void>(resolve => { releaseBinding = resolve })
  const calls: string[] = []
  const registrations: Array<{ authorization: string | undefined; body: unknown }> = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url === '/api/node/heartbeat') { response.statusCode = 401; response.end('{}'); return }
    if (request.url?.startsWith('/business/') || request.url === '/api/device/register' || request.url === '/api/node/bind-account' || request.url === '/api/node/delete-account') calls.push(request.url)
    response.setHeader('content-type', 'application/json')
    if (request.url === '/business/account-access-server/call') {
      const input = JSON.parse(body).input
      if (input.action === 'login' || input.action === 'register') return response.end(JSON.stringify(session))
      if (input.action === 'refresh') return response.end(JSON.stringify(rotationReply(input, refreshedSession)))
      if (input.action === 'logout') return response.end(JSON.stringify({ ok: true }))
      if (input.action === 'status') return response.end(JSON.stringify({ userId: session.userId, username: 'owner' }))
      if (input.action === 'issue-device-claim') return response.end(JSON.stringify({ nodeId, userId: session.userId, claimToken, expiresAt: Date.now() + 60_000 }))
    }
    if (request.url === (pending ? '/api/device/register' : '/api/node/bind-account')) {
      if (holdBinding) { holdBinding = false; bindingReached(); await bindingGate }
      if (rejectBinding) { response.statusCode = 503; return response.end('{"error":"binding unavailable"}') }
      registrations.push({ authorization: request.headers.authorization, body: JSON.parse(body) })
      return response.end(JSON.stringify({ nodeId, userId: session.userId, username: 'owner' }))
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const artifactFile = join(root, 'account-access.json')
  const packed = await packAccountAccess('1.0.0', artifactFile)
  packed.manifest.sourceKind = 'teams'
  const bundleDir = join(root, 'bundle')
  await mkdir(bundleDir)
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(packed.manifest))
  await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(bundleDir, file), source)))
  const records: TelemetryRecord[] = []
  const openCore = () => startCore({ credential: 'account-local', dataDir: join(root, 'core'), daemonUrl: origin, businessUrl: origin, ...(pending ? { pendingNodeId: nodeId } : { controlUrl: origin, nodeId, nodeCredential: 'device-credential' }),
    initialBundles: [{ manifest: packed.manifest, artifactPath: bundleDir }], recordTelemetry: record => { records.push(record) } })
  let core = await openCore()
  const traceId = randomBytes(16).toString('hex')
  const login = flow.operation({ name: 'plugin.call', componentId: 'account-access', terminal: 'ok',
    read: () => records, operationId: () => records.find(record => record.kind === 'span' && record.name === 'plugin.call' && record.traceId === traceId)?.operationId,
    checkpoints: {
      registered: { event: 'account.device.bound', attributes: { componentId: 'account-access', bound: true } },
      saved: { event: 'account.session.saved', attributes: { componentId: 'account-access', action: 'login', authenticated: true } },
    } })
  try {
    const failedTrace = randomBytes(16).toString('hex')
    const registration = flow.operation({ name: 'plugin.call', componentId: 'account-access', terminal: 'error',
      read: () => records, operationId: () => records.find(record => record.kind === 'span' && record.name === 'plugin.call' && record.traceId === failedTrace)?.operationId,
      checkpoints: { saved: { event: 'account.session.saved', attributes: { componentId: 'account-access', action: 'register', authenticated: true } } } })
    const failedRequest = fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
      method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json', traceparent: `00-${failedTrace}-${randomBytes(8).toString('hex')}-01` },
      body: JSON.stringify({ action: 'register', username: 'owner', password: 'owner-password' }),
    })
    await waitForBinding
    const whileBinding = await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
      method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
    })).json()
    releaseBinding()
    const failed = await failedRequest
    const failure = await failed.json()
    const afterFailedBinding = await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
      method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
    })).json()
    await registration.checkpoint('saved', async (assert: Assertions) => {
      assert.equal(whileBinding.result.deviceBindingPending, true, 'in-flight bindDevice exposes Binding state so identity observers wait')
      assert.equal(whileBinding.result.deviceActivationPending, undefined)
      assert.equal(whileBinding.result.deviceBindError, undefined)
      assert.match(failure.error, /账号已登录，但当前设备绑定失败：/)
      assert.equal(failed.status, 400)
      assert.equal(afterFailedBinding.result.deviceBindingPending, undefined)
      assert.equal(afterFailedBinding.result.deviceActivationPending, undefined)
      assert.match(afterFailedBinding.result.deviceBindError, /账号已登录，但当前设备绑定失败：/, 'failed binding transitions Core to BindFailed with status.deviceBindError')
      assert.equal(records.some(record => record.traceId === failedTrace && record.name === 'account.device.bound'), false)
      await core.close()
      core = await openCore()
      const status = await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
        method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
      })).json()
      assert.deepEqual(status.result.account, { userId: session.userId, username: 'owner' })
      assert.equal(status.result.deviceActivationPending, undefined, 'failed binding must not announce an activation')
    })
    rejectBinding = false
    calls.length = 0
    const result = await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
      method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json', traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` },
      body: JSON.stringify({ action: 'login', username: 'owner', password: 'owner-password' }),
    })).json()
    await login.checkpoint('registered', (assert: Assertions) => {
      assert.deepEqual(registrations, [{ authorization: pending ? 'Bearer account-local' : 'Bearer device-credential', body: { claimToken } }])
    })
    await login.checkpoint('saved', async (assert: Assertions) => {
      assert.deepEqual(result.result, { account: { userId: session.userId, username: 'owner' }, device: { nodeId, bound: true } })
      const boundStatus = await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
        method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
      })).json()
      assert.equal(boundStatus.result.deviceActivationPending, pending ? true : undefined, 'only a successfully bound pending Core awaits replacement')
      assert.equal(boundStatus.result.deviceBindingPending, undefined)
      assert.equal(boundStatus.result.deviceBindError, undefined, 'successful binding clears BindFailed')
      assert.deepEqual(calls, ['/business/account-access-server/call', '/business/account-access-server/call', '/business/account-access-server/call', pending ? '/api/device/register' : '/api/node/bind-account'])
      const deletionResponse = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
        method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'delete-account' }),
      })
      assert.equal(deletionResponse.status, 400)
      assert.match((await deletionResponse.json()).error, /unsupported account command/)
      assert.equal(calls.includes('/api/node/delete-account'), false, 'removed command must not reach Control')
      const accountStatus = async () => (await (await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
        method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
      })).json()).result.account
      assert.deepEqual(await accountStatus(), { userId: session.userId, username: 'owner' })
      const logout = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
        method: 'POST', headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'logout' }),
      })
      assert.equal(logout.status, 200)
      assert.equal(await accountStatus(), null)

    })
  } finally {
    await core.close()
    try {
      if (process.env.ICODE_TEST_TRACE_RECORDS) await writeFile(process.env.ICODE_TEST_TRACE_RECORDS, JSON.stringify(records, null, 2))
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await rm(root, { recursive: true, force: true })
    }
  }
})

}

flowTest('account plugin loads through Core and Daemon no longer owns business identity', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-'))
  const records: TelemetryRecord[] = []
  const appliedOperation = bindObservedOperation(flow, () => records, { name: 'core.local_api', componentId: 'client-core', terminal: 'ok', checkpoints: {
    applied: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
  } })
  await appliedOperation.checkpoint('applied', async (checkpoint: Assertions) => {
  const artifactFile = join(root, 'account-access.json')
  const packed = await packAccountAccess('1.0.0', artifactFile)
  packed.manifest.sourceKind = 'teams'
  checkpoint.equal(packed.manifest.hostApi, '5')
  const uiSource = packed.files['ui.js']
  const ui = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(uiSource).toString('base64')}`)
  checkpoint.equal(ui.version, '1.0.0')
  checkpoint.equal(typeof ui.mount, 'function')

  const bundleDir = join(root, 'bundle')
  await mkdir(bundleDir)
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(packed.manifest))
  await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(bundleDir, file), source)))
  const core = await startCore({ credential: 'account-core', dataDir: join(root, 'core'), recordTelemetry: record => records.push(record) })
  try {
    const applied = await appliedOperation.run(() => {
      const headers = { authorization: 'Bearer account-core', 'content-type': 'application/json' }
      traceHeaders(headers)
      return fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, {
      method: 'POST', headers,
      body: JSON.stringify({ manifest: packed.manifest, artifactPath: bundleDir }),
    }) })
    checkpoint.equal(applied.status, 200)
  } finally {
    await core.close()
  }

  const dataDir = join(root, 'client')
  await mkdir(dataDir)
  const legacyFile = join(dataDir, 'account.json')
  const legacyBytes = '{"userId":"legacy-user","username":"legacy-name"}'
  await writeFile(legacyFile, legacyBytes)
  const daemon = await startDaemon({ port: 0, corePort: 0, credential: 'account-local', dataDir })
  try {
    for (const [method, path] of [['GET', '/api/account'], ['POST', '/api/account/register'], ['POST', '/api/account/login']]) {
      const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
        method, headers: { authorization: 'Bearer account-local', 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ username: 'new-account', password: 'new-password' }) } : {}),
      })
      checkpoint.equal(response.status, 404)
    }
    checkpoint.ok(!('account' in daemon.state()))
    checkpoint.equal(await readFile(legacyFile, 'utf8'), legacyBytes, 'retired local summary is preserved without becoming an identity source')
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

const renewalCore = async (options: { sessionExpiry: number; renewalFails?: boolean; holdRefresh?: boolean }) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-renew-'))
  const stale = { userId: 'business-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }
  const renewed = { userId: 'business-user', accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43), accessExpiresAt: Date.now() + 15 * 60_000 }
  const refreshCalls: number[] = []
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
  if (!options.holdRefresh) releaseRefresh()
  let activeRefreshToken = stale.refreshToken
  const businessAuthorizations: Array<string | undefined> = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/business/account-access-server/call' && JSON.parse(body).input?.action === 'refresh') {
      refreshCalls.push(Date.now())
      if (options.renewalFails || JSON.parse(body).input.refreshToken !== activeRefreshToken) { response.statusCode = 401; return response.end(JSON.stringify({ error: 'invalid refresh token' })) }
      const reply = rotationReply(JSON.parse(body).input, renewed)
      activeRefreshToken = renewed.refreshToken
      await refreshGate
      return response.end(JSON.stringify(reply))
    }
    if (request.url === '/business/business-example/call') {
      businessAuthorizations.push(request.headers.authorization)
      if (request.headers.authorization === `Bearer ${renewed.accessToken}`) return response.end(JSON.stringify({ ok: true }))
      response.statusCode = 401
      return response.end(JSON.stringify({ error: 'invalid business session' }))
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const artifactFile = join(root, 'account-access.json')
  const packed = await packAccountAccess('1.0.0', artifactFile)
  packed.manifest.sourceKind = 'teams'
  const bundleDir = join(root, 'bundle')
  await mkdir(bundleDir)
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(packed.manifest))
  await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(bundleDir, file), source)))
  const dataDir = join(root, 'core')
  const sessionFile = join(dataDir, 'plugins', 'account-access', 'data', 'session.json')
  await mkdir(dirname(sessionFile), { recursive: true })
  const storedSession = { businessUrl: origin, session: { ...stale, accessExpiresAt: options.sessionExpiry }, username: 'owner' }
  await writeFile(sessionFile, JSON.stringify(storedSession))
  const records: TelemetryRecord[] = []
  const core = await startCore({ credential: 'account-local', dataDir, businessUrl: origin, initialBundles: [{ manifest: packed.manifest, artifactPath: bundleDir }], recordTelemetry: record => records.push(record) })
  const invoke = (input: unknown, traceId?: string) => fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer account-local', 'content-type': 'application/json', ...(traceId ? { traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` } : {}) },
    body: JSON.stringify(input),
  })
  const traceOperation = (flow: Flow, traceId: string, checkpoints: Record<string, { event: string; attributes?: Record<string, string | number | boolean> }>, terminal: 'ok' | 'error' = 'ok', name = 'plugin.call') => flow.operation({
    name, componentId: 'account-access', terminal,
    read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === name && record.traceId === traceId)?.operationId,
    checkpoints,
  })
  let closing: Promise<void> | undefined
  const stopCore = () => closing ??= core.close()
  return {
    renewed, storedSession, records, sessionFile, refreshCalls, businessAuthorizations, invoke, traceOperation, releaseRefresh,
    stopCore,
    close: async () => {
      releaseRefresh()
      await stopCore()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await rm(root, { recursive: true, force: true })
    },
  }
}

flowTest('business calls renew an expired session before invoking and persist the rotated session', { category: 'business' }, async flow => {
  const harness = await renewalCore({ sessionExpiry: Date.now() - 60_000 })
  try {
    const traceId = randomBytes(16).toString('hex')
    const renewal = harness.traceOperation(flow, traceId, { renewed: { event: 'account.session.saved', attributes: { componentId: 'account-access', action: 'refresh', authenticated: true, reason: 'expired-before-request' } } }, 'ok', 'account.session.renew')
    const response = await harness.invoke({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }, traceId)
    await renewal.checkpoint('renewed', async (assert: Assertions) => {
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { result: { ok: true } })
      assert.equal(harness.refreshCalls.length, 1, 'the expired session renews exactly once before the business call')
      assert.deepEqual(harness.businessAuthorizations, [`Bearer ${harness.renewed.accessToken}`], 'the business call carries the rotated access token')
      const stored = JSON.parse(await readFile(harness.sessionFile, 'utf8'))
      assert.equal(stored.session.accessToken, harness.renewed.accessToken)
      assert.equal(stored.session.refreshToken, harness.renewed.refreshToken)
      assert.ok(typeof stored.session.accessExpiresAt === 'number' && stored.session.accessExpiresAt > Date.now(), 'the persisted expiry is restated from the renewal')
      assert.equal(stored.username, 'owner')
    })
  } finally {
    await harness.close()
  }
})

flowTest('concurrent business calls share one in-flight session renewal', { category: 'business' }, async flow => {
  const harness = await renewalCore({ sessionExpiry: Date.now() - 60_000, holdRefresh: true })
  try {
    const traces = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]
    const operations = traces.map(traceId => harness.traceOperation(flow, traceId, { called: { event: 'operation.started', attributes: { name: 'plugin.call' } } }))
    const pending = traces.map(traceId => harness.invoke({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }, traceId))
    await waitFor(() => traces.every(traceId => harness.records.some(record => record.traceId === traceId && record.name === 'operation.started' && record.attributes?.name === 'plugin.call')), Boolean, 'all callers entered the Worker')
    await waitFor(() => harness.refreshCalls.length, count => count === 1, 'shared refresh request held')
    harness.releaseRefresh()
    const responses = await Promise.all(pending)
    for (const [index, operation] of operations.entries()) {
      await operation.checkpoint('called', async (assert: Assertions) => {
        assert.equal(responses[index].status, 200)
        assert.deepEqual(await responses[index].json(), { result: { ok: true } })
        if (index === operations.length - 1) {
          assert.equal(harness.refreshCalls.length, 1, 'the rotated refresh token admits exactly one renewal')
          assert.equal(harness.businessAuthorizations.length, 3)
          assert.ok(harness.businessAuthorizations.every(authorization => authorization === `Bearer ${harness.renewed.accessToken}`))
          assert.equal(harness.records.filter(record => record.name === 'account.session.saved' && record.attributes?.action === 'refresh').length, 1, 'the renewal is observable exactly once')
          assert.equal(harness.records.filter(record => record.kind === 'span' && record.name === 'account.session.renew').length, 1, 'followers share the renewal operation')
        }
      })
    }
  } finally {
    await harness.close()
  }
})

flowTest('business calls rejected with 401 renew once and retry once', { category: 'business' }, async flow => {
  const harness = await renewalCore({ sessionExpiry: Date.now() + 15 * 60_000 })
  try {
    const traceId = randomBytes(16).toString('hex')
    const renewal = harness.traceOperation(flow, traceId, { renewed: { event: 'account.session.saved', attributes: { componentId: 'account-access', action: 'refresh', authenticated: true, reason: 'rejected-401' } } }, 'ok', 'account.session.renew')
    const response = await harness.invoke({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }, traceId)
    await renewal.checkpoint('renewed', async (assert: Assertions) => {
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { result: { ok: true } })
      assert.deepEqual(harness.businessAuthorizations, [`Bearer ${'a'.repeat(43)}`, `Bearer ${harness.renewed.accessToken}`], 'the rejected token is retried once with the rotated token')
      assert.equal(harness.refreshCalls.length, 1)
      const stored = JSON.parse(await readFile(harness.sessionFile, 'utf8'))
      assert.equal(stored.session.refreshToken, harness.renewed.refreshToken)
    })
  } finally {
    await harness.close()
  }
})

flowTest('failed renewals surface explicit errors without discarding the stored session', { category: 'business' }, async flow => {
  const harness = await renewalCore({ sessionExpiry: Date.now() - 60_000, renewalFails: true })
  try {
    const traceId = randomBytes(16).toString('hex')
    const failure = harness.traceOperation(flow, traceId, { called: { event: 'operation.started', attributes: { name: 'account.session.renew' } } }, 'error', 'account.session.renew')
    const response = await harness.invoke({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }, traceId)
    await failure.checkpoint('called', async (assert: Assertions) => {
      assert.equal(response.status, 400)
      const body = await response.json() as { error?: string }
      assert.match(body.error ?? '', /business request failed \(401\)/, 'the renewal failure is reported explicitly')
      assert.equal(harness.refreshCalls.length, 1)
      assert.deepEqual(harness.businessAuthorizations, [], 'the business call is never issued with the stale token')
      assert.deepEqual(JSON.parse(await readFile(harness.sessionFile, 'utf8')).session, harness.storedSession.session, 'the prior session is retained with its pending rotation')
      assert.equal(harness.records.some(record => record.name === 'account.session.saved' && record.attributes?.action === 'refresh'), false, 'no renewal is reported as saved')
    })
  } finally {
    await harness.close()
  }
})

flowTest('stopping the plugin joins an in-flight rotation instead of losing it', { category: 'business' }, async flow => {
  const harness = await renewalCore({ sessionExpiry: Date.now() - 60_000, holdRefresh: true })
  try {
    const traceId = randomBytes(16).toString('hex')
    const call = harness.traceOperation(flow, traceId, { called: { event: 'operation.started', attributes: { name: 'plugin.call' } } }, 'error')
    const renewal = harness.traceOperation(flow, traceId, {
      renewed: { event: 'account.session.saved', attributes: { componentId: 'account-access', action: 'refresh', authenticated: true, reason: 'expired-before-request' } },
    }, 'ok', 'account.session.renew')
    const startedAt = Date.now()
    const bounded = await harness.invoke({ action: 'invoke', componentId: 'business-example', input: { action: 'list' }, timeoutMs: 1_000 }, traceId)
    await call.checkpoint('called', async (assert: Assertions) => {
      assert.equal(bounded.status, 400)
      assert.ok(Date.now() - startedAt < 3_000, 'the caller stops waiting at its bound instead of following the renewal')
      assert.equal(harness.refreshCalls.length, 1, 'the shared renewal is still in flight when the caller gives up')
      assert.deepEqual(JSON.parse(await readFile(harness.sessionFile, 'utf8')).session, harness.storedSession.session, 'the rotation is not published yet')
    })
    const stopping = harness.stopCore()
    await waitFor(() => harness.records.some(record => record.name === 'core.http.drained'), Boolean, 'Core entered shutdown with renewal still held')
    harness.releaseRefresh()
    await stopping
    await renewal.checkpoint('renewed', async (assert: Assertions) => {
      const stored = JSON.parse(await readFile(harness.sessionFile, 'utf8'))
      assert.equal(stored.session.refreshToken, harness.renewed.refreshToken, 'the rotated refresh token survives the plugin stop')
      assert.equal(stored.session.accessToken, harness.renewed.accessToken)
    })
  } finally {
    await harness.close()
  }
})


async function renewalRules(t: TestContext, options: { expired: boolean; refreshDelayMs: number; businessDelayMs?: number }) {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-renew-rules-'))
  const { context, records } = observedTestContext('account-renew-rules')
  const pending = new Set<() => void>()
  t.after(async () => {
    for (const cancel of [...pending]) cancel()
    try { await context.fiber.dispose() }
    finally { t.mock.timers.reset(); await rm(root, { recursive: true, force: true }) }
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const stale = { userId: 'business-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + (options.expired ? -60_000 : 900_000) }
  const renewed = { ...stale, accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
  const origin = 'http://127.0.0.1:1'
  const dataDir = join(root, 'data'), sessionFile = join(dataDir, 'session.json')
  await mkdir(dataDir)
  const storedSession = { businessUrl: origin, session: stale, username: 'owner' }
  await writeFile(sessionFile, JSON.stringify(storedSession))
  const refreshCalls: number[] = [], businessAuthorizations: Array<string | null> = [], requestBudgets: number[] = [], businessTimeoutHeaders: Array<string | null> = []
  let activeRefreshToken = stale.refreshToken
  let committedRotation: { command: string; reply: unknown } | undefined
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    requestBudgets.push(milliseconds)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), milliseconds)
    return controller.signal
  })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), body = JSON.parse(String(init?.body)), signal = init?.signal
    if (url.origin !== origin) throw new Error('Unexpected origin in renewal rules test')
    let result: Response, delay: number
    if (url.pathname === '/business/account-access-server/call' && body.input.action === 'refresh') {
      refreshCalls.push(Date.now())
      if (committedRotation?.command === JSON.stringify(body.input)) return Response.json(committedRotation.reply)
      if (body.input.refreshToken !== activeRefreshToken) return Response.json({ error: 'invalid refresh token' }, { status: 401 })
      const reply = rotationReply(body.input, renewed)
      committedRotation = { command: JSON.stringify(body.input), reply }
      activeRefreshToken = renewed.refreshToken
      result = Response.json(reply); delay = options.refreshDelayMs
    } else if (url.pathname === '/business/business-example/call') {
      const authorization = new Headers(init?.headers).get('authorization')
      businessAuthorizations.push(authorization)
      result = authorization === `Bearer ${renewed.accessToken}` ? Response.json({ ok: true }) : Response.json({ error: 'invalid session' }, { status: 401 })
      delay = options.businessDelayMs ?? 0
    } else if (url.pathname === '/business/agent-resources-server/call') {
      businessTimeoutHeaders.push(new Headers(init?.headers).get('x-icode-business-call-timeout-ms'))
      result = Response.json({ ok: true }); delay = 0
    } else throw new Error('Unexpected request in renewal rules test')
    signal?.throwIfAborted()
    if (!delay) return result
    return new Promise<Response>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer); pending.delete(cancel); signal?.removeEventListener('abort', aborted)
        if (error) reject(error); else resolve(result)
      }
      const cancel = () => finish(new Error('renewal fixture disposed'))
      const aborted = () => finish(signal?.reason)
      const timer = setTimeout(() => finish(), delay)
      pending.add(cancel)
      signal?.addEventListener('abort', aborted, { once: true })
    })
  })
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown): Promise<any> }
  return {
    records, storedSession, renewed, refreshCalls, businessAuthorizations, requestBudgets, businessTimeoutHeaders,
    call: (timeoutMs?: number, componentId = 'business-example', inputAction = 'list') => account.call({ action: 'invoke', componentId, input: { action: inputAction }, ...(timeoutMs === undefined ? {} : { timeoutMs }) }),
    status: () => account.call({ action: 'status' }),
    readSession: async () => JSON.parse(await readFile(sessionFile, 'utf8')),
    async advance(milliseconds: number) { t.mock.timers.tick(milliseconds); await setImmediate() },
    async ready<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, label: string) {
      const deadline = performance.now() + 3_000
      do { const value = await read(); if (accept(value)) return value; await setImmediate() } while (performance.now() < deadline)
      throw new Error(`renewal did not settle: ${label}`)
    },
  }
}

caseTest('a declared business call bound covers a slow 401 renewal instead of outliving it', {
  category: 'unit', timeout: 10_000, reason: 'Production account business logic, real session persistence and controlled HTTP responses verify the total caller deadline and late shared renewal under virtual time; Core/Worker wiring is covered separately.',
}, async t => {
  const h = await renewalRules(t, { expired: false, refreshDelayMs: 2_500, businessDelayMs: 1_500 })
  const failed = checkpoint.rejects(h.call(2_500), /exceeded its 2500ms budget|aborted due to timeout/)
  await h.ready(() => h.businessAuthorizations.length, count => count === 1, 'first business request')
  await h.advance(1_500)
  await h.ready(() => h.refreshCalls.length, count => count === 1, '401 renewal')
  await h.advance(1_000)
  await failed
  checkpoint.equal(h.businessAuthorizations.length, 1, 'expired caller never retries')
  checkpoint.deepEqual((await h.readSession()).session, h.storedSession.session, 'shared renewal is still pending at the caller deadline')
  await h.advance(1_500)
  await h.ready(() => h.records.some(record => record.name === 'account.session.saved' && record.attributes?.reason === 'rejected-401'), Boolean, 'late rotation completed')
  checkpoint.deepEqual((await h.readSession()).session, h.renewed)
  checkpoint.equal(h.businessAuthorizations.length, 1)
  const later = h.call(10_000)
  await h.ready(() => h.businessAuthorizations.length, count => count === 2, 'later request')
  await h.advance(1_500)
  checkpoint.deepEqual(await later, { ok: true })
  checkpoint.equal(h.refreshCalls.length, 1)
  checkpoint.ok(h.records.some(record => record.name === 'account.session.saved' && record.attributes?.reason === 'rejected-401'))
})

caseTest('default business calls include a shared renewal and the business request in one budget', {
  category: 'unit', timeout: 10_000, reason: 'Virtual time tests the unchanged default ten-second budget across a shared renewal and business response; the real account module persists the rotation while an independent longer caller succeeds.',
}, async t => {
  const h = await renewalRules(t, { expired: true, refreshDelayMs: 6_000, businessDelayMs: 6_000 })
  const generous = h.call(25_000)
  await h.ready(() => h.refreshCalls.length, count => count === 1, 'shared renewal')
  const failed = checkpoint.rejects(h.call(), /exceeded its 10000ms budget|aborted due to timeout/)
  await h.advance(6_000)
  await h.ready(() => h.businessAuthorizations.length, count => count === 2, 'both callers use the renewed session')
  await h.advance(4_000)
  await failed
  await h.advance(2_000)
  checkpoint.deepEqual(await generous, { ok: true })
  checkpoint.equal(h.refreshCalls.length, 1)
  checkpoint.deepEqual(h.businessAuthorizations, [`Bearer ${h.renewed.accessToken}`, `Bearer ${h.renewed.accessToken}`])
  checkpoint.deepEqual((await h.status()).account, { userId: h.renewed.userId, username: 'owner' })
  checkpoint.equal((await h.readSession()).session.refreshToken, h.renewed.refreshToken)
})

caseTest('only agent resource publish may declare the long object sealing budget', { category: 'unit', reason: 'Large package sealing needs a bounded 600-second authenticated call; the longer account-layer ceiling is restricted to agent-resources-server version.publish and does not widen ordinary business calls or other resource commands.' }, async t => {
  const h = await renewalRules(t, { expired: false, refreshDelayMs: 0 })
  await checkpoint.rejects(h.call(26_000, 'business-example'), /business call timeout/)
  await checkpoint.rejects(h.call(600_000, 'agent-resources-server'), /business call timeout/)
  checkpoint.deepEqual(await h.call(600_000, 'agent-resources-server', 'version.publish'), { ok: true })
  checkpoint.deepEqual(h.requestBudgets, [600_000], 'the resource service call was accepted with its explicit bounded budget')
  checkpoint.deepEqual(h.businessTimeoutHeaders, ['600000'], 'the budget is forwarded for the Business Host to extend only the authorized publish Worker call')
})

caseTest('a long business call budget does not extend the shared renewal request timeout', {
  category: 'unit', timeout: 10_000, reason: 'The production renewal retains its native AbortSignal ten-second budget even when a caller allows twenty-five seconds; virtual time controls the timer boundary while the stored identity and plugin remain usable.',
}, async t => {
  const h = await renewalRules(t, { expired: true, refreshDelayMs: 12_000 })
  const failed = checkpoint.rejects(h.call(25_000), /aborted due to timeout/)
  await h.ready(() => h.refreshCalls.length, count => count === 1, 'renewal request')
  checkpoint.deepEqual(h.requestBudgets, [10_000], 'shared renewal uses its own default request budget')
  await h.advance(10_000)
  await failed
  checkpoint.deepEqual(h.businessAuthorizations, [])
  checkpoint.deepEqual((await h.readSession()).session, h.storedSession.session)
  checkpoint.deepEqual((await h.status()).account, { userId: h.renewed.userId, username: 'owner' })
  checkpoint.deepEqual(await h.call(25_000), { ok: true })
  checkpoint.equal((await h.readSession()).pendingRotation, undefined)
  checkpoint.equal(h.refreshCalls.length, 2, 'a later call replays the same committed operation')
})

caseTest('guarded business retries bind the real Core and Worker invocation to its token subject and fixed Service', {
  category: 'unit', reason: 'Runs the production account plugin through real Core and Worker channels against controlled HTTP authorities; no business permissions are simulated as successful business validation.', timeout: 60_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const { clientRequestIdentityHeader } = await import('../../../../framework/shared/plugin-contracts/calls.js')
  const root = await mkdtemp(join(tmpdir(), 'account-bound-retry-'))
  const outbound: Array<{ service: number; authorization?: string; input: unknown }> = []
  const tokens = { owner: { userId: 'subject-owner', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }, other: { userId: 'subject-other', accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43) } }
  let arrived!: () => void, release!: () => void
  const atBusiness = new Promise<void>(resolve => { arrived = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const services = [0, 1].map(service => createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    response.setHeader('content-type', 'application/json')
    if (request.url === '/business/account-access-server/call') {
      if (input.action === 'login') return void response.end(JSON.stringify(tokens[input.username as keyof typeof tokens]))
      if (input.action === 'logout') return void response.end('{"ok":true}')
      if (input.action === 'status') { const owner = request.headers.authorization === `Bearer ${tokens.owner.accessToken}`; return void response.end(JSON.stringify({ userId: owner ? tokens.owner.userId : tokens.other.userId, username: owner ? 'owner' : 'other' })) }
      response.statusCode = 500; return void response.end('{"error":"unexpected account request; changed identity must not renew"}')
    }
    outbound.push({ service, authorization: request.headers.authorization, input })
    if (input.action === 'race-401') { arrived(); await released; response.statusCode = 401; return void response.end('{"error":"expired"}') }
    response.end(JSON.stringify({ accepted: input }))
  }))
  const cores: Awaited<ReturnType<typeof startCore>>[] = []
  try {
    for (const service of services) await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
    const origins = services.map(service => `http://127.0.0.1:${(service.address() as { port: number }).port}`)
    const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
    packed.manifest.sourceKind = 'teams'
    const accountDir = join(root, 'account'); await mkdir(accountDir)
    await writeFile(join(accountDir, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, content]) => writeFile(join(accountDir, name), content)))
    const artifacts: NonNullable<Parameters<typeof startCore>[0]['initialBundles']> = [{ manifest: packed.manifest, artifactPath: accountDir }]
    for (const id of ['retry-owner', 'retry-relay']) {
      const directory = join(root, id); await mkdir(directory)
      const manifest = { id, version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business' as const, id: 'retry-owner' },
        dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }], ...(id === 'retry-owner' ? { hostDispatch: true } : { dispatchActions: ['relay'] }) }
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(directory, 'contract.mjs'), 'export const version=1')
      const source = id === 'retry-owner'
        ? `export const version='1.0.0';export default (ctx,config)=>ctx.provide('retry-owner',{version,health:()=>true,call:(input,call)=>input.mode==='dispatch'?config.dispatch.call('retry-relay',{action:'relay',input:input.input}):input.mode==='background'?config.dependencies.call('account-access',{action:'invoke',componentId:'business-example',input:input.input}):call('account-access',{action:'invoke',componentId:'business-example',input:input.input})})`
        : `export const version='1.0.0';export default ctx=>ctx.provide('retry-relay',{version,health:()=>true,call:(input,call)=>call('account-access',{action:'invoke',componentId:'business-example',input:input.input})})`
      await writeFile(join(directory, 'business.mjs'), source)
      artifacts.push({ manifest, artifactPath: directory })
    }
    const open = async (service: number) => {
      const core = await startCore({ port: 0, credential: 'retry-local', dataDir: join(root, `core-${service}`), businessUrl: origins[service] }); cores.push(core)
      for (const artifact of artifacts) {
        const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer retry-local', 'content-type': 'application/json' }, body: JSON.stringify(artifact) })
        checkpoint.equal(response.status, 200, await response.text())
      }
      return core
    }
    const core = await open(0)
    const request = async (target: typeof core, component: string, input: unknown, identity?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${target.port}/api/bundles/${component}/${identity === undefined ? 'call' : 'call-bound'}`, { method: 'POST', headers: { authorization: 'Bearer retry-local', 'content-type': 'application/json', ...(identity === undefined ? {} : { [clientRequestIdentityHeader]: JSON.stringify(identity) }) }, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() as { result?: any; error?: string } }
    }
    const login = (target: typeof core, username: string) => request(target, 'account-access', { action: 'login', username, password: 'password' })
    checkpoint.equal((await login(core, 'owner')).status, 200)
    const identity = (await request(core, 'account-access', { action: 'request-identity' })).body.result
    checkpoint.deepEqual(identity, { contractVersion: 1, subject: tokens.owner.userId, serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(origins[0]!).href).digest('hex') })
    checkpoint.deepEqual((await request(core, 'account-access', { action: 'request-identity' })).body.result, identity)
    const original = { action: 'save', operationId: 'same-operation', body: { value: 'preserved' } }
    for (const mode of ['peer', 'background', 'dispatch']) {
      checkpoint.equal((await request(core, 'retry-owner', { mode, input: original }, identity)).status, 200)
      checkpoint.deepEqual(outbound.at(-1), { service: 0, authorization: `Bearer ${tokens.owner.accessToken}`, input: original })
    }
    const count = outbound.length
    const absent = await fetch(`http://127.0.0.1:${core.port}/api/bundles/retry-owner/call-bound`, { method: 'POST', headers: { authorization: 'Bearer retry-local', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'peer', input: original }) })
    checkpoint.equal(absent.status, 400)
    const ordinary = await fetch(`http://127.0.0.1:${core.port}/api/bundles/retry-owner/call`, { method: 'POST', headers: { authorization: 'Bearer retry-local', 'content-type': 'application/json', [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: JSON.stringify({ mode: 'peer', input: original }) })
    checkpoint.equal(ordinary.status, 400)
    checkpoint.equal(outbound.length, count, 'missing guard and guard on the ordinary route both refuse before invocation')
    checkpoint.equal((await request(core, 'retry-owner', { mode: 'peer', input: original }, { ...identity, actor: 'admin' })).status, 400)
    checkpoint.equal(outbound.length, count)
    const racing = request(core, 'retry-owner', { mode: 'peer', input: { action: 'race-401' } }, identity)
    await atBusiness
    checkpoint.equal((await login(core, 'other')).status, 200)
    release()
    checkpoint.match((await racing).body.error!, /account-request-identity-changed/)
    checkpoint.equal(outbound.length, count + 1, '401 after an account switch must not replay using the new account token')
    for (const mode of ['peer', 'background', 'dispatch']) checkpoint.match((await request(core, 'retry-owner', { mode, input: original }, identity)).body.error!, /account-request-identity-changed/)
    checkpoint.equal(outbound.length, count + 1, 'all host channels retain the original fence')
    const otherService = await open(1)
    checkpoint.equal((await login(otherService, 'owner')).status, 200)
    const otherIdentity = (await request(otherService, 'account-access', { action: 'request-identity' })).body.result
    checkpoint.equal(otherIdentity.subject, identity.subject)
    checkpoint.notEqual(otherIdentity.serviceBindingId, identity.serviceBindingId)
    checkpoint.match((await request(otherService, 'retry-owner', { mode: 'peer', input: original }, identity)).body.error!, /account-request-identity-changed/)
    checkpoint.equal(outbound.length, count + 1, 'same subject on a new Service does not authorize replay')
    checkpoint.equal((await request(otherService, 'retry-owner', { mode: 'peer', input: original }, otherIdentity)).status, 200)
    checkpoint.equal(outbound.at(-1)!.service, 1)
    const { build } = await import('esbuild')
    const { execFileSync } = await import('node:child_process')
    const oldSource = execFileSync('git', ['show', '578f77eed75629b2e489fce08e84805cd7de0bba:business/foundation/account-access/src/business.ts'], { encoding: 'utf8' })
    const oldBundle = await packAccountAccess('1.1.0', join(root, 'older-account.json'))
    oldBundle.manifest.sourceKind = 'teams'
    const built = await build({ stdin: { contents: oldSource, resolveDir: join(process.cwd(), 'business/foundation/account-access/src'), sourcefile: 'business.ts', loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify('1.1.0') } })
    oldBundle.files['business.js'] = built.outputFiles[0]!.text
    const olderDirectory = join(root, 'older-account'); await mkdir(olderDirectory)
    await writeFile(join(olderDirectory, 'manifest.json'), JSON.stringify(oldBundle.manifest))
    await Promise.all(Object.entries(oldBundle.files).map(([name, text]) => writeFile(join(olderDirectory, name), text)))
    const applied = await fetch(`http://127.0.0.1:${otherService.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer retry-local', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: oldBundle.manifest, artifactPath: olderDirectory }) })
    checkpoint.equal(applied.status, 200, await applied.text())
    const beforeOlderProvider = outbound.length
    checkpoint.match((await request(otherService, 'retry-owner', { mode: 'peer', input: original }, otherIdentity)).body.error!, /unsupported account command/)
    checkpoint.equal(outbound.length, beforeOlderProvider, 'old provider cannot silently ignore the new request context')
  } finally {
    release()
    await Promise.all(cores.map(core => core.close()))
    await Promise.all(services.map(service => new Promise<void>((resolve, reject) => service.close(error => error ? reject(error) : resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a new account identity cannot enable guarded writes through the actual pre-guard Core and Gateway', {
  category: 'harness', reason: 'Runs frozen pre-guard production host source with the new packed account provider; successful discovery must not imply support for guarded execution.', timeout: 60_000,
}, async () => {
  const { execFile, spawn } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'account-old-host-'))
  let writes = 0
  const service = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    response.setHeader('content-type', 'application/json')
    if (request.url === '/business/account-access-server/call' && input.action === 'login') return void response.end(JSON.stringify({ userId: 'same-subject', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }))
    if (request.url === '/business/account-access-server/call' && input.action === 'status') return void response.end('{"userId":"same-subject","username":"owner"}')
    writes++; response.end('{"ok":true}')
  })
  let child: ReturnType<typeof spawn> | undefined
  let childClosed: Promise<unknown> | undefined
  try {
    await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
    const businessUrl = `http://127.0.0.1:${(service.address() as { port: number }).port}`
    const frozen = join(root, 'pre-guard'); await mkdir(frozen)
    const archive = join(root, 'host.tar')
    await promisify(execFile)('git', ['archive', '--format=tar', '--output', archive, '578f77eed75629b2e489fce08e84805cd7de0bba', 'framework', 'business', 'observability', 'operations', 'engineering', 'package.json', 'package-lock.json', 'tsconfig.json'])
    await promisify(execFile)('tar', ['-xf', archive, '-C', frozen])
    const lockPath = join(frozen, 'package-lock.json')
    const lock = await readFile(lockPath)
    const npmCli = process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
      npm_config_cache: process.env.npm_config_cache,
    }
    await promisify(execFile)(process.execPath, [npmCli, 'ci', '--include=dev', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: frozen, env })
    checkpoint.ok((await lstat(join(frozen, 'node_modules'))).isDirectory())
    checkpoint.deepEqual(await readFile(lockPath), lock)
    const published = JSON.parse(await readFile(join(frozen, 'node_modules/libnpmpublish/package.json'), 'utf8'))
    checkpoint.equal(published.version, JSON.parse(lock.toString()).packages['node_modules/libnpmpublish'].version)
    const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
    packed.manifest.sourceKind = 'teams'
    const businessOnlyManifest: Partial<typeof packed.manifest> = { ...packed.manifest }
    delete businessOnlyManifest.ui; delete businessOnlyManifest.uiApi
    delete businessOnlyManifest.contributions; delete businessOnlyManifest.uiExtensions
    const businessFiles = [packed.manifest.business, packed.manifest.contract]
    if (businessFiles.some(name => typeof name !== 'string' || typeof packed.files[name] !== 'string')) throw new Error('The account fixture requires its original business and contract bytes')
    const directory = join(root, 'new-account-business-only'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(businessOnlyManifest))
    await Promise.all(businessFiles.map(name => writeFile(join(directory, name!), packed.files[name!]!)))
    const ownerDir = join(root, 'owner'); await mkdir(ownerDir)
    const owner = { id: 'retry-owner', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'retry-owner' }, dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }] }
    await writeFile(join(ownerDir, 'manifest.json'), JSON.stringify(owner))
    await writeFile(join(ownerDir, 'contract.mjs'), 'export const version=1')
    await writeFile(join(ownerDir, 'business.mjs'), `export const version='1.0.0';export default ctx=>ctx.provide('retry-owner',{version,health:()=>true,call:(input,call)=>call('account-access',{action:'invoke',componentId:'business-example',input})})`)
    const options = { port: 0, credential: 'old-host-local', dataDir: join(root, 'core'), businessUrl }
    await installClientPlatformFixture(options.dataDir, {}, supportedHostApis)
    const program = `import {once} from 'node:events';import {startCore} from ${JSON.stringify(pathToFileURL(join(frozen, 'framework/client/core/src/runtime.ts')).href)};import {startUiServer} from ${JSON.stringify(pathToFileURL(join(frozen, 'framework/client/gateway/src/server.ts')).href)};process.env.ICODE_LOCAL_CREDENTIAL='old-host-local';const core=await startCore(${JSON.stringify(options)});const gateway=startUiServer(0,'http://127.0.0.1:'+core.port);await once(gateway,'listening');process.stdout.write(JSON.stringify({core:core.port,gateway:gateway.address().port})+'\\n');process.on('message',async()=>{gateway.closeAllConnections();await new Promise(r=>gateway.close(r));await gateway.closeTrace();await core.close();process.exit(0)})`
    const programFile = join(frozen, 'historical-host.mjs'); await writeFile(programFile, program)
    child = spawn(process.execPath, ['--import', 'tsx', programFile], { cwd: frozen, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    childClosed = new Promise<void>(resolve => child!.once('close', () => resolve()))
    let stderr = '', stdout = ''
    child.stderr!.on('data', value => { stderr = (stderr + String(value)).slice(-16_384) })
    const ports = await new Promise<{ core: number; gateway: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('historical host startup did not complete: ' + stderr)), 20_000)
      child!.stdout!.on('data', value => { stdout += String(value); const line = stdout.split('\n').slice(0, -1).find(line => line.startsWith('{"core":')); if (line) { clearTimeout(timer); resolve(JSON.parse(line)) } })
      child!.once('exit', () => { clearTimeout(timer); reject(new Error('historical host exited during startup: ' + stderr)) })
      child!.once('error', error => { clearTimeout(timer); reject(error) })
    })
    const coreUrl = `http://127.0.0.1:${ports.core}`, gatewayUrl = `http://127.0.0.1:${ports.gateway}`
    const headers = { authorization: 'Bearer old-host-local', 'content-type': 'application/json' }
    for (const artifact of [{ manifest: businessOnlyManifest, artifactPath: directory }, { manifest: owner, artifactPath: ownerDir }]) {
      const response = await fetch(coreUrl + '/api/bundles/apply', { method: 'POST', headers, body: JSON.stringify(artifact) })
      checkpoint.equal(response.status, 200, await response.text())
    }
    checkpoint.equal((await fetch(coreUrl + '/api/bundles/account-access/call', { method: 'POST', headers, body: JSON.stringify({ action: 'login', username: 'owner', password: 'password' }) })).status, 200)
    const identityResponse = await fetch(coreUrl + '/api/bundles/account-access/call', { method: 'POST', headers, body: '{"action":"request-identity"}' })
    checkpoint.equal(identityResponse.status, 200)
    const identity = (await identityResponse.json() as { result: unknown }).result
    const command = { action: 'save', operationId: 'original-operation', body: { value: 'unchanged' } }
    const identityHeader = { 'x-icode-expected-identity': JSON.stringify(identity) }
    checkpoint.equal((await fetch(coreUrl + '/api/bundles/retry-owner/call-bound', { method: 'POST', headers: { ...headers, ...identityHeader }, body: JSON.stringify(command) })).status, 404)
    const browser = await fetch(gatewayUrl + '/api/browser-session', { method: 'POST', headers: { origin: gatewayUrl } })
    const csrf = (await browser.json() as { csrfToken: string }).csrfToken
    const cookie = browser.headers.get('set-cookie')!.split(';', 1)[0]!
    checkpoint.equal((await fetch(gatewayUrl + '/api/bundles/retry-owner/call-bound', { method: 'POST', headers: { 'content-type': 'application/json', origin: gatewayUrl, cookie, 'x-icode-csrf': csrf, ...identityHeader }, body: JSON.stringify(command) })).status, 404)
    checkpoint.equal(writes, 0, 'successful new account discovery cannot downgrade the original command to the old ordinary route')
  } finally {
    if (child?.connected) child.send('stop')
    if (childClosed) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([childClosed, new Promise<void>(resolve => { timer = setTimeout(() => { child?.kill(); resolve() }, 5_000) })])
      if (timer) clearTimeout(timer)
      await childClosed
    }
    service.closeAllConnections()
    await new Promise<void>((resolve, reject) => service.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the public Core account directory authenticates fixed read commands and preserves the identity fence', {
  category: 'unit', reason: 'Runs real public Core and the production account Worker against a controlled authenticated directory authority; server directory business rules remain unchanged.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'account-directory-'))
  const { clientRequestIdentityHeader } = await import('../../../../framework/shared/plugin-contracts/calls.js')
  const people = [{ id: 'subject-owner', username: 'owner' }, { id: 'subject-other', username: 'other' }]
  const owner = { userId: people[0]!.id, accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }
  const renewed = { ...owner, accessToken: 'c'.repeat(43), refreshToken: 't'.repeat(43) }
  const other = { userId: people[1]!.id, accessToken: 'b'.repeat(43), refreshToken: 's'.repeat(43) }
  const reads: Array<{ service: number; input: unknown; authorization?: string }> = []
  const requests: string[] = []
  let customProfileReply: Record<string, unknown> | undefined
  let customProfileError: string | undefined
  const services = [0, 1].map(service => createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input, authorization = request.headers.authorization
    requests.push(`${service}:${input.action}`)
    response.setHeader('content-type', 'application/json')
    if (request.url !== '/business/account-access-server/call') { response.statusCode = 404; return void response.end('{}') }
    if (input.action === 'login') return void response.end(JSON.stringify(input.username === 'owner' ? owner : other))
    if (input.action === 'status') { const subject = authorization === `Bearer ${other.accessToken}` ? other.userId : owner.userId; return void response.end(JSON.stringify({ userId: subject, username: subject === owner.userId ? 'owner' : 'other' })) }
    if (input.action === 'refresh' && input.refreshToken === owner.refreshToken) return void response.end(JSON.stringify(rotationReply(input, renewed)))
    if (input.action === 'profile-get' || input.action === 'profile-update' || input.action === 'profile-sync' || input.action === 'profile-confirm') {
      reads.push({ service, input, authorization })
      if (![owner.accessToken, renewed.accessToken, other.accessToken].some(token => authorization === `Bearer ${token}`)) { response.statusCode = 401; return void response.end('{"error":"expired"}') }
      if (customProfileError) { response.statusCode = 400; return void response.end(JSON.stringify({ error: customProfileError })) }
      const subject = authorization === `Bearer ${other.accessToken}` ? other.userId : owner.userId
      const username = subject === owner.userId ? 'owner' : 'other'
      const profileMarks = { confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: false }
      return void response.end(JSON.stringify(customProfileReply ?? (input.action === 'profile-update'
        ? { userId: subject, username, displayName: input.displayName, ...(input.department ? { department: input.department } : {}), updatedAt: '2026-11-30T00:00:00.000Z', ...profileMarks }
        : { userId: subject, username, displayName: '昵称', updatedAt: '2026-11-30T00:00:00.000Z', ...profileMarks })))
    }
    if (input.action === 'users' || input.action === 'lookup-users') {
      reads.push({ service, input, authorization })
      if (![owner.accessToken, renewed.accessToken, other.accessToken].some(token => authorization === `Bearer ${token}`)
        || input.query === 'renew' && authorization === `Bearer ${owner.accessToken}`) { response.statusCode = 401; return void response.end('{"error":"expired"}') }
      return void response.end(JSON.stringify(people.filter(person => input.action === 'lookup-users' ? input.userIds.includes(person.id) : person.username.includes(input.query ?? ''))))
    }
    response.statusCode = 400; response.end('{"error":"unsupported test authority action"}')
  }))
  const cores: Awaited<ReturnType<typeof startCore>>[] = []
  try {
    for (const server of services) await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
    packed.manifest.sourceKind = 'teams'
    const directory = join(root, 'bundle'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, content]) => writeFile(join(directory, name), content)))
    const request = async (core: typeof cores[number], input: unknown, identity?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/${identity === undefined ? 'call' : 'call-bound'}`, { method: 'POST', headers: { authorization: 'Bearer directory-local', 'content-type': 'application/json', ...(identity === undefined ? {} : { [clientRequestIdentityHeader]: JSON.stringify(identity) }) }, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() as { result?: any; error?: string } }
    }
    const open = async (service: number) => {
      const core = await startCore({ port: 0, credential: 'directory-local', dataDir: join(root, `core-${service}`), businessUrl: `http://127.0.0.1:${(services[service]!.address() as { port: number }).port}` }); cores.push(core)
      const applied = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer directory-local', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: packed.manifest, artifactPath: directory }) })
      checkpoint.equal(applied.status, 200, await applied.text())
      return core
    }
    const core = await open(0)
    checkpoint.match((await request(core, { action: 'directory', input: { action: 'users' } })).body.error!, /business login is required/)
    checkpoint.equal(reads.length, 0)
    checkpoint.equal((await request(core, { action: 'login', username: 'owner', password: 'password' })).status, 200)
    const identity = (await request(core, { action: 'request-identity' })).body.result
    const users = await request(core, { action: 'directory', input: { action: 'users', query: 'own' } }, identity)
    checkpoint.equal(users.status, 200)
    checkpoint.deepEqual(users.body.result, [people[0]])
    checkpoint.deepEqual((await request(core, { action: 'directory', input: { action: 'lookup-users', userIds: [other.userId] } }, identity)).body.result, [people[1]])
    checkpoint.equal(reads.at(-1)!.authorization, `Bearer ${owner.accessToken}`)
    const fetchedProfile = await request(core, { action: 'profile-get' }, identity)
    checkpoint.equal(fetchedProfile.status, 200)
    checkpoint.equal(fetchedProfile.body.result.displayName, '昵称')
    checkpoint.equal((reads.at(-1)!.input as { confirmation?: boolean }).confirmation, true)
    const updatedProfile = await request(core, { action: 'profile-update', displayName: ' 新昵称 ', department: ' 平台部 ' }, identity)
    checkpoint.equal(updatedProfile.status, 200)
    checkpoint.equal(updatedProfile.body.result.displayName, '新昵称')
    checkpoint.equal((reads.at(-1)!.input as { confirmation?: boolean }).confirmation, true)
    checkpoint.equal(updatedProfile.body.result.department, '平台部')
    const enterpriseDisplayName = `企业员工\u200e\u200b\u0085${'名'.repeat(70)}`
    const enterpriseDepartment = `平台研发部\u200f\u200b${'组'.repeat(130)}`
    customProfileReply = { userId: owner.userId, username: 'owner', displayName: enterpriseDisplayName, department: enterpriseDepartment, employeeNumber: 'E001', confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: true }
    const enterpriseFetched = await request(core, { action: 'profile-get' }, identity)
    checkpoint.equal(enterpriseFetched.status, 200)
    checkpoint.equal(enterpriseFetched.body.result.displayName, enterpriseDisplayName)
    checkpoint.equal(enterpriseFetched.body.result.department, enterpriseDepartment)
    customProfileReply = { userId: owner.userId, username: 'owner', displayName: '仅改昵称', department: enterpriseDepartment, updatedAt: '2026-11-30T00:00:00.000Z', confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: true }
    const partialUpdated = await request(core, { action: 'profile-update', displayName: '仅改昵称' }, identity)
    checkpoint.equal(partialUpdated.status, 200)
    checkpoint.equal(partialUpdated.body.result.displayName, '仅改昵称')
    checkpoint.equal(partialUpdated.body.result.department, enterpriseDepartment)
    for (const badReply of [
      { userId: owner.userId, username: 'owner', displayName: '' },
      { userId: owner.userId, username: 'owner', displayName: 'a'.repeat(129) },
      { userId: owner.userId, username: 'owner', department: '' },
      { userId: owner.userId, username: 'owner', department: 'a'.repeat(257) },
      { userId: owner.userId, username: 'owner', extra: 'no' },
    ]) {
      customProfileReply = badReply
      checkpoint.match((await request(core, { action: 'profile-get' }, identity)).body.error!, /invalid account profile response/)
    }
    customProfileReply = undefined
    for (const [profileAction, serverError] of [
      [{ action: 'profile-get' }, 'invalid profile command'],
      [{ action: 'profile-get' }, 'unsupported account command'],
      [{ action: 'profile-sync' }, 'unsupported account command'],
      [{ action: 'profile-confirm', displayName: '新昵称' }, 'unsupported account command'],
    ] as const) {
      customProfileError = serverError
      checkpoint.match((await request(core, profileAction, identity)).body.error!, /当前服务端不支持成员信息确认/)
    }
    customProfileError = undefined
    const beforeInvalid = requests.length
    for (const action of ['login', 'refresh', 'logout', 'issue-device-claim', 'oauth-exchange', 'avatar-upload', 'status']) {
      checkpoint.match((await request(core, { action: 'directory', input: { action } }, identity)).body.error!, /invalid account directory command/)
    }
    for (const input of [
      { action: 'directory', componentId: 'other-server', input: { action: 'users' } },
      { action: 'directory', input: { action: 'users', refreshToken: owner.refreshToken } },
      { action: 'directory', input: { action: 'users', query: 'a'.repeat(129) } },
      { action: 'directory', input: { action: 'lookup-users', userIds: [''] } },
      { action: 'profile-get', extra: true },
      { action: 'profile-update' },
      { action: 'profile-update', displayName: null },
      { action: 'profile-update', displayName: 123 },
      { action: 'profile-update', displayName: {} },
      { action: 'profile-update', displayName: [] },
      { action: 'profile-update', displayName: '' },
      { action: 'profile-update', displayName: '   ' },
      { action: 'profile-update', displayName: '\u200b' },
      { action: 'profile-update', displayName: '\u200c\u200d' },
      { action: 'profile-update', displayName: '\u3164' },
      { action: 'profile-update', displayName: 'bad\u0000name' },
      { action: 'profile-update', displayName: 'bad\u007fname' },
      { action: 'profile-update', displayName: 'bad\u0085name' },
      { action: 'profile-update', displayName: '\u202eadmin' },
      { action: 'profile-update', displayName: 'a'.repeat(65) },
      { action: 'profile-update', displayName: '有效昵称', department: null },
      { action: 'profile-update', displayName: '有效昵称', department: 123 },
      { action: 'profile-update', displayName: '有效昵称', department: 'bad\ndept' },
      { action: 'profile-update', displayName: '有效昵称', department: 'bad\u007fdept' },
      { action: 'profile-update', displayName: '有效昵称', department: 'a'.repeat(129) },
      { action: 'profile-update', displayName: '有效昵称', extra: 'no' },
    ]) checkpoint.equal((await request(core, input, identity)).status, 400)
    for (const action of ['users', 'lookup-users', 'refresh', 'logout', 'issue-device-claim', 'profile-get', 'profile-update']) checkpoint.match((await request(core, { action: 'invoke', componentId: 'account-access-server', input: { action } }, identity)).body.error!, /session operations require the dedicated account commands/)
    checkpoint.equal(requests.length, beforeInvalid, 'rejected directory/session proxies never reach the authority')
    const beforeRenew = reads.length
    checkpoint.equal((await request(core, { action: 'directory', input: { action: 'users', query: 'renew' } }, identity)).status, 200)
    checkpoint.deepEqual(reads.slice(beforeRenew).map(read => read.authorization), [`Bearer ${owner.accessToken}`, `Bearer ${renewed.accessToken}`])
    checkpoint.equal(requests.filter(action => action.endsWith(':refresh')).length, 1)
    checkpoint.equal((await request(core, { action: 'login', username: 'other', password: 'password' })).status, 200)
    const beforeSwitch = reads.length
    checkpoint.match((await request(core, { action: 'directory', input: { action: 'users' } }, identity)).body.error!, /account-request-identity-changed/)
    checkpoint.equal(reads.length, beforeSwitch)
    const otherService = await open(1)
    checkpoint.equal((await request(otherService, { action: 'login', username: 'owner', password: 'password' })).status, 200)
    checkpoint.match((await request(otherService, { action: 'directory', input: { action: 'users' } }, identity)).body.error!, /account-request-identity-changed/)
    checkpoint.equal(reads.length, beforeSwitch, 'same subject and token on a different Service do not authorize the old directory request')
  } finally {
    await Promise.all(cores.map(core => core.close()))
    for (const server of services) server.closeAllConnections()
    await Promise.all(services.map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a slow account HTTP request times out once without terminating or rebuilding its responsive Worker', {
  category: 'unit', reason: 'The real packed account plugin keeps an HTTP call pending beyond the liveness windows; login status and subsequent requests must keep using the same Worker with no replay.', timeout: 10000,
}, async () => {
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js')
  const { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const root = await mkdtemp(join(tmpdir(), 'account-worker-liveness-'))
  const { context } = observedTestContext('account-worker-liveness')
  let requests = 0, closed = false
  let finish: (() => void) | undefined
  const server = createServer((request, response) => {
    request.resume(); requests++
    response.once('close', () => { closed = true })
    finish = () => response.end(JSON.stringify({ password: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  await installClientPlatformFixture(root, {}, supportedHostApis)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 2000, origin, undefined, 250, undefined, () => readPlatformUiHostCapabilities(root))
  try {
    const packed = await packAccountAccess('1.0.0', join(root, 'artifact.json'))
    packed.manifest.sourceKind = 'teams'
    const directory = join(root, 'source'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, source]) => writeFile(join(directory, name), source)))
    await host.restore(); await host.apply(packed.manifest, directory)
    const worker = host.loaded.get('account-access')!.fiber
    await checkpoint.rejects(host.call('account-access', { action: 'login-methods' }), { name: 'TimeoutError' })
    checkpoint.equal(requests, 1)
    await new Promise(resolve => setTimeout(resolve, 2200))
    checkpoint.equal(closed, false, 'ordinary timeout leaves the HTTP operation running')
    checkpoint.equal((await host.call('account-access', { action: 'status' }) as { account: unknown }).account, null)
    checkpoint.equal(host.loaded.get('account-access')!.fiber, worker, 'login checks do not need to rebuild this Worker')
    checkpoint.equal(worker.healthy(), true)
    finish!()
    await waitFor(() => closed, Boolean, 'late HTTP response finished', 2000)
    checkpoint.equal((await host.call('account-access', { action: 'status' }) as { account: unknown }).account, null, 'the late response cannot replace a new call result')
    checkpoint.equal(requests, 1, 'the timed-out HTTP call was never replayed')
    checkpoint.equal(host.loaded.get('account-access')!.fiber, worker)
  } finally {
    finish?.(); server.closeAllConnections()
    await host.close(); await context.fiber.dispose()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('lost rotation responses survive restart and preserve logout and explicit login boundaries', { category: 'unit', reason: 'Production account client persists candidate secrets before controlled HTTP commit-and-disconnect, reloads the exact operation after restart, and serializes pending recovery with revocation and explicit account replacement.', timeout: 30000 }, async t => {
  const dispatched: string[] = [], originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    dispatched.push(JSON.parse(String(init?.body)).input.action)
    return originalFetch(input, init)
  })
  const root = await mkdtemp(join(tmpdir(), 'icode-rotation-restart-'))
  const original = { userId: 'rotation-owner', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() - 1000 }
  let active = { ...original }, lose = true, loginFails = false, rotations = 0, refreshErrorStatus: number | undefined, expireNextReceipt = false, returnExpiredFresh = false
  let held: Promise<void> | undefined, releaseHeld: (() => void) | undefined
  const actions: string[] = []
  const requests: any[] = [], receipts = new Map<string, { command: string; reply: unknown }>()
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk
    const input = JSON.parse(text).input; actions.push(input.action); response.setHeader('content-type', 'application/json')
    if (input.action === 'refresh') {
      requests.push(input)
      if (refreshErrorStatus !== undefined) { const status = refreshErrorStatus; refreshErrorStatus = undefined; response.writeHead(status).end(JSON.stringify({ error: status === 401 ? 'invalid refresh token' : 'upstream unavailable' })); return }
      const saved = receipts.get(input.operationId)
      if (saved) {
        if (saved.command !== JSON.stringify(input)) { response.writeHead(401).end('{}'); return }
        response.end(JSON.stringify(saved.reply)); return
      }
      if (input.refreshToken !== active.refreshToken) { response.writeHead(401).end(JSON.stringify({ error: 'invalid refresh token' })); return }
      rotations++; const reply = rotationReply(input, active)
      active.accessExpiresAt = returnExpiredFresh ? Date.now() - 1000 : Date.now() + 900_000
      reply.accessExpiresAt = active.accessExpiresAt
      returnExpiredFresh = false
      receipts.set(input.operationId, { command: JSON.stringify(input), reply: expireNextReceipt ? { ...reply, accessExpiresAt: Date.now() - 1000 } : reply })
      expireNextReceipt = false
      if (held) await held
      if (lose) { lose = false; request.socket.destroy(); return }
      response.end(JSON.stringify(reply)); return
    }
    if (input.action === 'logout') {
      if (input.refreshToken !== active.refreshToken) { response.writeHead(401).end('{}'); return }
      active = { ...active, accessToken: '', refreshToken: '' }; receipts.clear(); response.end('{"ok":true}'); return
    }
    if (input.action === 'login') {
      if (loginFails) { response.writeHead(401).end('{"error":"invalid credentials"}'); return }
      active = { userId: 'replacement-owner', accessToken: 'c'.repeat(43), refreshToken: 't'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
      response.end(JSON.stringify(active)); return
    }
    if (input.action === 'status') { response.end(JSON.stringify({ userId: active.userId, username: 'replacement' })); return }
    if (request.headers.authorization !== `Bearer ${active.accessToken}`) { response.writeHead(401).end('{}'); return }
    response.end('{"ok":true}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, dataDir = join(root, 'data'), file = join(dataDir, 'session.json')
  await mkdir(dataDir); await writeFile(file, JSON.stringify({ businessUrl: origin, username: 'owner', session: original }), { mode: 0o600 })
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  let context = observedTestContext('rotation-restart').context
  const start = async () => { await context.plugin(module.default, { dataDir, businessUrl: origin }); return context.get('account-access') as { call(input: unknown): Promise<any> } }
  let account = await start()
  const read = async () => JSON.parse(await readFile(file, 'utf8'))
  try {
    await checkpoint.rejects(account.call({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }), /fetch failed/)
    const pending = (await read()).pendingRotation
    checkpoint.ok(pending); checkpoint.equal((await stat(file)).mode & 0o777, 0o600)
    checkpoint.equal((await read()).session.refreshToken, original.refreshToken)
    await context.fiber.dispose(); context = observedTestContext('rotation-reloaded').context; account = await start()
    checkpoint.deepEqual(await account.call({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }), { ok: true })
    checkpoint.deepEqual(requests[0], requests[1]); checkpoint.equal(rotations, 1)
    checkpoint.equal((await read()).pendingRotation, undefined); checkpoint.equal((await read()).session.refreshToken, pending.nextRefreshToken)
    lose = true; await checkpoint.rejects(account.call({ action: 'refresh' }), /fetch failed/)
    await account.call({ action: 'logout' })
    checkpoint.equal((await read()).session, null); checkpoint.equal(active.refreshToken, '')
    await account.call({ action: 'login', username: 'replacement', password: 'secret' })
    lose = true; await checkpoint.rejects(account.call({ action: 'refresh' }), /fetch failed/)
    const beforeFailedLogin = await read(); loginFails = true
    await checkpoint.rejects(account.call({ action: 'login', username: 'other', password: 'wrong' }), /401/)
    checkpoint.deepEqual(await read(), beforeFailedLogin)
    loginFails = false; await account.call({ action: 'login', username: 'replacement', password: 'secret' })
    checkpoint.equal((await read()).pendingRotation, undefined)
    checkpoint.equal((await read()).session.userId, 'replacement-owner')
    checkpoint.equal((await stat(file)).mode & 0o777, 0o600)
    for (const action of ['login', 'logout'] as const) {
      held = new Promise<void>(resolve => { releaseHeld = resolve })
      const before = requests.length, previousActions = actions.filter(value => value === action).length
      const renewing = account.call({ action: 'refresh' })
      await waitFor(() => requests.length, value => value === before + 1, 'rotation held after commit')
      const dispatchesBeforeChange = dispatched.length
      const changing = account.call(action === 'login' ? { action, username: 'replacement', password: 'secret' } : { action })
      await setImmediate(); await setImmediate()
      checkpoint.equal(actions.filter(value => value === action).length, previousActions)
      checkpoint.equal(dispatched.length, dispatchesBeforeChange, 'account writer cannot dispatch any request past the held rotation')
      releaseHeld!(); await renewing; await changing; held = undefined
      checkpoint.equal((await read()).pendingRotation, undefined)
      if (action === 'login') checkpoint.equal((await read()).session.accessToken, 'c'.repeat(43))
      else checkpoint.equal((await read()).session, null)
    }
    await account.call({ action: 'login', username: 'replacement', password: 'secret' })
    lose = true; expireNextReceipt = true
    await checkpoint.rejects(account.call({ action: 'refresh' }), /fetch failed/)
    const expiredPending = (await read()).pendingRotation
    checkpoint.ok(expiredPending)
    const rotationsBeforeLateRecovery = rotations
    checkpoint.deepEqual(await account.call({ action: 'invoke', componentId: 'business-example', input: { action: 'list' } }), { ok: true })
    checkpoint.equal(rotations, rotationsBeforeLateRecovery + 1, 'late replay promotes nextRefreshToken and executes one fresh rotation')
    checkpoint.equal((await read()).pendingRotation, undefined)
    checkpoint.notEqual((await read()).session.refreshToken, expiredPending.nextRefreshToken)
    checkpoint.equal((await read()).session.refreshToken, active.refreshToken)
    returnExpiredFresh = true
    await checkpoint.rejects(account.call({ action: 'refresh' }), /invalid session rotation response/)
    refreshErrorStatus = 500
    await checkpoint.rejects(account.call({ action: 'logout' }), /business request failed \(500\)/)
    checkpoint.ok((await read()).pendingRotation)
    const stuckPending = (await read()).pendingRotation
    receipts.clear()
    await account.call({ action: 'logout' })
    checkpoint.equal((await read()).session, null)
    checkpoint.equal(active.refreshToken, '')
    checkpoint.ok(stuckPending.nextRefreshToken)
  } finally { releaseHeld?.(); await context.fiber.dispose(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }); await rm(root, { recursive: true, force: true }) }
})

caseTest('account CLI enforces secret passwords, revisioned enterprise saves, local avatar validation, and credential exclusions', {
  category: 'unit', reason: 'Verifies account-access CLI metadata, CliRegistry --password-env enforcement, local avatar file sniffing, blocked credential commands, and Core /api/cli/execute didCall integration.',
}, async t => {
  const { accountCliContributions, executeAccountCli } = await import('../../../foundation/account-access/src/client/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { CliRegistry } = await import('../../../../framework/shared/cli/cli-registry.js')
  const checked = checkedCliContributions(accountCliContributions)
  checkpoint.equal(checked.length, 18)
  checkpoint.equal(checked.filter(item => item.effect === 'read').length, 7)
  checkpoint.equal(checked.filter(item => item.effect === 'write').length, 11)
  const actions = new Set(checked.map(item => item.action))
  for (const forbidden of ['market-credential', 'content-credential', 'invoke', 'invoke-bound', 'request-identity', 'content.download', 'content.upload', 'content.release']) {
    checkpoint.equal(actions.has(forbidden), false)
    checkpoint.equal(actions.has(`account-cli.${forbidden}`), false)
  }

  const registry = new CliRegistry()
  for (const contribution of checked) {
    registry.register({ definition: contribution.definition, execute: async values => ({ exitCode: 0, value: values }) })
  }
  await checkpoint.rejects(
    registry.run(['account', 'login', '--username', 'alice', '--password', 'plaintext-pass', '--operation-id', 'op-1'], 'icode-teams'),
    /secret option; pass its value via --password-env/,
  )
  await checkpoint.rejects(
    registry.run(['account', 'register', '--username', 'alice', '--password', 'plaintext-pass', '--operation-id', 'op-2'], 'icode-teams'),
    /secret option; pass its value via --password-env/,
  )
  const previousEnv = process.env.TEST_ACCOUNT_CLI_PASSWORD
  process.env.TEST_ACCOUNT_CLI_PASSWORD = 'super-secret-password'
  t.after(() => {
    if (previousEnv === undefined) delete process.env.TEST_ACCOUNT_CLI_PASSWORD
    else process.env.TEST_ACCOUNT_CLI_PASSWORD = previousEnv
  })
  const parsedLogin = await registry.run(['account', 'login', '--username', 'alice', '--password-env', 'TEST_ACCOUNT_CLI_PASSWORD', '--operation-id', 'op-3'], 'icode-teams')
  checkpoint.equal(parsedLogin.exitCode, 0)
  checkpoint.deepEqual({ ...(parsedLogin.value as Record<string, unknown>) }, { username: 'alice', password: 'super-secret-password', 'operation-id': 'op-3' })

  const root = await mkdtemp(join(tmpdir(), 'icode-account-cli-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const pngFile = join(root, 'avatar.png')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  await writeFile(pngFile, pngBytes)
  const badFile = join(root, 'not-an-image.txt')
  await writeFile(badFile, 'plain text')

  const calls: unknown[] = []
  const dispatch = async (command: unknown) => { calls.push(command); return command }
  const opUuid = '22222222-2222-4222-8222-222222222222'
  const userUuid = '11111111-1111-4111-8111-111111111111'
  const enterpriseConfig = { enterpriseId: 'acme', name: 'Acme', sourceId: 'sso' }

  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.status', values: {} }, dispatch), { status: 'ok', value: { action: 'status' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.login-methods', values: {} }, dispatch), { status: 'ok', value: { action: 'login-methods' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.directory', values: { kind: 'users', query: 'alice' } }, dispatch), { status: 'ok', value: { action: 'directory', input: { action: 'users', query: 'alice' } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.directory', values: { kind: 'lookup-users', user: [userUuid] } }, dispatch), { status: 'ok', value: { action: 'directory', input: { action: 'lookup-users', userIds: [userUuid] } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.directory', values: { kind: 'lookup-employees', input: JSON.stringify({ userIds: [userUuid] }) } }, dispatch), { status: 'ok', value: { action: 'directory', input: { action: 'lookup-employees', userIds: [userUuid] } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.directory', values: { kind: 'employee', 'employee-number': 'E10001' } }, dispatch), { status: 'ok', value: { action: 'directory', input: { action: 'employee', employeeNumber: 'E10001' } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.enterprise.get', values: {} }, dispatch), { status: 'ok', value: { action: 'enterprise', input: { action: 'get' } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.enterprise.check', values: { kind: 'login', 'expected-revision': 1 } }, dispatch), { status: 'ok', value: { action: 'enterprise', input: { action: 'check', kind: 'login', expectedRevision: 1 } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.enterprise.check', values: { input: JSON.stringify({ kind: 'directory', expectedRevision: 2, employeeNumber: 'E10001' }) } }, dispatch), { status: 'ok', value: { action: 'enterprise', input: { action: 'check', kind: 'directory', expectedRevision: 2, employeeNumber: 'E10001' } } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.avatar-get', values: {} }, dispatch), { status: 'ok', value: { action: 'avatar-get' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.login', values: { username: 'alice', password: 'password-123', 'operation-id': 'op-login' } }, dispatch), { status: 'ok', value: { action: 'login', username: 'alice', password: 'password-123' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.register', values: { username: 'alice', password: 'password-123', 'operation-id': 'op-reg' } }, dispatch), { status: 'ok', value: { action: 'register', username: 'alice', password: 'password-123' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.logout', values: { 'operation-id': 'op-logout' } }, dispatch), { status: 'ok', value: { action: 'logout' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.refresh', values: { 'operation-id': 'op-refresh' } }, dispatch), { status: 'ok', value: { action: 'refresh' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.claim-device', values: { 'operation-id': 'op-claim' } }, dispatch), { status: 'ok', value: { action: 'claim-device' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.oauth-login', values: { 'operation-id': 'op-oauth-start' } }, dispatch), { status: 'ok', value: { action: 'oauth-login' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.oauth-complete', values: { 'operation-id': 'op-oauth-done' } }, dispatch), { status: 'ok', value: { action: 'oauth-complete' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.oauth-cancel', values: { 'operation-id': 'op-oauth-cancel' } }, dispatch), { status: 'ok', value: { action: 'oauth-cancel' } })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.enterprise.save', values: { input: JSON.stringify(enterpriseConfig), 'expected-revision': 3, 'operation-id': opUuid } }, dispatch), {
    status: 'ok',
    value: { action: 'enterprise', input: { action: 'save', config: enterpriseConfig, expectedRevision: 3, operationId: opUuid } },
  })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.avatar-upload', values: { file: pngFile, 'operation-id': 'op-avatar' } }, dispatch), {
    status: 'ok',
    value: { action: 'avatar-upload', bytesBase64: pngBytes.toString('base64'), contentType: 'image/png' },
  })
  checkpoint.deepEqual(await executeAccountCli({ action: 'account-cli.token.list', values: { project: 'proj-1' } }, dispatch), {
    status: 'ok',
    value: { action: 'api-token.list', projectId: 'proj-1' },
  })
  checkpoint.deepEqual(await executeAccountCli({
    action: 'account-cli.token.revoke',
    values: { 'token-id': opUuid, 'operation-id': 'op-tok-revoke' },
  }, dispatch), {
    status: 'ok',
    value: { action: 'api-token.revoke', tokenId: opUuid },
  })

  const callsBeforeRejections = calls.length
  for (const rejected of [
    { action: 'account-cli.market-credential', values: {} },
    { action: 'account-cli.content-credential', values: {} },
    { action: 'account-cli.invoke', values: {} },
    { action: 'account-cli.request-identity', values: {} },
    { action: 'account-cli.login', values: { username: 'ab', password: 'password-123', 'operation-id': 'op-bad-user' } },
    { action: 'account-cli.login', values: { username: 'alice', password: 'short', 'operation-id': 'op-bad-pass' } },
    { action: 'account-cli.enterprise.save', values: { input: JSON.stringify(enterpriseConfig), 'expected-revision': 0, 'operation-id': 'not-a-uuid' } },
    { action: 'account-cli.enterprise.save', values: { input: JSON.stringify(enterpriseConfig), 'expected-revision': -1, 'operation-id': opUuid } },
    { action: 'account-cli.directory', values: { kind: 'users', query: 'a', input: '{}' } },
    { action: 'account-cli.enterprise.check', values: { kind: 'login', 'expected-revision': 1, input: '{"kind":"login","expectedRevision":1}' } },
    { action: 'account-cli.avatar-upload', values: { file: badFile, 'operation-id': 'op-bad-img' } },
    { action: 'account-cli.avatar-upload', values: { file: join(root, 'missing.png'), 'operation-id': 'op-missing-img' } },
    { action: 'account-cli.token.create', values: { project: 'proj-1', name: 'Must Use Project Management', scope: ['quality:read'], 'expires-in-days': 30, 'operation-id': 'op-tok-create-removed' } },
    { action: 'account-cli.token.revoke', values: { 'token-id': 'not-a-uuid', 'operation-id': 'op-tok-bad-id' } },
  ]) {
    const res = await executeAccountCli(rejected, dispatch)
    checkpoint.equal(res.status, 'rejected', JSON.stringify(rejected))
  }
  checkpoint.equal(calls.length, callsBeforeRejections, 'rejected CLI inputs must never trigger side effects')

  const packed = await packAccountAccess('1.0.0', join(root, 'account.artifact.json'))
  packed.manifest.sourceKind = 'teams'
  checkpoint.equal(packed.manifest.cliCommands?.length, 18)
  let loginServer: ReturnType<typeof createServer> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    const session = { userId: userUuid, accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + 900_000 }
    let serverCalls = 0
    loginServer = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = JSON.parse(body) as { input?: { action?: string } }
      serverCalls++
      if (parsed.input?.action === 'login') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(session)); return }
      if (parsed.input?.action === 'status') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ userId: userUuid, username: 'alice' })); return }
      if (parsed.input?.action === 'logout') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true })); return }
      res.writeHead(404).end('{}')
    })
    await new Promise<void>(resolve => loginServer!.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(loginServer.address() as { port: number }).port}`
    const coreData = join(root, 'core-data')
    const bundleDir = join(root, 'account-bundle')
    await mkdir(coreData, { recursive: true })
    await mkdir(bundleDir, { recursive: true })
    await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(packed.manifest))
    for (const [name, content] of Object.entries(packed.files)) await writeFile(join(bundleDir, name), content)
    const credential = 'account-cli-core-secret'
    core = await startCore({ credential, dataDir: coreData, businessUrl: origin })
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    const post = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, value: await response.json() as any }
    }
    checkpoint.equal((await post('/api/bundles/apply', { manifest: packed.manifest, artifactPath: bundleDir })).status, 200)
    const sseAbort = new AbortController()
    const sseRes = await fetch(`http://127.0.0.1:${core.port}/api/bundles/events`, { headers: { authorization: `Bearer ${credential}` }, signal: sseAbort.signal })
    checkpoint.equal(sseRes.status, 200)
    const sseReader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let sseBuffer = ''
    const nextRevision = async () => {
      while (true) {
        const match = sseBuffer.match(/event: (?:ready|bundles)\ndata: (\{[^\n]+\})\n\n/)
        if (match) {
          sseBuffer = sseBuffer.slice((match.index ?? 0) + match[0].length)
          return (JSON.parse(match[1]!) as { revision: number }).revision
        }
        const { done, value } = await sseReader.read()
        if (done) throw new Error('SSE stream closed early')
        sseBuffer += decoder.decode(value, { stream: true })
      }
    }
    try {
      const revBefore = await nextRevision()
      const loginRes = await post('/api/cli/execute', { componentId: 'account-access', commandId: 'account-login', values: { username: 'alice', password: 'password-123', 'operation-id': 'cli-core-login' } })
      checkpoint.equal(loginRes.status, 200)
      checkpoint.equal(loginRes.value.result.status, 'ok')
      checkpoint.equal(loginRes.value.result.value.account.username, 'alice')
      const revAfterLogin = await nextRevision()
      checkpoint.equal(revAfterLogin, revBefore + 1)
      const callsAfterLogin = serverCalls
      const loginReplay = await post('/api/cli/execute', { componentId: 'account-access', commandId: 'account-login', values: { username: 'alice', password: 'password-123', 'operation-id': 'cli-core-login' } })
      checkpoint.equal(loginReplay.status, 200)
      checkpoint.deepEqual(loginReplay.value.result, loginRes.value.result)
      checkpoint.equal(serverCalls, callsAfterLogin)
      const loginConflict = await post('/api/cli/execute', { componentId: 'account-access', commandId: 'account-login', values: { username: 'alice', password: 'different-password', 'operation-id': 'cli-core-login' } })
      checkpoint.equal(loginConflict.value.result.status, 'rejected')
      checkpoint.equal(loginConflict.value.result.error.code, 'revision-conflict')
      checkpoint.equal(serverCalls, callsAfterLogin)
      const actionConflict = await post('/api/cli/execute', { componentId: 'account-access', commandId: 'account-logout', values: { 'operation-id': 'cli-core-login' } })
      checkpoint.equal(actionConflict.value.result.status, 'rejected')
      checkpoint.equal(actionConflict.value.result.error.code, 'revision-conflict')
      checkpoint.equal(serverCalls, callsAfterLogin)
      const logoutRes = await post('/api/cli/execute', { componentId: 'account-access', commandId: 'account-logout', values: { 'operation-id': 'cli-core-logout' } })
      checkpoint.equal(logoutRes.status, 200)
      checkpoint.equal(logoutRes.value.result.status, 'ok')
      const revAfterLogout = await nextRevision()
      checkpoint.equal(revAfterLogout, revAfterLogin + 1)
    } finally {
      sseAbort.abort()
      sseReader.releaseLock()
    }
  } finally {
    await core?.close()
    if (loginServer) await new Promise<void>(resolve => { loginServer!.close(() => resolve()); loginServer!.closeAllConnections() })
  }
})

caseTest('account CLI operation-id cache hashes credentials via SHA-256, rejects conflicts, and never caches pending OAuth or failures', {
  category: 'unit',
  reason: 'Verifies operation-id replay and conflict handling for non-enterprise account writes, no plaintext password retention in cache memory, and no caching of pending OAuth starts or failed outcomes.',
}, async t => {
  const { executeAccountCli, createAccountCliOperationCache } = await import('../../../foundation/account-access/src/client/cli.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-account-cli-cache-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const pngA = join(root, 'a.png')
  const pngB = join(root, 'b.png')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  await writeFile(pngA, pngBytes)
  await writeFile(pngB, pngBytes)

  const entries = new Map<string, { readonly digest: string; readonly value: unknown }>()
  const spyCache = {
    get: (id: string) => entries.get(id),
    set: (id: string, entry: { readonly digest: string; readonly value: unknown }) => { entries.set(id, entry) },
  }
  const calls: unknown[] = []
  let seq = 0
  const dispatch = async (cmd: { action: string }) => {
    calls.push(cmd)
    seq++
    if (cmd.action === 'login' || cmd.action === 'register' || cmd.action === 'refresh' || cmd.action === 'claim-device') {
      return { account: { userId: 'u-1', username: 'alice' }, seq }
    }
    if (cmd.action === 'logout' || cmd.action === 'oauth-cancel') return { account: null, seq }
    if (cmd.action === 'oauth-complete') return { account: { userId: 'u-1', username: 'alice' }, registration: 'existing', seq }
    if (cmd.action === 'oauth-login') return { oauth: 'authorizing', authorizeUrl: `https://idp.example/auth?n=${seq}` }
    if (cmd.action === 'avatar-upload') return { digest: 'a'.repeat(64), contentType: 'image/png', size: pngBytes.length, seq }
    return { seq }
  }

  const secretPassword = 'super-secret-account-password-987'
  const loginFirst = await executeAccountCli(
    { action: 'account-cli.login', values: { username: 'alice', password: secretPassword, 'operation-id': 'op-login-1' } },
    dispatch,
    spyCache,
  )
  checkpoint.equal(loginFirst.status, 'ok')
  checkpoint.equal(calls.length, 1)
  const loginEntry = entries.get('op-login-1')
  checkpoint.ok(loginEntry)
  checkpoint.match(loginEntry!.digest, /^[a-f0-9]{64}$/)
  checkpoint.equal(JSON.stringify(loginEntry).includes(secretPassword), false, 'plaintext password must never be stored in cache')
  checkpoint.equal('values' in (loginEntry as unknown as Record<string, unknown>), false)

  const loginReplay = await executeAccountCli(
    { action: 'account-cli.login', values: { 'operation-id': 'op-login-1', password: secretPassword, username: 'alice' } },
    dispatch,
    spyCache,
  )
  checkpoint.deepEqual(loginReplay, loginFirst)
  checkpoint.equal(calls.length, 1)

  for (const conflicting of [
    { action: 'account-cli.login', values: { username: 'alice', password: 'other-password-987', 'operation-id': 'op-login-1' } },
    { action: 'account-cli.login', values: { username: 'bob', password: secretPassword, 'operation-id': 'op-login-1' } },
    { action: 'account-cli.register', values: { username: 'alice', password: secretPassword, 'operation-id': 'op-login-1' } },
    { action: 'account-cli.oauth-login', values: { 'operation-id': 'op-login-1' } },
  ]) {
    const res = await executeAccountCli(conflicting, dispatch, spyCache)
    checkpoint.equal(res.status, 'rejected')
    checkpoint.equal(res.error.code, 'revision-conflict')
  }
  checkpoint.equal(calls.length, 1)

  const cache = createAccountCliOperationCache()
  const committedCases = [
    { req: { action: 'account-cli.register', values: { username: 'alice', password: secretPassword, 'operation-id': 'op-reg' } }, conflict: { action: 'account-cli.logout', values: { 'operation-id': 'op-reg' } } },
    { req: { action: 'account-cli.logout', values: { 'operation-id': 'op-out' } }, conflict: { action: 'account-cli.refresh', values: { 'operation-id': 'op-out' } } },
    { req: { action: 'account-cli.refresh', values: { 'operation-id': 'op-ref' } }, conflict: { action: 'account-cli.claim-device', values: { 'operation-id': 'op-ref' } } },
    { req: { action: 'account-cli.claim-device', values: { 'operation-id': 'op-claim' } }, conflict: { action: 'account-cli.logout', values: { 'operation-id': 'op-claim' } } },
    { req: { action: 'account-cli.oauth-complete', values: { 'operation-id': 'op-oc' } }, conflict: { action: 'account-cli.oauth-cancel', values: { 'operation-id': 'op-oc' } } },
    { req: { action: 'account-cli.oauth-cancel', values: { 'operation-id': 'op-ocan' } }, conflict: { action: 'account-cli.logout', values: { 'operation-id': 'op-ocan' } } },
    { req: { action: 'account-cli.avatar-upload', values: { file: pngA, 'operation-id': 'op-av' } }, conflict: { action: 'account-cli.avatar-upload', values: { file: pngB, 'operation-id': 'op-av' } } },
  ]
  for (const item of committedCases) {
    const before: number = calls.length
    const first = await executeAccountCli(item.req, dispatch, cache)
    checkpoint.equal(first.status, 'ok')
    checkpoint.equal(calls.length, before + 1)
    const replay = await executeAccountCli(item.req, dispatch, cache)
    checkpoint.deepEqual(replay, first)
    checkpoint.equal(calls.length, before + 1)
    const conflict = await executeAccountCli(item.conflict, dispatch, cache)
    checkpoint.equal(conflict.status, 'rejected')
    checkpoint.equal(conflict.error.code, 'revision-conflict')
    checkpoint.equal(calls.length, before + 1)
  }

  const beforeOAuth = calls.length
  const oauth1 = await executeAccountCli({ action: 'account-cli.oauth-login', values: { 'operation-id': 'op-oauth-start' } }, dispatch, spyCache)
  checkpoint.equal(oauth1.status, 'ok')
  checkpoint.equal(entries.has('op-oauth-start'), false, 'pending oauth-login returning authorizeUrl must not be cached')
  const oauth2 = await executeAccountCli({ action: 'account-cli.oauth-login', values: { 'operation-id': 'op-oauth-start' } }, dispatch, spyCache)
  checkpoint.equal(oauth2.status, 'ok')
  checkpoint.equal(calls.length, beforeOAuth + 2, 'pending oauth-login must not replay from cache')

  let failAttempts = 0
  const rejectedRes = await executeAccountCli(
    { action: 'account-cli.logout', values: { 'operation-id': 'op-fail-rej' } },
    async () => { failAttempts++; throw Object.assign(new Error('denied'), { status: 401 }) },
    spyCache,
  )
  checkpoint.equal(rejectedRes.status, 'rejected')
  checkpoint.equal(entries.has('op-fail-rej'), false)
  const retryRej = await executeAccountCli(
    { action: 'account-cli.logout', values: { 'operation-id': 'op-fail-rej' } },
    async () => { failAttempts++; return { account: null } },
    spyCache,
  )
  checkpoint.equal(retryRej.status, 'ok')
  checkpoint.equal(failAttempts, 2)

  let unknownAttempts = 0
  const unknownRes = await executeAccountCli(
    { action: 'account-cli.refresh', values: { 'operation-id': 'op-fail-unk' } },
    async () => { unknownAttempts++; throw new Error('socket hang up') },
    spyCache,
  )
  checkpoint.equal(unknownRes.status, 'unknown')
  checkpoint.equal(entries.has('op-fail-unk'), false)
  const retryUnk = await executeAccountCli(
    { action: 'account-cli.refresh', values: { 'operation-id': 'op-fail-unk' } },
    async () => { unknownAttempts++; return { account: { userId: 'u-1', username: 'alice' } } },
    spyCache,
  )
  checkpoint.equal(retryUnk.status, 'ok')
  checkpoint.equal(unknownAttempts, 2)
})

caseTest('desktop delegated content-upload-plan and content-download-plan renew once on 401 and enforce 64 KiB response cap', {
  category: 'unit',
  reason: 'Verifies desktop account-access content-*-plan handlers enforce hostOperation/sourceKind, recover transparently from a 401 expired token via single-shot renewSession, and fail explicitly with 502 on oversized plan responses.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-delegated-plan-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [async () => { await rm(root, { recursive: true, force: true }) }]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'delegated plan cleanup failed')
  })
  let activeAccessToken = 'a'.repeat(43)
  let planHits = 0
  let refreshHits = 0
  let sendOversized = false
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
      if (req.url === '/business/account-access-server/call') {
        const input = (body.input ?? {}) as Record<string, unknown>
        if (input.action === 'login') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            userId: 'u-plan-1', accessToken: activeAccessToken, refreshToken: 'r'.repeat(43), accessExpiresAt: Date.now() + 300_000,
          }))
          return
        }
        if (input.action === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ userId: 'u-plan-1', username: 'planuser' }))
          return
        }
        if (input.action === 'refresh') {
          refreshHits += 1
          activeAccessToken = String(input.nextAccessToken)
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            userId: 'u-plan-1', operationId: input.operationId, accessExpiresAt: Date.now() + 300_000,
          }))
          return
        }
      }
      if (req.url === '/business/team-collaboration-server/content-download-plan') {
        planHits += 1
        if (req.headers.authorization === `Bearer ${'a'.repeat(43)}`) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'token expired' }))
          return
        }
        if (sendOversized) {
          res.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(70 * 1024))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ mode: 'direct', sha256: 'a'.repeat(64), sizeBytes: 4 }))
        return
      }
      res.writeHead(404).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const { context } = observedTestContext('account-delegated-plan')
  cleanups.push(async () => { await context.fiber.dispose() })
  const dataDir = join(root, 'data')
  const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
  const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
  await context.plugin(module.default, { dataDir, businessUrl: origin })
  const account = context.get('account-access') as { call(input: unknown, callPlugin?: unknown, caller?: unknown, request?: unknown): Promise<unknown> }
  await account.call({ action: 'login', username: 'planuser', password: 'password-123' })
  const identity = await account.call({ action: 'request-identity' })
  const planReq = {
    action: 'content-download-plan',
    componentId: 'team-collaboration-server',
    expectedIdentity: identity,
    reference: { kind: 'task-material', materialId: 'm1', version: 1 },
  }

  await checkpoint.rejects(account.call(planReq, undefined, { componentId: 'team-collaboration', sourceKind: 'teams' }), /delegated remote host operation/)
  await checkpoint.rejects(account.call(planReq, undefined, { componentId: 'third-party-ext', sourceKind: 'third-party' }, { hostOperation: 'remote-content-plan' }), /delegated remote host operation/)

  const ok = await account.call(planReq, undefined, { componentId: 'team-collaboration', sourceKind: 'teams' }, { hostOperation: 'remote-content-plan' }) as { status: number; text: string }
  checkpoint.equal(ok.status, 200)
  checkpoint.equal(refreshHits, 1)
  checkpoint.equal(planHits, 2)
  checkpoint.equal(JSON.parse(ok.text).mode, 'direct')

  sendOversized = true
  await checkpoint.rejects(
    account.call(planReq, undefined, { componentId: 'team-collaboration', sourceKind: 'teams' }, { hostOperation: 'remote-content-plan' }),
    (error: any) => error?.status === 502 && /exceeds size limit/.test(String(error?.message ?? '')),
  )

  await checkpoint.rejects(
    account.call({ action: 'market-credential' }),
    (error: any) => error?.status === 403 && /Core host operation/.test(String(error?.message ?? '')),
  )
  await checkpoint.rejects(
    account.call({ action: 'market-credential' }, undefined, { componentId: 'other-plugin', sourceKind: 'teams' }, { hostOperation: 'market-credential' }),
    (error: any) => error?.status === 403 && /Core host operation/.test(String(error?.message ?? '')),
  )
  await checkpoint.rejects(
    account.call({ action: 'market-credential', extra: true }, undefined, undefined, { hostOperation: 'market-credential' }),
    (error: any) => error?.status === 403 && /Core host operation/.test(String(error?.message ?? '')),
  )
  const marketCred = await account.call({ action: 'market-credential' }, undefined, undefined, { hostOperation: 'market-credential' }) as { userId: string; accessToken: string }
  checkpoint.equal(marketCred.userId, 'u-plan-1')
  checkpoint.ok(marketCred.accessToken.length === 43)
})

caseTest('account-access api-token layer rejects spoofed third-party scopes outside vendor prefix', {
  category: 'unit',
  reason: 'Verifies P1-2 defense-in-depth in account-access api-tokens.ts so unprefixed third-party scopes can never be listed, issued, or authorized.',
}, async () => {
  const { handleApiTokenCommand } = await import('../../../foundation/account-access/src/service/api-tokens.js')
  const registry = {
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      scopes: [
        {
          componentId: 'acme-connector-server',
          sourceKind: 'third-party' as const,
          id: 'tasks:read',
          label: 'Spoofed Tasks',
          description: 'Attempt to squat official tasks scope',
          actions: ['acme.list'],
        },
        {
          componentId: 'acme-connector-server',
          sourceKind: 'third-party' as const,
          id: 'acme:read',
          label: 'Acme Read',
          description: 'Valid vendor-prefixed scope',
          actions: ['acme.list'],
        },
      ],
      delegations: [],
    }),
    subscribe: () => () => {},
  }
  const fakeDb = {
    dialect: 'postgres' as const,
    query: async () => ({ rows: [], rowCount: 0 }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({ dialect: 'postgres', query: async () => ({ rows: [], rowCount: 0 }) }),
  }
  const listed = await handleApiTokenCommand(
    fakeDb as never,
    { action: 'api-token.scopes' },
    { subject: 'user-1' },
    undefined,
    registry,
  ) as { scopes: Array<{ id: string }> }
  checkpoint.deepEqual(listed.scopes.map(item => item.id), ['acme:read'])

  await checkpoint.rejects(
    handleApiTokenCommand(
      fakeDb as never,
      { action: 'api-token.create', projectId: 'proj-1', name: 'bad', scopes: ['tasks:read'], expiresInDays: 7 },
      { subject: 'user-1' },
      { componentId: 'project-management-server' },
      registry,
    ),
    /api token scope is not registered: tasks:read/,
  )
})
