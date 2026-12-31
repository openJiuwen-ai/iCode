// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { startCore, type CoreRuntime } from '../../../../client/core/src/runtime.js'
import {
  attachRemoteBridgeToCore,
  createMuxDelegationBridge,
  createMuxDesktopCapabilities,
  createMuxOtlpForwarder,
  startRemoteBridge,
} from '../../../../client/core/src/entry/remote-bridge.js'
import { startUiServer } from '../../../../client/gateway/src/server.js'
import { createRemoteEndpointManager, type DesktopTerminalDispatchMeta, type RemoteEndpointManager } from '../../../../client/remote/src/index.js'
import { createStreamMux } from '../../../../shared/remote-tunnel/src/mux.js'
import {
  REMOTE_ENDPOINT_HEADER,
  type RemoteDirectoryListing,
  type RemoteEndpointStatus,
  type RemoteSshHostCandidate,
} from '../../../../shared/remote-tunnel/contracts/tunnel.js'
import type { AttachedEndpointSummary } from '../../../../../operations/devices/contracts/device.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../client/ui/src/contracts/ui.js'
import { uiApiHostIdsFor } from '../../../../../engineering/release/contracts/ui-api.js'
import type { BundleArtifact } from '../../../../shared/plugin-contracts/declarations.js'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { packAuthManagement } from '../../../../../business/foundation/auth-management/src/client/pack.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }
import { waitFor } from '../../../../../engineering/testing/async.js'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { build } from 'esbuild'
import { createEndpointScopedObservation } from '../../../../client/ui/src/browser-observation.js'
import { openEntryLedger, reconcileEntries } from '../../../../../observability/diagnostics/src/entry-ledger.js'
import { deadline, quarterHour } from '../../../../../observability/diagnostics/src/entry-slo.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../../../observability/telemetry/src/otlp.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'

const CREDENTIAL = 'gateway-remote-routing-local-cred'
const NODE_ID = 'desktop-hub-test-node'
const NODE_CREDENTIAL = 'desktop-hub-node-cred'

function sourceUiCapabilities() {
  return (uiApi?: string) => uiApiHostIdsFor(uiApi).map((componentId) => ({
    componentId,
    version: '2.0.0',
    hostApi: 'component-v1',
    supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
  }))
}

async function materializeBundle(
  directory: string,
  artifact: BundleArtifact,
): Promise<{ manifest: BundleArtifact['manifest']; artifactPath: string }> {
  const manifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? ('teams' as const) }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  for (const [name, content] of Object.entries(artifact.files)) {
    await writeFile(join(directory, name), content)
  }
  return { manifest, artifactPath: directory }
}

async function materializeProbeBundle(
  directory: string,
  options: { id: string; originLabel: string; uiMarker: string },
): Promise<{ manifest: BundleArtifact['manifest']; artifactPath: string }> {
  const manifest: BundleArtifact['manifest'] = {
    id: options.id,
    version: '1.0.0',
    hostApi: '5',
    uiApi: '2',
    business: 'business.mjs',
    ui: 'ui.js',
    contract: 'contract.mjs',
    pluginScope: { layer: 'business', id: options.id },
    contributions: [],
  }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'contract.mjs'), 'export {}\n')
  await writeFile(
    join(directory, 'ui.js'),
    `export const marker = ${JSON.stringify(options.uiMarker)}; export const version = '1.0.0'; export const uiApi = '2'; export default function() {}\n`,
  )
  await writeFile(
    join(directory, 'business.mjs'),
    `export const version = '1.0.0'
export default (ctx) => ctx.provide(${JSON.stringify(options.id)}, {
  version,
  health: () => true,
  call: async (input) => ({ origin: ${JSON.stringify(options.originLabel)}, echo: input ?? null }),
})
`,
  )
  return { manifest, artifactPath: directory }
}

function createBidirectionalDuplexPair(): [Duplex, Duplex] {
  let a: Duplex
  let b: Duplex
  const makeSide = (getPeer: () => Duplex): Duplex => new Duplex({
    read() {
    },
    write(chunk, _encoding, callback) {
      const peer = getPeer()
      if (peer.destroyed) {
        callback(new Error('peer transport destroyed'))
        return
      }
      const copy = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk)
      queueMicrotask(() => {
        if (peer.destroyed) {
          callback(new Error('peer transport destroyed'))
          return
        }
        peer.push(copy)
        callback()
      })
    },
    final(callback) {
      const peer = getPeer()
      if (!peer.destroyed) peer.push(null)
      callback()
    },
    destroy(error, callback) {
      const peer = getPeer()
      if (peer && !peer.destroyed) peer.push(null)
      callback(error)
    },
  })
  a = makeSide(() => b)
  b = makeSide(() => a)
  return [a, b]
}

async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T; text: string; headers: Headers }> {
  const response = await fetch(url, init)
  const text = await response.text()
  const body = (text ? JSON.parse(text) : {}) as T
  return { status: response.status, body, text, headers: response.headers }
}

