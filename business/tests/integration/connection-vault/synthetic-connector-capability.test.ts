// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import {
  CONNECTION_CONNECTOR_EXTENSION_POINT,
  CONNECTION_CONNECTOR_SPI_VERSION,
  checkedCommand,
  checkedConnection,
  checkedConnectionTest,
  checkedConnections,
  checkedCurrentSource,
  checkedObservation,
  checkedSourceRef,
  observationDigestPayload,
  type ConnectorAccessibleRepository,
  type ConnectorConfiguredRepository,
  type ConnectorCurrentSource,
  type ConnectorDriver,
  type ConnectorPage,
  type ConnectorSourceRef,
  type ConnectorSourceSummary,
  type ConnectorSpiCommand,
} from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { ConnectorRegistry } from '../../../foundation/scm-platform/src/service/connector-registry.js'
import { createExtensionRegistry } from '../../../../framework/shared/plugin-contracts/extensions.js'
import type { PluginDatabase, PluginDatabaseTransaction, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createConnectionVaultService } from '../../../foundation/scm-platform/src/service/vault.js'
import { DEFAULT_LEGACY_KEY_ID, decryptPat, encryptPatWithKeyId } from '../../../foundation/scm-platform/src/service/pat-crypto.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

const SYNTHETIC_ID = 'synthetic-forge'
const SYNTHETIC_INSTANCE = 'https://forge.synthetic.example/api/v1'
const SYNTHETIC_TOKEN = 'sfg_pat_secret_value_001'
const SYNTHETIC_ROTATED_TOKEN = 'sfg_pat_rotated_value_002'

const pluginDatabaseOf = (pool: Pool): PluginDatabase => ({
  dialect: 'postgres',
  schema: 'scm_platform',
  query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    await pool.query(sql, params) as unknown as PluginQueryResult<Row>,
  transaction: async body => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await body({
        dialect: 'postgres',
        schema: 'scm_platform',
        query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) =>
          await client.query(sql, params) as unknown as PluginQueryResult<Row>,
      })
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  },
})

function createSyntheticForgeDriver(state: {
  validTokens: Map<string, { accountId: string; login: string }>
  repositories: ConnectorAccessibleRepository[]
  sources: Map<string, ConnectorCurrentSource>
}): ConnectorDriver {
  const requireIdentity = (token: string) => {
    const found = state.validTokens.get(token)
    if (!found) throw Object.assign(new Error(`${SYNTHETIC_ID}-access-denied`), { status: 403 })
    return found
  }
  return {
    id: SYNTHETIC_ID,
    describe: () => ({
      id: SYNTHETIC_ID,
      name: 'Synthetic Forge',
      defaultInstance: SYNTHETIC_INSTANCE,
      listRepositories: true,
      resolveRepository: true,
      listSources: true,
      syncSources: true,
      getSource: true,
    }),
    async verifyCredential(input) {
      const identity = requireIdentity(input.token)
      const instance = input.instance ?? SYNTHETIC_INSTANCE
      return { instance, accountId: identity.accountId, login: identity.login, checkedAt: '2026-12-20T10:00:00.000Z' }
    },
    async listRepositories(input): Promise<ConnectorPage<ConnectorAccessibleRepository>> {
      requireIdentity(input.token)
      return { items: state.repositories }
    },
    async resolveRepository(input: { instance: string; token: string; configured: ConnectorConfiguredRepository }): Promise<ConnectorAccessibleRepository> {
      requireIdentity(input.token)
      const target = state.repositories.find(repo =>
        input.configured.external?.repositoryId === repo.repositoryId
        || input.configured.identity.endsWith(`/${repo.fullName}`),
      )
      if (!target) throw Object.assign(new Error('connection-project-repository-not-found'), { status: 404 })
      return target
    },
    async listSources(input): Promise<ConnectorPage<ConnectorSourceSummary>> {
      requireIdentity(input.token)
      const items: ConnectorSourceSummary[] = [...state.sources.values()]
        .filter(item => item.sourceRef.repositoryId === input.repositoryId)
        .map(item => {
          const { text: _text, ...evidence } = item.evidence
          return {
            sourceRef: item.sourceRef,
            externalVersion: item.externalVersion,
            checkedAt: item.checkedAt,
            evidence,
          }
        })
      return { items }
    },
    async getSource(input): Promise<ConnectorCurrentSource> {
      requireIdentity(input.token)
      const key = `${input.sourceRef.repositoryId}:${input.sourceRef.kind}:${input.sourceRef.number}`
      const found = state.sources.get(key)
      if (!found) throw Object.assign(new Error(`${SYNTHETIC_ID}-access-denied`), { status: 404 })
      return found
    },
  }
}

