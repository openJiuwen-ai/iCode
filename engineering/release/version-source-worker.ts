// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { timingSafeEqual } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { json, jsonBody } from '../../framework/shared/http/http.js'
import { incomingContext, setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { observeHttp } from '../../observability/telemetry/src/http-observation.js'
import { operationJournal } from '../../observability/telemetry/src/operation-journal.js'
import type { ObserveService } from '../../framework/shared/plugin-contracts/observation.js'
import type { SourceComparisonSnapshot } from './contracts/version-comparison.js'
import { checkedNpmRegistry } from './src/npm-artifacts.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { collectVersionSource } from './src/version-source.js'

function sanitizeWorkerError(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.message) return undefined
  const cleaned = error.message
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[URL]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return cleaned ? cleaned.slice(0, 200) : undefined
}

export function createVersionSourceWorker(options: {
  tokenFile: string; branches: string[]; observe: ObserveService
  runRequest(work: () => Promise<void>): Promise<void>
  collect(branch: string): Promise<SourceComparisonSnapshot>
}) {
  if (!options.branches.length || options.branches.some(branch => !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch)
    || branch.includes('..') || branch.includes('//') || branch.endsWith('/'))) throw new Error('source collector requires trusted branch names')
  let pending: Promise<SourceComparisonSnapshot> | undefined
  const requests = new Set<Promise<void>>()
  const server = createServer((request, response) => {
    const work = options.runRequest(() => observeHttp(options.observe, { name: 'version-source.worker.request', method: request.method ?? 'GET',
      path: (request.url ?? '/').split('?')[0], parent: incomingContext(request.headers), response,
      operationId: typeof request.headers['x-icode-operation-id'] === 'string' ? request.headers['x-icode-operation-id'] : undefined,
      errorStatus: () => 500,
    }, async () => {
      const expected = (await readFile(options.tokenFile, 'utf8')).trim()
      if (!expected || /[\r\n]/.test(expected)) throw new Error('invalid source worker token file')
      const supplied = Buffer.from(request.headers.authorization ?? ''), token = Buffer.from(`Bearer ${expected}`)
      if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) return json(response, 401, { error: 'source collector authorization required' })
      if (request.method !== 'POST' || request.url !== '/internal/version-source/collect') return json(response, 404, { error: 'unknown source collector route' })
      const input = await jsonBody<{ branch?: unknown }>(request, 1024)
      if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'branch') || typeof input.branch !== 'string') return json(response, 400, { error: 'invalid collection request' })
      if (!options.branches.includes(input.branch)) return json(response, 403, { error: 'branch is not trusted for collection' })
      if (pending) return json(response, 409, { error: 'source collection is already running' })
      const work = options.collect(input.branch)
      pending = work
      try { return json(response, 200, await work) } finally { pending = undefined }
    }).catch((error: unknown) => {
      const detail = sanitizeWorkerError(error)
      json(response, 500, { error: 'source collection failed; inspect worker trace', ...(detail ? { detail } : {}) })
    }))
    requests.add(work)
    void work.finally(() => requests.delete(work))
  })
  return Object.assign(server, { async drain() { await Promise.all(requests) } })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const required = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value }
  const repository = required('ICODE_VERSION_TRUSTED_REPOSITORY'), cache = required('ICODE_NPM_CACHE')
  const registry = checkedNpmRegistry(required('ICODE_NPM_REGISTRY'))
  const journals = new AsyncLocalStorage<ReturnType<typeof operationJournal>>()
  const telemetry = setupTelemetry({ serviceName: 'version-source-worker', record: record => journals.getStore()?.record(record) })
  const port = Number(process.env.ICODE_VERSION_WORKER_PORT ?? 18091)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid source worker port')
  const server = createVersionSourceWorker({ tokenFile: required('ICODE_VERSION_WORKER_TOKEN_FILE'),
    branches: required('ICODE_VERSION_WORKER_BRANCHES').split(','), observe: telemetry.observe,
    async runRequest(work) {
      const journal = operationJournal(resolve(cache, 'logs/operations'))
      try { await journals.run(journal, work) } finally { await journal.close() }
    },
    async collect(branch) {
      const token = process.env.ICODE_NPM_TOKEN_FILE ? (await readFile(process.env.ICODE_NPM_TOKEN_FILE, 'utf8')).trim() : undefined
      if (token !== undefined && (!token || /[\r\n]/.test(token))) throw new Error('invalid npm token file')
      const captured = await fetchNpmReleaseCatalog({ registry, cache, token, noProxy: process.env.NO_PROXY, observe: telemetry.observe }, process.env.ICODE_NPM_CATALOG_VERSION || undefined)
      if (!captured) throw new Error('npm publication catalog is not initialized')
      return collectVersionSource({ repository, branch, catalog: captured.catalog })
    },
  })
  await new Promise<void>((accept, reject) => server.listen(port, '127.0.0.1', accept).once('error', reject))
  const shutdown = async () => { server.close(); server.closeAllConnections(); await server.drain(); await telemetry.shutdown() }
  process.once('SIGTERM', () => { void shutdown() })
  process.once('SIGINT', () => { void shutdown() })
}
