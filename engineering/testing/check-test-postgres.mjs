// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tsImport } from 'tsx/esm/api'

const { createTestDatabase } = await tsImport('./service-pg.ts', import.meta.url)
const database = await createTestDatabase()
try {
  const url = new URL(database.environment.ICODE_TEST_PG_URL)
  process.stdout.write(JSON.stringify({ host: url.hostname, port: Number(url.port || 5432),
    database: 'postgres', account: 'icode_test', isolated: true }) + '\n')
} finally {
  await database.close()
}