caseTest('connection-vault contract validators accept synthetic connector IDs and enforce capability-driven instance rules', {
  category: 'unit',
  reason: 'Verifies @icode-teams/plugin-sdk/foundation/connection-vault validates ConnectorId neutrally without hardcoded provider whitelists.',
}, () => {
  const sourceRef: ConnectorSourceRef = {
    provider: SYNTHETIC_ID,
    instance: SYNTHETIC_INSTANCE,
    repositoryId: '7001',
    kind: 'issue',
    number: 19,
  }
  checkpoint.deepEqual(checkedSourceRef(sourceRef), sourceRef)

  const connectCmd = checkedCommand({
    contractVersion: 2,
    teamId: 'team-synth',
    action: 'connection.connect-once',
    provider: SYNTHETIC_ID,
    name: 'Synthetic Primary',
    projectIds: ['proj-1'],
    token: SYNTHETIC_TOKEN,
    operationId: 'op-1',
    expectedRevision: 0,
  })
  checkpoint.equal(connectCmd.action, 'connection.connect-once')

  const testCmd = checkedCommand({
    contractVersion: 2,
    teamId: 'team-synth',
    action: 'connection.test',
    provider: SYNTHETIC_ID,
    token: SYNTHETIC_TOKEN,
  })
  checkpoint.equal(testCmd.action, 'connection.test')

  const configurableSystems = [{ provider: SYNTHETIC_ID, userConfigurableInstance: true }]
  checkpoint.throws(() => checkedCommand({
    contractVersion: 2,
    teamId: 'team-synth',
    action: 'connection.test',
    provider: SYNTHETIC_ID,
    token: SYNTHETIC_TOKEN,
  }, configurableSystems), /invalid-input: instance/)
  checkpoint.throws(() => checkedCommand({
    contractVersion: 2,
    teamId: 'team-synth',
    action: 'connection.connect-once',
    provider: SYNTHETIC_ID,
    name: 'Synthetic Custom',
    projectIds: ['proj-1'],
    token: SYNTHETIC_TOKEN,
    operationId: 'op-2',
    expectedRevision: 0,
  }, configurableSystems), /invalid-input: expectedInstance/)
  checkpoint.equal(checkedCommand({
    contractVersion: 2,
    teamId: 'team-synth',
    action: 'connection.test',
    provider: SYNTHETIC_ID,
    instance: SYNTHETIC_INSTANCE,
    token: SYNTHETIC_TOKEN,
  }, configurableSystems).action, 'connection.test')

  for (const badId of ['', 'UPPER', '9starts-with-digit', 'bad_underscore', 'bad/slash']) {
    checkpoint.throws(() => checkedSourceRef({ ...sourceRef, provider: badId }), /invalid-input/)
    checkpoint.throws(() => checkedCommand({
      contractVersion: 2,
      teamId: 'team-synth',
      action: 'connection.test',
      provider: badId,
      token: SYNTHETIC_TOKEN,
    }), /invalid-input/)
  }

  const connection = checkedConnection({
    connectionId: 'conn-synth-1',
    teamId: 'team-synth',
    name: 'Synthetic Primary',
    projectIds: ['proj-1'],
    maintainedBy: 'user-1',
    updatedAt: '2026-12-20T10:00:00.000Z',
    canManage: true,
    provider: SYNTHETIC_ID,
    instance: SYNTHETIC_INSTANCE,
    accountId: 'acc-1',
    login: 'synth-bot',
    revision: 1,
    lastCheck: { checkedAt: '2026-12-20T10:00:00.000Z', outcome: 'failed', code: `${SYNTHETIC_ID}-access-denied` },
  })
  checkpoint.equal(connection.provider, SYNTHETIC_ID)

  const list = checkedConnections({
    contractVersion: 2,
    teamId: 'team-synth',
    systems: [{ provider: SYNTHETIC_ID, componentId: 'connector-synthetic-forge', name: 'Synthetic Forge', instance: SYNTHETIC_INSTANCE }],
    connections: [connection],
    projects: [{ projectId: 'proj-1', name: 'Project One', canManage: true }],
    canManage: true,
  }, 'team-synth')
  checkpoint.equal(list.systems[0]?.provider, SYNTHETIC_ID)

  const tested = checkedConnectionTest({
    contractVersion: 2,
    provider: SYNTHETIC_ID,
    instance: SYNTHETIC_INSTANCE,
    accountId: 'acc-1',
    login: 'synth-bot',
    checkedAt: '2026-12-20T10:00:00.000Z',
  })
  checkpoint.equal(tested.provider, SYNTHETIC_ID)

  const current = checkedCurrentSource({
    sourceRef,
    externalVersion: '2026-12-20T10:00:00.000Z',
    checkedAt: '2026-12-20T10:00:00.000Z',
    evidence: {
      title: 'Synthetic Forge Issue',
      text: 'Issue body text',
      url: 'https://forge.synthetic.example/acme/app/issues/19',
      state: 'open',
      capture: 'issue-body',
    },
  })
  const digest = createHash('sha256').update(observationDigestPayload(current)).digest('hex')
  const observed = checkedObservation({
    ...current,
    observationId: 'obs-1',
    digest,
    observedAt: '2026-12-20T10:00:00.000Z',
    sharing: { projectId: 'proj-1', scope: 'project-members', authorizedBy: 'user-1' },
  })
  checkpoint.equal(observed.sourceRef.provider, SYNTHETIC_ID)
})

