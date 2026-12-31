// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { PortablePool } from './portable.js'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import type { BackgroundJobBatch, BackgroundJobDatabase, BackgroundJobOptions, BackgroundJobStart } from '../contracts/background-jobs.js'
import { PluginExecution } from '../../../../shared/plugin-isolation/execution.js'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

function bindJobParameters(pool: PortablePool): BackgroundJobDatabase {
  const bind = (target: Pick<BackgroundJobDatabase, 'query'>): BackgroundJobDatabase['query'] => (sql, values = []) => {
    const params: unknown[] = []
    const text = sql.replace(/\$(\d+)/g, (_, index) => { params.push(values[Number(index) - 1]); return '?' })
    return target.query(text, params)
  }
  return {
    query: bind(pool),
    async connect() {
      const client = await pool.connect()
      return { query: bind(client), release: () => client.release() }
    },
  }
}

interface JobRow extends Record<string, unknown> { component_id: string; job_id: string; subject: string; authorizer: string; payload: unknown; request_digest: string; credential: string | null; state: string; lease_id: string | null }
const name = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export async function backgroundHostId(pool: BackgroundJobDatabase, dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  const path = join(dataDir, 'background-host-id')
  const read = async () => {
    const value = (await readFile(path, 'utf8')).trim()
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new Error('invalid background host identity')
    return value
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (!(pool instanceof PortablePool)) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`background-host-id:${dataDir}`])
    try { const existing = await read(); await client.query('COMMIT'); return existing } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = join(dataDir, `.background-host-id-${randomUUID()}.tmp`)
    const file = await open(temporary, 'wx', 0o600)
    try {
      try { await file.writeFile(`${randomUUID()}\n`); await file.sync() } finally { await file.close() }
      await rename(temporary, path)
    } catch (error) {
      try { await unlink(temporary) } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw new AggregateError([error, cleanup], 'background host identity write and cleanup failed') }
      throw error
    }
    const directory = await open(dataDir, 'r')
    try { await directory.sync() } finally { await directory.close() }
    const value = await read()
    await client.query('COMMIT')
    return value
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

