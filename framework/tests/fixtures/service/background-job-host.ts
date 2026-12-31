// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Pool } from 'pg'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { BackgroundJobs } from '../../../service/business-host/src/database/background-jobs.js'
import { PluginDatabaseGateway, defaultPluginDatabaseLimits } from '../../../service/business-host/src/database/plugin-database.js'

export const backgroundJobHostFixture = fileURLToPath(import.meta.url)

async function main() {
  const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as { root: string; pgUrl: string; componentId: string; authorizer: string }
  const pool = new Pool({ connectionString: config.pgUrl, max: 4 })
  const context = new Context(), telemetry = setupTelemetry({ enabled: false, serviceName: 'background-crash-fixture' })
  telemetry.provide(context)
  const gateway = new PluginDatabaseGateway(pool, defaultPluginDatabaseLimits, config.pgUrl)
  const host = new ServerBundleHost(context, createServerInstallationServices(config.root), createPluginIsolationObservation, undefined, 2_000, 2_000, 2_000, gateway)
  const jobs = new BackgroundJobs(pool, 'private-encryption-key', batch => host.runBackgroundBatch(batch), error => { console.error(error); process.exitCode = 1 }, 'same-host', undefined, { batchTimeoutMs: 1_000, leaseMs: 1_300, pollIntervalMs: 20 })
  host.setBackgroundJobsFactory(async () => jobs)
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    await host.close(); await gateway.close(); await context.fiber.dispose(); await telemetry.shutdown(); await pool.end()
  })()
  process.once('SIGTERM', () => { void close().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
  try {
    await host.restore(); await jobs.initialize(); await host.ensureBackgroundJobs()
    await jobs.submit({ componentId: config.componentId, jobId: 'job', authorizer: config.authorizer, subject: 'actor', credential: 'private-session', payload: { jobId: 'job' } })
    process.send!({ ready: true })
  } catch (error) {
    process.send!({ ready: false, error: error instanceof Error ? error.name : 'unknown' })
    await close(); process.exit(1)
  }
}

if (process.argv[1] === backgroundJobHostFixture) await main()