caseTest('connection-vault supports 0 drivers, synthetic connector driver with keyId rotation, and full repository/source/health lifecycle', {
  category: 'unit',
  reason: 'Verifies connection-vault works with 0 drivers and with a purely synthetic ConnectorDriver including legacy:env and rotated keyId persistence and decryption.',
}, async () => {
  const pool = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.query('CREATE SCHEMA scm_platform')
    const db = pluginDatabaseOf(pool)

    const emptyVault = await createConnectionVaultService({ database: db })
    checkpoint.deepEqual(emptyVault.listDrivers(), [])
    checkpoint.deepEqual(emptyVault.listSystems(), [])
    const emptyStatus = await emptyVault.status()
    checkpoint.deepEqual(emptyStatus, { providers: [], credentials: { total: 0, byProvider: {} }, byKeyId: {} })

    const repo: ConnectorAccessibleRepository = {
      repositoryId: '7001',
      instance: SYNTHETIC_INSTANCE,
      fullName: 'acme/synthetic-app',
      url: 'https://forge.synthetic.example/acme/synthetic-app',
      private: true,
    }
    const sourceRef: ConnectorSourceRef = {
      provider: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      repositoryId: '7001',
      kind: 'issue',
      number: 19,
    }
    const sourceItem: ConnectorCurrentSource = {
      sourceRef,
      externalVersion: '2026-12-20T11:00:00.000Z',
      checkedAt: '2026-12-20T11:00:00.000Z',
      evidence: {
        title: 'Synthetic issue #19',
        text: 'Body from synthetic forge driver',
        url: 'https://forge.synthetic.example/acme/synthetic-app/issues/19',
        state: 'open',
        capture: 'issue-body',
        labels: ['spi'],
      },
    }
    const driverState = {
      validTokens: new Map<string, { accountId: string; login: string }>([
        [SYNTHETIC_TOKEN, { accountId: 'acc-100', login: 'synth-owner' }],
        [SYNTHETIC_ROTATED_TOKEN, { accountId: 'acc-200', login: 'synth-rotated' }],
      ]),
      repositories: [repo],
      sources: new Map<string, ConnectorCurrentSource>([['7001:issue:19', sourceItem]]),
    }

    const registry = new ConnectorRegistry()
    registry.register(createSyntheticForgeDriver(driverState))

    const vault = await createConnectionVaultService({
      database: db,
      registry,
      keyRing: {
        defaultKeyId: DEFAULT_LEGACY_KEY_ID,
        tokenEncryptionKey: 'legacy-env-master-key',
        keysById: {
          [DEFAULT_LEGACY_KEY_ID]: 'legacy-env-master-key',
          'vault:v2': 'rotated-v2-master-key',
        },
      },
    })

    const verified = await vault.verifyCredential({ connectorId: SYNTHETIC_ID, token: SYNTHETIC_TOKEN })
    checkpoint.deepEqual(
      { instance: verified.instance, accountId: verified.accountId, login: verified.login },
      { instance: SYNTHETIC_INSTANCE, accountId: 'acc-100', login: 'synth-owner' },
    )

    const legacyRecord = await vault.storeCredential({
      connectionId: 'conn-synth-legacy',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      token: SYNTHETIC_TOKEN,
      maintainedBy: 'actor-1',
    })
    checkpoint.equal(legacyRecord.connectorId, SYNTHETIC_ID)
    checkpoint.equal(legacyRecord.keyId, DEFAULT_LEGACY_KEY_ID)
    checkpoint.equal(JSON.stringify(legacyRecord).includes(SYNTHETIC_TOKEN), false)

    const rotatedRecord = await vault.storeCredential({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      token: SYNTHETIC_ROTATED_TOKEN,
      maintainedBy: 'actor-1',
      keyId: 'vault:v2',
    })
    checkpoint.equal(rotatedRecord.keyId, 'vault:v2')

    const records = await vault.listCredentialRecords({ connectorId: SYNTHETIC_ID })
    checkpoint.deepEqual(records.map(r => [r.connectionId, r.keyId]), [
      ['conn-synth-legacy', DEFAULT_LEGACY_KEY_ID],
      ['conn-synth-v2', 'vault:v2'],
    ])

    const status = await vault.status()
    checkpoint.equal(status.credentials.total, 2)
    checkpoint.equal(status.credentials.byProvider[SYNTHETIC_ID], 2)
    checkpoint.deepEqual(status.byKeyId, { [DEFAULT_LEGACY_KEY_ID]: 1, 'vault:v2': 1 })

    const checkLegacy = await vault.checkCredential({
      connectionId: 'conn-synth-legacy',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'acc-100',
      actor: 'actor-1',
    })
    checkpoint.equal(checkLegacy.outcome, 'passed')

    const checkRotated = await vault.checkCredential({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'acc-200',
      actor: 'actor-1',
    })
    checkpoint.equal(checkRotated.outcome, 'passed')

    const mismatch = await vault.checkCredential({
      connectionId: 'conn-synth-legacy',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'wrong-account',
      actor: 'actor-1',
    })
    checkpoint.deepEqual([mismatch.outcome, mismatch.code], ['failed', `${SYNTHETIC_ID}-account-mismatch`])

    const repos = await vault.listRepositories({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      page: 1,
    })
    checkpoint.deepEqual(repos.items, [repo])

    const resolved = await vault.resolveRepository({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      configured: { repositoryId: 'proj-repo-1', identity: 'forge.synthetic.example/acme/synthetic-app' },
    })
    checkpoint.deepEqual(resolved, repo)

    const sources = await vault.listSources({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      repositoryId: '7001',
      page: 1,
    })
    checkpoint.equal(sources.items.length, 1)
    checkpoint.equal(sources.items[0]?.sourceRef.provider, SYNTHETIC_ID)
    checkpoint.equal(sources.items[0]?.evidence.title, 'Synthetic issue #19')

    const fetched = await vault.getSource({
      connectionId: 'conn-synth-v2',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      sourceRef,
    })
    checkpoint.equal(fetched.evidence.text, 'Body from synthetic forge driver')

    driverState.validTokens.delete(SYNTHETIC_TOKEN)
    const denied = await vault.checkCredential({
      connectionId: 'conn-synth-legacy',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'acc-100',
      actor: 'actor-1',
    })
    checkpoint.deepEqual([denied.outcome, denied.code], ['failed', `${SYNTHETIC_ID}-access-denied`])

    await vault.deleteCredential({
      connectionId: 'conn-synth-legacy',
      connectorId: SYNTHETIC_ID,
      maintainedBy: 'actor-1',
    })
    checkpoint.equal(await vault.getCredentialRecord('conn-synth-legacy'), undefined)
    checkpoint.ok(await vault.getCredentialRecord('conn-synth-v2'))
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.end()
  }
})

