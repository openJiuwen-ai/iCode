// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from '../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import * as tls from 'node:tls'
import { promisify } from 'node:util'
import { runServer } from 'verdaccio'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ProductInstallation } from '../../../../engineering/release/contracts/product-release.js'
import type { ProductionConfirmation } from '../../../../engineering/release/contracts/production-confirmation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { publishNpmArtifact } from '../../../../engineering/release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog } from '../../../../engineering/release/src/npm-release-catalog.js'
import { createProductRelease } from '../../../../engineering/release/src/product-release.js'
import { productionConfirmationId, productionPackageKey } from '../../../../engineering/release/src/production-archive.js'
import { releaseSnapshotBytes } from '../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { githubOidcFixture } from '../../../../engineering/tests/support/release/github-oidc.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { startDaemonHeartbeat } from '../../../../framework/client/integrations/control/src/management.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createTeamsServer } from '../../../src/server.js'
import { RemoteBusinessHost } from '../../../src/service-client.js'

const execFileAsync = promisify(execFile)

export interface ProdProfileThresholds {
  warmArtifactNpmPreparedMax: number
  confirmationFetchMax: number
  telemetryRecordsPerBusinessCallMax: number
  otlp499Max: number
  otlp503P99MsMax: number
  preparedHeartbeatResponseBytesMax: number
  steadyStateUpstreamBytesMax: number
  unchangedHeartbeatServerJsonWritesMax: number
  heartbeatP99MsMax: number
  updateAuthorizeP99MsMax: number
  fleetRolloutDistinctBaselineRefsMax: number
  fleetRolloutStartArchiveFetchesMax: number
  fleetRolloutPreviewMsMax: number
  fleetRolloutStartMsMax: number
  fleetProgressServerJsonWritesMax: number
  fleetProgressHeartbeatP99MsMax: number
}

export const PROD_PROFILE_THRESHOLDS: ProdProfileThresholds = {
  warmArtifactNpmPreparedMax: 0,
  confirmationFetchMax: 1,
  telemetryRecordsPerBusinessCallMax: 3,
  otlp499Max: 0,
  otlp503P99MsMax: 200,
  preparedHeartbeatResponseBytesMax: 1024,
  steadyStateUpstreamBytesMax: 1024,
  unchangedHeartbeatServerJsonWritesMax: 0,
  heartbeatP99MsMax: 500,
  updateAuthorizeP99MsMax: 500,
  fleetRolloutDistinctBaselineRefsMax: 60,
  fleetRolloutStartArchiveFetchesMax: 0,
  fleetRolloutPreviewMsMax: 5000,
  fleetRolloutStartMsMax: 2000,
  fleetProgressServerJsonWritesMax: 0,
  fleetProgressHeartbeatP99MsMax: 500,
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!
}

function latencySummary(values: number[]) {
  return {
    samples: values.length,
    p50: Number(percentile(values, 0.5).toFixed(2)),
    p95: Number(percentile(values, 0.95).toFixed(2)),
    p99: Number(percentile(values, 0.99).toFixed(2)),
    max: values.length ? Number(Math.max(...values).toFixed(2)) : 0,
  }
}

import { decodeOtlpBodyBuffer } from '../../../../observability/telemetry/src/otlp.js'

function countOtlpRecords(signal: 'traces' | 'logs', body: Buffer, contentEncoding?: string | string[]): number {
  try {
    const payload = JSON.parse(decodeOtlpBodyBuffer(body, contentEncoding).toString('utf8')) as Record<string, unknown>
    if (signal === 'traces') {
      const resourceSpans = (payload.resourceSpans ?? []) as Array<{ scopeSpans?: Array<{ spans?: unknown[] }> }>
      return resourceSpans.reduce((sum, r) => sum + (r.scopeSpans ?? []).reduce((s, sc) => s + (sc.spans?.length ?? 0), 0), 0)
    }
    const resourceLogs = (payload.resourceLogs ?? []) as Array<{ scopeLogs?: Array<{ logRecords?: unknown[] }> }>
    return resourceLogs.reduce((sum, r) => sum + (r.scopeLogs ?? []).reduce((s, sc) => s + (sc.logRecords?.length ?? 0), 0), 0)
  } catch {
    return 0
  }
}

async function generateLoopbackTls(root: string): Promise<{ key: string; cert: string }> {
  const keyFile = join(root, 'mirror-key.pem')
  const certFile = join(root, 'mirror-cert.pem')
  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', keyFile, '-out', certFile,
    '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  const [key, cert] = await Promise.all([readFile(keyFile, 'utf8'), readFile(certFile, 'utf8')])
  return { key, cert }
}

function makeSyntheticOtlpTracesBatch(count: number, prefix: string) {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  return Buffer.from(JSON.stringify({
    resourceSpans: [{
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'prod-profile-flood' } },
          { key: 'service.version', value: { stringValue: '1.0.0' } },
        ],
      },
      scopeSpans: [{
        scope: { name: 'prod-profile-flood' },
        spans: Array.from({ length: count }, (_, index) => ({
          traceId: createHash('sha256').update(`${prefix}-t-${index}`).digest('hex').slice(0, 32),
          spanId: createHash('sha256').update(`${prefix}-s-${index}`).digest('hex').slice(0, 16),
          name: 'business.rpc.flood',
          kind: 1,
          startTimeUnixNano: String(nowNs),
          endTimeUnixNano: String(nowNs + 1_000_000n),
          attributes: [
            { key: 'icode.schema.version', value: { intValue: 1 } },
            { key: 'node.id', value: { stringValue: 'server' } },
            { key: 'operation.id', value: { stringValue: `${prefix}-${index}` } },
          ],
          status: { code: 1 },
        })),
      }],
    }],
  }))
}