caseTest('Gateway remote endpoints CRUD, EndpointRouter routing, local ui.js isolation, explicit 503 on disconnect, remote FS list, and reverse Mux delegation', {
  category: 'unit',
  reason: 'Verifies full Gateway + RemoteEndpointManager + Remote Headless Core integration over in-process StreamMux Duplex pair without live SSH.',
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'gw-rr-'))
  const localDataDir = join(root, 'local-data')
  const remoteDataDir1 = join(root, 'remote-data-1')
  const remoteDataDir2 = join(root, 'remote-data-2')
  const remoteSocketPath1 = join(root, 'r1', 'core.sock')
  const remoteSocketPath2 = join(root, 'r2', 'core.sock')
  const remoteWorkspace = join(root, 'remote-workspace')
  const remoteSubDir = join(remoteWorkspace, 'project-a')
  const outsideDir = join(root, 'outside-secret')
  const sshConfigPath = join(root, 'ssh-config')
  const bundleDir = join(root, 'bundles')

  await mkdir(localDataDir, { recursive: true })
  await mkdir(remoteSubDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await mkdir(bundleDir, { recursive: true })
  await writeFile(join(remoteWorkspace, 'README.md'), 'remote workspace\n')
  await writeFile(join(remoteSubDir, 'app.ts'), 'export const ok = true\n')
  await writeFile(
    sshConfigPath,
    [
      'Host gpu-box',
      '  HostName 198.51.100.40',
      '  User devops',
      '  Port 2222',
      '  ProxyJump bastion.internal',
      '',
      'Host *',
      '  ServerAliveInterval 30',
      '',
    ].join('\n'),
    'utf8',
  )

  const accountVersion = declaredVersions.components['account-access']
  const authVersion = declaredVersions.components['auth-management']
  const accountArtifact = await packAccountAccess(accountVersion, join(bundleDir, 'account-access.json'))
  const authArtifact = await packAuthManagement(authVersion, join(bundleDir, 'auth-management.json'))
  const accountBundle = await materializeBundle(join(bundleDir, 'account-access'), accountArtifact)
  const authBundle = await materializeBundle(join(bundleDir, 'auth-management'), authArtifact)

  const localProbeBundle = await materializeProbeBundle(join(bundleDir, 'probe-local'), {
    id: 'probe-plugin',
    originLabel: 'local-core',
    uiMarker: 'LOCAL_UI_ASSET_MARKER',
  })
  const components = join(root, 'rebuilt-components')
  const remoteProbeBundle = await materializeProbeBundle(join(components, 'probe-remote'), {
    id: 'probe-plugin',
    originLabel: 'remote-core',
    uiMarker: 'REMOTE_UI_ASSET_SHOULD_NOT_LOAD',
  })
  const remoteOnlyBundle = await materializeProbeBundle(join(bundleDir, 'remote-only-plugin'), {
    id: 'remote-only-plugin',
    originLabel: 'remote-only',
    uiMarker: 'REMOTE_ONLY_UI',
  })

  const receivedOtlpTraces: Array<{ headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = []
  const receivedOtlpLogs: Array<{ headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = []
  const receipts: Array<{ authorization?: string; fact: unknown }> = []
  const mockControl: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = decodeOtlpBodyBuffer(Buffer.concat(chunks), req.headers['content-encoding']).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/api/node/entry-facts') {
        receipts.push({ authorization: req.headers.authorization, fact: JSON.parse(raw) })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: true }))
        return
      }
      if (url.pathname === '/api/node/otlp/v1/traces') {
        receivedOtlpTraces.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ partialSuccess: {} }))
        return
      }
      if (url.pathname === '/api/node/otlp/v1/logs') {
        receivedOtlpLogs.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ partialSuccess: {} }))
        return
      }
      if (url.pathname === '/api/nodes/heartbeat') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ desired: [], operations: [] }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
    })
  })

  const prevCred = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = CREDENTIAL

  let localCore: CoreRuntime | undefined
  let remoteCore1: CoreRuntime | undefined
  let rebuilt: Awaited<ReturnType<typeof startRemoteBridge>> | undefined
  let remoteManager: RemoteEndpointManager | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  let remoteMux1: ReturnType<typeof createStreamMux> | undefined
  let detachRemote1: (() => void) | undefined

  try {
    await new Promise<void>((resolve) => mockControl.listen(0, '127.0.0.1', () => resolve()))
    const controlAddr = mockControl.address()
    if (!controlAddr || typeof controlAddr === 'string') throw new Error('mockControl failed to bind')
    const controlUrl = `http://127.0.0.1:${controlAddr.port}`

    localCore = await startCore({
      port: 0,
      credential: CREDENTIAL,
      dataDir: localDataDir,
      controlUrl,
      nodeId: NODE_ID,
      nodeCredential: NODE_CREDENTIAL,
      telemetryFlushMs: 100,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [accountBundle, authBundle, localProbeBundle],
    })
    const localCoreUrl = `http://127.0.0.1:${localCore.port}`

    remoteManager = createRemoteEndpointManager({
      dataDir: localDataDir,
      desiredVersion: '2.0.0',
      sshConfigPath,
      remoteCredential: CREDENTIAL,
      controlBaseUrl: controlUrl,
      nodeCredential: NODE_CREDENTIAL,
      keepaliveIntervalMs: 0,
    })

    const dispatchedDesktopTerminals: Array<{ command: string; args: string[]; meta: DesktopTerminalDispatchMeta }> = []
    gateway = startUiServer(0, localCoreUrl, {
      dataDir: localDataDir,
      nodeId: NODE_ID,
      remoteManager,
      desktopTerminal: {
        platform: 'darwin',
        homeDir: '/Users/gateway-test',
        macTerminals: async () => [
          { id: 'terminal', name: 'Terminal', path: '/System/Applications/Utilities/Terminal.app' },
          { id: 'iterm2', name: 'iTerm2', path: '/Applications/iTerm.app' },
          { id: 'ghostty', name: 'Ghostty', path: '/Applications/Ghostty.app' },
        ],
        dispatch: async (command, args, meta) => {
          dispatchedDesktopTerminals.push({ command, args, meta })
        },
      },
    })
    if (!gateway.listening) await once(gateway, 'listening')
    const gwAddr = gateway.address()
    if (!gwAddr || typeof gwAddr === 'string') throw new Error('gateway failed to bind')
    const gwOrigin = `http://127.0.0.1:${gwAddr.port}`

    const initialList = await fetchJson<{ endpoints: RemoteEndpointStatus[] }>(`${gwOrigin}/api/remote-endpoints`)
    checkpoint.equal(initialList.status, 200)
    checkpoint.deepEqual(initialList.body.endpoints, [])

    const unauthCreateRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'unauth-box',
        name: 'Unauth Box',
        kind: 'container',
        color: 'teal',
        ssh: { host: '198.51.100.40' },
        allowAuthResolveEnv: false,
      }),
    })
    checkpoint.equal(unauthCreateRes.status, 403)

    const lanShareListRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints`, {
      headers: { 'x-icode-browser-location': 'remote' },
    })
    checkpoint.equal(lanShareListRes.status, 403)

    const browserSessionRes = await fetch(`${gwOrigin}/api/browser-session`, {
      method: 'POST',
      headers: { origin: gwOrigin },
    })
    checkpoint.equal(browserSessionRes.status, 200)
    const sessionCookie = (browserSessionRes.headers.get('set-cookie') ?? '').split(';', 1)[0]!
    const { csrfToken } = await browserSessionRes.json() as { csrfToken: string }
    const browserMutationHeaders = {
      origin: gwOrigin,
      cookie: sessionCookie,
      'x-icode-csrf': csrfToken,
      'content-type': 'application/json',
    }

    const sshHostsRes = await fetchJson<{ hosts: RemoteSshHostCandidate[] }>(`${gwOrigin}/api/remote-endpoints/ssh-hosts`)
    checkpoint.equal(sshHostsRes.status, 200)
    checkpoint.equal(sshHostsRes.body.hosts.length, 1)
    checkpoint.equal(sshHostsRes.body.hosts[0]!.alias, 'gpu-box')
    checkpoint.equal(sshHostsRes.body.hosts[0]!.hostName, '198.51.100.40')
    checkpoint.equal(sshHostsRes.body.hosts[0]!.port, 2222)

    const createRes = await fetchJson<{ endpoint: RemoteEndpointStatus }>(`${gwOrigin}/api/remote-endpoints`, {
      method: 'POST',
      headers: browserMutationHeaders,
      body: JSON.stringify({
        id: 'dev-box-1',
        name: 'Dev Container 1',
        kind: 'container',
        color: 'teal',
        ssh: { host: '198.51.100.40', port: 2222, user: 'devops' },
        allowAuthResolveEnv: false,
      }),
    })
    checkpoint.equal(createRes.status, 201)
    checkpoint.equal(createRes.body.endpoint.config.id, 'dev-box-1')
    checkpoint.equal(createRes.body.endpoint.state, 'disconnected')

    const patchRes = await fetchJson<{ endpoint: RemoteEndpointStatus }>(`${gwOrigin}/api/remote-endpoints/dev-box-1`, {
      method: 'PATCH',
      headers: browserMutationHeaders,
      body: JSON.stringify({ name: 'Dev Container One', color: 'indigo' }),
    })
    checkpoint.equal(patchRes.status, 200)
    checkpoint.equal(patchRes.body.endpoint.config.name, 'Dev Container One')
    checkpoint.equal(patchRes.body.endpoint.config.color, 'indigo')

    const putRes = await fetchJson<{ endpoint: RemoteEndpointStatus }>(`${gwOrigin}/api/remote-endpoints/dev-box-1`, {
      method: 'PUT',
      headers: browserMutationHeaders,
      body: JSON.stringify({ color: 'emerald' }),
    })
    checkpoint.equal(putRes.status, 200)
    checkpoint.equal(putRes.body.endpoint.config.color, 'emerald')

    const remoteLocalPluginRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/local-plugins`, {
      headers: { [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
    })
    checkpoint.equal(remoteLocalPluginRes.status, 403)

    const badConnectRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints/dev-box-1/connect`, {
      method: 'POST',
      headers: browserMutationHeaders,
      body: JSON.stringify({ takeoverStandalone: 'yes' }),
    })
    checkpoint.equal(badConnectRes.status, 400)
    checkpoint.match(badConnectRes.body.error, /takeoverStandalone/)

    const badPasswordRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints/dev-box-1/connect`, {
      method: 'POST',
      headers: browserMutationHeaders,
      body: JSON.stringify({ password: '' }),
    })
    checkpoint.equal(badPasswordRes.status, 400)
    checkpoint.match(badPasswordRes.body.error, /password/)

    const badSetupRes = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints/dev-box-1/connect`, {
      method: 'POST',
      headers: browserMutationHeaders,
      body: JSON.stringify({ setupPasswordless: 'true' }),
    })
    checkpoint.equal(badSetupRes.status, 400)
    checkpoint.match(badSetupRes.body.error, /setupPasswordless/)

    const sshKeysRes = await fetchJson<{ keys: Array<{ name: string; privateKeyPath: string; publicKeyPath: string; publicKey: string }> }>(`${gwOrigin}/api/remote-endpoints/ssh-keys`)
    checkpoint.equal(sshKeysRes.status, 200)
    checkpoint.equal(Array.isArray(sshKeysRes.body.keys), true)

    const clearPwdRes = await fetchJson<{ endpoint: RemoteEndpointStatus }>(`${gwOrigin}/api/remote-endpoints/dev-box-1/password`, {
      method: 'DELETE',
      headers: browserMutationHeaders,
    })
    checkpoint.equal(clearPwdRes.status, 200)
    checkpoint.equal(clearPwdRes.body.endpoint.passwordCached, undefined)

    const disconnectedContrib = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/contributions?env=dev-box-1`)
    checkpoint.equal(disconnectedContrib.status, 503)
    checkpoint.match(disconnectedContrib.body.error, /not connected/i)

    const disconnectedCall = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
      body: JSON.stringify({ ping: 1 }),
    })
    checkpoint.equal(disconnectedCall.status, 503)
    checkpoint.match(disconnectedCall.body.error, /not connected/i)

    const unknownContrib = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/contributions?env=nonexistent-box`)
    checkpoint.equal(unknownContrib.status, 503)
    checkpoint.match(unknownContrib.body.error, /not connected/i)

    const disconnectedSse = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/events?env=dev-box-1`, {
      headers: { accept: 'text/event-stream' },
    })
    checkpoint.equal(disconnectedSse.status, 503)

    const [desktopTransport1, remoteTransport1] = createBidirectionalDuplexPair()
    remoteMux1 = createStreamMux(remoteTransport1, { role: 'server', keepaliveIntervalMs: 0 })
    const remoteDelegation1 = createMuxDelegationBridge(remoteMux1, 'dev-box-1')
    const remoteDesktop1 = createMuxDesktopCapabilities(remoteMux1, 'dev-box-1')

    remoteCore1 = await startCore({
      credential: CREDENTIAL,
      dataDir: remoteDataDir1,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [accountBundle, authBundle, remoteProbeBundle, remoteOnlyBundle],
      headlessRemote: {
        endpointId: 'dev-box-1',
        socketPath: remoteSocketPath1,
        delegation: remoteDelegation1,
        desktop: remoteDesktop1,
        remoteDirectoryRoot: remoteWorkspace,
      },
    })
    detachRemote1 = attachRemoteBridgeToCore(remoteMux1, {
      injectConnection: (socket) => remoteCore1!.injectConnection(socket),
    })

    const attachedStatus = await remoteManager.attachTestTransport('dev-box-1', desktopTransport1, {
      remoteVersion: '2.0.0',
      remotePlatform: 'linux-x64',
    })
    checkpoint.equal(attachedStatus.state, 'connected')
    checkpoint.equal(attachedStatus.deployStep, 'ready')
    checkpoint.equal(attachedStatus.remoteInstanceId, remoteCore1.remoteInstanceId)
    checkpoint.equal(attachedStatus.lastKnownInstanceId, remoteCore1.remoteInstanceId)
    checkpoint.equal(attachedStatus.rebuilt, false)

    const localCall = await fetchJson<{ result: { origin: string } }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'local' }),
    })
    checkpoint.equal(localCall.status, 200)
    checkpoint.equal(localCall.body.result.origin, 'local-core')

    const remoteCallByHeader = await fetchJson<{ result: { origin: string } }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
      body: JSON.stringify({ from: 'header' }),
    })
    checkpoint.equal(remoteCallByHeader.status, 200)
    checkpoint.equal(remoteCallByHeader.body.result.origin, 'remote-core')

    const remoteCallByQuery = await fetchJson<{ result: { origin: string } }>(`${gwOrigin}/api/bundles/probe-plugin/call?env=dev-box-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'query' }),
    })
    checkpoint.equal(remoteCallByQuery.status, 200)
    checkpoint.equal(remoteCallByQuery.body.result.origin, 'remote-core')

    const localContrib = await fetchJson<{ bundles: Array<{ id: string }> }>(`${gwOrigin}/api/bundles/contributions`)
    checkpoint.equal(localContrib.status, 200)
    checkpoint.equal(localContrib.body.bundles.some((b) => b.id === 'remote-only-plugin'), false)

    const remoteContrib = await fetchJson<{ bundles: Array<{ id: string }> }>(`${gwOrigin}/api/bundles/contributions?env=dev-box-1`)
    checkpoint.equal(remoteContrib.status, 200)
    checkpoint.equal(remoteContrib.body.bundles.some((b) => b.id === 'remote-only-plugin'), true)

    const uiJsByHeader = await fetch(`${gwOrigin}/api/bundles/probe-plugin/ui.js`, {
      headers: { [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
    })
    checkpoint.equal(uiJsByHeader.status, 200)
    const uiJsHeaderText = await uiJsByHeader.text()
    checkpoint.ok(uiJsHeaderText.includes('LOCAL_UI_ASSET_MARKER'), 'ui.js must come from local Core')
    checkpoint.equal(uiJsHeaderText.includes('REMOTE_UI_ASSET_SHOULD_NOT_LOAD'), false)

    const uiJsByQuery = await fetch(`${gwOrigin}/api/bundles/probe-plugin/ui.js?env=dev-box-1`)
    checkpoint.equal(uiJsByQuery.status, 200)
    const uiJsQueryText = await uiJsByQuery.text()
    checkpoint.ok(uiJsQueryText.includes('LOCAL_UI_ASSET_MARKER'), 'ui.js with ?env= must still come from local Core')

    const sseAbort = new AbortController()
    const sseRes = await fetch(`${gwOrigin}/api/bundles/events?env=dev-box-1`, {
      headers: { accept: 'text/event-stream' },
      signal: sseAbort.signal,
    })
    checkpoint.equal(sseRes.status, 200)
    checkpoint.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
    const sseReader = sseRes.body!.getReader()
    const firstChunk = await sseReader.read()
    const sseText = new TextDecoder().decode(firstChunk.value)
    checkpoint.ok(sseText.includes('event: ready'), `expected SSE ready event from remote core, got: ${sseText}`)
    sseAbort.abort()
    await sseReader.cancel().catch(() => { })

    const fsListRes = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/remote-endpoints/dev-box-1/fs/list?path=${encodeURIComponent(remoteWorkspace)}`,
    )
    checkpoint.equal(fsListRes.status, 200)
    checkpoint.equal(fsListRes.body.parent, undefined)
    checkpoint.equal(fsListRes.body.entries.length, 2)
    checkpoint.equal(fsListRes.body.entries[0]!.name, 'project-a')
    checkpoint.equal(fsListRes.body.entries[0]!.kind, 'directory')
    checkpoint.equal(fsListRes.body.entries[1]!.name, 'README.md')
    checkpoint.equal(fsListRes.body.entries[1]!.kind, 'file')

    const fsOutsideRes = await fetchJson<{ error: string }>(
      `${gwOrigin}/api/remote-endpoints/dev-box-1/fs/list?path=${encodeURIComponent(outsideDir)}`,
    )
    checkpoint.equal(fsOutsideRes.status, 403)

    const delegatedAccountStatus = await fetchJson<{ result: { delegated?: boolean; endpointId?: string; available?: boolean } }>(
      `${gwOrigin}/api/bundles/account-access/call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
        body: JSON.stringify({ action: 'status' }),
      },
    )
    checkpoint.equal(delegatedAccountStatus.status, 200)
    checkpoint.equal(delegatedAccountStatus.body.result.delegated, true)
    checkpoint.equal(delegatedAccountStatus.body.result.endpointId, 'dev-box-1')

    const forbiddenLogoutViaCore = await fetchJson<{ error: string }>(
      `${gwOrigin}/api/bundles/account-access/call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
        body: JSON.stringify({ action: 'logout' }),
      },
    )
    checkpoint.equal(forbiddenLogoutViaCore.status, 403)

    await checkpoint.rejects(
      () => remoteDelegation1.callAccount({ action: 'logout' }),
      (error: unknown) => {
        checkpoint.equal((error as { status?: number }).status, 403)
        return true
      },
    )

    await checkpoint.rejects(
      () => remoteDelegation1.callAccount({ action: 'enterprise', input: { action: 'save', config: {} } }),
      (error: unknown) => {
        checkpoint.equal((error as { status?: number }).status, 403)
        return true
      },
    )

    const delegatedAuthStatus = await fetchJson<{ result: { providers?: unknown[] } }>(
      `${gwOrigin}/api/bundles/auth-management/call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
        body: JSON.stringify({ action: 'status' }),
      },
    )
    checkpoint.equal(delegatedAuthStatus.status, 200)
    checkpoint.ok(Array.isArray(delegatedAuthStatus.body.result.providers))

    const delegatedAuthList = await fetchJson<{ result: { providers?: unknown[] } }>(
      `${gwOrigin}/api/bundles/auth-management/call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
        body: JSON.stringify({ action: 'list' }),
      },
    )
    checkpoint.equal(delegatedAuthList.status, 200)
    checkpoint.ok(Array.isArray(delegatedAuthList.body.result.providers))

    await checkpoint.rejects(
      () => remoteDelegation1.callAuth({ action: 'resolve-env' }),
      (error: unknown) => {
        checkpoint.equal((error as { status?: number }).status, 403)
        return true
      },
    )

    const listedTerminals = await remoteDesktop1.listTerminals()
    checkpoint.equal(listedTerminals.platform, 'darwin')
    checkpoint.deepEqual(listedTerminals.terminals.map((t) => t.id), ['terminal', 'iterm2', 'ghostty'])
    checkpoint.equal(listedTerminals.selectedTerminal, 'terminal')

    await remoteDesktop1.selectTerminal('ghostty')
    const persistedPref = JSON.parse(
      await readFile(join(localDataDir, 'plugins', 'agent-management', 'data', 'terminal-preference.json'), 'utf8'),
    ) as { terminal: string }
    checkpoint.equal(persistedPref.terminal, 'ghostty')
    const listedAfterSelect = await remoteDesktop1.listTerminals()
    checkpoint.equal(listedAfterSelect.selectedTerminal, 'ghostty')

    const terminalLaunch = await remoteDesktop1.launchTerminal({
      cwd: '/workspace/project-a',
      command: 'codex',
      args: ['--resume', 'sess-1'],
      env: { FOO: 'bar' },
      toolName: 'Codex',
      terminal: 'ghostty',
    })
    checkpoint.equal(terminalLaunch.launched, true)
    checkpoint.equal(terminalLaunch.commandLine, undefined, 'real desktop terminal launch must not return copyable commandLine')
    checkpoint.match(terminalLaunch.message ?? '', /Ghostty/)
    checkpoint.equal(dispatchedDesktopTerminals.length, 1)
    checkpoint.equal(dispatchedDesktopTerminals[0]!.command, '/usr/bin/osascript')
    checkpoint.ok(dispatchedDesktopTerminals[0]!.args[1]?.includes('Ghostty.app'))
    const launchScript = await readFile(dispatchedDesktopTerminals[0]!.meta.scriptPath, 'utf8')
    checkpoint.ok(launchScript.includes("exec 'ssh' '-t'"), `expected ssh -t in ${launchScript}`)
    checkpoint.ok(launchScript.includes("'2222'"))
    checkpoint.ok(launchScript.includes("'devops@198.51.100.40'"))
    checkpoint.ok(launchScript.includes('/workspace/project-a'))
    checkpoint.ok(launchScript.includes('-lc'))

    const otlpForwarder = createMuxOtlpForwarder(remoteMux1)
    const traceRelayRes = await otlpForwarder.send('traces', {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'remote-core' } }] },
        scopeSpans: [],
      }],
    }, { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' })
    checkpoint.equal(traceRelayRes.status, 200)

    const logsRelayRes = await otlpForwarder.send('logs', {
      resourceLogs: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'remote-core' } }] },
        scopeLogs: [],
      }],
    })
    checkpoint.equal(logsRelayRes.status, 200)

    await waitFor(
      () => receivedOtlpTraces.some((entry) => {
        const spans = entry.body.resourceSpans as Array<{ resource?: { attributes?: Array<{ key: string; value?: { stringValue?: string } }> } }>
        return spans?.some((rs) => rs.resource?.attributes?.some((a) => a.key === 'endpoint.id' && a.value?.stringValue === 'dev-box-1'))
      }),
      Boolean,
      'Local Core OTLP relay forwarded remote trace batch with endpoint.id=dev-box-1',
      5_000,
    )
    await waitFor(
      () => receivedOtlpLogs.some((entry) => {
        const logs = entry.body.resourceLogs as Array<{ resource?: { attributes?: Array<{ key: string; value?: { stringValue?: string } }> } }>
        return logs?.some((rl) => rl.resource?.attributes?.some((a) => a.key === 'endpoint.id' && a.value?.stringValue === 'dev-box-1'))
      }),
      Boolean,
      'Local Core OTLP relay forwarded remote log batch with endpoint.id=dev-box-1',
      5_000,
    )

    const unauthSummaries = await fetchJson<{ error: string }>(`${gwOrigin}/api/remote-endpoints/attached-summaries`)
    checkpoint.equal(unauthSummaries.status, 401)

    const summariesRes = await fetchJson<{ attachedEndpoints: AttachedEndpointSummary[] }>(
      `${gwOrigin}/api/remote-endpoints/attached-summaries`,
      { headers: { authorization: `Bearer ${CREDENTIAL}` } },
    )
    checkpoint.equal(summariesRes.status, 200)
    checkpoint.equal(summariesRes.body.attachedEndpoints.length, 1)
    const summary = summariesRes.body.attachedEndpoints[0]!
    checkpoint.equal(summary.endpointId, 'dev-box-1')
    checkpoint.equal(summary.runtimeMode, 'remote-headless')
    checkpoint.equal(summary.clientUpdateOwner, 'host-desktop')
    checkpoint.equal(summary.hostNodeId, NODE_ID)
    checkpoint.equal(summary.remoteInstanceId, remoteCore1.remoteInstanceId)
    checkpoint.equal(summary.version, '2.0.0')
    checkpoint.equal(summary.health, 'healthy')
    checkpoint.equal(summary.connected, true)
    checkpoint.ok(typeof summary.lastSeenAt === 'string' && summary.lastSeenAt.length > 0)

    const conflictTarget = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/probe-plugin/call?env=other-box`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
      body: JSON.stringify({ ping: 1 }),
    })
    checkpoint.equal(conflictTarget.status, 400)

    const lanShareRemote = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [REMOTE_ENDPOINT_HEADER]: 'dev-box-1',
        'x-icode-browser-location': 'remote',
      },
      body: JSON.stringify({ ping: 1 }),
    })
    checkpoint.equal(lanShareRemote.status, 403)

    for (const [method, routePath] of [
      ['GET', '/api/client-environment'],
      ['GET', '/api/daemon-state'],
      ['GET', '/api/remote-endpoints'],
      ['POST', '/api/recovery/restart-core'],
      ['POST', '/api/uninstall'],
      ['POST', '/api/otlp/v1/traces'],
      ['POST', '/api/observability/entry-facts'],
    ] as const) {
      const localOnlyRes = await fetchJson<{ error: string }>(`${gwOrigin}${routePath}`, {
        method,
        headers: {
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          [REMOTE_ENDPOINT_HEADER]: 'dev-box-1',
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
      checkpoint.equal(localOnlyRes.status, 403, `${method} ${routePath} must reject remote endpoint header`)
    }

    await checkpoint.rejects(
      () => remoteManager!.syncVersion('dev-box-1', '9.9.9-missing'),
      /500|404|manifest|failed/i,
    )
    const afterSyncFailList = await remoteManager.list()
    const afterSyncFail = afterSyncFailList.find(item => item.config.id === 'dev-box-1')
    checkpoint.equal(afterSyncFail?.state, 'connected')
    checkpoint.ok(Boolean(afterSyncFail?.lastError), 'failed syncVersion must preserve lastError for visibility')

    const disconnectRes = await fetchJson<{ endpoint: RemoteEndpointStatus }>(
      `${gwOrigin}/api/remote-endpoints/dev-box-1/disconnect`,
      { method: 'POST', headers: browserMutationHeaders },
    )
    checkpoint.equal(disconnectRes.status, 200)
    checkpoint.equal(disconnectRes.body.endpoint.state, 'disconnected')

    const afterDisconnectCall = await fetchJson<{ error: string }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [REMOTE_ENDPOINT_HEADER]: 'dev-box-1' },
      body: JSON.stringify({ ping: 2 }),
    })
    checkpoint.equal(afterDisconnectCall.status, 503)
    checkpoint.match(afterDisconnectCall.body.error, /not connected/i)

    const localStillWorks = await fetchJson<{ result: { origin: string } }>(`${gwOrigin}/api/bundles/probe-plugin/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ping: 3 }),
    })
    checkpoint.equal(localStillWorks.status, 200)
    checkpoint.equal(localStillWorks.body.result.origin, 'local-core')

    const [desktopTransport2, remoteTransport2] = createBidirectionalDuplexPair()
    const entry = await materializeProbeBundle(join(components, 'team-collaboration'), {
      id: 'team-collaboration', originLabel: 'remote-entry', uiMarker: 'REMOTE_ENTRY',
    })
    await build({
      stdin: { resolveDir: process.cwd(), contents: `
        import { observeEntryJob } from './business/domain/team-collaboration/src/client/entry-observation.ts'
        export const version = '1.0.0'
        export default ctx => ctx.provide('team-collaboration', {
          version, health: () => true,
          call: command => observeEntryJob(ctx.observe, version, command, async () => ({ status: 'opened', message: 'remote' })),
        })
      ` },
      bundle: true, platform: 'node', format: 'esm', outfile: join(entry.artifactPath, 'business.mjs'),
    })
    rebuilt = await startRemoteBridge({
      credential: CREDENTIAL, endpointId: 'dev-box-1', transport: remoteTransport2,
      dataDir: remoteDataDir2, socketPath: remoteSocketPath2, integrityCheckIntervalMs: 0,
      env: { ICODE_REMOTE_COMPONENTS_DIR: components },
    })

    const rebuiltStatus = await remoteManager.attachTestTransport('dev-box-1', desktopTransport2, {
      remoteVersion: '2.0.0',
      remotePlatform: 'linux-x64',
    })
    checkpoint.equal(rebuiltStatus.state, 'connected')
    checkpoint.equal(rebuiltStatus.rebuilt, true)
    checkpoint.notEqual(rebuiltStatus.remoteInstanceId, remoteCore1.remoteInstanceId)
    checkpoint.ok(rebuilt.core)
    checkpoint.equal(rebuiltStatus.lastKnownInstanceId, rebuilt.core!.remoteInstanceId)

    const operationId = randomUUID()
    const atMs = Date.now()
    const firstBatch = receivedOtlpTraces.length
    const factPath = '/api/observability/entry-facts'
    const scoped = createEndpointScopedObservation({
      tracedFetch: (_name, input, init) => {
        checkpoint.equal(new Headers(init?.headers).get(REMOTE_ENDPOINT_HEADER), input === factPath ? 'local' : 'dev-box-1')
        return fetch(new URL(String(input), gwOrigin), init)
      },
      tracedJson: () => { throw new Error('unexpected JSON request') },
      observeBrowserOperation: () => { throw new Error('unexpected browser operation') },
    }, 'dev-box-1')
    const post = (path: string, body: unknown) => scoped.tracedFetch('entry', path, {
      method: 'POST', headers: browserMutationHeaders, body: JSON.stringify(body),
    })
    checkpoint.equal((await post(factPath, { operationId, event: 'intent', atMs })).status, 200)
    const opened = await post('/api/bundles/team-collaboration/call', {
      operationId, action: 'icode.entry.open', mode: 'new', scope: { projectId: 'p', taskId: 't' },
    })
    checkpoint.equal(opened.status, 200)
    checkpoint.equal((await opened.json() as { result: { message: string } }).result.message, 'remote')
    checkpoint.equal((await post(factPath, { operationId, event: 'opened', atMs: Date.now() })).status, 200)
    await rebuilt.close()
    checkpoint.equal(receipts.length, 2)
    const ledger = await openEntryLedger(join(root, 'control'), Date.now)
    for (const receipt of receipts) {
      checkpoint.equal(receipt.authorization, `Bearer ${NODE_CREDENTIAL}`)
      await ledger.append(NODE_ID, receipt.fact)
    }
    const jobs = () => receivedOtlpTraces.slice(firstBatch)
      .filter(batch => batch.headers.authorization === `Bearer ${NODE_CREDENTIAL}`)
      .flatMap(batch => decodeTeamsOtlp(batch.body, 'traces', NODE_ID))
      .filter(record => record.name === 'collab.icode.job' && record.operationId === operationId)
    await waitFor(() => jobs().length, count => count === 1, 'remote job span through desktop OTLP', 10_000)
    checkpoint.equal(jobs()[0]!.attributes?.['endpoint.id'], 'dev-box-1')
    const end = (Math.floor(atMs / quarterHour) + 1) * quarterHour
    const [, report] = await reconcileEntries(ledger, {
      async readWindow(_window, predicate) { return jobs().filter(job => !predicate || predicate(job)) },
    }, new Set([NODE_ID]), end + deadline, () => true)
    checkpoint.equal(report!.valid, 1)
    checkpoint.equal(report!.associated, 1)
    checkpoint.equal(report!.firstAttemptOpened, 1)
    checkpoint.equal(report!.missingInstances + report!.extraInstances, 0)
    checkpoint.deepEqual(report!.gaps, ['too-few-intents'])
    await ledger.close()

    const deleteRes = await fetch(`${gwOrigin}/api/remote-endpoints/dev-box-1`, { method: 'DELETE', headers: browserMutationHeaders })
    checkpoint.equal(deleteRes.status, 204)

    const finalList = await fetchJson<{ endpoints: RemoteEndpointStatus[] }>(`${gwOrigin}/api/remote-endpoints`)
    checkpoint.equal(finalList.status, 200)
    checkpoint.deepEqual(finalList.body.endpoints, [])
  } finally {
    if (prevCred === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevCred
    detachRemote1?.()
    await remoteManager?.close()
    await remoteMux1?.close('test cleanup')
    if (gateway) {
      await new Promise<void>((resolve) => gateway!.close(() => resolve()))
      await gateway.closeTrace()
    }
    await remoteCore1?.close()
    await rebuilt?.close()
    await localCore?.close()
    await new Promise<void>((resolve) => mockControl.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Gateway dynamically resolves ICODE_NODE_CREDENTIAL from client.env after startup and fails explicitly on malformed client.env', {
  category: 'harness',
  reason: 'Verifies gateway /api/client-environment and remoteManager pick up ICODE_NODE_CREDENTIAL committed to state/client.env after startup without restarting gateway, reject mismatched local credentials, and fail explicitly on corrupt client.env.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-gw-dyn-cred-'))
  const gwDataDir = join(root, 'gw-data')
  const remoteDataDir = join(root, 'remote-data')
  const remoteSocketPath = join(root, 'remote.sock')
  await mkdir(gwDataDir, { recursive: true })
  await mkdir(remoteDataDir, { recursive: true })
  await writeFile(join(gwDataDir, 'product-release.json'), JSON.stringify({ release: { version: '1.1.48' } }), 'utf8')

  const seenManifestAuth: string[] = []
  const mockControl = createServer((req, res) => {
    if (req.url?.startsWith('/api/node/remote-runtime-manifest')) {
      seenManifestAuth.push(String(req.headers.authorization ?? ''))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        productVersion: '1.1.48',
        targetPlatform: 'linux-x64',
        releases: [],
      }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => mockControl.listen(0, '127.0.0.1', () => resolve()))
  const controlOrigin = `http://127.0.0.1:${(mockControl.address() as { port: number }).port}`

  const prevLocalCred = process.env.ICODE_LOCAL_CREDENTIAL
  const prevNodeCred = process.env.ICODE_NODE_CREDENTIAL
  const prevServerUrl = process.env.ICODE_SERVER_URL
  process.env.ICODE_LOCAL_CREDENTIAL = CREDENTIAL
  delete process.env.ICODE_NODE_CREDENTIAL
  process.env.ICODE_SERVER_URL = controlOrigin

  let gateway: ReturnType<typeof startUiServer> | undefined
  let remoteCore: CoreRuntime | undefined
  let remoteMux: ReturnType<typeof createStreamMux> | undefined
  let detachRemote: (() => void) | undefined

  try {
    gateway = startUiServer(0, 'http://127.0.0.1:1', { dataDir: gwDataDir })
    await once(gateway, 'listening')
    const gwOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`

    const browserSessionRes = await fetch(`${gwOrigin}/api/browser-session`, {
      method: 'POST',
      headers: { origin: gwOrigin },
    })
    checkpoint.equal(browserSessionRes.status, 200)
    const sessionCookie = (browserSessionRes.headers.get('set-cookie') ?? '').split(';', 1)[0]!
    const { csrfToken } = await browserSessionRes.json() as { csrfToken: string }
    const mutationHeaders = {
      origin: gwOrigin,
      cookie: sessionCookie,
      'x-icode-csrf': csrfToken,
      'content-type': 'application/json',
    }

    const envBefore = await fetchJson<{ deviceBound: boolean }>(`${gwOrigin}/api/client-environment`)
    checkpoint.equal(envBefore.status, 200)
    checkpoint.equal(envBefore.body.deviceBound, false)

    await gateway.remoteManager.create({
      id: 'ep-dyn-cred',
      name: 'Dynamic Cred Box',
      kind: 'container',
      color: 'teal',
      ssh: { host: '127.0.0.1', user: 'root' },
    })
    const [desktopTransport, remoteTransport] = createBidirectionalDuplexPair()
    remoteMux = createStreamMux(remoteTransport, { role: 'server', keepaliveIntervalMs: 0 })
    remoteCore = await startCore({
      credential: CREDENTIAL,
      dataDir: remoteDataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [],
      headlessRemote: {
        endpointId: 'ep-dyn-cred',
        socketPath: remoteSocketPath,
        delegation: createMuxDelegationBridge(remoteMux, 'ep-dyn-cred'),
      },
    })
    detachRemote = attachRemoteBridgeToCore(remoteMux, {
      injectConnection: (socket) => remoteCore!.injectConnection(socket),
    })
    await gateway.remoteManager.attachTestTransport('ep-dyn-cred', desktopTransport, {
      remotePlatform: 'linux-x64',
      remoteVersion: '1.1.45',
    })

    const syncBefore = await fetchJson<{ error: string; code?: string }>(
      `${gwOrigin}/api/remote-endpoints/ep-dyn-cred/sync-version`,
      { method: 'POST', headers: mutationHeaders },
    )
    checkpoint.equal(syncBefore.status, 503)
    checkpoint.equal(syncBefore.body.code, 'SYNC_NOT_CONFIGURED')

    await writeFile(
      join(gwDataDir, 'client.env'),
      `ICODE_PROFILE=prod\nICODE_SERVER_URL=${controlOrigin}\nICODE_LOCAL_CREDENTIAL=${CREDENTIAL}\nICODE_NODE_ID=${NODE_ID}\nICODE_NODE_CREDENTIAL=${NODE_CREDENTIAL}\n`,
      'utf8',
    )
    const envAfter = await fetchJson<{ deviceBound: boolean }>(`${gwOrigin}/api/client-environment`)
    checkpoint.equal(envAfter.status, 200)
    checkpoint.equal(envAfter.body.deviceBound, true)

    const syncAfter = await fetchJson<{ endpoint: RemoteEndpointStatus }>(
      `${gwOrigin}/api/remote-endpoints/ep-dyn-cred/sync-version`,
      { method: 'POST', headers: mutationHeaders },
    )
    checkpoint.equal(syncAfter.status, 200)
    checkpoint.equal(syncAfter.body.endpoint.remoteVersion, '1.1.48')
    checkpoint.deepEqual(seenManifestAuth, [`Bearer ${NODE_CREDENTIAL}`])

    await writeFile(
      join(gwDataDir, 'client.env'),
      `ICODE_LOCAL_CREDENTIAL=different-local-cred\nICODE_NODE_CREDENTIAL=${NODE_CREDENTIAL}\n`,
      'utf8',
    )
    const envMismatch = await fetchJson<{ deviceBound: boolean }>(`${gwOrigin}/api/client-environment`)
    checkpoint.equal(envMismatch.status, 200)
    checkpoint.equal(envMismatch.body.deviceBound, false)

    await writeFile(join(gwDataDir, 'client.env'), 'CORRUPT_ENTRY_WITHOUT_EQUALS\n', 'utf8')
    const envCorrupt = await fetch(`${gwOrigin}/api/client-environment`)
    checkpoint.equal(envCorrupt.status, 500)
  } finally {
    if (prevLocalCred === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevLocalCred
    if (prevNodeCred === undefined) delete process.env.ICODE_NODE_CREDENTIAL
    else process.env.ICODE_NODE_CREDENTIAL = prevNodeCred
    if (prevServerUrl === undefined) delete process.env.ICODE_SERVER_URL
    else process.env.ICODE_SERVER_URL = prevServerUrl
    detachRemote?.()
    await remoteMux?.close('test cleanup')
    if (gateway) {
      await new Promise<void>((resolve) => gateway!.close(() => resolve()))
      await gateway.closeTrace()
    }
    await remoteCore?.close()
    await new Promise<void>((resolve) => mockControl.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Gateway proxies local /api/fs/list and remote /api/remote-endpoints/:id/fs/list with mode, includeHidden, query and loopback isolation', {
  category: 'unit',
  reason: 'Verifies unified local and remote filesystem listing across Gateway and Core without OS native dialog dependencies.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-gw-fs-list-'))
  const localDataDir = join(root, 'local-data')
  const remoteDataDir = join(root, 'remote-data')
  const gwDataDir = join(root, 'gw-data')
  const sampleDir = join(root, 'sample-workspace')
  const remoteRoot = join(root, 'remote-workspace')
  const remoteSocketPath = join(root, 'remote-core.sock')
  const prevLocalCred = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = CREDENTIAL

  await mkdir(join(sampleDir, 'alpha-dir'), { recursive: true })
  await mkdir(join(sampleDir, '.hidden-dir'), { recursive: true })
  await writeFile(join(sampleDir, 'beta.txt'), 'ok', 'utf8')
  await writeFile(join(sampleDir, '.env'), 'secret=1', 'utf8')
  await mkdir(join(remoteRoot, 'repo-one'), { recursive: true })
  await mkdir(join(remoteRoot, '.agents'), { recursive: true })
  await writeFile(join(remoteRoot, 'README.md'), '# hi', 'utf8')

  let localCore: CoreRuntime | undefined
  let remoteCore: CoreRuntime | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  let remoteMux: ReturnType<typeof createStreamMux> | undefined
  let detachRemote: (() => void) | undefined

  try {
    localCore = await startCore({
      credential: CREDENTIAL,
      dataDir: localDataDir,
      port: 0,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [],
    })
    gateway = startUiServer(0, `http://127.0.0.1:${localCore.port}`, { dataDir: gwDataDir })
    await once(gateway, 'listening')
    const gwOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`

    const dirOnly = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(sampleDir)}&mode=directory&includeHidden=0`,
    )
    checkpoint.equal(dirOnly.status, 200)
    checkpoint.deepEqual(dirOnly.body.entries.map(item => item.name), ['alpha-dir'])
    checkpoint.ok(Array.isArray(dirOnly.body.roots) && dirOnly.body.roots.length > 0)
    checkpoint.ok(typeof dirOnly.body.platform === 'string' && dirOnly.body.platform.length > 0)

    const withHidden = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(sampleDir)}&mode=file&includeHidden=1`,
    )
    checkpoint.equal(withHidden.status, 200)
    checkpoint.deepEqual(
      withHidden.body.entries.map(item => `${item.kind}:${item.name}`),
      ['directory:.hidden-dir', 'directory:alpha-dir', 'file:.env', 'file:beta.txt'],
    )

    const filtered = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(sampleDir)}&mode=file&includeHidden=0&query=beta`,
    )
    checkpoint.equal(filtered.status, 200)
    checkpoint.deepEqual(filtered.body.entries.map(item => item.name), ['beta.txt'])

    const notDir = await fetchJson<{ error: string; code?: string }>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(join(sampleDir, 'beta.txt'))}`,
    )
    checkpoint.equal(notDir.status, 400)
    checkpoint.equal(notDir.body.code, 'not-a-directory')

    const missing = await fetchJson<{ error: string; code?: string }>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(join(sampleDir, 'does-not-exist'))}`,
    )
    checkpoint.equal(missing.status, 404)
    checkpoint.equal(missing.body.code, 'not-found')

    const remoteHeaderRejected = await fetchJson<{ error: string }>(
      `${gwOrigin}/api/fs/list?path=${encodeURIComponent(sampleDir)}`,
      { headers: { [REMOTE_ENDPOINT_HEADER]: 'ep-fs-box' } },
    )
    checkpoint.equal(remoteHeaderRejected.status, 403)

    await gateway.remoteManager.create({
      id: 'ep-fs-box',
      name: 'Remote FS Box',
      kind: 'container',
      color: 'teal',
      ssh: { host: '127.0.0.1', user: 'dev' },
    })
    const [desktopTransport, remoteTransport] = createBidirectionalDuplexPair()
    remoteMux = createStreamMux(remoteTransport, { role: 'server', keepaliveIntervalMs: 0 })
    remoteCore = await startCore({
      credential: CREDENTIAL,
      dataDir: remoteDataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [],
      headlessRemote: {
        endpointId: 'ep-fs-box',
        socketPath: remoteSocketPath,
        remoteDirectoryRoot: remoteRoot,
        delegation: createMuxDelegationBridge(remoteMux, 'ep-fs-box'),
      },
    })
    detachRemote = attachRemoteBridgeToCore(remoteMux, {
      injectConnection: (socket) => remoteCore!.injectConnection(socket),
    })
    await gateway.remoteManager.attachTestTransport('ep-fs-box', desktopTransport, {
      remotePlatform: 'linux-x64',
      remoteVersion: '1.1.45',
    })

    const remoteDirs = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/remote-endpoints/ep-fs-box/fs/list?mode=directory&includeHidden=0`,
    )
    checkpoint.equal(remoteDirs.status, 200)
    checkpoint.deepEqual(remoteDirs.body.entries.map(item => item.name), ['repo-one'])

    const remoteHiddenQuery = await fetchJson<RemoteDirectoryListing>(
      `${gwOrigin}/api/remote-endpoints/ep-fs-box/fs/list?mode=file&includeHidden=1&query=.agents`,
    )
    checkpoint.equal(remoteHiddenQuery.status, 200)
    checkpoint.deepEqual(remoteHiddenQuery.body.entries.map(item => item.name), ['.agents'])
  } finally {
    if (prevLocalCred === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevLocalCred
    detachRemote?.()
    await remoteMux?.close('test cleanup')
    if (gateway) {
      await new Promise<void>((resolve) => gateway!.close(() => resolve()))
      await gateway.closeTrace()
    }
    await remoteCore?.close()
    await localCore?.close()
    await rm(root, { recursive: true, force: true })
  }
})
