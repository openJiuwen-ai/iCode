// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool } from 'pg'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { ScmProviderCapabilities, ScmStatus } from '../../../../business/foundation/scm-platform/src/contract.js'

Object.assign(globalThis, { BUNDLE_VERSION: 'test' })


const pluginDatabaseOf = (pool: Pool): PluginDatabase => ({ dialect: 'postgres', schema: 'scm_platform',
  query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => await pool.query(sql, params) as unknown as PluginQueryResult<Row>,
  transaction: async body => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await body({ dialect: 'postgres', schema: 'scm_platform', query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => await client.query(sql, params) as unknown as PluginQueryResult<Row> })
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

interface ScmService {
  version: string
  health: () => boolean
  managementSnapshot: () => Promise<{ providers: ScmProviderCapabilities[]; credentials: ScmStatus['credentials'] }>
  call: (value: unknown, principal?: { subject: string }, callPlugin?: unknown, caller?: { componentId: string }) => Promise<{ providers: ScmProviderCapabilities[] } | ScmStatus | Record<string, unknown>>
}

const bootScmPlatform = async (config: { dataDir: string; database: PluginDatabase; scm?: { github?: { tokenEncryptionKey: string; webhookSecret?: string }; codehub?: { tokenEncryptionKey: string; allowedHosts?: string[] }; gitcode?: { tokenEncryptionKey: string; apiBase?: string } } }): Promise<ScmService> => {
  let service: ScmService | undefined
  const ctx = {
    provide(_id: string, value: unknown) { service = value as ScmService },
    observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } },
    effect(cleanup: () => unknown) { return () => { void (cleanup as () => void)?.() } },
    logger: { warn() {} },
  } as unknown as Context
  const scmPlatform = (await import('../../../../business/foundation/scm-platform/src/service/index.js')).default
  await scmPlatform(ctx, config)
  if (!service) throw new Error('scm-platform did not provide its service')
  return service
}