caseTest('connection-vault supports multi-connector coexistence across built-in drivers and external connection.connector SPI extensions', {
  category: 'unit',
  reason: 'Verifies built-in drivers and dynamically discovered extensions.implements connection.connector plugins coexist in the same vault without hardcoded provider checks.',
}, async () => {
  const pool = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.query('CREATE SCHEMA scm_platform')
    const db = pluginDatabaseOf(pool)

    const builtInDriver: ConnectorDriver = {
      id: 'github',
      describe: () => ({
        id: 'github',
        name: 'GitHub',
        defaultInstance: 'https://api.github.com',
        listRepositories: true,
        resolveRepository: true,
        listSources: true,
        getSource: true,
      }),
      verifyCredential: async () => ({
        instance: 'https://api.github.com',
        accountId: 'gh-1',
        login: 'octocat',
        checkedAt: '2026-12-20T12:00:00.000Z',
      }),
    }

    const spiCalls: Array<{ componentId: string; command: ConnectorSpiCommand }> = []
    const extensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: [
        {
          componentId: 'connector-synthetic-forge-server',
          version: '1.0.0',
          point: CONNECTION_CONNECTOR_EXTENSION_POINT,
          pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
          id: SYNTHETIC_ID,
          capabilities: ['list-repositories', 'resolve-repository', 'list-sources', 'get-source'],
          metadata: {
            name: 'Synthetic Forge SPI',
            defaultInstance: SYNTHETIC_INSTANCE,
          },
          active: true,
        },
      ],
    }))

    const callExtension = async (componentId: string, command: ConnectorSpiCommand): Promise<unknown> => {
      spiCalls.push({ componentId, command })
      if (command.action === 'connector.verify') {
        return { instance: SYNTHETIC_INSTANCE, accountId: 'spi-acc-1', login: 'spi-user', checkedAt: '2026-12-20T12:00:00.000Z' }
      }
      if (command.action === 'connector.repositories.list') {
        return {
          items: [{
            repositoryId: '9001',
            instance: SYNTHETIC_INSTANCE,
            fullName: 'spi/repo',
            url: 'https://forge.synthetic.example/spi/repo',
            private: false,
          }],
        }
      }
      throw new Error(`unexpected spi command: ${command.action}`)
    }

    const vault = await createConnectionVaultService({
      database: db,
      drivers: [builtInDriver],
      extensions,
      callExtension,
      keyRing: {
        tokenEncryptionKey: 'multi-connector-secret',
        keysById: {
          'legacy:github': 'multi-connector-secret',
          'vault:synth-v1': 'synth-extension-secret',
        },
      },
    })

    checkpoint.deepEqual(vault.listDrivers().map(d => d.id), ['github', SYNTHETIC_ID])
    checkpoint.deepEqual(vault.listSystems().map(s => [s.provider, s.componentId]), [
      ['github', 'scm-platform-server'],
      [SYNTHETIC_ID, 'connector-synthetic-forge-server'],
    ])

    const ghLegacyCiphertext = encryptPatWithKeyId({ tokenEncryptionKey: 'multi-connector-secret', keyId: 'legacy:github' }, 'gh-token-1')
    const adopted = await vault.adoptCredential({
      connectionId: 'conn-gh-coexist',
      connectorId: 'github',
      instance: 'https://api.github.com',
      ciphertext: ghLegacyCiphertext.ciphertext,
      maintainedBy: 'actor-1',
      keyId: 'legacy:github',
    })
    checkpoint.equal(adopted.adopted, true)
    checkpoint.equal(adopted.keyId, 'legacy:github')

    const storedSynth = await vault.storeCredential({
      connectionId: 'conn-synth-spi',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      token: SYNTHETIC_TOKEN,
      maintainedBy: 'actor-1',
      keyId: 'vault:synth-v1',
    })
    checkpoint.equal(storedSynth.keyId, 'vault:synth-v1')

    const ghCheck = await vault.checkCredential({
      connectionId: 'conn-gh-coexist',
      connectorId: 'github',
      instance: 'https://api.github.com',
      expectedAccountId: 'gh-1',
      actor: 'actor-1',
    })
    checkpoint.equal(ghCheck.outcome, 'passed')

    const spiCheck = await vault.checkCredential({
      connectionId: 'conn-synth-spi',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'spi-acc-1',
      actor: 'actor-1',
    })
    checkpoint.equal(spiCheck.outcome, 'passed')

    const spiRepos = await vault.listRepositories({
      connectionId: 'conn-synth-spi',
      connectorId: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      page: 1,
    })
    checkpoint.equal(spiRepos.items[0]?.fullName, 'spi/repo')
    checkpoint.equal(spiCalls.every(entry => entry.componentId === 'connector-synthetic-forge-server'), true)

    const status = await vault.status()
    checkpoint.equal(status.credentials.total, 2)
    checkpoint.equal(status.credentials.byProvider.github, 1)
    checkpoint.equal(status.credentials.byProvider[SYNTHETIC_ID], 1)
    checkpoint.deepEqual(status.byKeyId, { 'legacy:github': 1, 'vault:synth-v1': 1 })
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.end()
  }
})

