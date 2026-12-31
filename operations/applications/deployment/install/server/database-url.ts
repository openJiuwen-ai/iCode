// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isIP } from 'node:net'
import { checkedPgUrl } from '../../../../../framework/shared/database-contracts/pg-url.js'

export function checkedStackDatabaseUrl(connection: string): URL {
  if (connection.startsWith('sqlite:///')) {
    if (!/^sqlite:\/\/\/var\/lib\/icode-teams\/business\/[a-z][a-z0-9_]{0,62}\.(?:sqlite|db)$/.test(connection)) {
      throw new Error('SQLite requires a named .db or .sqlite file in /var/lib/icode-teams/business')
    }
    return new URL(connection)
  }
  if (connection.startsWith('mysql://')) {
    if (!URL.canParse(connection)) throw new Error('Invalid MySQL URL')
    const url = new URL(connection)
    if (!url.hostname || !url.username || !/^\/[a-z][a-z0-9_]{0,62}$/.test(url.pathname) || url.hash ||
        [...url.searchParams].some(([key,value]) => key !== 'ssl' || value !== 'true')) {
      throw new Error('MySQL requires an explicit host, user, database and optional ssl=true')
    }
    if (url.searchParams.has('ssl') && isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('MySQL TLS requires a DNS hostname for identity verification')
    return url
  }
  return checkedPgUrl(connection)
}

export function businessDatabaseTarget(connection: string, database: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(database)) throw new Error('invalid business database name')
  const url = checkedStackDatabaseUrl(connection)
  if (url.protocol === 'sqlite:') {
    if (url.pathname.split('/').at(-1)?.split('.')[0] !== database) throw new Error('SQLite file differs from declared database')
  } else if (url.protocol === 'mysql:') {
    if (url.pathname !== '/' + database) throw new Error('MySQL connection differs from declared database')
  } else url.pathname = '/' + database
  return url
}

export function rejectLegacyAnalyticsDatabase(values: Record<string, string | undefined>) {
  if (values.ICODE_DATA_PLATFORM_DATABASE_URL?.trim()) {
    throw new Error('ICODE_DATA_PLATFORM_DATABASE_URL is no longer supported. Migrate the old data-platform index into the business database before removing the setting.')
  }
}
