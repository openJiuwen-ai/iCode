// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const ddl = [
  `CREATE TABLE IF NOT EXISTS scm_platform.scm_managed_credentials (
     credential_id text PRIMARY KEY,
     connection_id text NOT NULL,
     provider text NOT NULL,
     instance text NOT NULL,
     ciphertext text NOT NULL,
     key_id text NOT NULL DEFAULT 'legacy:env',
     maintained_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE scm_platform.scm_managed_credentials ADD COLUMN IF NOT EXISTS key_id text NOT NULL DEFAULT 'legacy:env'`,
  `ALTER TABLE scm_platform.scm_managed_credentials DROP CONSTRAINT IF EXISTS scm_managed_credentials_provider_check`,
  `DO $$ DECLARE existing_name text; BEGIN
     FOR existing_name IN
       SELECT conname
       FROM pg_constraint
       WHERE conrelid = 'scm_platform.scm_managed_credentials'::regclass
         AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%provider%'
     LOOP
       EXECUTE format('ALTER TABLE scm_platform.scm_managed_credentials DROP CONSTRAINT %I', existing_name);
     END LOOP;
   END $$`,
  'CREATE INDEX IF NOT EXISTS scm_managed_credentials_connection_idx ON scm_platform.scm_managed_credentials (connection_id)',
  `CREATE TABLE IF NOT EXISTS scm_platform.scm_credential_events (
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     connection_id uuid,
     provider text NOT NULL,
     repo_full_path text NOT NULL,
     event text NOT NULL CHECK (event IN ('connected', 'reauthorized', 'auth_failed', 'removed')),
     actor text NOT NULL,
     occurred_at timestamptz NOT NULL
   )`,
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'scm_platform' AND table_name = 'scm_credential_events' AND column_name = 'actor' AND data_type = 'uuid') THEN
       ALTER TABLE scm_platform.scm_credential_events ALTER COLUMN actor TYPE text;
     END IF;
   END $$`,
  'CREATE INDEX IF NOT EXISTS scm_credential_events_connection_idx ON scm_platform.scm_credential_events (connection_id, occurred_at)',
]
