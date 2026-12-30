// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'

import { verifyServiceDatabase, type PgConnectionOptions } from './pg.js'

type PgEnvironment = Readonly<Record<string, string | undefined>>

export function pgOptionsFromEnvironment(environment: PgEnvironment, read = readFileSync): PgConnectionOptions | undefined {
  const directUrl = environment.ICODE_PG_URL?.trim() || undefined
  const urlFile = environment.ICODE_PG_URL_FILE?.trim() || undefined
  if (directUrl && urlFile) throw new Error('ICODE_PG_URL and ICODE_PG_URL_FILE are mutually exclusive')
  const url = directUrl ?? (urlFile ? read(urlFile, 'utf8').trim() : undefined)
  const maximum = environment.ICODE_PG_MAX_CONNECTIONS?.trim()
  const maxConnections = maximum ? Number(maximum) : undefined
  if (maxConnections !== undefined && (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 100)) {
    throw new Error('ICODE_PG_MAX_CONNECTIONS must be an integer between 1 and 100')
  }
  return url ? { url, maxConnections } : undefined
}

export async function requireServiceDatabase(environment: PgEnvironment): Promise<PgConnectionOptions> {
  if (environment.ICODE_DATA_PLATFORM_DATABASE_URL) {
    throw new Error('Separate analytics storage is retired. Stop the service, import the existing analytics database and remove ICODE_DATA_PLATFORM_DATABASE_URL before startup.')
  }
  const direct = environment.ICODE_DATABASE_URL?.trim()
  const file = environment.ICODE_DATABASE_URL_FILE?.trim()
  if (direct && file) throw new Error('ICODE_DATABASE_URL and ICODE_DATABASE_URL_FILE are mutually exclusive')
  if ((direct || file) && (environment.ICODE_PG_URL?.trim() || environment.ICODE_PG_URL_FILE?.trim())) throw new Error('configure only one database URL')
  const url = file ? readFileSync(file, 'utf8').trim() : direct
  if (file && !url) throw new Error('empty database URL file')
  if (url && (url.startsWith('mysql://') || url.startsWith('sqlite:///'))) return { url }
  const pg = pgOptionsFromEnvironment(url ? { ...environment, ICODE_PG_URL: url } : environment)
  if (!pg) throw new Error('Service PostgreSQL configuration is required: set ICODE_PG_URL or ICODE_PG_URL_FILE (an unreachable database also refuses startup; there is no file fallback)')
  await verifyServiceDatabase(pg)
  return pg
}
