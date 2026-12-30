// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { verifyArchiveUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import { loadDeploymentState, deploymentFields } from '../../../../../console/src/persistence.js'

interface Fault { id: string; match: string; kind: 'hold' | 'disconnect' | 'truncate' | 'corrupt' | 'status' | 'drop-response' | 'delay'; status?: number; ms?: number; times?: number; sourceIps?: string[]; sessionId?: string; scope?: 'control'; report?: { targetId: string; phase: string } }

export const labEnvironmentPlugins = {
  defaults: ['account-access', 'client-configuration'],
  disabled: [] as string[],
  config: {},
}

export function labHeartbeatReport(path: string, bytes: Buffer): Fault['report'] {
  if (path.split('?', 1)[0] !== '/api/node/heartbeat' || !bytes.length) return undefined
  return JSON.parse(bytes.toString())?.clientUpdateReport
}

export function labFaultMatches(item: Fault, path: string, report: Fault['report'], sourceIp?: string, sessionId?: string) {
  if (item.sessionId && item.sessionId !== sessionId || item.sourceIps?.length && !item.sourceIps.includes(sourceIp!)
    || item.scope === 'control' && path.startsWith('/business/')
    || item.match !== '*' && !path.includes(item.match) || item.times !== undefined && item.times <= 0) return false
  if (!item.report) return true
  return report?.targetId === item.report.targetId && report.phase === item.report.phase
}

export function labBootstrapPlan(plans: Record<string, any>, selected: string, baseline?: string) {
  const input = plans[selected]
  if (!input) throw new Error('unknown laboratory bootstrap selection')
  const { planId, ...content } = input
  if (sha256(Buffer.from(JSON.stringify(content))) !== planId) throw new Error('laboratory bootstrap fixture was changed')
  if (baseline !== undefined && !/^[a-f0-9]{64}$/.test(baseline)) throw new Error('invalid laboratory reinstall baseline')
  const target = structuredClone(content)
  if (baseline !== undefined) target.reinstallBaseline = baseline
  return { ...target, planId: sha256(Buffer.from(JSON.stringify(target))) }
}

export function labInstallCatalog(fixtures: any, selected: string, withdrawn: NonNullable<ReleaseCatalogSnapshot['withdrawn']> = []) {
  const plan = labBootstrapPlan(fixtures.plans, selected), version = fixtures.versions[selected]
  const releases: ReleaseCatalogSnapshot['releases'] = {}, proofs: Record<string, { size: number }> = {}
  for (const release of fixtures.releases) {
    const client = release.componentId.startsWith('client-') || ['4', '5', '6', 'skill-v1'].includes(release.hostApi)
    if (client && release.version !== version) continue
    const value = structuredClone(release)
    if (value.componentId === 'client-core') {
      value.clientInstall = { default: false, platforms: ['linux-x64'], capabilities: ['runtime'] }
    } else if (value.type === 'skill' && value.hostApi === 'skill-v1') {
      value.clientInstall = { default: false, platforms: ['linux-x64'], capabilities: [] }
    } else if (value.publisher === 'icode-teams-official' && value.hostApi === '4' && value.clientInstall === undefined) {
      value.clientInstall = { default: value.componentId === 'upgrade-lab-probe', platforms: ['linux-x64'], capabilities: [] }
    }
    ;(releases[value.componentId] ??= {})[value.version] = value
    if (typeof value.sha256 === 'string' && typeof value.size === 'number') proofs[value.sha256] = { size: value.size }
  }
  for (const artifact of [...plan.artifacts, ...fixtures.artifacts[selected]]) proofs[artifact.sha256] = { size: artifact.size }
  const transports = [plan.transport.app, plan.transport.node]
  const files: Record<string, { size: number; sha256: string }> = Object.fromEntries(
    transports.map(({ fileName, size, sha256 }) => [fileName, { size, sha256 }]),
  )
  const sums = Buffer.from(transports.map(({ fileName, sha256 }) => `${sha256} ${fileName}\n`).join(''))
  files['SHA256SUMS.txt'] = { size: sums.length, sha256: sha256(sums) }
  for (const artifact of Object.values(files)) proofs[artifact.sha256] = { size: artifact.size }
  const bootstrapContract = selected === 'legacy'
    ? { hostApis: ['4'], requiredCapabilities: ['runtime'], requiredRuntimes: [] }
    : { hostApis: ['4', '5', '6', 'skill-v1'], requiredCapabilities: ['runtime'], requiredRuntimes: [] }
  const content = {
    schemaVersion: 2 as const,
    releases,
    withdrawn,
    platform: {},
    features: {},
    combinations: {},
    install: { runtimes: [], artifacts: proofs },
    bootstrap: {
      [version]: {
        schemaVersion: 1,
        version,
        maturity: 'stable',
        nodeVersion: plan.transport.node.version,
        bom: {
          product: 'icode-teams-client',
          version,
          components: plan.artifacts.filter((a: any) => a.type === 'platform').map((a: any) => ({ componentId: a.componentId, version: a.version })),
          bootstrap: bootstrapContract,
        },
        platforms: { 'linux-x64': { files } },
      },
    },
  }
  return { catalog: { ...content, revision: sha256(Buffer.from(JSON.stringify(content))) } as ReleaseCatalogSnapshot, checksum: { sha256: sha256(sums), bytes: sums } }
}

