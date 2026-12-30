// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function checkedPgUrl(url: string): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('PostgreSQL connection URL is not a valid URL') }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new Error('PostgreSQL connection URL must use postgres:// or postgresql://')
  return parsed
}

export async function verifyBusinessLogin(connection: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }, url: URL) {
  const { rows: [login] } = await connection.query(`
    SELECT current_database() AS db, current_user AS actor, session_user AS login,
           rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls AS privileged,
           has_database_privilege(current_database(), 'CREATE') AND NOT current_setting('transaction_read_only')::boolean AS writable,
           EXISTS (SELECT FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner
                   WHERE (n.nspname='service_host' AND r.rolname<>current_user)
                      OR r.rolname LIKE 'icode-plugin-%') AS legacy
    FROM pg_roles WHERE rolname=current_user`)
  if (!login || login.db !== decodeURIComponent(url.pathname.slice(1)) || login.actor !== login.login || login.actor !== decodeURIComponent(url.username)) {
    throw new Error('business database or login differs from the explicit connection')
  }
  if (login.privileged) throw new Error('Business Host requires an ordinary PostgreSQL login without administrative privileges')
  if (!login.writable) throw new Error('Business Host requires CREATE on a writable business database')
  if (login.legacy) throw new Error('existing schemas require the single-account migration before startup')
}
