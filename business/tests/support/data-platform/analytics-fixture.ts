// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { analyticsPg } from '../../../../engineering/testing/analytics-pg.js'
import { portableFixture } from '../portable-database.js'
import { sqliteFixtureUrl } from './sqlite-url.js'
import { analyticsTables } from '../../../domain/data-platform/src/service/analytics-schema.js'
import { initializeAnalytics } from '../../../domain/data-platform/src/service/analytics-schema-init.js'
import { analyticsSql } from '../../../domain/data-platform/src/service/analytics-sql.js'
import { DataStore } from '../../../domain/data-platform/src/service/sql.js'

export const analyticsDatabases: Array<'sqlite' | 'mysql'> = ['sqlite']
if (process.env.ICODE_TEST_ANALYTICS_MYSQL_URL) analyticsDatabases.push('mysql')

export async function provisionAnalyticsStore(dialect: 'sqlite' | 'mysql' | 'postgres', tenant: string) {
  const root = await mkdtemp(join(tmpdir(), 'analytics-store-'))
  const schema = 'analyticstest_' + randomUUID().replaceAll('-', '')
  const admin = dialect === 'postgres' ? new Pool({ connectionString: testPgOptions().url, max: 1 }) : undefined
  const url = dialect === 'sqlite' ? new URL(sqliteFixtureUrl(join(root, 'analysis.sqlite')))
    : new URL((dialect === 'mysql' ? process.env.ICODE_TEST_ANALYTICS_MYSQL_URL : testPgOptions().url)!)
  if (admin) {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    url.searchParams.set('options', '-c search_path=' + schema)
  }
  const fixture = dialect === 'postgres' ? analyticsPg(url.href)
    : await portableFixture(url.href, Object.keys(analyticsTables(dialect === 'mysql')).reverse())
  async function dispose() {
    await fixture.close()
    if (admin) {
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } finally { await admin.end() }
    }
    await rm(root, { recursive: true, force: true })
  }
  try {
    await initializeAnalytics(analyticsSql({database:fixture.database}))
    const store = new DataStore({ database:fixture.database, tenant, logger: { info() {}, warn() {}, error() {} } })
    return { store, async close() { try { await store.close() } finally { await dispose() } } }
  } catch (error) {
    await dispose()
    throw error
  }
}