export async function runProdProfileCapacity() {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-prod-profile-'))
  const previousCAs = tls.getCACertificates('default')
  const businessToken = 'prod-profile-business-token'
  const callToken = 'prod-profile-call-token'
  const controlRecords: TelemetryRecord[] = []
  let registryServer: ReturnType<typeof createHttpServer> | undefined
  let oidc: Awaited<ReturnType<typeof githubOidcFixture>> | undefined
  let registryTelemetry: ReturnType<typeof setupTelemetry> | undefined
  let mirrorServer: ReturnType<typeof createHttpsServer> | undefined
  let otlpRelay: ReturnType<typeof createHttpServer> | undefined
  let heartbeatProxy: ReturnType<typeof createHttpServer> | undefined
  let app: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let remoteObservation: ReturnType<typeof setupTelemetry> | undefined
  let daemonHeartbeat: ReturnType<typeof startDaemonHeartbeat> | undefined
  let serverJsonWatcher: ReturnType<typeof watch> | undefined

  try {
    const loopbackTls = await generateLoopbackTls(root)
    const setDefaultCAs = (tls as typeof tls & { setDefaultCACertificates: (certs: readonly string[]) => void }).setDefaultCACertificates
    setDefaultCAs([...previousCAs, loopbackTls.cert])

    const regDir = join(root, 'verdaccio')
    await mkdir(regDir, { recursive: true })
    oidc = await githubOidcFixture()
    registryTelemetry = setupTelemetry({ serviceName: 'prod-profile-publisher' })
    registryServer = await runServer({
      self_path: join(regDir, 'config.yaml'),
      storage: join(regDir, 'storage'),
      store: { 'teams-local-storage': {} },
      secret: randomBytes(16).toString('hex'),
      auth: {},
      uplinks: {},
      web: { enable: false },
      server: { keepAliveTimeout: 300 },
      teams_trusted_github_ids: ['990000001', '990000002'],
      teams_promotion_github_ids: ['990000002'],
      teams_github_jwks_url: oidc.jwksUrl,
      packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } },
      plugins: oidc.plugins,
      middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } },
      max_body_size: '20mb',
      log: { type: 'stdout', format: 'json', level: 'error' },
    }) as ReturnType<typeof createHttpServer>
    await new Promise<void>((resolveReady, reject) => {
      registryServer!.once('error', reject)
      registryServer!.listen(0, '127.0.0.1', resolveReady)
    })
    const regPort = (registryServer.address() as { port: number }).port
    const registryUrl = `http://127.0.0.1:${regPort}/`
    const commitSha = 'a'.repeat(40)
    const builtAt = '2026-12-01T00:00:00Z'
    const publishConfig = {
      registry: registryUrl,
      cache: join(regDir, 'publish-cache'),
      noProxy: '127.0.0.1',
      observe: registryTelemetry.observe,
      githubOidcToken: async () => oidc!.token('990000001', {
        sha: commitSha,
        run_id: '101',
        run_attempt: '1',
        workflow_ref: `${publicationRepository}/.github/workflows/publish-release.yml@refs/heads/main`,
      }),
    }

    const catalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '0'.repeat(64),
      releases: {},
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
    }
    const tarballsByKey = new Map<string, Buffer>()
    const clientReleases: ReleaseManifest[] = []
    const publishComponent = async (componentId: string, version: string, role: 'platform' | 'client-feature' | 'server-feature') => {
      const source = join(root, 'sources', componentId, version)
      await mkdir(source, { recursive: true })
      const payload = role === 'server-feature'
        ? Buffer.from(JSON.stringify({
          componentId,
          version,
          featureId: componentId,
          hostApi: 'server-v3',
          entry: 'business.mjs',
          contract: 'contract.json',
          files: {
            'business.mjs': `export const version = ${JSON.stringify(version)}; export default async ctx => { ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, authorize: async () => ({ subject: 'prod-user' }), call: async (input) => ({ ok: true, echo: input ?? null, version }) }) }`,
            'contract.json': '{}',
          },
        }))
        : Buffer.from(JSON.stringify({ componentId, version, manifest: { id: componentId, version } }))
      await writeFile(join(source, 'artifact.json'), payload)
      const release: ReleaseManifest = {
        componentId,
        version,
        type: role === 'platform' ? 'platform' : 'feature',
        publisher: 'icode-teams-official',
        hostApi: role === 'platform' ? 'component-v1' : role === 'server-feature' ? 'server-v3' : '5',
        artifact: 'artifact.json',
        size: payload.length,
        sha256: sha256(payload),
        dependencies: [],
        source: { ref: 'main', commit: commitSha },
        builtAt,
        ...(role === 'platform' ? { clientUpdateProtocol: 1 as const } : {}),
        ...(role === 'platform' && ['client-core', 'client-ui', 'client-installer'].includes(componentId)
          ? { supportedUiApis: ['5', '6', '7', '8', '9'] }
          : role === 'platform' && componentId === 'client-cli'
            ? { supportedUiApis: ['9'] }
            : {}),
      }
      const description = releaseSnapshotBytes(release)
      await writeFile(join(source, 'release.json'), description)
      release.npmArtifact = await publishNpmArtifact(publishConfig, {
        source,
        metadata: {
          kind: 'component',
          componentId,
          version,
          hostApi: release.hostApi,
          dependencies: [],
          publication: { source: release.source!, metadataSha256: sha256(description) },
        },
      })
      const tgz = Buffer.from(await (await fetch(release.npmArtifact.tarball)).arrayBuffer())
      tarballsByKey.set(productionPackageKey(release.npmArtifact), tgz)
      ;(catalog.releases[componentId] ??= {})[version] = release
      if (role !== 'server-feature') clientReleases.push(release)
      return { release, payload }
    }

    for (const platformId of clientPlatformIds) {
      await publishComponent(platformId, '1.0.0', 'platform')
    }
    const clientFeatureCount = 40 - clientPlatformIds.length - 1
    const clientFeatureIds = Array.from({ length: clientFeatureCount }, (_, index) => `prod-feature-${String(index + 1).padStart(2, '0')}`)
    for (const featureId of clientFeatureIds) {
      await publishComponent(featureId, '1.0.0', 'client-feature')
    }
    const serverFeature = await publishComponent('prod-probe-server', '1.0.0', 'server-feature')
    assert.equal(Object.keys(catalog.releases).length, 40, 'prod-profile manifest must contain 40 components')

    const clientProduct = createProductRelease('client', '1.0.0', clientReleases, builtAt)
    catalog.combinations[clientProduct.id] = clientProduct
    catalog.bootstrap['1.0.0'] = {
      schemaVersion: 1,
      version: '1.0.0',
      maturity: 'stable',
      nodeVersion: '24.14.1',
      bom: { bootstrap: { hostApis: ['4', '5', '6', 'skill-v1'], requiredCapabilities: [], requiredRuntimes: [] } },
      platforms: {},
    }

    const committed = await commitNpmReleaseCatalog(publishConfig, { catalog })
    const confirmationBody: Omit<ProductionConfirmation, 'id'> = {
      schemaVersion: 1,
      main: { runId: 777, attempt: 1, selectionId: 'a'.repeat(64), deploymentId: 'b'.repeat(64) },
      confirmedBy: '990000001',
      confirmedAt: builtAt,
      catalog: committed.catalog,
    }
    const confirmation: ProductionConfirmation = {
      ...confirmationBody,
      id: productionConfirmationId(confirmationBody),
    }

    let confirmationFetchCount = 0
    mirrorServer = createHttpsServer({ key: loopbackTls.key, cert: loopbackTls.cert }, (request, response) => {
      if (request.url === `/prod/releases/${confirmation.id}/confirmation.json`) {
        confirmationFetchCount++
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(confirmation))
        return
      }
      const match = request.url?.match(/^\/prod\/packages\/([a-f0-9]{64})\.tgz$/)
      if (match && tarballsByKey.has(match[1]!)) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarballsByKey.get(match[1]!)!)
        return
      }
      response.writeHead(404).end('not found')
    })
    await new Promise<void>((resolveReady, reject) => {
      mirrorServer!.once('error', reject)
      mirrorServer!.listen(0, '127.0.0.1', resolveReady)
    })
    const mirrorPort = (mirrorServer.address() as { port: number }).port
    const productionArchive = `https://127.0.0.1:${mirrorPort}/prod/releases/${confirmation.id}/confirmation.json`

    let captureBusinessOtlp = false
    let capturedBusinessRecords = 0
    let relayTargetUrl = ''
    let relayStats = { total: 0, status200: 0, status503: 0, status499: 0, other: 0, latency503Ms: [] as number[] }
    otlpRelay = createHttpServer(async (request: IncomingMessage, response: ServerResponse) => {
      if (request.url !== '/v1/traces' && request.url !== '/v1/logs') {
        response.writeHead(404).end()
        return
      }
      const signal = request.url === '/v1/traces' ? 'traces' : 'logs'
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      const contentEncoding = typeof request.headers['content-encoding'] === 'string' ? request.headers['content-encoding'] : undefined
      if (captureBusinessOtlp) capturedBusinessRecords += countOtlpRecords(signal, body, contentEncoding)
      if (!relayTargetUrl) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ partialSuccess: {} }))
        return
      }
      relayStats.total++
      const started = performance.now()
      try {
        const upstream = await fetch(`${relayTargetUrl}/api/internal/business/otlp/v1/${signal}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${businessToken}`, 'content-type': 'application/json', ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}) },
          body,
          signal: AbortSignal.timeout(1_000),
        })
        const elapsed = performance.now() - started
        const reply = Buffer.from(await upstream.arrayBuffer())
        if (upstream.status === 200) relayStats.status200++
        else if (upstream.status === 503) {
          relayStats.status503++
          relayStats.latency503Ms.push(elapsed)
        } else relayStats.other++
        response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(reply)
      } catch {
        relayStats.status499++
        response.writeHead(499, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'upstream otlp timeout/abort (499)' }))
      }
    })
    await new Promise<void>((resolveReady, reject) => {
      otlpRelay!.once('error', reject)
      otlpRelay!.listen(0, '127.0.0.1', resolveReady)
    })
    const otlpRelayUrl = `http://127.0.0.1:${(otlpRelay.address() as { port: number }).port}`

    service = await createBusinessHost({
      observationEnabled: true,
      dataDir: join(root, 'service'),
      token: businessToken,
      callToken,
      authorizerComponentId: 'prod-probe-server',
      pg: testPgOptions(),
      controlUrl: otlpRelayUrl,
    })
    const serverReleaseDir = join(root, 'service-releases', 'prod-probe-server', '1.0.0')
    await mkdir(serverReleaseDir, { recursive: true })
    await writeFile(join(serverReleaseDir, 'artifact.json'), serverFeature.payload)

    const dataFile = join(root, 'server.json')
    remoteObservation = setupTelemetry({
      serviceName: 'teams-server',
      nodeId: 'server',
      enabled: true,
      otlp: { tracesUrl: `${otlpRelayUrl}/v1/traces`, logsUrl: `${otlpRelayUrl}/v1/logs` },
    })
    const remoteRuntime = new RemoteBusinessHost(service.url, businessToken, remoteObservation.observe)
    app = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      deploymentEnvironment: 'prod',
      deploymentPolicy: { purpose: 'prod', productionArchive },
      npmRegistry: { registry: registryUrl, cache: join(root, 'control-npm-cache'), noProxy: '127.0.0.1' },
      artifactArchiveDir: join(root, 'archive'),
      artifactArchiveOrigin: 'http://127.0.0.1:18091',
      artifactArchiveSigningKey: 'b'.repeat(43),
      observationEnabled: true,
      recordTelemetry: record => controlRecords.push(record),
      dataFile,
      releaseDir: join(root, 'releases'),
      businessToken,
      businessRuntime: remoteRuntime,
    })
    relayTargetUrl = app.url

    const servicePort = Number(new URL(service.url).port)
    await service.close()
    service = await createBusinessHost({
      observationEnabled: true,
      dataDir: join(root, 'service'),
      port: servicePort,
      token: businessToken,
      callToken,
      authorizerComponentId: 'prod-probe-server',
      pg: testPgOptions(),
      controlUrl: otlpRelayUrl.replace(/\/$/, ''),
    })
    otlpRelay.removeAllListeners('request')
    otlpRelay.on('request', async (request: IncomingMessage, response: ServerResponse) => {
      const match = request.url?.match(/\/v1\/(traces|logs)$/)
      if (!match) { response.writeHead(404).end(); return }
      const signal = match[1] as 'traces' | 'logs'
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      const contentEncoding = typeof request.headers['content-encoding'] === 'string' ? request.headers['content-encoding'] : undefined
      if (captureBusinessOtlp) capturedBusinessRecords += countOtlpRecords(signal, body, contentEncoding)
      relayStats.total++
      const started = performance.now()
      try {
        const upstream = await fetch(`${app!.url}/api/internal/business/otlp/v1/${signal}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${businessToken}`, 'content-type': 'application/json', ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}) },
          body,
          signal: AbortSignal.timeout(1_000),
        })
        const elapsed = performance.now() - started
        const reply = Buffer.from(await upstream.arrayBuffer())
        if (upstream.status === 200) relayStats.status200++
        else if (upstream.status === 503) {
          relayStats.status503++
          relayStats.latency503Ms.push(elapsed)
        } else relayStats.other++
        response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(reply)
      } catch {
        relayStats.status499++
        response.writeHead(499, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'upstream otlp timeout/abort (499)' }))
      }
    })

    await remoteRuntime.apply(serverFeature.release, serverFeature.payload)

    const postJson = async (path: string, body: unknown, token?: string) => {
      const response = await fetch(`${app!.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      return { status: response.status, bytes: Buffer.byteLength(text), body: text ? JSON.parse(text) : undefined }
    }

    const sessionRes = await postJson('/api/admin/bootstrap', { username: 'prod-owner', password: 'prod-profile-password' })
    assert.equal(sessionRes.status, 201, `admin bootstrap failed: ${JSON.stringify(sessionRes)}`)
    const adminToken = sessionRes.body.accessToken as string

    const preparedReg = await postJson('/api/nodes/register', { hostname: 'prod-prepared-0', platform: 'linux' }, adminToken)
    assert.equal(preparedReg.status, 201)
    const preparedNodeId = preparedReg.body.nodeId as string
    const preparedNodeToken = preparedReg.body.credential as string

    const steadyReg = await postJson('/api/nodes/register', { hostname: 'prod-steady-0', platform: 'linux' }, adminToken)
    assert.equal(steadyReg.status, 201)
    const steadyNodeId = steadyReg.body.nodeId as string
    const steadyNodeToken = steadyReg.body.credential as string

    const fullClientComponents: ComponentState[] = clientReleases.map(release => ({
      id: release.componentId,
      type: release.type ?? 'feature',
      version: release.version,
      health: 'healthy',
      dependencies: release.dependencies,
      installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true },
    }))
    const baselineCoreOnly = fullClientComponents.filter(item => item.id === 'client-core')

    const primePrepared = await postJson('/api/node/heartbeat', {
      nodeId: preparedNodeId,
      hostname: 'prod-prepared-0',
      platform: 'linux',
      clientUpdateProtocol: 1,
      components: baselineCoreOnly,
    }, preparedNodeToken)
    assert.equal(primePrepared.status, 200)

    const primeSteady = await postJson('/api/node/heartbeat', {
      nodeId: steadyNodeId,
      hostname: 'prod-steady-0',
      platform: 'linux',
      clientUpdateProtocol: 1,
      productVersionProtocol: 1,
      components: fullClientComponents,
    }, steadyNodeToken)
    assert.equal(primeSteady.status, 200)

    await new Promise(resolveWait => setTimeout(resolveWait, 300))
    capturedBusinessRecords = 0
    captureBusinessOtlp = true
    const businessProbeCalls = 5
    const serviceBaseUrl = service.url
    for (let i = 0; i < businessProbeCalls; i++) {
      const rpc = await fetch(`${serviceBaseUrl}/business/prod-probe-server/call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${callToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ input: { seq: i } }),
      })
      assert.equal(rpc.status, 200, `business-1 call ${i} failed: ${rpc.status}`)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 400))
    captureBusinessOtlp = false
    const telemetryRecordsPerBusinessCall = Number((capturedBusinessRecords / businessProbeCalls).toFixed(2))

    const fleetDeviceCount = 34
    const fleetHistoryVersionsPerComponent = 15
    const fleetNodeIds: string[] = []
    const fleetNodes: Array<{ nodeId: string; token: string; hostname: string; components: ComponentState[] }> = []
    for (let index = 0; index < fleetDeviceCount; index++) {
      const hostname = `prod-fleet-${String(index).padStart(2, '0')}`
      const reg = await postJson('/api/nodes/register', { hostname, platform: 'linux' }, adminToken)
      assert.equal(reg.status, 201)
      const nodeId = reg.body.nodeId as string
      const nodeToken = reg.body.credential as string
      fleetNodeIds.push(nodeId)
      const fragmentedComponents: ComponentState[] = clientReleases.map((release, componentIndex) => {
        const versionSlot = (index + componentIndex) % fleetHistoryVersionsPerComponent + 1
        const oldVersion = `0.9.${versionSlot}`
        const oldSha = sha256(Buffer.from(`prod-fleet-old:${release.componentId}@${oldVersion}`))
        return {
          id: release.componentId,
          type: release.type ?? 'feature',
          version: oldVersion,
          health: 'healthy',
          dependencies: release.dependencies,
          installation: { version: oldVersion, digest: oldSha, artifactSha256: oldSha, enabled: true },
        }
      })
      fleetNodes.push({ nodeId, token: nodeToken, hostname, components: fragmentedComponents })
      const hb = await postJson('/api/node/heartbeat', {
        nodeId,
        hostname,
        platform: 'linux',
        clientUpdateProtocol: 1,
        components: fragmentedComponents,
      }, nodeToken)
      assert.equal(hb.status, 200)
    }

    const fleetPreviewTelemetryMark = controlRecords.length
    const fleetPreviewStartedAt = performance.now()
    const fleetPreviewRes = await postJson('/api/deployments/client-update-preview', {
      requestKey: randomBytes(32).toString('hex'),
      requestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      nodeIds: fleetNodeIds,
      targets: clientReleases.map(r => ({ componentId: r.componentId, version: r.version })),
      productReleaseId: clientProduct.id,
    }, adminToken)
    const fleetRolloutPreviewMs = Number((performance.now() - fleetPreviewStartedAt).toFixed(2))
    assert.equal(fleetPreviewRes.status, 200, `fleet client-update-preview failed: ${JSON.stringify(fleetPreviewRes)}`)
    const fleetPreviewRecords = controlRecords.slice(fleetPreviewTelemetryMark)
    const fleetRolloutColdArchiveFetches = fleetPreviewRecords.filter(record => record.kind === 'span' && record.name === 'artifact.npm.fetch').length
    const fleetAdmitEvent = [...fleetPreviewRecords].reverse().find(record => record.kind === 'event' && record.name === 'control.client_update.admit')
    const fleetRolloutDistinctBaselineRefs = Number(fleetAdmitEvent?.attributes?.distinctBaselineRefCount ?? -1)
    const fleetRolloutSkippedReplacedRefs = Number(fleetAdmitEvent?.attributes?.skippedReplacedBaselineRefCount ?? -1)

    const fleetStartTelemetryMark = controlRecords.length
    const fleetStartStartedAt = performance.now()
    const fleetStartRes = await postJson('/api/deployments/client-update', { id: fleetPreviewRes.body.id as string, start: true }, adminToken)
    const fleetRolloutStartMs = Number((performance.now() - fleetStartStartedAt).toFixed(2))
    assert.equal(fleetStartRes.status, 200, `fleet client-update start failed: ${JSON.stringify(fleetStartRes)}`)
    const fleetRolloutStartArchiveFetches = controlRecords
      .slice(fleetStartTelemetryMark)
      .filter(record => record.kind === 'span' && record.name === 'artifact.npm.fetch')
      .length
    const fleetRolloutRejectedDevices = (fleetStartRes.body.devices ?? []).filter((device: { status?: string }) => device.status === 'rejected').length

    const fleetDeviceByNode = new Map<string, { targetId: string; revision: number }>(
      (fleetStartRes.body.devices ?? []).map((device: { nodeId: string; targetId: string; revision: number }) => [device.nodeId, { targetId: device.targetId, revision: device.revision }]),
    )
    const fleetProgressInoBefore = (await stat(dataFile)).ino
    let fleetProgressServerJsonRenames = 0
    const dataFileName = basename(dataFile)
    const fleetProgressWatcher = watch(dirname(dataFile), (_eventType, filename) => {
      if (filename === dataFileName) fleetProgressServerJsonRenames++
    })
    const fleetProgressLatenciesMs: number[] = []
    try {
      for (const phase of ['preparing', 'prepared'] as const) {
        await Promise.all(fleetNodes.map(async node => {
          const targetInfo = fleetDeviceByNode.get(node.nodeId)!
          const startedAt = performance.now()
          const res = await postJson('/api/node/heartbeat', {
            nodeId: node.nodeId,
            hostname: node.hostname,
            platform: 'linux',
            clientUpdateProtocol: 1,
            components: node.components,
            clientUpdateReport: { targetId: targetInfo.targetId, revision: targetInfo.revision, phase },
          }, node.token)
          fleetProgressLatenciesMs.push(performance.now() - startedAt)
          assert.equal(res.status, 200)
          if (phase === 'preparing') {
            assert.equal(Object.hasOwn(res.body?.clientUpdateTarget ?? {}, 'artifactUrlsExpiresAt'), false)
          }
        }))
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 150))
    } finally {
      fleetProgressWatcher.close()
    }
    const fleetProgressInoAfter = (await stat(dataFile)).ino
    const fleetProgressServerJsonWrites = Math.max(fleetProgressServerJsonRenames, fleetProgressInoAfter === fleetProgressInoBefore ? 0 : 1)
    const fleetProgressSummary = latencySummary(fleetProgressLatenciesMs)

    const previewRes = await postJson('/api/deployments/client-update-preview', {
      requestKey: randomBytes(32).toString('hex'),
      requestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      nodeIds: [preparedNodeId],
      targets: clientReleases.map(r => ({ componentId: r.componentId, version: r.version })),
      productReleaseId: clientProduct.id,
    }, adminToken)
    assert.equal(previewRes.status, 200, `client-update-preview failed: ${JSON.stringify(previewRes)}`)
    const updateId = previewRes.body.id as string
    const startRes = await postJson('/api/deployments/client-update', { id: updateId, start: true }, adminToken)
    assert.equal(startRes.status, 200, `client-update start failed: ${JSON.stringify(startRes)}`)
    assert.ok(
      !startRes.body.devices?.some((d: { status?: string }) => d.status === 'rejected'),
      `client-update rejected device: ${JSON.stringify(startRes.body)}`,
    )

    const firstUpdateHb = await postJson('/api/node/update-heartbeat', {
      nodeId: preparedNodeId,
      components: baselineCoreOnly,
    }, preparedNodeToken)
    assert.equal(firstUpdateHb.status, 200, `first update-heartbeat failed: ${JSON.stringify(firstUpdateHb)}`)
    const target = firstUpdateHb.body.target as { id: string; revision: number }
    assert.ok(target?.id && target?.revision, `expected client update target in update-heartbeat: ${JSON.stringify(firstUpdateHb.body)}`)

    const markPrepared = await postJson('/api/node/update-heartbeat', {
      nodeId: preparedNodeId,
      components: baselineCoreOnly,
      report: {
        targetId: target.id,
        revision: target.revision,
        phase: 'prepared',
      },
    }, preparedNodeToken)
    assert.equal(markPrepared.status, 200, `markPrepared failed: ${JSON.stringify(markPrepared)}`)

    const appBaseUrl = app.url
    const coldReleases = await fetch(`${appBaseUrl}/api/releases`, { headers: { authorization: `Bearer ${adminToken}` } })
    assert.equal(coldReleases.status, 200)
    const confirmationFetchesAfterCold = confirmationFetchCount
    const telemetryMarkBeforeWarm = controlRecords.length

    for (let i = 0; i < 10; i++) {
      const warmRel = await fetch(`${appBaseUrl}/api/releases`, { headers: { authorization: `Bearer ${adminToken}` } })
      assert.equal(warmRel.status, 200)
      const warmAuth = await postJson('/api/node/update-authorize', {
        nodeId: preparedNodeId,
        targetId: target.id,
        revision: target.revision,
      }, preparedNodeToken)
      assert.equal(warmAuth.status, 200, `warm update-authorize failed: ${JSON.stringify(warmAuth)}`)
    }
    const confirmationFetchesAfterWarm = confirmationFetchCount
    const warmArtifactNpmPrepared = controlRecords
      .slice(telemetryMarkBeforeWarm)
      .filter(record => record.kind === 'event' && record.name === 'artifact.npm.prepared')
      .length

    const steadyDataDir = join(root, 'steady-client-data')
    await mkdir(steadyDataDir, { recursive: true })
    const steadyProductInstallation: ProductInstallation = {
      deploymentId: 'c'.repeat(64),
      release: clientProduct,
    }
    await writeFile(join(steadyDataDir, 'product-release.json'), JSON.stringify(steadyProductInstallation))

    const steadyUpstreamBytesSamples: number[] = []
    heartbeatProxy = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      if (request.url === '/api/node/heartbeat') steadyUpstreamBytesSamples.push(body.length)
      const upstream = await fetch(`${app!.url}${request.url}`, {
        method: request.method,
        headers: {
          'content-type': request.headers['content-type'] ?? 'application/json',
          ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
        },
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : body,
      })
      const reply = Buffer.from(await upstream.arrayBuffer())
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }).end(reply)
    })
    await new Promise<void>((resolveReady, reject) => {
      heartbeatProxy!.once('error', reject)
      heartbeatProxy!.listen(0, '127.0.0.1', resolveReady)
    })
    const proxyUrl = `http://127.0.0.1:${(heartbeatProxy.address() as { port: number }).port}`
    daemonHeartbeat = startDaemonHeartbeat({
      isRemote: () => true,
      serverUrl: () => proxyUrl,
      nodeId: () => steadyNodeId,
      nodeCredential: () => steadyNodeToken,
      nodeHostname: 'prod-steady-0',
      nodePlatform: 'linux',
      dataDir: steadyDataDir,
      heartbeatMs: 120,
      hasClientUpdates: () => true,
      collectCoreSnapshot: async () => ({ coreReady: true, components: fullClientComponents }),
      dispatchCore: async () => undefined,
      runRecoveryOperations: async () => {},
    })
    for (let i = 0; i < 4; i++) {
      await daemonHeartbeat.triggerNow()
    }
    await daemonHeartbeat.close()
    daemonHeartbeat = undefined
    assert.ok(steadyUpstreamBytesSamples.length >= 2, `real DaemonHeartbeat did not send steady-state heartbeats: ${JSON.stringify(steadyUpstreamBytesSamples)}`)
    const steadyStateUpstreamBytes = Math.max(...steadyUpstreamBytesSamples.slice(1))

    let lastIno = (await stat(dataFile)).ino
    let serverJsonInodeChanges = 0
    let serverJsonWatchRenames = 0
    serverJsonWatcher = watch(root, (_eventType, filename) => {
      if (filename === 'server.json') serverJsonWatchRenames++
    })
    const preparedResponseBytesSamples: number[] = []
    const unchangedHeartbeats = 20
    for (let i = 0; i < unchangedHeartbeats; i++) {
      const coreHb = await postJson('/api/node/heartbeat', {
        unifiedHeartbeatProtocol: 1,
        coreReady: true,
        nodeId: preparedNodeId,
        hostname: 'prod-prepared-0',
        platform: 'linux',
        clientUpdateOwner: 'daemon',
        clientUpdateProtocol: 1,
        knownClientUpdateTarget: { id: target.id, revision: target.revision },
        components: baselineCoreOnly,
      }, preparedNodeToken)
      assert.equal(coreHb.status, 200)
      preparedResponseBytesSamples.push(coreHb.bytes)
      const afterCoreIno = (await stat(dataFile)).ino
      if (afterCoreIno !== lastIno) {
        serverJsonInodeChanges++
        lastIno = afterCoreIno
      }
    }
    serverJsonWatcher.close()
    serverJsonWatcher = undefined
    const preparedHeartbeatResponseBytes = Math.max(...preparedResponseBytesSamples)
    const unchangedHeartbeatServerJsonWrites = Math.max(serverJsonInodeChanges, serverJsonWatchRenames)

    relayStats = { total: 0, status200: 0, status503: 0, status499: 0, other: 0, latency503Ms: [] }
    const directOtlpStats = { total: 0, status200: 0, status503: 0, status499: 0, other: 0, latency503Ms: [] as number[] }
    const heartbeatLatenciesMs: number[] = []
    const updateAuthorizeLatenciesMs: number[] = []
    const businessRpcLatenciesMs: number[] = []
    let businessRpcErrors = 0
    let heartbeatErrors = 0
    let updateAuthorizeErrors = 0

    let flooding = true
    const rpcWorkers = Array.from({ length: 6 }, async (_, workerId) => {
      let seq = 0
      while (flooding) {
        const started = performance.now()
        try {
          const response = await fetch(`${service!.url}/business/prod-probe-server/call`, {
            method: 'POST',
            headers: { authorization: `Bearer ${callToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ input: { workerId, seq: seq++ } }),
            signal: AbortSignal.timeout(5_000),
          })
          if (!response.ok) businessRpcErrors++
          else businessRpcLatenciesMs.push(performance.now() - started)
        } catch {
          businessRpcErrors++
        }
      }
    })

    const otlpFloodWorkers = Array.from({ length: 16 }, async (_, workerId) => {
      let batch = 0
      while (flooding) {
        const payload = makeSyntheticOtlpTracesBatch(100, `w${workerId}-b${batch++}`)
        directOtlpStats.total++
        const started = performance.now()
        try {
          const response = await fetch(`${app!.url}/api/internal/business/otlp/v1/traces`, {
            method: 'POST',
            headers: { authorization: `Bearer ${businessToken}`, 'content-type': 'application/json' },
            body: payload,
            signal: AbortSignal.timeout(1_000),
          })
          const elapsed = performance.now() - started
          await response.arrayBuffer()
          if (response.status === 200) directOtlpStats.status200++
          else if (response.status === 503) {
            directOtlpStats.status503++
            directOtlpStats.latency503Ms.push(elapsed)
          } else directOtlpStats.other++
        } catch {
          directOtlpStats.status499++
        }
      }
    })

    const probeDurationMs = 5_000
    const probeDeadline = Date.now() + probeDurationMs
    const heartbeatWorker = (async () => {
      while (Date.now() < probeDeadline) {
        const started = performance.now()
        try {
          const res = await fetch(`${app!.url}/api/node/update-heartbeat`, {
            method: 'POST',
            headers: { authorization: `Bearer ${preparedNodeToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              nodeId: preparedNodeId,
              components: baselineCoreOnly,
            }),
            signal: AbortSignal.timeout(10_000),
          })
          await res.arrayBuffer()
          if (res.ok) heartbeatLatenciesMs.push(performance.now() - started)
          else heartbeatErrors++
        } catch {
          heartbeatErrors++
        }
      }
    })()

    const authorizeWorker = (async () => {
      while (Date.now() < probeDeadline) {
        const started = performance.now()
        try {
          const res = await fetch(`${app!.url}/api/node/update-authorize`, {
            method: 'POST',
            headers: { authorization: `Bearer ${preparedNodeToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              nodeId: preparedNodeId,
              targetId: target.id,
              revision: target.revision,
            }),
            signal: AbortSignal.timeout(10_000),
          })
          await res.arrayBuffer()
          if (res.ok) updateAuthorizeLatenciesMs.push(performance.now() - started)
          else updateAuthorizeErrors++
        } catch {
          updateAuthorizeErrors++
        }
      }
    })()

    await Promise.all([heartbeatWorker, authorizeWorker])
    flooding = false
    await Promise.allSettled([...rpcWorkers, ...otlpFloodWorkers])

    const withdrawnCatalog = structuredClone(committed.catalog)
    withdrawnCatalog.withdrawn = [{
      componentId: clientFeatureIds[0]!,
      version: '1.0.0',
      channel: 'prod',
      reason: 'prod-profile-immediate-withdrawal-guard',
      at: new Date().toISOString(),
    }]
    await commitNpmReleaseCatalog(publishConfig, { previous: committed, catalog: withdrawnCatalog })
    const afterWithdrawAuth = await postJson('/api/node/update-authorize', {
      nodeId: preparedNodeId,
      targetId: target.id,
      revision: target.revision,
    }, preparedNodeToken)
    const withdrawalImmediate409 = afterWithdrawAuth.status === 409

    const otlp499Total = relayStats.status499 + directOtlpStats.status499
    const otlp503Total = relayStats.status503 + directOtlpStats.status503
    const otlp503Latencies = [...relayStats.latency503Ms, ...directOtlpStats.latency503Ms]
    const otlp503Summary = latencySummary(otlp503Latencies)
    const heartbeatSummary = latencySummary(heartbeatLatenciesMs)
    const updateAuthorizeSummary = latencySummary(updateAuthorizeLatenciesMs)
    const businessRpcSummary = latencySummary(businessRpcLatenciesMs)

    const violations: string[] = []
    if (warmArtifactNpmPrepared > PROD_PROFILE_THRESHOLDS.warmArtifactNpmPreparedMax) {
      violations.push(`warmArtifactNpmPrepared=${warmArtifactNpmPrepared} > ${PROD_PROFILE_THRESHOLDS.warmArtifactNpmPreparedMax}`)
    }
    if (confirmationFetchesAfterWarm > PROD_PROFILE_THRESHOLDS.confirmationFetchMax) {
      violations.push(`confirmationFetchCount=${confirmationFetchesAfterWarm} > ${PROD_PROFILE_THRESHOLDS.confirmationFetchMax}`)
    }
    if (!withdrawalImmediate409) {
      violations.push(`withdrawalImmediate409=false (update-authorize returned HTTP ${afterWithdrawAuth.status})`)
    }
    if (telemetryRecordsPerBusinessCall > PROD_PROFILE_THRESHOLDS.telemetryRecordsPerBusinessCallMax) {
      violations.push(`telemetryRecordsPerBusinessCall=${telemetryRecordsPerBusinessCall} > ${PROD_PROFILE_THRESHOLDS.telemetryRecordsPerBusinessCallMax}`)
    }
    if (otlp499Total > PROD_PROFILE_THRESHOLDS.otlp499Max) {
      violations.push(`otlp499Total=${otlp499Total} > ${PROD_PROFILE_THRESHOLDS.otlp499Max}`)
    }
    if (otlp503Total <= 0) {
      violations.push(`otlp503Total=${otlp503Total} (expected early 503 backpressure under queue overflow)`)
    } else if (otlp503Summary.p99 > PROD_PROFILE_THRESHOLDS.otlp503P99MsMax) {
      violations.push(`otlp503P99Ms=${otlp503Summary.p99} > ${PROD_PROFILE_THRESHOLDS.otlp503P99MsMax}`)
    }
    if (preparedHeartbeatResponseBytes >= PROD_PROFILE_THRESHOLDS.preparedHeartbeatResponseBytesMax) {
      violations.push(`preparedHeartbeatResponseBytes=${preparedHeartbeatResponseBytes} >= ${PROD_PROFILE_THRESHOLDS.preparedHeartbeatResponseBytesMax}`)
    }
    if (steadyStateUpstreamBytes >= PROD_PROFILE_THRESHOLDS.steadyStateUpstreamBytesMax) {
      violations.push(`steadyStateUpstreamBytes=${steadyStateUpstreamBytes} >= ${PROD_PROFILE_THRESHOLDS.steadyStateUpstreamBytesMax}`)
    }
    if (unchangedHeartbeatServerJsonWrites > PROD_PROFILE_THRESHOLDS.unchangedHeartbeatServerJsonWritesMax) {
      violations.push(`unchangedHeartbeatServerJsonWrites=${unchangedHeartbeatServerJsonWrites} > ${PROD_PROFILE_THRESHOLDS.unchangedHeartbeatServerJsonWritesMax}`)
    }
    if (heartbeatErrors > 0 || heartbeatSummary.p99 >= PROD_PROFILE_THRESHOLDS.heartbeatP99MsMax) {
      violations.push(`heartbeatP99Ms=${heartbeatSummary.p99} (errors=${heartbeatErrors}) >= ${PROD_PROFILE_THRESHOLDS.heartbeatP99MsMax}`)
    }
    if (updateAuthorizeErrors > 0 || updateAuthorizeSummary.p99 >= PROD_PROFILE_THRESHOLDS.updateAuthorizeP99MsMax) {
      violations.push(`updateAuthorizeP99Ms=${updateAuthorizeSummary.p99} (errors=${updateAuthorizeErrors}) >= ${PROD_PROFILE_THRESHOLDS.updateAuthorizeP99MsMax}`)
    }
    if (fleetRolloutRejectedDevices > 0) {
      violations.push(`fleetRolloutRejectedDevices=${fleetRolloutRejectedDevices} > 0`)
    }
    if (fleetRolloutDistinctBaselineRefs < 0 || fleetRolloutDistinctBaselineRefs > PROD_PROFILE_THRESHOLDS.fleetRolloutDistinctBaselineRefsMax) {
      violations.push(`fleetRolloutDistinctBaselineRefs=${fleetRolloutDistinctBaselineRefs} > ${PROD_PROFILE_THRESHOLDS.fleetRolloutDistinctBaselineRefsMax}`)
    }
    if (fleetRolloutSkippedReplacedRefs < fleetHistoryVersionsPerComponent * clientReleases.length - clientReleases.length) {
      violations.push(`fleetRolloutSkippedReplacedRefs=${fleetRolloutSkippedReplacedRefs} unexpectedly low for fragmented 34-device fleet`)
    }
    if (fleetRolloutStartArchiveFetches > PROD_PROFILE_THRESHOLDS.fleetRolloutStartArchiveFetchesMax) {
      violations.push(`fleetRolloutStartArchiveFetches=${fleetRolloutStartArchiveFetches} > ${PROD_PROFILE_THRESHOLDS.fleetRolloutStartArchiveFetchesMax}`)
    }
    if (fleetRolloutPreviewMs > PROD_PROFILE_THRESHOLDS.fleetRolloutPreviewMsMax) {
      violations.push(`fleetRolloutPreviewMs=${fleetRolloutPreviewMs} > ${PROD_PROFILE_THRESHOLDS.fleetRolloutPreviewMsMax}`)
    }
    if (fleetRolloutStartMs > PROD_PROFILE_THRESHOLDS.fleetRolloutStartMsMax) {
      violations.push(`fleetRolloutStartMs=${fleetRolloutStartMs} > ${PROD_PROFILE_THRESHOLDS.fleetRolloutStartMsMax}`)
    }
    if (fleetProgressServerJsonWrites > PROD_PROFILE_THRESHOLDS.fleetProgressServerJsonWritesMax) {
      violations.push(`fleetProgressServerJsonWrites=${fleetProgressServerJsonWrites} > ${PROD_PROFILE_THRESHOLDS.fleetProgressServerJsonWritesMax}`)
    }
    if (fleetProgressSummary.p99 > PROD_PROFILE_THRESHOLDS.fleetProgressHeartbeatP99MsMax) {
      violations.push(`fleetProgressHeartbeatP99Ms=${fleetProgressSummary.p99} > ${PROD_PROFILE_THRESHOLDS.fleetProgressHeartbeatP99MsMax}`)
    }

    const report = {
      profile: 'prod-profile',
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      manifestComponents: Object.keys(catalog.releases).length,
      thresholds: PROD_PROFILE_THRESHOLDS,
      metrics: {
        warmArtifactNpmPrepared,
        confirmationFetchesAfterCold,
        confirmationFetchesAfterWarm,
        withdrawalImmediate409,
        withdrawalAuthorizeStatus: afterWithdrawAuth.status,
        businessProbeCalls,
        capturedBusinessRecords,
        telemetryRecordsPerBusinessCall,
        otlpRelayStats: { ...relayStats, latency503Ms: latencySummary(relayStats.latency503Ms) },
        otlpDirectFloodStats: { ...directOtlpStats, latency503Ms: latencySummary(directOtlpStats.latency503Ms) },
        otlp499Total,
        otlp503Total,
        otlp503LatencyMs: otlp503Summary,
        preparedHeartbeatResponseBytes,
        steadyStateUpstreamBytes,
        steadyUpstreamBytesSamples,
        unchangedHeartbeats,
        serverJsonInodeChanges,
        serverJsonWatchRenames,
        unchangedHeartbeatServerJsonWrites,
        heartbeatLatencyMs: heartbeatSummary,
        heartbeatErrors,
        updateAuthorizeLatencyMs: updateAuthorizeSummary,
        updateAuthorizeErrors,
        businessRpcLatencyMs: businessRpcSummary,
        businessRpcErrors,
        fleetRolloutDeviceCount: fleetDeviceCount,
        fleetRolloutDistinctBaselineRefs,
        fleetRolloutSkippedReplacedRefs,
        fleetRolloutColdArchiveFetches,
        fleetRolloutStartArchiveFetches,
        fleetRolloutPreviewMs,
        fleetRolloutStartMs,
        fleetRolloutRejectedDevices,
        fleetProgressServerJsonWrites,
        fleetProgressHeartbeatLatencyMs: fleetProgressSummary,
      },
      passed: violations.length === 0,
      violations,
    }

    console.log(JSON.stringify(report, null, 2))
    assert.equal(violations.length, 0, `prod-profile red-line guard failed (${violations.length} violations):\n- ${violations.join('\n- ')}`)
  } finally {
    serverJsonWatcher?.close()
    await daemonHeartbeat?.close().catch(() => {})
    await remoteObservation?.shutdown().catch(() => {})
    await app?.close().catch(() => {})
    await service?.close().catch(() => {})
    await new Promise<void>(resolveClose => heartbeatProxy ? heartbeatProxy.close(() => resolveClose()) : resolveClose())
    await new Promise<void>(resolveClose => otlpRelay ? otlpRelay.close(() => resolveClose()) : resolveClose())
    await new Promise<void>(resolveClose => mirrorServer ? mirrorServer.close(() => resolveClose()) : resolveClose())
    if (registryServer) {
      registryServer.closeAllConnections()
      await new Promise<void>(resolveClose => registryServer!.close(() => resolveClose()))
    }
    await registryTelemetry?.shutdown().catch(() => {})
    await oidc?.close().catch(() => {})
    const restoreDefaultCAs = (tls as typeof tls & { setDefaultCACertificates: (certs: readonly string[]) => void }).setDefaultCACertificates
    restoreDefaultCAs(previousCAs)
    await rm(root, { recursive: true, force: true })
  }
}