export class BackgroundJobs {
  private readonly key: Buffer
  private readonly dialect: 'postgres' | 'mysql' | 'sqlite'
  private readonly now: string
  private readonly table: string
  private timer?: ReturnType<typeof setInterval>
  private active?: { controller: AbortController; componentId: string; jobId: string; subject: string; cancelled: boolean }
  private running?: Promise<void>
  private interrupted?: { componentId: string; jobId: string; leaseId: string }
  private closed = false
  private readonly batchTimeoutMs: number
  private readonly leaseMs: number
  private readonly pollIntervalMs: number
  constructor(private readonly pool: BackgroundJobDatabase, key: string, private readonly run: (batch: BackgroundJobBatch) => Promise<{ more: boolean; cancelled?: boolean }>, private readonly onError: (error: unknown) => void, private readonly hostId: string, private readonly schema = 'service_host', options: BackgroundJobOptions = {}) {
    if (!key || !hostId || hostId.length > 128 || !/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('background jobs require host identity, schema and encryption key')
    this.dialect = pool instanceof PortablePool ? pool.dialect : 'postgres'
    this.now = this.dialect === 'mysql' ? 'FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000)' : this.dialect === 'sqlite' ? "CAST(unixepoch('subsec')*1000 AS INTEGER)" : 'clock_timestamp()'
    if (pool instanceof PortablePool) this.pool = bindJobParameters(pool)
    this.table = this.dialect === 'postgres' ? `"${schema}".service_background_jobs` : `${schema}__service_background_jobs`
    this.key = createHash('sha256').update('icode-background-jobs-v1\0').update(key).digest()
    this.batchTimeoutMs = options.batchTimeoutMs ?? 45_000
    this.leaseMs = options.leaseMs ?? 60_000
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000
    if (![this.batchTimeoutMs, this.leaseMs, this.pollIntervalMs].every(value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647) || this.leaseMs <= this.batchTimeoutMs) throw new Error('invalid background execution limits')
  }
  async initialize() {
    if (this.dialect !== 'postgres') {
      const options = this.dialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin' : ''
      await this.pool.query(`CREATE TABLE IF NOT EXISTS ${this.table} (
        host_id varchar(128) NOT NULL, component_id varchar(128) NOT NULL, job_id varchar(128) NOT NULL,
        subject varchar(256) NOT NULL, authorizer varchar(128) NOT NULL, payload mediumtext NOT NULL,
        request_digest varchar(64) NOT NULL, credential text, state varchar(16) NOT NULL,
        failure text, lease_id varchar(36), lease_until bigint, created_at bigint NOT NULL,
        updated_at bigint NOT NULL, PRIMARY KEY(host_id,component_id,job_id))${options}`)
    } else {
      const client = await this.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('service-background-jobs-schema',0))")
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`)
        const schemaOwner = await client.query<{ owned: boolean }>('SELECT pg_get_userbyid(nspowner)=current_user AS owned FROM pg_namespace WHERE nspname=$1', [this.schema])
        if (schemaOwner.rows[0]?.owned !== true) throw new Error('background schema is not owned by the Service host')
        await client.query(`REVOKE ALL ON SCHEMA "${this.schema}" FROM PUBLIC`)
        await client.query(`CREATE TABLE IF NOT EXISTS ${this.table} (host_id text NOT NULL, component_id text NOT NULL, job_id text NOT NULL, subject text NOT NULL, authorizer text NOT NULL, payload jsonb NOT NULL, request_digest text NOT NULL, credential text, state text NOT NULL CHECK(state IN ('queued','running','complete','failed','cancelled')), failure text, lease_id text, lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(host_id,component_id,job_id))`)
        const tableOwner = await client.query<{ owned: boolean }>('SELECT pg_get_userbyid(c.relowner)=current_user AS owned FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind=$3', [this.schema, 'service_background_jobs', 'r'])
        if (tableOwner.rows[0]?.owned !== true) throw new Error('background table is not owned by the Service host')
        await client.query(`REVOKE ALL ON TABLE ${this.table} FROM PUBLIC`)
        await client.query(`SELECT host_id,component_id,job_id,subject,authorizer,payload,request_digest,credential,state,failure,lease_id,lease_until,created_at,updated_at FROM ${this.table} LIMIT 0`)
        await client.query(`CREATE INDEX IF NOT EXISTS service_background_jobs_poll ON ${this.table}(host_id,state,updated_at)`)
        await client.query('COMMIT')
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    }
    this.timer = setInterval(() => { this.kick() }, this.pollIntervalMs)
    this.timer.unref()
    this.kick()
  }
  private seal(value: string) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv); const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join(':') }
  private open(value: string) { const parts = value.split(':'); if (parts.length !== 3) throw new Error('invalid background credential'); const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, 'base64url')); const decipher = createDecipheriv('aes-256-gcm', this.key, iv); decipher.setAuthTag(tag); return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8') }
  async submit(job: BackgroundJobStart) {
    if (this.closed || !name.test(job.componentId) || !name.test(job.jobId) || typeof job.subject !== 'string' || !job.subject || job.subject.length > 256 || /[\u0000-\u001f]/.test(job.subject) || !name.test(job.authorizer) || !job.credential || job.credential.length > 256) throw new Error('invalid background job')
    const payload = JSON.stringify(job.payload)
    if (typeof payload !== 'string' || Buffer.byteLength(payload) > 65536) throw new Error('invalid background job payload')
    const digest = createHash('sha256').update(JSON.stringify([job.subject, job.authorizer, job.payload])).digest('hex')
    const values = [this.hostId, job.componentId, job.jobId, job.subject, job.authorizer, payload, digest, this.seal(job.credential)]
    if (this.dialect !== 'postgres') {
      const conflict = this.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE job_id=job_id' : 'ON CONFLICT DO NOTHING'
      await this.pool.query(`INSERT INTO ${this.table}(host_id,component_id,job_id,subject,authorizer,payload,request_digest,credential,state,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'queued',${this.now},${this.now}) ${conflict}`, values)
    } else await this.pool.query(`INSERT INTO ${this.table}(host_id,component_id,job_id,subject,authorizer,payload,request_digest,credential,state) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,'queued') ON CONFLICT DO NOTHING`, values)
    const existing = (await this.pool.query<JobRow>(`SELECT * FROM ${this.table} WHERE host_id=$1 AND component_id=$2 AND job_id=$3`, [this.hostId, job.componentId, job.jobId])).rows[0]
    if (!existing || existing.subject !== job.subject || existing.request_digest !== digest) throw Object.assign(new Error('background job identity conflict'), { status: 409 })
    this.kick()
    return { jobId: existing.job_id, state: existing.state }
  }
  async get(componentId: string, jobId: string, subject: string) {
    const row = (await this.pool.query<{ state: string; failure: string | null }>(`SELECT state,failure FROM ${this.table} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND subject=$4`, [this.hostId, componentId, jobId, subject])).rows[0]
    if (!row) throw Object.assign(new Error('background job not found'), { status: 404 })
    return { jobId, state: row.state, failure: row.failure }
  }
  async cancel(componentId: string, jobId: string, subject: string) {
    if (this.active?.componentId === componentId && this.active.jobId === jobId && this.active.subject === subject) {
      this.active.cancelled = true
      this.active.controller.abort()
    }
    await this.locked(componentId, jobId, client => client.query(`UPDATE ${this.table} SET state='cancelled',credential=NULL,lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND subject=$4 AND state IN ('queued','running')`, [this.hostId, componentId, jobId, subject]))
    return this.get(componentId, jobId, subject)
  }
  async retry(componentId: string, jobId: string, subject: string, credential: string) {
    if (!credential || credential.length > 256) throw new Error('invalid background credential')
    await this.locked(componentId, jobId, client => client.query(`UPDATE ${this.table} SET state='queued',failure=NULL,credential=$5,lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND subject=$4 AND state='failed'`, [this.hostId, componentId, jobId, subject, this.seal(credential)]))
    const state = await this.get(componentId, jobId, subject)
    if (!['queued', 'running', 'complete'].includes(state.state)) throw Object.assign(new Error('background job is not retryable'), { status: 409 })
    this.kick()
    return state
  }
  private kick() {
    if (this.closed || this.running) return
    this.running = this.poll().catch(this.onError).finally(() => { this.running = undefined })
  }
  private fenceKey(componentId: string, jobId: string) { return JSON.stringify(['service-background-execution-v1', this.schema, this.hostId, componentId, jobId]) }
  private async locked<T>(componentId: string, jobId: string, work: (client: Awaited<ReturnType<BackgroundJobDatabase['connect']>>) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (this.dialect === 'postgres') await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [this.fenceKey(componentId, jobId)])
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollback) { throw new AggregateError([error, rollback], 'background execution transition and rollback failed') }
      throw error
    } finally { client.release() }
  }
  private async claim(lease: string): Promise<JobRow | undefined> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (this.dialect !== 'postgres') {
        const lock = this.dialect === 'mysql' ? ' FOR UPDATE SKIP LOCKED' : ''
        const row = (await client.query<JobRow>(`SELECT * FROM ${this.table} WHERE host_id=$1 AND (state='queued' OR (state='running' AND lease_until<${this.now})) ORDER BY updated_at LIMIT 1${lock}`, [this.hostId])).rows[0]
        if (row) {
          row.payload = JSON.parse(String(row.payload))
          await client.query(`UPDATE ${this.table} SET state='running',failure=NULL,lease_id=$4,lease_until=${this.now}+$5,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3`, [this.hostId,row.component_id,row.job_id,lease,this.leaseMs])
        }
        await client.query('COMMIT')
        return row
      }
      const row = (await client.query<JobRow>(`SELECT * FROM ${this.table} WHERE host_id=$1 AND (state='queued' OR (state='running' AND lease_until<clock_timestamp())) ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1`, [this.hostId])).rows[0]
      if (!row) { await client.query('COMMIT'); return }
      const lock = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [this.fenceKey(row.component_id, row.job_id)])
      if (!lock.rows[0]?.acquired) { await client.query('ROLLBACK'); return }
      const claimed = (await client.query<JobRow>(`UPDATE ${this.table} SET state='running',failure=NULL,lease_id=$4,lease_until=clock_timestamp()+$5*interval '1 millisecond',updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 RETURNING *`, [this.hostId, row.component_id, row.job_id, lease, this.leaseMs])).rows[0]
      await client.query('COMMIT')
      return claimed
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollback) { throw new AggregateError([error, rollback], 'background execution claim and rollback failed') }
      throw error
    } finally { client.release() }
  }
  private async poll() {
    if (this.closed || this.active) return
    const controller = new AbortController(), lease = randomUUID()
    const active = { controller, componentId: '', jobId: '', subject: '', cancelled: false }
    this.active = active
    try {
      const row = await this.claim(lease)
      if (!row) return
      active.componentId = row.component_id; active.jobId = row.job_id; active.subject = row.subject
      const execution = new PluginExecution(Date.now() + this.batchTimeoutMs, {
        key: this.fenceKey(row.component_id, row.job_id),
        assertCurrent: async () => {
          const current = await this.pool.query(`SELECT 1 FROM ${this.table} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND lease_id=$4 AND state='running' AND lease_until>${this.now}`, [this.hostId, row.component_id, row.job_id, lease])
          if (!current.rowCount) throw Object.assign(new Error('background execution lease is no longer current'), { code: 'EXECUTION_EXPIRED' })
        },
      }, controller.signal)
      try {
        await execution.fence.assertCurrent()
        execution.assertActive()
        if (!row.credential) throw new Error('background credential missing')
        const result = await execution.wait(this.run({ componentId: row.component_id, jobId: row.job_id, subject: row.subject, authorizer: row.authorizer, payload: row.payload, credential: this.open(row.credential), signal: execution.signal, execution }))
        execution.assertActive()
        await execution.fence.assertCurrent()
        execution.assertActive()
        if (!result || typeof result.more !== 'boolean' || (result.cancelled !== undefined && typeof result.cancelled !== 'boolean')) throw new Error('invalid background batch result')
        await execution.finish()
        if (this.closed) { this.interrupted = { componentId: row.component_id, jobId: row.job_id, leaseId: lease }; return }
        const nextState = active.cancelled ? 'cancelled' : result.more ? 'queued' : result.cancelled ? 'cancelled' : 'complete'
        await this.locked(row.component_id, row.job_id, client => client.query(`UPDATE ${this.table} SET state=$5,credential=CASE WHEN $5 IN ('complete','cancelled') THEN NULL ELSE credential END,lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND lease_id=$4 AND state='running' AND lease_until>${this.now}`, [this.hostId, row.component_id, row.job_id, lease, nextState]))
      } catch (error) {
        try { await execution.finish() }
        catch (settlement) {
          if (settlement !== error) error = new AggregateError([error, settlement], 'background execution and settlement failed')
        }
        if (this.closed) { this.interrupted = { componentId: row.component_id, jobId: row.job_id, leaseId: lease }; return }
        if (active.cancelled) {
          await this.locked(row.component_id, row.job_id, client => client.query(`UPDATE ${this.table} SET state='cancelled',failure=NULL,credential=NULL,lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND lease_id=$4 AND state='running'`, [this.hostId, row.component_id, row.job_id, lease]))
          return
        }
        const status = (error as { status?: unknown } | null)?.status
        const failure = status === 401 || status === 403 ? 'authorization-revoked' : status === 409 ? 'basis-changed' : status === 502 ? 'source-unavailable' : status === 503 ? 'service-unavailable' : (error as Error)?.name === 'TimeoutError' ? 'batch-timeout' : (error as { code?: string })?.code === 'EXECUTION_EXPIRED' ? 'execution-expired' : controller.signal.aborted || (error as Error)?.name === 'AbortError' ? 'interrupted' : 'batch-failed'
        await this.locked(row.component_id, row.job_id, client => client.query(`UPDATE ${this.table} SET state='failed',failure=$5,credential=NULL,lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND lease_id=$4 AND state='running'`, [this.hostId, row.component_id, row.job_id, lease, failure]))
      }
    } finally { this.active = undefined }
  }
  async close() { this.closed = true; if (this.timer) clearInterval(this.timer); this.active?.controller.abort(); await this.running }
  async releaseInterrupted() {
    const item = this.interrupted
    if (!item) return
    await this.locked(item.componentId, item.jobId, client => client.query(`UPDATE ${this.table} SET state='queued',lease_id=NULL,lease_until=NULL,updated_at=${this.now} WHERE host_id=$1 AND component_id=$2 AND job_id=$3 AND lease_id=$4 AND state='running'`, [this.hostId, item.componentId, item.jobId, item.leaseId]))
    this.interrupted = undefined
  }
}
