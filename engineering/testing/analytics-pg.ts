// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Pool, type PoolClient } from 'pg'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../framework/shared/plugin-contracts/server-service.js'
import { trackPoolShutdown } from './service-pg.js'

export function analyticsPg(url: string) {
  const pool = new Pool({ connectionString: url, max: 5 })
  const close = trackPoolShutdown(pool)
  const identity = { dialect: 'postgres' as const, schema: 'data_platform_shared' }
  async function execute<Row>(client: PoolClient, text: string, values?: unknown[], signal?: AbortSignal) {
    signal?.throwIfAborted()
    let stopping: Promise<unknown> | undefined
    const cancel = () => {
      stopping = pool.query('SELECT pg_cancel_backend($1)', [(client as PoolClient & {processID:number}).processID])
    }
    signal?.addEventListener('abort', cancel, {once:true})
    try {
      const result = await client.query(text, values)
      return {rows:result.rows as Row[], rowCount:result.rowCount}
    } finally {
      signal?.removeEventListener('abort',cancel)
      await stopping
    }
  }
  const database: PluginDatabase = {
    ...identity,
    async query<Row>(text: string, values?: unknown[], options?: {signal?:AbortSignal}) {
      const client = await pool.connect()
      try { return await execute<Row>(client,text,values,options?.signal) }
      finally { client.release() }
    },
    async transaction<T>(body: (tx:PluginDatabaseTransaction)=>Promise<T>, options?:{signal?:AbortSignal}) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await body({...identity,query: (text,values)=>execute(client,text,values,options?.signal)})
        options?.signal?.throwIfAborted()
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    },
  }
  return {database,close}
}