caseTest('scm-platform-server wires config.secrets for external SPI connectors, handles scm.repository.assert, and migrates legacy SQLite tables to key_id', {
  category: 'unit',
  reason: 'Verifies scm-platform-server encrypt/decrypt with config.secrets for external connection.connector extensions, scm.repository.assert authorization, and idempotent SQLite schema upgrade from pre-key_id tables with legacy provider CHECK constraints.',
}, async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  const bindSqlite = (values: unknown[] = []) => values.map(value => value instanceof Date ? value.getTime() : value)
  const executeSqlite = <Row>(sql: string, values: unknown[] = []) => {
    const stmt = sqlite.prepare(sql)
    if (stmt.columns().length) {
      const rows = stmt.all(...(bindSqlite(values) as never[])) as Row[]
      return { rows, rowCount: rows.length }
    }
    const result = stmt.run(...(bindSqlite(values) as never[]))
    return { rows: [] as Row[], rowCount: Number(result.changes) }
  }
  const db: PluginDatabase = {
    dialect: 'sqlite',
    schema: 'scm_platform',
    query: async <Row>(sql: string, values?: unknown[]) => executeSqlite<Row>(sql, values),
    transaction: async <T>(body: (tx: PluginDatabaseTransaction) => Promise<T>) => {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = await body({
          dialect: 'sqlite',
          schema: 'scm_platform',
          query: async <Row>(sql: string, values?: unknown[]) => executeSqlite<Row>(sql, values),
        })
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        if (sqlite.isTransaction) sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }

  sqlite.exec(`
    CREATE TABLE scm_platform__scm_managed_credentials (
      credential_id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      provider varchar(16) NOT NULL CHECK (provider IN ('github', 'codehub', 'gitcode')),
      instance text NOT NULL,
      ciphertext text NOT NULL,
      maintained_by text NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)
  const legacyCipher = encryptPatWithKeyId({ tokenEncryptionKey: 'legacy-gh-secret', keyId: DEFAULT_LEGACY_KEY_ID }, 'ghp_legacy_token')
  sqlite.prepare(
    'INSERT INTO scm_platform__scm_managed_credentials (credential_id, connection_id, provider, instance, ciphertext, maintained_by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('conn-legacy-gh', 'conn-legacy-gh', 'github', 'https://api.github.com', legacyCipher.ciphertext, 'actor-legacy')

  const dataDir = await mkdtemp(join(tmpdir(), 'scm-platform-secrets-'))
  const observed = observedTestContext('scm-platform-secrets')
  try {
    const extensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: [
        {
          componentId: 'connector-synthetic-forge-server',
          version: '1.0.0',
          point: CONNECTION_CONNECTOR_EXTENSION_POINT,
          pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
          id: SYNTHETIC_ID,
          capabilities: ['list-repositories', 'resolve-repository', 'list-sources', 'get-source'],
          metadata: {
            name: 'Synthetic Forge SPI',
            defaultInstance: SYNTHETIC_INSTANCE,
          },
          active: true,
        },
      ],
    }))

    const { default: scmPlatform } = await import('../../../foundation/scm-platform/src/service/index.js')
    await scmPlatform(observed.context, {
      dataDir,
      database: db,
      extensions,
      secrets: {
        githubTokenKey: 'legacy-gh-secret',
        syntheticForgeTokenKey: 'synthetic-forge-secret-key',
      },
    })

    const migratedRow = sqlite.prepare('SELECT key_id FROM scm_platform__scm_managed_credentials WHERE credential_id = ?').get('conn-legacy-gh') as { key_id: string } | undefined
    checkpoint.equal(migratedRow?.key_id, DEFAULT_LEGACY_KEY_ID)

    const service = observed.context.get('scm-platform-server') as {
      call(input: unknown, principal?: { subject: string }, callPlugin?: (componentId: string, command: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<any>
    }
    const callPlugin = async (componentId: string, rawCommand: unknown): Promise<unknown> => {
      checkpoint.equal(componentId, 'connector-synthetic-forge-server')
      const command = rawCommand as ConnectorSpiCommand
      if (command.action === 'connector.verify') {
        checkpoint.equal(command.token, SYNTHETIC_TOKEN)
        return { instance: SYNTHETIC_INSTANCE, accountId: 'spi-acc-9', login: 'spi-bot', checkedAt: '2026-12-20T12:00:00.000Z' }
      }
      if (command.action === 'connector.repository.resolve') {
        checkpoint.equal(command.token, SYNTHETIC_TOKEN)
        if (command.configured.identity === 'forge.synthetic.example/acme/app') {
          return {
            repositoryId: '7001',
            instance: SYNTHETIC_INSTANCE,
            fullName: 'acme/app',
            url: 'https://forge.synthetic.example/acme/app',
            private: true,
          }
        }
        throw Object.assign(new Error('not-found'), { status: 404 })
      }
      throw new Error(`unexpected spi action: ${command.action}`)
    }
    const principal = { subject: 'actor-1' }
    const caller = { componentId: 'enterprise-connections-server' }

    const statusBefore = await service.call({ action: 'scm.status' })
    const synthStatus = statusBefore.providers.find((item: { id: string }) => item.id === SYNTHETIC_ID)
    checkpoint.deepEqual(synthStatus, { id: SYNTHETIC_ID, configured: true, patEncryption: true })

    const verified = await service.call({
      action: 'scm.credential.verify',
      provider: SYNTHETIC_ID,
      token: SYNTHETIC_TOKEN,
    }, principal, callPlugin, caller)
    checkpoint.equal(verified.accountId, 'spi-acc-9')

    const stored = await service.call({
      action: 'scm.credential.store',
      connectionId: 'conn-synth-sqlite',
      provider: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      token: SYNTHETIC_TOKEN,
      maintainedBy: 'actor-1',
    }, principal, callPlugin, caller)
    checkpoint.deepEqual(stored, { ok: true })

    const storedRow = sqlite.prepare('SELECT provider, key_id FROM scm_platform__scm_managed_credentials WHERE credential_id = ?').get('conn-synth-sqlite') as { provider: string; key_id: string } | undefined
    checkpoint.equal(storedRow?.provider, SYNTHETIC_ID)
    checkpoint.equal(storedRow?.key_id, 'secret:scm-platform:syntheticforgetokenkey')

    const checked = await service.call({
      action: 'scm.credential.check',
      connectionId: 'conn-synth-sqlite',
      provider: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      expectedAccountId: 'spi-acc-9',
    }, principal, callPlugin, caller)
    checkpoint.equal(checked.outcome, 'passed')

    const asserted = await service.call({
      action: 'scm.repository.assert',
      connectionId: 'conn-synth-sqlite',
      provider: SYNTHETIC_ID,
      instance: SYNTHETIC_INSTANCE,
      repositoryId: '7001',
      repositories: [
        { repositoryId: 'proj-repo-1', identity: 'forge.synthetic.example/acme/app' },
      ],
    }, principal, callPlugin, caller)
    checkpoint.deepEqual(asserted, { ok: true })

    await checkpoint.rejects(
      service.call({
        action: 'scm.repository.assert',
        connectionId: 'conn-synth-sqlite',
        provider: SYNTHETIC_ID,
        instance: SYNTHETIC_INSTANCE,
        repositoryId: '9999',
        repositories: [
          { repositoryId: 'proj-repo-1', identity: 'forge.synthetic.example/acme/app' },
        ],
      }, principal, callPlugin, caller),
      (error: { status?: number; message?: string }) => error.status === 403 && error.message === 'connection-project-repository-not-authorized',
    )
  } finally {
    await observed.context.fiber.dispose()
    sqlite.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('connection-vault enforces SSRF and allowedHosts, rejects unknown legacy:* keyIds, isolates per-connector keys, and blocks duplicate extension IDs', {
  category: 'unit',
  reason: 'Verifies P1-5 SSRF/allowedHosts enforcement, P1-6 key-domain isolation and removal of silent legacy:* fallback, and duplicate connector extension conflict detection.',
}, async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  const bindSqlite = (values: unknown[] = []) => values.map(value => value instanceof Date ? value.getTime() : value)
  const executeSqlite = <Row>(sql: string, values: unknown[] = []) => {
    const stmt = sqlite.prepare(sql)
    if (stmt.columns().length) {
      const rows = stmt.all(...(bindSqlite(values) as never[])) as Row[]
      return { rows, rowCount: rows.length }
    }
    const result = stmt.run(...(bindSqlite(values) as never[]))
    return { rows: [] as Row[], rowCount: Number(result.changes) }
  }
  const db: PluginDatabase = {
    dialect: 'sqlite',
    schema: 'scm_platform',
    query: async <Row>(sql: string, values?: unknown[]) => executeSqlite<Row>(sql, values),
    transaction: async <T>(body: (tx: PluginDatabaseTransaction) => Promise<T>) => {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = await body({
          dialect: 'sqlite',
          schema: 'scm_platform',
          query: async <Row>(sql: string, values?: unknown[]) => executeSqlite<Row>(sql, values),
        })
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        if (sqlite.isTransaction) sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }

  const keyCfg = { tokenEncryptionKey: 'primary-secret', keyId: 'legacy:alpha' }
  const encryptedDefault = encryptPatWithKeyId(keyCfg, 'tok-1', DEFAULT_LEGACY_KEY_ID)
  checkpoint.equal(decryptPat(keyCfg, encryptedDefault.ciphertext, DEFAULT_LEGACY_KEY_ID), 'tok-1')
  const encryptedOwn = encryptPatWithKeyId(keyCfg, 'tok-2', 'legacy:alpha')
  checkpoint.equal(decryptPat(keyCfg, encryptedOwn.ciphertext, 'legacy:alpha'), 'tok-2')
  checkpoint.throws(() => encryptPatWithKeyId(keyCfg, 'tok-3', 'legacy:other-connector'), /unknown vault key id/)
  checkpoint.throws(() => decryptPat(keyCfg, encryptedOwn.ciphertext, 'legacy:other-connector'), /unknown vault key id/)

  const createConfigurableDriver = (id: string, allowedHosts?: string[]): ConnectorDriver => ({
    id,
    describe: () => ({
      id,
      name: id,
      userConfigurableInstance: true,
      ...(allowedHosts ? { allowedHosts } : {}),
    }),
    verifyCredential: async input => ({
      instance: input.instance ?? '',
      accountId: 'acc-1',
      login: 'bot',
      checkedAt: '2026-12-25T00:00:00.000Z',
    }),
  })

  const vault = await createConnectionVaultService({
    database: db,
    drivers: [
      createConfigurableDriver('corp-forge', ['forge.corp.example', '*.internal.corp.example']),
      createConfigurableDriver('open-forge'),
    ],
    keyRing: {
      defaultKeyId: 'vault:test',
      tokenEncryptionKey: 'vault-test-key',
      keysById: { 'vault:test': 'vault-test-key' },
    },
  })

  const okExact = await vault.verifyCredential({
    connectorId: 'corp-forge',
    instance: 'https://forge.corp.example/api/v1/',
    token: 'tok-ok',
  })
  checkpoint.equal(okExact.instance, 'https://forge.corp.example/api/v1')

  const okWildcard = await vault.verifyCredential({
    connectorId: 'corp-forge',
    instance: 'https://team1.internal.corp.example',
    token: 'tok-ok',
  })
  checkpoint.equal(okWildcard.instance, 'https://team1.internal.corp.example')

  for (const unsafeUrl of [
    'http://forge.corp.example',
    'https://user:pass@forge.corp.example',
    'https://forge.corp.example?foo=bar',
    'https://forge.corp.example#frag',
    'https://localhost',
    'https://app.local',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://172.16.0.1',
    'https://192.168.1.1',
    'https://169.254.169.254',
    'https://0.0.0.0',
    'https://[::1]',
    'https://[fc00::1]',
    'https://[fe80::1]',
    'https://[::ffff:127.0.0.1]',
    'https://[::ffff:169.254.169.254]',
    'not-a-url',
  ]) {
    await checkpoint.rejects(
      vault.verifyCredential({ connectorId: 'corp-forge', instance: unsafeUrl, token: 'tok-x' }),
      (error: { status?: number; message?: string }) => error.status === 400 && error.message === 'connection-instance-invalid',
      `expected 400 for ${unsafeUrl}`,
    )
  }

  await checkpoint.rejects(
    vault.verifyCredential({ connectorId: 'corp-forge', instance: 'https://evil.example', token: 'tok-x' }),
    (error: { status?: number; message?: string }) => error.status === 403 && error.message === 'connection-instance-not-allowed',
  )
  await checkpoint.rejects(
    vault.verifyCredential({ connectorId: 'open-forge', instance: 'https://any.example', token: 'tok-x' }),
    (error: { status?: number; message?: string }) => error.status === 403 && error.message === 'connection-instance-not-allowed',
  )

  const dupEntries = [
    {
      componentId: 'connector-dup-a',
      version: '1.0.0',
      point: CONNECTION_CONNECTOR_EXTENSION_POINT,
      pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
      id: 'dup-forge',
      metadata: { defaultInstance: 'https://a.example' },
      active: true,
    },
    {
      componentId: 'connector-dup-b',
      version: '1.0.0',
      point: CONNECTION_CONNECTOR_EXTENSION_POINT,
      pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
      id: 'dup-forge',
      metadata: { defaultInstance: 'https://b.example' },
      active: true,
    },
  ]
  const duplicateExtensions = {
    getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, entries: dupEntries }),
    list: () => dupEntries,
    subscribe: () => () => {},
  }
  const dupVault = await createConnectionVaultService({
    database: db,
    extensions: duplicateExtensions,
    callExtension: async () => ({ instance: 'https://a.example', accountId: '1', login: 'a', checkedAt: '2026-12-25T00:00:00.000Z' }),
    keyRing: { defaultKeyId: 'vault:dup', tokenEncryptionKey: 'dup-key', keysById: { 'vault:dup': 'dup-key' } },
  })
  checkpoint.throws(() => dupVault.listDrivers(), (error: { status?: number; message?: string }) => error.status === 409 && /duplicate connector extension id/.test(error.message ?? ''))
  await checkpoint.rejects(
    dupVault.verifyCredential({ connectorId: 'dup-forge', token: 'tok-1' }),
    (error: { status?: number; message?: string }) => error.status === 409 && /duplicate connector extension id/.test(error.message ?? ''),
  )

  const dataDir = await mkdtemp(join(tmpdir(), 'scm-platform-isolation-'))
  const observed = observedTestContext('scm-platform-isolation')
  try {
    const isoExtensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: [
        {
          componentId: 'connector-alpha-server',
          version: '1.0.0',
          point: CONNECTION_CONNECTOR_EXTENSION_POINT,
          pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
          id: 'alpha-forge',
          metadata: { defaultInstance: 'https://alpha.example' },
          active: true,
        },
        {
          componentId: 'connector-beta-server',
          version: '1.0.0',
          point: CONNECTION_CONNECTOR_EXTENSION_POINT,
          pointVersion: CONNECTION_CONNECTOR_SPI_VERSION,
          id: 'beta-forge',
          metadata: { defaultInstance: 'https://beta.example' },
          active: true,
        },
      ],
    }))
    const { default: scmPlatform } = await import('../../../foundation/scm-platform/src/service/index.js')
    await scmPlatform(observed.context, {
      dataDir,
      database: db,
      extensions: isoExtensions,
      secrets: {
        githubTokenKey: 'gh-key-only',
        githubWebhookSecret: 'gh-webhook-signing-secret',
        alphaForgeTokenKey: 'alpha-key-only',
      },
    })
    const service = observed.context.get('scm-platform-server') as {
      call(input: unknown, principal?: { subject: string }, callPlugin?: (componentId: string, command: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<any>
    }
    const principal = { subject: 'actor-iso' }
    const caller = { componentId: 'enterprise-connections-server' }
    const extCall = async () => ({ instance: 'https://alpha.example', accountId: 'a1', login: 'alpha', checkedAt: '2026-12-25T00:00:00.000Z' })

    await checkpoint.rejects(
      service.call({ action: 'scm.credential.verify', provider: 'beta-forge', token: 'tok-beta' }, principal, extCall, caller),
      (error: { status?: number; message?: string }) => error.status === 503 && error.message === 'connection-system-unavailable',
    )
    await checkpoint.rejects(
      service.call({ action: 'scm.operation-digest', provider: 'beta-forge', payload: 'hello' }, principal, extCall, caller),
      (error: { status?: number; message?: string }) => error.status === 503 && error.message === 'connection-system-unavailable',
    )
    await checkpoint.rejects(
      service.call({
        action: 'scm.credential.store',
        connectionId: 'conn-cross-key-1',
        provider: 'alpha-forge',
        instance: 'https://alpha.example',
        token: 'tok-alpha',
        maintainedBy: 'actor-iso',
        keyId: 'secret:scm-platform:githubwebhooksecret',
      }, principal, extCall, caller),
      /unknown vault key id/,
    )
    await checkpoint.rejects(
      service.call({
        action: 'scm.credential.store',
        connectionId: 'conn-cross-key-2',
        provider: 'alpha-forge',
        instance: 'https://alpha.example',
        token: 'tok-alpha',
        maintainedBy: 'actor-iso',
        keyId: 'secret:scm-platform:githubtokenkey',
      }, principal, extCall, caller),
      /unknown vault key id/,
    )
  } finally {
    await observed.context.fiber.dispose()
    sqlite.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