caseTest('scm-platform：存量库启动与重启保留工作区五表、外键、审计及托管凭据，能力矩阵符合共享包合同', {
  category: 'unit', reason: 'Boots the real plugin default export against schema-isolated PostgreSQL; no external SCM service is contacted.',
}, async () => {
  const pool = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.query('CREATE SCHEMA scm_platform')
    await pool.query('CREATE TABLE scm_platform.scm_connections (id uuid PRIMARY KEY)')
    await pool.query('CREATE TABLE scm_platform.scm_credentials (connection_id uuid PRIMARY KEY REFERENCES scm_platform.scm_connections(id) ON DELETE CASCADE, ciphertext text NOT NULL)')
    await pool.query('CREATE TABLE scm_platform.scm_issues (connection_id uuid NOT NULL REFERENCES scm_platform.scm_connections(id) ON DELETE CASCADE, number integer NOT NULL)')
    await pool.query('CREATE TABLE scm_platform.scm_pull_requests (connection_id uuid NOT NULL REFERENCES scm_platform.scm_connections(id) ON DELETE CASCADE, number integer NOT NULL)')
    await pool.query('CREATE TABLE scm_platform.scm_webhook_deliveries (delivery_key text PRIMARY KEY, connection_id uuid REFERENCES scm_platform.scm_connections(id) ON DELETE SET NULL)')
    await pool.query(`CREATE TABLE scm_platform.scm_credential_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      connection_id uuid REFERENCES scm_platform.scm_connections(id) ON DELETE SET NULL,
      provider text NOT NULL, repo_full_path text NOT NULL, event text NOT NULL, actor text NOT NULL, occurred_at timestamptz NOT NULL
    )`)
    const connectionId = '00000000-0000-4000-8000-000000000001'
    await pool.query('INSERT INTO scm_platform.scm_connections VALUES ($1)', [connectionId])
    await pool.query("INSERT INTO scm_platform.scm_credentials VALUES ($1, 'legacy-ciphertext')", [connectionId])
    await pool.query('INSERT INTO scm_platform.scm_issues VALUES ($1, 17)', [connectionId])
    await pool.query('INSERT INTO scm_platform.scm_pull_requests VALUES ($1, 23)', [connectionId])
    await pool.query("INSERT INTO scm_platform.scm_webhook_deliveries VALUES ('delivery-1', $1)", [connectionId])
    await pool.query(`INSERT INTO scm_platform.scm_credential_events (connection_id, provider, repo_full_path, event, actor, occurred_at)
      VALUES ($1, 'github', 'legacy/repo', 'connected', 'legacy-actor', now()),
             (NULL, 'github', 'legacy/repo', 'removed', 'legacy-actor', now())`, [connectionId])

    const legacyState = async () => ({
      connections: (await pool.query('SELECT * FROM scm_platform.scm_connections')).rows,
      credentials: (await pool.query('SELECT * FROM scm_platform.scm_credentials')).rows,
      issues: (await pool.query('SELECT * FROM scm_platform.scm_issues')).rows,
      pullRequests: (await pool.query('SELECT * FROM scm_platform.scm_pull_requests')).rows,
      deliveries: (await pool.query('SELECT * FROM scm_platform.scm_webhook_deliveries')).rows,
      events: (await pool.query('SELECT * FROM scm_platform.scm_credential_events ORDER BY id')).rows,
      foreignKeys: (await pool.query(`SELECT conrelid::regclass::text AS source, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE contype = 'f' AND confrelid = 'scm_platform.scm_connections'::regclass
        ORDER BY source`)).rows,
    })
    const before = await legacyState()
    checkpoint.equal(before.foreignKeys.length, 5, '四张工作区子表与审计表都关联旧连接')
    const config = { dataDir: '/tmp/scm-platform-test', database: pluginDatabaseOf(pool) }
    const service = await bootScmPlatform(config)
    checkpoint.equal(typeof service.version, 'string')
    checkpoint.equal(service.health(), true)
    checkpoint.deepEqual(await legacyState(), before, '首次启动保留工作区数据、审计行及外键')

    const inserted = await pool.query(`INSERT INTO scm_platform.scm_managed_credentials
      (credential_id, connection_id, provider, instance, ciphertext, maintained_by)
      VALUES ('cred-1', 'conn-1', 'github', 'https://api.github.com', 'a:b:c', 'actor') RETURNING *`)
    await pool.query(`ALTER TABLE scm_platform.scm_managed_credentials DROP CONSTRAINT IF EXISTS scm_managed_credentials_provider_check`)
    await pool.query(`ALTER TABLE scm_platform.scm_managed_credentials ADD CONSTRAINT scm_managed_credentials_provider_check CHECK (provider IN ('github', 'codehub'))`)
    const rebooted = await bootScmPlatform(config)
    checkpoint.deepEqual(await legacyState(), before, '重启保留工作区数据、审计行及外键')
    await pool.query(`INSERT INTO scm_platform.scm_managed_credentials (credential_id, connection_id, provider, instance, ciphertext, maintained_by) VALUES ('cred-gc', 'conn-gc', 'gitcode', 'https://api.gitcode.com/api/v5', 'd:e:f', 'actor')`)
    await pool.query(`DELETE FROM scm_platform.scm_managed_credentials WHERE credential_id = 'cred-gc'`)
    const keptCredentials = await pool.query('SELECT * FROM scm_platform.scm_managed_credentials')
    checkpoint.deepEqual(keptCredentials.rows, inserted.rows, '重启保留完整托管凭据')

    const result = await rebooted.call({ action: 'scm.providers' }) as { providers: ScmProviderCapabilities[] }
    checkpoint.deepEqual(result.providers.map(provider => provider.id), ['github', 'codehub', 'gitcode'])
    const githubCap = result.providers.find(provider => provider.id === 'github')!
    const codehubCap = result.providers.find(provider => provider.id === 'codehub')!
    const gitcodeCap = result.providers.find(provider => provider.id === 'gitcode')!
    const DUAL_PRESENT = ['listIssues', 'getIssue', 'addIssueComment', 'getCommit', 'getChecksRollup', 'getRepositoryById', 'listRepositories'] as const
    const WEBHOOK_KEYS = ['verifyWebhook', 'normalizeWebhookEvent'] as const
    for (const key of DUAL_PRESENT) {
      checkpoint.equal(githubCap[key], true, `github.${key}`)
      checkpoint.equal(codehubCap[key], true, `codehub.${key}`)
    }
    for (const key of WEBHOOK_KEYS) {
      checkpoint.equal(githubCap[key], true, `github.${key}`)
      checkpoint.equal(codehubCap[key], false, `codehub.${key}`)
    }
    checkpoint.deepEqual(gitcodeCap, {
      id: 'gitcode',
      listIssues: true,
      getIssue: true,
      addIssueComment: false,
      getCommit: false,
      getChecksRollup: false,
      verifyWebhook: false,
      normalizeWebhookEvent: false,
      getRepositoryById: false,
      listRepositories: true,
    })
    const snapshot = await rebooted.managementSnapshot()
    checkpoint.deepEqual(snapshot.credentials, { total: 1, byProvider: { github: 1, codehub: 0, gitcode: 0 } })
    checkpoint.equal(snapshot.providers.length, 3)
    await checkpoint.rejects(rebooted.call({ action: 'scm.nope' }), /unsupported scm command/)
    await checkpoint.rejects(rebooted.call({ action: 'scm.connect' }), /unsupported scm command/, '已退役的工作区 scm.connect 返回 400')
    await checkpoint.rejects(rebooted.call('not-an-object'), /invalid scm command/)
    await checkpoint.rejects(rebooted.call({ action: 'scm.systems' }), /business identity is required/, '无登录身份的托管动作 401')
    await checkpoint.rejects(rebooted.call({ action: 'scm.systems' }, { subject: '00000000-0000-4000-8000-0000000000aa' }), /authorized caller/, '非白名单来源（入口直调无 caller）的托管动作 403')
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.end()
  }
})