export async function startContainerUpgradeLabServer() {
  const root = process.env.LAB_ROOT!, input = process.env.LAB_INPUT!, password = process.env.LAB_PASSWORD!
  if (!root || !input || !password || !process.env.ICODE_TEST_PG_URL) throw new Error('isolated lab configuration is required')
  await mkdir(root, { recursive: true })
  const fixtures = JSON.parse(await readFile(join(input, 'fixtures.json'), 'utf8'))
  let settings: {
    bootstrap: string
    hidden?: Array<{ componentId: string; version: string }>
    clientBootstraps?: Record<string, string>
    realBootstrap?: boolean
    withdrawn: Array<{ componentId: string; version: string; channel: 'test'; reason: string; at: string }>
  } = { bootstrap: 'a', withdrawn: [] }
  try { settings = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let settingWrites = Promise.resolve()
  const saveSettings = () => {
    const bytes = JSON.stringify(settings)
    const pending = settingWrites.then(async () => {
      await writeFile(join(root, 'settings.tmp'), bytes, { flush: true, mode: 0o600 })
      await rename(join(root, 'settings.tmp'), join(root, 'settings.json'))
    })
    settingWrites = pending.then(() => {}, () => {})
    return pending
  }
  const events: Record<string, unknown>[] = [], faults: Fault[] = []
  const holds = new Map<string, Set<() => void>>()
  const sessions = new Map<string, string>()
  const legacyNoExternalFeedsIps = new Set<string>()
  const lastSeenDaemonVersion = new Map<string, string>()
  const event = (value: Record<string, unknown>) => { const row = { at: new Date().toISOString(), ...value }; events.push(row); if (events.length > 20000) events.shift(); return row }
  let traces = Promise.resolve()
  const serviceToken = randomBytes(32).toString('base64url')
  const archiveKey = randomBytes(32).toString('base64url')
  const callToken = randomBytes(32).toString('base64url')
  const business = spawn(process.execPath, [join(input, 'service-runtime/business/index.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ICODE_PG_URL: process.env.ICODE_TEST_PG_URL,
      ICODE_BUSINESS_PORT: '47833',
      ICODE_BUSINESS_DATA: join(root, 'business'),
      ICODE_BUSINESS_TOKEN: serviceToken,
      ICODE_BUSINESS_CALL_TOKEN: callToken,
      ICODE_BUSINESS_AUTHORIZER: 'account-access-server',
      ICODE_CONTROL_URL: 'http://127.0.0.1:47830',
      ICODE_COMPONENT_VERSION: fixtures.serviceHost.version,
      ICODE_COMPONENT_SHA256: fixtures.serviceHost.sha256,
    },
  })
  business.stdout.on('data', chunk => process.stdout.write(chunk)); business.stderr.on('data', chunk => process.stderr.write(chunk))
  let businessError: Error | undefined
  business.once('error', error => { businessError = error })
  const serviceUrl = 'http://127.0.0.1:47833'
  const serviceDeadline = Date.now() + 30_000
  for (;;) {
    if (businessError) throw businessError
    if (business.exitCode !== null || business.signalCode !== null) throw new Error('packaged Service exited before readiness')
    let ready = false
    try { const r = await fetch(serviceUrl + '/health', { signal: AbortSignal.timeout(1000) }); ready = r.ok; await r.body?.cancel() }
    catch (error) { if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error }
    if (ready) break
    if (Date.now() >= serviceDeadline) throw new Error('packaged Service readiness deadline exceeded')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const generatedBlobs = new Map<string, Buffer>()
  for (const name of Object.keys(fixtures.plans)) {
    const model = labInstallCatalog(fixtures, name)
    generatedBlobs.set(model.checksum.sha256, model.checksum.bytes)
  }
  const catalog = async (platform?: string): Promise<ReleaseCatalogSnapshot> => {
    if (platform) return labInstallCatalog(fixtures, settings.bootstrap, settings.withdrawn).catalog
    const releases: ReleaseCatalogSnapshot['releases'] = {}
    for (const release of fixtures.releases) {
      if (!(settings.hidden ?? []).some((item: any) => item.componentId === release.componentId && item.version === release.version)) {
        ;(releases[release.componentId] ??= {})[release.version] = release
      }
    }
    const combinations = fixtures.combinations ?? {}
    return { schemaVersion: 2, revision: sha256(Buffer.from(JSON.stringify([releases, combinations, settings.withdrawn]))), releases,
      platform: {}, bootstrap: {}, features: {}, combinations, withdrawn: settings.withdrawn }
  }
  const startControl = () => createTeamsServer({
    host: '0.0.0.0',
    port: 47830,
    dataFile: join(root, 'control/server.json'),
    baselineComponents: [],
    environmentPlugins: labEnvironmentPlugins,
    deploymentEnvironment: 'test',
    offlineAfterMs: 4000,
    businessUrl: serviceUrl,
    businessToken: serviceToken,
    initialAdmin: { username: 'lab-admin', password },
    localReleaseSource: { catalog, artifact: digest => readFile(join(input, 'blobs', digest)) },
    artifactArchiveDir: join(root, 'archive'),
    artifactArchiveOrigin: 'http://127.0.0.1:47831',
    artifactArchiveSigningKey: archiveKey,
    recordTelemetry(record) {
      traces = traces.then(() => appendFile(join(root, 'control-trace.ndjson'), JSON.stringify(record) + '\n'))
      void traces.catch(error => { console.error(error); process.exitCode = 1 })
    },
  })
  let control = await startControl()

  async function body(request: IncomingMessage) {
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of request) { size += chunk.length; if (size > 8 * 1024 * 1024) throw new Error('lab request exceeds budget'); chunks.push(Buffer.from(chunk)) }
    return Buffer.concat(chunks)
  }
  function json(response: ServerResponse, value: unknown, status = 200) { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
  async function hold(fault: Fault, response: ServerResponse) {
    if (response.destroyed || response.writableEnded) return
    event({ event: 'fault.paused', id: fault.id })
    await new Promise<void>(resolve => {
      const waiting = holds.get(fault.id) ?? new Set(); holds.set(fault.id, waiting)
      const done = () => { waiting.delete(done); resolve() }; waiting.add(done); response.once('close', done)
    })
  }
  async function proxy(request: IncomingMessage, response: ServerResponse) {
    const path = request.url!
    let bytes = await body(request)
    const sourceIp = request.socket.remoteAddress?.replace(/^::ffff:/, '')
    if (sourceIp && legacyNoExternalFeedsIps.has(sourceIp) && path.split('?', 1)[0] === '/api/node/heartbeat' && bytes.length) {
      const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
      if (Array.isArray(parsed.components)) {
        const daemon = (parsed.components as Array<{ id?: string; version?: string }>).find(item => item?.id === 'client-daemon')
        if (daemon?.version) lastSeenDaemonVersion.set(sourceIp, daemon.version)
      }
      const daemonVersion = lastSeenDaemonVersion.get(sourceIp) ?? fixtures.versions.a
      if (daemonVersion === fixtures.versions.a && 'clientUpdateCapabilities' in parsed) {
        delete parsed.clientUpdateCapabilities
        bytes = Buffer.from(JSON.stringify(parsed))
        request.headers['content-length'] = String(bytes.length)
      }
    }
    const report = labHeartbeatReport(path, bytes)
    const fault = faults.find(item => labFaultMatches(item, path, report, sourceIp, sessions.get(sourceIp!)))
    if (fault) { if (fault.times !== undefined) fault.times--; event({ event: 'fault.hit', id: fault.id, kind: fault.kind, path, report, sourceIp }) }
    event({ event: 'proxy.request', method: request.method, path, range: request.headers.range, bytes: bytes.length, sourceIp, report })
    if (fault?.kind === 'disconnect') { response.destroy(); return }
    if (fault?.kind === 'status') { json(response, { error: 'injected HTTP failure', fault: fault.id }, fault.status ?? 503); return }
    if (fault?.kind === 'delay') await new Promise(resolve => setTimeout(resolve, fault.ms ?? 1000))
    if (path.startsWith('/api/bootstrap/install-plan.json') && !settings.realBootstrap) {
      const baseline = request.method === 'POST' ? JSON.parse(bytes.toString()).inventorySha256 : undefined
      const plan = labBootstrapPlan(fixtures.plans, settings.clientBootstraps?.[sourceIp!] ?? settings.bootstrap, baseline)
      json(response, plan); return
    }
    const artifact = path.match(/^\/(client-artifacts|artifacts)\/sha256\/([a-f0-9]{64})(?:\?|$)/)
    if (artifact) {
      if (artifact[1] === 'artifacts' && !verifyArchiveUrl(new URL(path, 'http://127.0.0.1:47831'), archiveKey)) { json(response, { error: 'invalid artifact capability' }, 403); return }
      let payload: Buffer
      if (generatedBlobs.has(artifact[2]!)) payload = generatedBlobs.get(artifact[2]!)!
      else payload = await readFile(join(input, 'blobs', artifact[2]!))
      let start = 0
      const range = request.headers.range?.match(/^bytes=(\d+)-$/)
      if (range) start = Number(range[1])
      if (start >= payload.length) { response.writeHead(416).end(); return }
      const full = payload.length
      payload = payload.subarray(start)
      if (fault?.kind === 'corrupt') { payload = Buffer.from(payload); payload[0] = payload[0]! ^ 255 }
      response.writeHead(start ? 206 : 200, { 'content-type': 'application/octet-stream', 'content-length': payload.length, etag: `"${artifact[2]}"`, 'accept-ranges': 'bytes',
        ...(start ? { 'content-range': `bytes ${start}-${full - 1}/${full}` } : {}) })
      if (fault?.kind === 'hold' || fault?.kind === 'truncate') {
        response.write(payload.subarray(0, Math.min(1024, payload.length - 1)))
        if (fault.kind === 'truncate') { await hold(fault, response); response.destroy(); return }
        await hold(fault, response)
      } else { response.end(payload); return }
      if (!response.destroyed) response.end(payload.subarray(Math.min(1024, payload.length - 1)))
      return
    }
    if (fault?.kind === 'hold') await hold(fault, response)
    if (response.destroyed) return
    const upstreamPort = path.startsWith('/business/') ? 47833 : 47830
    const upstream = httpRequest({ hostname: '127.0.0.1', port: upstreamPort, path, method: request.method, headers: { ...request.headers, host: `127.0.0.1:${upstreamPort}` } }, remote => {
      if (fault?.kind === 'drop-response') { remote.resume(); remote.once('end', () => { event({ event: 'fault.response-dropped', id: fault.id, status: remote.statusCode }); response.destroy() }); return }
      response.writeHead(remote.statusCode!, remote.headers)
      if (fault && ['hold', 'truncate', 'corrupt'].includes(fault.kind)) {
        void (async () => {
          let first = true
          for await (const part of remote) {
            let chunk = Buffer.from(part)
            if (first) {
              first = false
              if (fault.kind === 'corrupt' && chunk.length) { chunk = Buffer.from(chunk); chunk[0] = chunk[0]! ^ 255 }
              if (fault.kind === 'truncate') { response.write(chunk.subarray(0, Math.min(1024, chunk.length))); await hold(fault, response); response.destroy(); remote.destroy(); return }
              if (fault.kind === 'hold') { event({ event: 'fault.paused', id: fault.id, path }); await hold(fault, response) }
            }
            if (response.destroyed) { remote.destroy(); return }
            response.write(chunk)
          }
          response.end()
        })().catch(error => response.destroy(error))
      } else remote.pipe(response)
    })
    upstream.on('error', error => { event({ event: 'proxy.error', message: error.message, path }); response.destroy(error) })
    request.once('aborted', () => upstream.destroy()); upstream.end(bytes)
  }
  const proxyServer = createServer((request, response) => { void proxy(request, response).catch(error => { event({ event: 'proxy.handler-error', message: String(error) }); if (!response.headersSent) json(response, { error: String(error) }, 500); else response.destroy() }) })
  await new Promise<void>(resolve => proxyServer.listen(47831, '0.0.0.0', resolve))
  const manager = createServer((request, response) => { void (async () => {
    const path = request.url!
    if (path === '/health') { json(response, { ready: true, source: fixtures.source, runtime: fixtures.runtime }); return }
    if (path === '/events') { json(response, events); return }
    if (path === '/sessions' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString()) as { id: string; sourceIps: string[] }
      if (!/^teams-ul-[a-f0-9]{12}$/.test(input.id) || !Array.isArray(input.sourceIps) || input.sourceIps.some(value => !/^\d+\.\d+\.\d+\.\d+$/.test(value))) throw new Error('invalid laboratory session')
      for (const address of input.sourceIps) sessions.set(address, input.id)
      json(response, { id: input.id }); return
    }
    if (path === '/faults' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString()) as Fault
      if (!input.id || !input.match || !['hold', 'disconnect', 'truncate', 'corrupt', 'status', 'drop-response', 'delay'].includes(input.kind)
        || input.scope !== undefined && input.scope !== 'control'
        || faults.some(item => item.id === input.id)) throw new Error('invalid or duplicate lab fault')
      faults.push(input); json(response, input); return
    }
    if (path.startsWith('/release/') && request.method === 'POST') {
      const id = path.slice('/release/'.length)
      for (const done of holds.get(id) ?? []) done()
      const index = faults.findIndex(item => item.id === id); if (index >= 0) faults.splice(index, 1)
      event({ event: 'fault.released', id }); json(response, { released: id }); return
    }
    if (path === '/bootstrap' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString()); if (!fixtures.plans[input.name]) throw new Error('unknown bootstrap fixture')
      if (Array.isArray(input.sourceIps) && input.sourceIps.length) {
        settings.clientBootstraps ??= {}
        for (const address of input.sourceIps) settings.clientBootstraps[address] = input.name
      } else settings.bootstrap = input.name
      await saveSettings(); json(response, settings); return
    }
    if (path === '/real-bootstrap' && request.method === 'POST') {
      const raw = await body(request)
      const parsed = raw.length ? JSON.parse(raw.toString()) as { enabled?: boolean } : {}
      settings.realBootstrap = parsed.enabled ?? true
      await saveSettings(); json(response, { realBootstrap: settings.realBootstrap }); return
    }
    if (path === '/catalog-fixture' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString())
      if (!fixtures.releases.some((r: any) => r.componentId === input.componentId && r.version === input.version) || typeof input.hidden !== 'boolean') throw new Error('unknown catalog fixture')
      settings.hidden = (settings.hidden ?? []).filter((item: any) => item.componentId !== input.componentId || item.version !== input.version)
      if (input.hidden) settings.hidden.push({ componentId: input.componentId, version: input.version })
      await saveSettings(); json(response, { hidden: settings.hidden }); return
    }
    if (path === '/withdraw-fixture' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString()); if (!fixtures.releases.some((r: any) => r.componentId === input.componentId && r.version === input.version)) throw new Error('unknown fixture release')
      settings.withdrawn.push({ ...input, channel: 'test', reason: 'upgrade-lab problem-version fixture', at: new Date().toISOString() })
      await saveSettings(); event({ event: 'catalog.withdrawn', componentId: input.componentId, version: input.version }); json(response, settings); return
    }
    if (path === '/forget-history' && request.method === 'POST') {
      await control.close()
      const file = join(root, 'control/server.json'), loaded = JSON.parse(await readFile(file, 'utf8'))
      await loadDeploymentState(file, loaded)
      for (const field of deploymentFields) loaded[field] = []
      await writeFile(file + '.lab', JSON.stringify(loaded), { flush: true, mode: 0o600 }); await rename(file + '.lab', file)
      control = await startControl(); event({ event: 'fault.control-history-forgotten' }); json(response, { forgotten: true }); return
    }
    if (path === '/service-call' && request.method === 'POST') {
      const value = JSON.parse((await body(request)).toString())
      const component = typeof value?.componentId === 'string' ? value.componentId : 'upgrade-lab-provider'
      const payload = typeof value?.componentId === 'string' ? value.input : value
      const result = await fetch(serviceUrl + '/components/' + encodeURIComponent(component) + '/call', { method: 'POST', headers: { authorization: `Bearer ${callToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ input: payload }), signal: AbortSignal.timeout(3000) })
      json(response, { status: result.status, body: await result.json() }); return
    }
    if (path === '/legacy-no-external-feeds' && request.method === 'POST') {
      const input = JSON.parse((await body(request)).toString()) as { ips?: string[]; enabled?: boolean }
      if (!Array.isArray(input.ips) || typeof input.enabled !== 'boolean') throw new Error('invalid legacy-no-external-feeds request')
      for (const ip of input.ips) {
        if (input.enabled) legacyNoExternalFeedsIps.add(ip)
        else legacyNoExternalFeedsIps.delete(ip)
      }
      json(response, { ips: [...legacyNoExternalFeedsIps] }); return
    }
    if (path === '/service-state' && request.method === 'POST') {
      const value = JSON.parse((await body(request)).toString())
      if (!['pause', 'resume'].includes(value.action)) throw new Error('invalid Service fault action')
      if (!business.kill(value.action === 'pause' ? 'SIGSTOP' : 'SIGCONT')) throw new Error('Service process is unavailable')
      event({ event: 'service.' + value.action, pid: business.pid }); json(response, { pid: business.pid, action: value.action }); return
    }
    if (path === '/traces') { await control.flushTrace(); await traces; json(response, { file: 'control-trace.ndjson' }); return }
    json(response, { error: 'lab management endpoint not found' }, 404)
  })().catch(error => json(response, { error: String(error) }, 500)) })
  await new Promise<void>(resolve => manager.listen(47832, '0.0.0.0', resolve))
  console.log(JSON.stringify({ ready: true, control: control.url }))
  let closing = false
  process.on('SIGTERM', () => { if (closing) return; closing = true; void (async () => {
    for (const waiting of holds.values()) for (const done of waiting) done()
    proxyServer.closeAllConnections(); proxyServer.close(); manager.closeAllConnections(); manager.close()
    await control.close()
    if (business.exitCode === null && business.signalCode === null) { const exited = once(business, 'exit'); business.kill('SIGCONT'); business.kill('SIGTERM'); await exited }
    await traces
  })().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) await startContainerUpgradeLabServer()
