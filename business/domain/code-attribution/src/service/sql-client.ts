// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createSql, type SqlOptions } from '@icode-teams/internal-data-tools/sql'
import { codeAttributionBooleanColumns, codeAttributionDateColumns, codeAttributionJsonColumns } from './sql-columns.js'

export type { Sql, TransactionSql } from '@icode-teams/internal-data-tools/sql'

export const attributionSql = (options: SqlOptions) => createSql(options, {
  booleans: codeAttributionBooleanColumns,
  dates: codeAttributionDateColumns,
  json: codeAttributionJsonColumns,
})
