// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createSql, type SqlOptions } from '@icode-teams/internal-data-tools/sql'
import { analyticsBooleanColumns, analyticsDateColumns, analyticsJsonColumns } from './analytics-columns.js'

export type { Sql, TransactionSql } from '@icode-teams/internal-data-tools/sql'

export const analyticsSql = (options: SqlOptions) => createSql(options, {
  booleans: analyticsBooleanColumns,
  dates: analyticsDateColumns,
  json: analyticsJsonColumns,
})
