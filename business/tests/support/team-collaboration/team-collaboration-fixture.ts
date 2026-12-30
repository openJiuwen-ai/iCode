// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { Pool, type PoolClient, type QueryResult } from 'pg'
import type { Context } from '@deepseek-ai/cordis'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import type { PluginObjectStorages } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import type { PluginDatabase, PluginDatabaseTransaction, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { migrate } from '../../../domain/team-collaboration/src/service/migrate.js'

export const TEAM_COLLAB_COMPONENT = 'team-collaboration-server'
export const AUTHORIZER_COMPONENT = 'test-authorizer'
export const TEAM_COLLAB_SCHEMA = 'team_collaboration'
export const HOST_CALL_OPERATION = { name: 'service.business.call', componentId: TEAM_COLLAB_COMPONENT } as const

export function createTeamCollabPool(): Pool {
  return testPool({ max: 2, options: `-c search_path=${TEAM_COLLAB_SCHEMA}` })
}

function testPool(options: { max: number; options?: string }): Pool {
  const pool = new Pool({ connectionString: testPgOptions().url, ...options })
  pool.on('error', () => undefined)
  return pool
}

export interface TeamCollabTestDatabase {
  database: PluginDatabase
  gateway: PluginDatabaseGateway
  close(): Promise<void>
}

const queryResult = (value: QueryResult): PluginQueryResult => ({ rows: value.rows as Record<string, unknown>[], rowCount: value.rowCount ?? null })

function pluginDatabase(pool: Pool): PluginDatabase {
  const transaction = async <T>(body: (client: PluginDatabaseTransaction) => Promise<T>, options?: {readOnlySnapshot?: boolean}): Promise<T> => {
    const client: PoolClient = await pool.connect()
    const onClientError = () => undefined
    client.on('error', onClientError)
    let discard = false
    try {
      await client.query(options?.readOnlySnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
      const value = await body({ dialect: 'postgres', schema: 'team_collaboration', query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => queryResult(await client.query(sql, params)) as PluginQueryResult<Row> })
      try { await client.query('COMMIT') } catch (error) { discard = true; throw error }
      return value
    } catch (error) {
      const rollback = await client.query('ROLLBACK').then(() => undefined, failure => failure as Error)
      if (rollback) { discard = true; throw new AggregateError([error, rollback], 'plugin database transaction failed and its rollback failed') }
      throw error
    } finally {
      client.removeListener('error', onClientError)
      client.release(discard ? new Error('plugin database transaction connection discarded') : undefined)
    }
  }
  return { dialect: 'postgres', schema: 'team_collaboration',
    query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => queryResult(await pool.query(sql, params)) as PluginQueryResult<Row>,
    transaction,
  }
}

export async function startTeamCollabDatabase(): Promise<TeamCollabTestDatabase> {
  const admin = testPool({ max: 4 })
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, testPgOptions().url)
  await gateway.release(await gateway.provision(TEAM_COLLAB_COMPONENT, TEAM_COLLAB_SCHEMA), 1_000)
  const pool = testPool({ max: 2, options: `-c search_path=${TEAM_COLLAB_SCHEMA}` })
  return { database: pluginDatabase(pool), gateway, close: async () => { await pool.end(); await admin.end() } }
}

export function createTeamCollabHost(context: Context, options: { dataDir: string; database: Pick<TeamCollabTestDatabase, 'gateway'>; objectStorages?: PluginObjectStorages }): ServerBundleHost {
  const objectStorages = options.objectStorages ?? new PluginObjectStorageGateway({ schemaVersion: 1,
    stores: { fixture: { provider: 'fs', root: join(options.dataDir, 'objects'), basePrefix: 'team-collaboration-fixture/' } },
    bindings: { [TEAM_COLLAB_COMPONENT]: { store: 'fixture', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } },
  })
  if (!options.objectStorages) context.effect(() => () => objectStorages.close())
  return new ServerBundleHost(context, createServerInstallationServices(options.dataDir), createPluginIsolationObservation,
    undefined, 5_000, 30_000, 5_000, options.database.gateway, objectStorages)
}

export async function requireTeamCollabDatabase(pool: Pool): Promise<void> {
  try {
    await pool.query('SELECT 1')
  } catch {
    throw new Error('无法连接专用测试数据库，请核对 ICODE_TEST_PG_URL 与 PostgreSQL 实例状态')
  }
}

export async function resetAndSeedTeamCollab(pool: Pool, database: TeamCollabTestDatabase): Promise<void> {
  await migrate(database.database)
  await pool.query('TRUNCATE mission_operations, mission_changes, mission_origin_versions, mission_origins, mission_resource_versions, mission_resources, missions, mission_types, delivery_operations, delivery_origins, tasks RESTART IDENTITY CASCADE')
}

export function authorizerArtifact(): Buffer {
  const code = `export const version='1.0.0';
export default ctx=>ctx.provide(${JSON.stringify(AUTHORIZER_COMPONENT)},{version,health:()=>true,
  authorize:async request=>request.credential?{subject:request.credential}:null,
  call:async()=>{throw new Error('test authorizer has no business commands')}})`
  return Buffer.from(JSON.stringify({
    componentId: AUTHORIZER_COMPONENT, featureId: AUTHORIZER_COMPONENT, version: '1.0.0',
    hostApi: 'server-v2', entry: 'business.mjs', contract: 'contract.mjs',
    pluginScope: { layer: 'platform', id: 'shared' },
    files: { 'business.mjs': code, 'contract.mjs': 'export {}' },
  }))
}

export function serverRelease(componentId: string, version: string, bytes: Buffer, dependencies?: Array<{ componentId: string; range: string }>): ReleaseManifest {
  const artifact = JSON.parse(bytes.toString('utf8')) as { hostApi: ReleaseManifest['hostApi']; dependencies?: Array<{ componentId: string; range: string }> }
  const declared = dependencies ?? artifact.dependencies
  return { componentId, version, hostApi: artifact.hostApi, artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', ...(declared ? { dependencies: declared } : {}) }
}

export function accountDirectoryArtifact(): Buffer {
  const directory = [
    { id: 'mock-u1', username: 'zhaoyan' }, { id: 'mock-u2', username: 'chenmo' }, { id: 'mock-u3', username: 'linxiao' },
    { id: 'mock-u4', username: 'zhangchen' }, { id: 'mock-u5', username: 'liyuan' },
  ]
  const code = `export const version='4.0.15';
const directory=${JSON.stringify(directory)};
export default ctx=>ctx.provide('account-access-server',{version,health:()=>true,
  call:async input=>{
    if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('invalid directory command')
    if(input.action==='lookup-employees'){const ids=new Set(input.userIds);return directory.filter(user=>ids.has(user.id)).map(user=>({...user,employeeNumber:''}))}
    if(input.action==='lookup-users'){const ids=new Set(input.userIds);return directory.filter(user=>ids.has(user.id))}
    if(input.action==='users'){const query=String(input.query??'').toLowerCase();return directory.filter(user=>user.username.toLowerCase().includes(query))}
    throw new Error('unsupported directory action')}})`
  return Buffer.from(JSON.stringify({
    componentId: 'account-access-server', featureId: 'account-access', version: '4.0.15',
    hostApi: 'server-v2', entry: 'business.mjs', contract: 'contract.mjs',
    pluginScope: { layer: 'platform', id: 'shared' },
    files: { 'business.mjs': code, 'contract.mjs': 'export {}' },
  }))
}

export async function applyTeamCollaboration(host: ServerBundleHost, artifactBytes: Buffer, providerArtifacts: Buffer[] = []): Promise<void> {
  const authorizer = authorizerArtifact()
  await host.apply(serverRelease(AUTHORIZER_COMPONENT, '1.0.0', authorizer), authorizer)
  const directory = accountDirectoryArtifact()
  await host.apply(serverRelease('account-access-server', '4.0.15', directory), directory)
  const providers = new Map(providerArtifacts.map(bytes => [JSON.parse(bytes.toString('utf8')).componentId as string, bytes]))
  const manifest = JSON.parse(artifactBytes.toString('utf8')) as { dependencies?: Array<{ componentId: string; actions?: string[] }> }
  for (const dependency of manifest.dependencies ?? []) {
    if (dependency.componentId === 'account-access-server') continue
    const bytes = providers.get(dependency.componentId) ?? unavailableDeliveryProviderArtifact(dependency.componentId, dependency.actions ?? [])
    const metadata = JSON.parse(bytes.toString('utf8')) as { version: string }
    await host.apply(serverRelease(dependency.componentId, metadata.version, bytes), bytes)
  }
  await host.apply(serverRelease(TEAM_COLLAB_COMPONENT, '1.0.0', artifactBytes), artifactBytes)
}

function unavailableDeliveryProviderArtifact(componentId: string, peerActions: string[]): Buffer {
  const code = `export const version='1.0.0';export default ctx=>ctx.provide(${JSON.stringify(componentId)},{version,health:()=>true,call:async()=>{throw Object.assign(new Error('fixture has no peer provider implementation'),{status:503})}})`
  return Buffer.from(JSON.stringify({ componentId, featureId: componentId.replace(/-server$/, ''), version: '1.0.0', hostApi: 'server-v2', entry: 'server.mjs', contract: 'contract.mjs',
    pluginScope: { layer: 'business', id: componentId.replace(/-server$/, '') }, peerActions, files: { 'server.mjs': code, 'contract.mjs': 'export {}' } }))
}

export const callTeamCollab = (host: ServerBundleHost, input: unknown, credential?: string): Promise<unknown> =>
  host.callBusiness(AUTHORIZER_COMPONENT, TEAM_COLLAB_COMPONENT, input, credential)
