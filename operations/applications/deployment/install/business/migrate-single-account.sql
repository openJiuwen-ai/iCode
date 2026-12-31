-- Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
DO $migration$
DECLARE
  target text := current_setting('icode.target_login');
  previous_host text := current_setting('icode.previous_host');
  plugins jsonb := current_setting('icode.plugin_schemas')::jsonb;
  item record;
  obj record;
  expected text;
  owner_name text;
  marker text;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('icode-business-host-singleton-v1', 0)) THEN
    RAISE EXCEPTION 'Stop the Business Host before migration';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=target AND rolcanlogin
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND has_database_privilege(rolname,current_database(),'CONNECT')
      AND has_database_privilege(rolname,current_database(),'CREATE')) THEN
    RAISE EXCEPTION 'Expected an ordinary login with CONNECT and CREATE on %', current_database();
  END IF;
  IF jsonb_typeof(plugins) <> 'object' OR plugins ? 'service_host' OR previous_host = '' THEN
    RAISE EXCEPTION 'Invalid migration inputs';
  END IF;
  FOR item IN SELECT key AS ns, value AS component FROM jsonb_each_text(plugins)
              UNION ALL SELECT 'service_host', NULL WHERE to_regnamespace('service_host') IS NOT NULL
  LOOP
    IF item.ns = 'service_host' THEN
      expected := previous_host;
    ELSE
      IF item.ns !~ '^[a-z][a-z0-9_]{0,62}$' OR item.ns ~ '^(public$|information_schema$|pg_)'
         OR item.component IS NULL OR item.component !~ '^[a-z0-9][a-z0-9-]{0,127}$' THEN
        RAISE EXCEPTION 'Invalid plugin binding for %', item.ns;
      END IF;
      expected := 'icode-plugin-' || item.component;
      IF length(expected) > 63 THEN
        expected := 'icode-plugin-' || left(encode(sha256(convert_to(item.component,'UTF8')), 'hex'),40);
      END IF;
    END IF;
    SELECT pg_get_userbyid(nspowner), obj_description(oid,'pg_namespace')
      INTO STRICT owner_name, marker FROM pg_namespace WHERE nspname=item.ns;
    IF owner_name NOT IN (expected,target) OR
       (item.component IS NOT NULL AND
        ((owner_name=target OR marker IS NOT NULL) AND marker IS DISTINCT FROM 'icode-plugin:' || item.component)) THEN
      RAISE EXCEPTION 'Unexpected ownership or binding for %', item.ns;
    END IF;
    EXECUTE format('ALTER SCHEMA %I OWNER TO %I',item.ns,target);
    FOR obj IN
      SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
        CASE c.relkind WHEN 'r' THEN 'TABLE' WHEN 'p' THEN 'TABLE' WHEN 'v' THEN 'VIEW'
          WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' END AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=item.ns AND c.relkind NOT IN ('i','I','t')
      ORDER BY c.relkind='S'
    LOOP
      IF obj.kind IS NULL OR obj.owner NOT IN (expected,target) THEN
        RAISE EXCEPTION 'Review unsupported object or owner at %.%', item.ns,obj.name;
      END IF;
      EXECUTE format('ALTER %s %I.%I OWNER TO %I',obj.kind,item.ns,obj.name,target);
    END LOOP;
    IF EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE n.nspname=item.ns)
       OR EXISTS (SELECT FROM pg_type t JOIN pg_namespace n ON t.typnamespace=n.oid
                  WHERE n.nspname=item.ns AND pg_get_userbyid(t.typowner)<>target) THEN
      RAISE EXCEPTION 'Review custom routines or types in % before migration', item.ns;
    END IF;
    IF item.component IS NOT NULL THEN
      EXECUTE format('COMMENT ON SCHEMA %I IS %L',item.ns,'icode-plugin:' || item.component);
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I',item.ns,expected);
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM pg_namespace WHERE pg_get_userbyid(nspowner) LIKE 'icode-plugin-%') THEN
    RAISE EXCEPTION 'Missing legacy plugin schemas in icode.plugin_schemas';
  END IF;
END
$migration$;
COMMIT;
