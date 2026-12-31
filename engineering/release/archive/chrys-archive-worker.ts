// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { incomingContext, setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { observeHttp } from '../../../observability/telemetry/src/http-observation.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { withPublicationLock } from './publication-lock.js'
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ChrysReleaseCatalog } from './chrys-release-catalog.js'

export interface ChrysArchiveWorkerOptions {
  root: string
  githubTokenFile: string
  serviceTokenFile: string
  retention: number
  releasesUrl?: string
  teamsReleaseRoot?: string
}

export function createChrysArchiveWorker(options: ChrysArchiveWorkerOptions): Server & { flushTrace(): Promise<void>; closeTrace(): Promise<void> } {
  const releaseRoot = options.teamsReleaseRoot ?? '/var/lib/icode-artifacts/releases'
  const journals = new AsyncLocalStorage<ReturnType<typeof operationJournal>>()
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive', record: record => journals.getStore()?.record(record) })
  const pending = new Set<Promise<void>>()
  const initialization = operationJournal(resolve(options.root, 'logs/operations'))
  let catalog: ChrysReleaseCatalog
  try {
    catalog = journals.run(initialization, () => new ChrysReleaseCatalog({
      root: options.root, observe: telemetry.observe, tokenFile: options.githubTokenFile,
      retention: options.retention, releasesUrl: options.releasesUrl,
    }))
  } catch (error) {
    void initialization.close().then(() => telemetry.shutdown())
    throw error
  }
  const initialized = initialization.close().then(() => {})
  pending.add(initialized)
  void initialized.finally(() => pending.delete(initialized))
  const lockEvidence = { journalDirectory: resolve(options.root, 'logs/publication-locks') }
  const server = createServer((request, response) => {
    const journal = operationJournal(resolve(options.root, 'logs/operations'))
    const work = journals.run(journal, async () => {
      try {
        await observeHttp(telemetry.observe, { name: 'archive.http.request', method: request.method ?? 'GET',
          path: (request.url ?? '/').split('?')[0], parent: incomingContext(request.headers), response,
          cancelled: () => response.destroyed && !response.writableFinished, errorStatus: () => 500,
        }, async () => {
          const json = (status: number, value?: unknown) => {
            response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            response.end(value === undefined ? undefined : JSON.stringify(value))
          }
          try {
            if (request.method === 'GET' && request.url === '/internal/chrys-archive/health') return json(200, { ok: true })
            const expected = Buffer.from(`Bearer ${(await readFile(options.serviceTokenFile, 'utf8')).trim()}`)
            const supplied = Buffer.from(request.headers.authorization ?? '')
            if (expected.length === 'Bearer '.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return json(401)
            if (request.method === 'POST' && request.url === '/internal/chrys-archive/sync') return json(200, { releasesAdded: await withPublicationLock(releaseRoot, 'exclusive', () => catalog.sync(), lockEvidence) })
            if (request.method === 'GET' && request.url === '/internal/chrys-archive/releases') return json(200, await catalog.releases())
            if (request.method === 'GET' && request.url === '/internal/chrys-archive/status') return json(200, catalog.status())
            return json(404)
          } catch (error) {
            return json(500, { error: error instanceof Error ? error.message : String(error) })
          }
        })
      } finally { await journal.close() }
    })
    pending.add(work)
    void work.finally(() => pending.delete(work))
  })
  const flushTrace = async () => { await Promise.all(pending) }
  let closing: Promise<void> | undefined
  const closeTrace = () => closing ??= flushTrace().then(() => telemetry.shutdown())
  server.on('close', () => { void closeTrace() })
  return Object.assign(server, { flushTrace, closeTrace })
}

const required = (name: string) => process.env[name] || (() => { throw new Error(`${name} is required`) })()

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.ICODE_CHRYS_ARCHIVE_SERVICE_PORT ?? 18090)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid Chrys archive service port')
  const server = createChrysArchiveWorker({
    root: required('ICODE_CHRYS_ARCHIVE_ROOT'),
    githubTokenFile: required('ICODE_CHRYS_GITHUB_TOKEN_FILE'),
    serviceTokenFile: required('ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE'),
    retention: Number(required('ICODE_CHRYS_RELEASE_RETENTION')),
    releasesUrl: process.env.ICODE_CHRYS_GITHUB_RELEASES_URL,
    teamsReleaseRoot: process.env.ICODE_TEAMS_RELEASE_ROOT,
  })
  await new Promise<void>((resolveListen, reject) => server.listen(port, '127.0.0.1', resolveListen).once('error', reject))
}
