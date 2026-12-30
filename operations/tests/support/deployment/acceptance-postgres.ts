// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function legacyBusinessBundle(encoded: string): boolean {
  const source = Buffer.from(encoded, 'base64').toString()
  const legacy = ['CREATE ROLE ', 'ALTER ROLE ', 'icode-plugin-', 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT'].every(marker => source.includes(marker))
  if (legacy && source.includes('Business Host requires an ordinary PostgreSQL login')) throw new Error('ambiguous Business database contract')
  return legacy
}

export function nativeBusinessUrl(phase: 'fresh' | 'upgrade', app: string, admin: string | undefined, encoded: string) {
  if (!legacyBusinessBundle(encoded)) return app
  const db = new URL(app)
  if (phase !== 'upgrade' || !admin || db.pathname !== '/icode_upgrade' || db.username !== 'icode_upgrade' || db.hostname !== '127.0.0.1') {
    throw new Error('legacy Business requires the disposable upgrade database')
  }
  const url = new URL(admin)
  if (url.protocol !== 'postgresql:' || url.host !== db.host || url.search) throw new Error('legacy Business administrator belongs to a different cluster')
  url.pathname = db.pathname
  return url.href
}

export const acceptanceOwners = `
WITH namespaces AS (
  SELECT oid, nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
  WHERE nspname='service_host' OR pg_get_userbyid(nspowner) LIKE 'icode-plugin-%'
)
SELECT ddl FROM (SELECT 0 AS ordinal, format('ALTER SCHEMA %I OWNER TO %I;', nspname, owner) AS ddl FROM namespaces
UNION ALL
SELECT CASE WHEN relkind='S' THEN 2 ELSE 1 END, format('ALTER %s %I.%I OWNER TO %I;', CASE relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
    WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, nspname, relname, pg_get_userbyid(relowner))
FROM namespaces n JOIN pg_class c ON c.relnamespace=n.oid
WHERE relkind IN ('r','p','S','v','m')) AS owners ORDER BY ordinal`

export function acceptanceMigrationSettings(target = 'acceptance_app') {
  if (!/^[a-z0-9_]+$/.test(target)) throw new Error('unexpected acceptance login')
  return `
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_namespace WHERE pg_get_userbyid(nspowner) ~ '^icode-plugin-[0-9a-f]{40}$') THEN
    RAISE EXCEPTION 'hashed legacy role needs an explicit component mapping';
  END IF;
END $$;
SELECT set_config('icode.previous_host',current_user,false);
SET icode.target_login = '${target}';
SELECT set_config('icode.plugin_schemas', jsonb_object_agg(nspname, substring(pg_get_userbyid(nspowner) FROM 14))::text, false)
FROM pg_namespace WHERE pg_get_userbyid(nspowner) LIKE 'icode-plugin-%';`
}

export function acceptanceDbaHook(docker: string, container: string, baseline: string, target: string, migration: string) {
  return `import json, os, pathlib, subprocess, sys, urllib.parse
docker = ${JSON.stringify(docker)}
compose = [docker, *sys.argv[1:]]
env = json.loads(subprocess.check_output([*compose, 'config', '--format', 'json']))['services']['business']['environment']
digest = env['ICODE_COMPONENT_SHA256']
legacy = {${JSON.stringify(baseline)}: True, ${JSON.stringify(target)}: False}[digest]
url = urllib.parse.urlsplit(env['ICODE_PG_URL'])
if url.hostname != '127.0.0.1' or url.port != 54329 or url.path != '/acceptance' or url.username != ('acceptance' if legacy else 'acceptance_app'):
    raise RuntimeError('unexpected Business database or login for this verified release')
def sql(text):
    return subprocess.check_output([docker,'exec','-i',${JSON.stringify(container)},'psql','-XAtq','-v','ON_ERROR_STOP=1','-U','acceptance','-d','acceptance'], text=True, input=text)
owners = sql(${JSON.stringify(acceptanceOwners)})
if legacy != ('icode-plugin-' in owners):
    subprocess.run([*compose,'stop','business'],check=True)
    snapshot = pathlib.Path(__file__).with_suffix('.owners.sql')
    if legacy:
        print('DBA: restoring original acceptance schema and object owners')
        sql('BEGIN;' + snapshot.read_text() + 'COMMIT;')
    else:
        print('DBA: migrating stopped acceptance database to the ordinary application login')
        pending = snapshot.with_suffix('.pending')
        with pending.open('x') as f:
            f.write(sql(${JSON.stringify(acceptanceOwners)}))
            f.flush()
            os.fsync(f.fileno())
        pending.replace(snapshot)
        sql(${JSON.stringify(acceptanceMigrationSettings() + '\n' + migration)})
`
}
