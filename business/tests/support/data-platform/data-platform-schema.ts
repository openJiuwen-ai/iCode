#!/usr/bin/env tsx
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyticsPg } from '../../../../engineering/testing/analytics-pg.js'
import { analyticsSql } from '../../../domain/data-platform/src/service/analytics-sql.js'
import { initializeAnalytics } from '../../../domain/data-platform/src/service/analytics-schema-init.js'
import { SCHEMA_VERSION } from '../../../domain/data-platform/src/service/schema.js'

export async function migrateDataPlatformSchema(url: string, appliedBy = 'legacy-schema-test') {
  const target = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(target.protocol)) throw new Error('Legacy schema fixture requires PostgreSQL')
  target.searchParams.set('application_name', 'icode-data-platform-schema')
  const fixture = analyticsPg(target.href)
  try { return await initializeAnalytics(analyticsSql({ database: fixture.database }), appliedBy) }
  finally { await fixture.close() }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const url = process.env.ICODE_TEST_LEGACY_ANALYTICS_PG_URL
  if (!url) throw new Error('ICODE_TEST_LEGACY_ANALYTICS_PG_URL is required for this PostgreSQL test fixture')
  process.stdout.write(`data-platform schema ready: compatibility=${SCHEMA_VERSION}, migration=${await migrateDataPlatformSchema(url)}\n`)
}
