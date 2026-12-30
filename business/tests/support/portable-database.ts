// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway, type PluginDatabaseLimits } from '../../../framework/service/business-host/src/database/plugin-database.js'
import { portableConnection } from '../../../framework/service/business-host/src/database/portable.js'
import type { PluginQueryResult } from '../../../framework/shared/plugin-contracts/server-service.js'
import { tableName } from '../../../framework/shared/plugin-contracts/database.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../framework/shared/plugin-contracts/server-service.js'

export async function portableFixture(url: string, tables: readonly string[], limits: Partial<PluginDatabaseLimits> = {}) {
  const schema = 'db' + randomUUID().replaceAll('-', '').slice(0,16)
  const host = portableConnection({ url }, defaultPluginDatabaseLimits)
  const gateway = new PluginDatabaseGateway(host.pool, { ...defaultPluginDatabaseLimits, ...limits }, url)
  const session = await gateway.provision(schema, schema)
  let id = 0
  const database: PluginDatabase = {
    schema, dialect: session.dialect,
    async query<Row>(sql: string, values?: unknown[]) {
      return session.handle(++id, 'db.query', [sql, values]) as Promise<PluginQueryResult<Row>>
    },
    async transaction<T>(body: (tx: PluginDatabaseTransaction) => Promise<T>, options?: {readOnlySnapshot?: boolean}): Promise<T> {
      const token = await session.handle(++id, 'db.transaction.begin', options?.readOnlySnapshot ? [true] : [])
      try {
        const result = await body({
          schema, dialect: session.dialect,
          async query<Row>(sql: string, values?: unknown[]) {
            return session.handle(++id, 'db.transaction.query', [token, sql, values]) as Promise<PluginQueryResult<Row>>
          },
        })
        await session.handle(++id, 'db.transaction.commit', [token])
        return result
      } catch (error) {
        await session.handle(++id, 'db.transaction.rollback', [token])
        throw error
      }
    },
  }
  return { database, schema, async close() {
    try {
      for (const name of tables) {
        await database.query(`DROP TABLE IF EXISTS ${tableName(database, name)}`)
      }
      await host.pool.query('DELETE FROM service_host__plugin_bindings WHERE namespace=?', [schema])
    } finally { await gateway.close(); await host.close() }
  } }
}