caseTest('scm-platform：新库仅建托管凭据与审计表，scm.status 按真实注入报告 github 与 codehub（各自独立密钥），不暴露凭据值', {
  category: 'unit', reason: 'Status projection over two boot configurations; no external SCM service is contacted.',
}, async () => {
  const pool = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.query('CREATE SCHEMA scm_platform')
    const withoutInjection = await bootScmPlatform({ dataDir: '/tmp/scm-platform-test', database: pluginDatabaseOf(pool) })
    const tables = async () => (await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'scm_platform' ORDER BY table_name",
    )).rows.map(row => row.table_name)
    const currentTables = ['scm_credential_events', 'scm_managed_credentials']
    checkpoint.deepEqual(await tables(), currentTables, '新库仅初始化现用两表')
    const absent = await withoutInjection.call({ action: 'scm.status' }) as ScmStatus
    checkpoint.deepEqual(absent.providers, [
      { id: 'github', configured: false, patEncryption: false },
      { id: 'codehub', configured: false, patEncryption: false },
      { id: 'gitcode', configured: false, patEncryption: false },
    ], '宿主未注入时 optional 声明收到的是缺席而非失败')
    checkpoint.deepEqual(absent.credentials, { total: 0, byProvider: { github: 0, codehub: 0, gitcode: 0 } })
    const withInjection = await bootScmPlatform({
      dataDir: '/tmp/scm-platform-test', database: pluginDatabaseOf(pool),
      scm: {
        github: { tokenEncryptionKey: 'test-key' },
        codehub: { tokenEncryptionKey: 'test-codehub-key', allowedHosts: ['127.0.0.1'] },
        gitcode: { tokenEncryptionKey: 'test-gitcode-key' },
      },
    })
    checkpoint.deepEqual(await tables(), currentTables, '重启不补建旧工作区表')
    const present = await withInjection.call({ action: 'scm.status' }) as ScmStatus
    checkpoint.equal(present.providers.find(provider => provider.id === 'github')?.configured, true)
    checkpoint.equal(present.providers.find(provider => provider.id === 'github')?.patEncryption, true)
    checkpoint.deepEqual(present.providers.find(provider => provider.id === 'codehub'), { id: 'codehub', configured: true, patEncryption: true }, 'codehub 按真实 config.scm.codehub 报告')
    checkpoint.deepEqual(present.providers.find(provider => provider.id === 'gitcode'), { id: 'gitcode', configured: true, patEncryption: true }, 'gitcode 按真实 config.scm.gitcode 报告')
    checkpoint.equal(JSON.stringify(present).includes('test-key'), false, '状态投影永不携带凭据值')
    checkpoint.equal(JSON.stringify(present).includes('test-codehub-key'), false)
    checkpoint.equal(JSON.stringify(present).includes('test-gitcode-key'), false)
    checkpoint.equal(JSON.stringify(present).includes('allowedHosts'), false, '白名单不属于注入可见性投影')
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
    await pool.end()
  }
})
