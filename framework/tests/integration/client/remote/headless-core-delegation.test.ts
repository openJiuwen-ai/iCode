// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { startCore, type CoreRuntime } from '../../../../client/core/src/runtime.js'
import { readLocalState } from '../../../../client/cli/src/index.js'
import { createMarketRequest, CoreHttpError } from '../../../../client/cli/src/plugin-market.js'
import { requestHookDelivery, resolveHookDeliveryUrl } from '../../../../client/cli/src/hooks-deliver.js'
import { requestCoreOverSocket } from '../../../../client/cli/src/core-transport.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../client/ui/src/contracts/ui.js'
import { uiApiHostIdsFor } from '../../../../../engineering/release/contracts/ui-api.js'
import { setActiveRemoteDesktop, type RemoteDelegationBridge, type RemoteDesktopCapabilities, type RemoteIdentityChangeEvent } from '../../../../shared/plugin-contracts/remote-delegation.js'
import { isHeadlessLinuxEnvironment } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import type { BundleArtifact } from '../../../../shared/plugin-contracts/declarations.js'
import type { RemoteDirectoryListing } from '../../../../shared/remote-tunnel/contracts/tunnel.js'
import { skillDigest } from '../../../../shared/plugin-validation/builtin-skills.js'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { packAuthManagement } from '../../../../../business/foundation/auth-management/src/client/pack.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }
import { chooseLocalDirectory, localTerminalContext, selectLocalTerminal, startLocalTerminal } from '../../../../shared/local-terminal/service.js'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'

const CREDENTIAL = 'remote-headless-local-cred'
const CONNECTION_TOKEN = 'remote-headless-session-token'
const ENDPOINT_ID = 'dev-container-1'
const SERVICE_BINDING_ID = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function sourceUiCapabilities() {
  return (uiApi?: string) => uiApiHostIdsFor(uiApi).map(componentId => ({
    componentId,
    version: '2.0.0',
    hostApi: 'component-v1',
    supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
  }))
}

async function materializeBundle(directory: string, artifact: BundleArtifact): Promise<{ manifest: BundleArtifact['manifest']; artifactPath: string }> {
  const manifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? ('teams' as const) }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  for (const [name, content] of Object.entries(artifact.files)) {
    await writeFile(join(directory, name), content)
  }
  return { manifest, artifactPath: directory }
}

function createVirtualDuplexPair(): { client: Duplex; server: Duplex } {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  const makeSide = (readable: PassThrough, writable: PassThrough): Duplex => {
    const duplex = new Duplex({
      read() {
        const chunk = readable.read()
        if (chunk !== null) this.push(chunk)
      },
      write(chunk, encoding, callback) {
        writable.write(chunk, encoding, callback)
      },
      final(callback) {
        writable.end(callback)
      },
    })
    readable.on('readable', () => {
      let chunk: Buffer | null
      while ((chunk = readable.read() as Buffer | null) !== null) {
        if (!duplex.push(chunk)) break
      }
    })
    readable.on('end', () => duplex.push(null))
    duplex.on('close', () => {
      readable.destroy()
      writable.destroy()
    })
    return duplex
  }
  return {
    client: makeSide(serverToClient, clientToServer),
    server: makeSide(clientToServer, serverToClient),
  }
}

function sendHttpOverVirtualStream(stream: Duplex, path: string): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: 'remote.local',
      path,
      method: 'GET',
      headers: { connection: 'close' },
      createConnection: () => stream,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 0, bodyText: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function socketJson(socketPath: string, method: 'GET' | 'POST', path: string, body?: unknown, token = CREDENTIAL) {
  const response = await requestCoreOverSocket(socketPath, {
    method,
    path,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    timeoutMs: 15_000,
  })
  return {
    status: response.status,
    body: response.bodyText ? JSON.parse(response.bodyText) as Record<string, unknown> : {},
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

caseTest('Headless Remote Core binds 0600 UDS, accepts injected Duplex streams, persists remoteInstanceId across restarts and detects fresh dataDir rebuilds', {
  category: 'unit',
  reason: 'Verifies headless-remote Core UDS security modes, stale socket cleanup, virtual stream injection, and durable remoteInstanceId semantics without Control registration.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-headless-uds-'))
  const dataDir = join(root, 'data')
  const freshDataDir = join(root, 'data-rebuilt')
  const socketDir = join(root, 'run')
  const socketPath = join(socketDir, 'core.sock')
  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    callAccount: async () => ({ available: true, account: { userId: 'u-1', username: 'alice' } }),
    callAuth: async () => ({ providers: [] }),
  }

  let core1: CoreRuntime | undefined
  let core2: CoreRuntime | undefined
  let coreRebuilt: CoreRuntime | undefined
  try {
    await mkdir(socketDir, { recursive: true, mode: 0o700 })
    const staleServer = createNetServer()
    await new Promise<void>((resolve, reject) => {
      staleServer.once('error', reject)
      staleServer.listen(socketPath, () => { staleServer.off('error', reject); resolve() })
    })
    await new Promise<void>(resolve => staleServer.close(() => resolve()))

    core1 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
      },
    })
    checkpoint.equal(core1.port, 0, 'headlessRemote must not bind a TCP port when port is omitted')
    checkpoint.equal(core1.socketPath, socketPath)
    checkpoint.ok(typeof core1.remoteInstanceId === 'string' && core1.remoteInstanceId.length === 36)

    const dirStat = await stat(socketDir)
    const sockStat = await stat(socketPath)
    const idFileStat = await stat(join(dataDir, 'remote-instance-id.json'))
    checkpoint.equal(dirStat.mode & 0o777, 0o700, 'socket parent directory must have mode 0700')
    checkpoint.equal(sockStat.mode & 0o777, 0o600, 'Unix domain socket must have mode 0600')
    checkpoint.equal(idFileStat.mode & 0o777, 0o600, 'remote-instance-id.json must have mode 0600')

    const health = await socketJson(socketPath, 'GET', '/health')
    checkpoint.equal(health.status, 200)
    checkpoint.equal(health.body.status, 'healthy')
    checkpoint.equal(health.body.runtimeMode, 'remote-headless')
    checkpoint.equal(health.body.endpointId, ENDPOINT_ID)
    checkpoint.equal(health.body.remoteInstanceId, core1.remoteInstanceId)

    const localStateWithToken = await socketJson(socketPath, 'GET', '/api/local-state', undefined, CONNECTION_TOKEN)
    checkpoint.equal(localStateWithToken.status, 200)
    checkpoint.equal(localStateWithToken.body.businessReady, true)

    const pair = createVirtualDuplexPair()
    core1.injectConnection(pair.server)
    const injectedRes = await sendHttpOverVirtualStream(pair.client, '/health')
    checkpoint.equal(injectedRes.status, 200)
    const injectedHealth = JSON.parse(injectedRes.bodyText) as Record<string, unknown>
    checkpoint.equal(injectedHealth.remoteInstanceId, core1.remoteInstanceId)
    checkpoint.equal(injectedHealth.runtimeMode, 'remote-headless')

    const firstInstanceId = core1.remoteInstanceId!
    await core1.close()
    core1 = undefined
    checkpoint.equal(await pathExists(socketPath), false, 'closing headlessRemote Core cleans up socketPath')

    core2 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
      },
    })
    checkpoint.equal(core2.remoteInstanceId, firstInstanceId, 'restarting with preserved dataDir must retain remoteInstanceId')
    await core2.close()
    core2 = undefined

    coreRebuilt = await startCore({
      credential: CREDENTIAL,
      dataDir: freshDataDir,
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
      },
    })
    checkpoint.notEqual(coreRebuilt.remoteInstanceId, firstInstanceId, 'fresh dataDir must generate a new remoteInstanceId')
  } finally {
    await core1?.close()
    await core2?.close()
    await coreRebuilt?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Delegated account-access and auth-management enforce whitelists, propagate identity changes, handle tunnel disconnect, and never persist local credentials', {
  category: 'unit',
  reason: 'Verifies real packed account-access and auth-management plugins running inside headlessRemote Core Worker threads with RemoteDelegationBridge.',
  timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-headless-delegation-'))
  const dataDir = join(root, 'data')
  const socketPath = join(root, 'run', 'core.sock')
  const bundleDir = join(root, 'bundles')
  await mkdir(bundleDir, { recursive: true })

  const accountVersion = declaredVersions.components['account-access']
  const authVersion = declaredVersions.components['auth-management']
  const accountArtifact = await packAccountAccess(accountVersion, join(bundleDir, 'account-access.json'))
  const authArtifact = await packAuthManagement(authVersion, join(bundleDir, 'auth-management.json'))
  const accountBundle = await materializeBundle(join(bundleDir, 'account-access'), accountArtifact)
  const authBundle = await materializeBundle(join(bundleDir, 'auth-management'), authArtifact)

  const peerDir = join(bundleDir, 'env-consumer')
  const peerManifest = {
    id: 'env-consumer',
    version: '1.0.0',
    hostApi: '5' as const,
    business: 'business.mjs',
    contract: 'contract.mjs',
    pluginScope: { layer: 'business' as const, id: 'env-consumer' },
    dependencies: [{ componentId: 'auth-management', host: 'core' as const, range: '>=1.0.0-0 <2.0.0-0' }],
  }
  await mkdir(peerDir, { recursive: true })
  await writeFile(join(peerDir, 'manifest.json'), JSON.stringify(peerManifest))
  await writeFile(join(peerDir, 'contract.mjs'), 'export {}\n')
  await writeFile(join(peerDir, 'business.mjs'), `export const version = '1.0.0'
export default (ctx) => ctx.provide('env-consumer', {
  version,
  health: () => true,
  call: async (input, callPlugin) => {
    if (input && input.action === 'resolve') {
      return await callPlugin('auth-management', { action: 'resolve-env', ...(input.credentialKeys ? { credentialKeys: input.credentialKeys } : {}) })
    }
    return { ok: true }
  },
})
`)

  const identityListeners = new Set<(event: RemoteIdentityChangeEvent) => void>()
  const emitIdentity = (event: RemoteIdentityChangeEvent) => {
    for (const listener of [...identityListeners]) listener(event)
  }

  let disconnected = false
  let resolveEnvDisabled = false
  let currentUser = { userId: 'user-alice', username: 'alice' }
  const accountCalls: unknown[] = []
  const authCalls: unknown[] = []

  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    async callAccount(input) {
      accountCalls.push(input)
      if (disconnected) {
        throw Object.assign(new Error('SSH tunnel closed'), { code: 'ECONNRESET' })
      }
      const cmd = input as { action?: string; componentId?: string }
      if (cmd.action === 'status') return { available: true, version: accountVersion, account: currentUser }
      if (cmd.action === 'request-identity') return { contractVersion: 1, subject: currentUser.userId, serviceBindingId: SERVICE_BINDING_ID }
      if (cmd.action === 'invoke' || cmd.action === 'invoke-bound') return { echoed: true, componentId: cmd.componentId, userId: currentUser.userId }
      if (cmd.action === 'directory') return [{ id: currentUser.userId, username: currentUser.username }]
      if (cmd.action === 'enterprise') return { revision: 1, canManage: false }
      if (cmd.action === 'profile-get') return { userId: currentUser.userId, username: currentUser.username, confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: false }
      if (cmd.action === 'avatar-get') return null
      if (cmd.action === 'avatar-image') return { bytesBase64: '', contentType: 'image/png' }
      throw new Error(`unexpected delegated account action: ${String(cmd.action)}`)
    },
    async callAuth(input) {
      authCalls.push(input)
      if (disconnected) {
        throw Object.assign(new Error('SSH tunnel closed'), { code: 'ECONNRESET' })
      }
      const cmd = input as { action?: string }
      if (cmd.action === 'status') return { providers: [{ id: 'sso', status: 'authenticated' }] }
      if (cmd.action === 'resolve-env') {
        if (resolveEnvDisabled) {
          throw Object.assign(
            new Error('delegated auth resolve-env is disabled for this remote endpoint'),
            { status: 403, code: 'DELEGATION_AUTH_RESOLVE_ENV_DISABLED' },
          )
        }
        return {
          env: { ICODE_TEAMS_X_AUTH_TOKEN: 'ephemeral-token-in-memory' },
          statuses: { sso: 'injected' },
          expiresAt: Date.now() + 60_000,
        }
      }
      throw new Error(`unexpected delegated auth action: ${String(cmd.action)}`)
    },
    onIdentityChanged(listener) {
      identityListeners.add(listener)
      return () => { identityListeners.delete(listener) }
    },
  }

  let core: CoreRuntime | undefined
  try {
    core = await startCore({
      credential: CREDENTIAL,
      dataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [
        accountBundle,
        authBundle,
        { manifest: peerManifest, artifactPath: peerDir },
      ],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        delegation,
      },
    })

    const statusRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'status' })
    checkpoint.equal(statusRes.status, 200)
    const statusResult = statusRes.body.result as Record<string, unknown>
    checkpoint.equal(statusResult.delegated, true)
    checkpoint.equal(statusResult.endpointId, ENDPOINT_ID)
    checkpoint.deepEqual(statusResult.account, currentUser)
    checkpoint.equal(statusResult.identityRevision, 0)

    const idRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'request-identity' })
    checkpoint.equal(idRes.status, 200)
    checkpoint.deepEqual(idRes.body.result, { contractVersion: 1, subject: 'user-alice', serviceBindingId: SERVICE_BINDING_ID })

    const invokeRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', {
      action: 'invoke', componentId: 'project-management-server', input: { action: 'list' },
    })
    checkpoint.equal(invokeRes.status, 200)
    checkpoint.deepEqual(invokeRes.body.result, { echoed: true, componentId: 'project-management-server', userId: 'user-alice' })

    const invokeBoundRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', {
      action: 'invoke-bound',
      expectedIdentity: { contractVersion: 1, subject: 'user-alice', serviceBindingId: SERVICE_BINDING_ID },
      componentId: 'data-platform-server',
      input: { action: 'ping' },
    })
    checkpoint.equal(invokeBoundRes.status, 200)

    const dirRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'directory', input: { action: 'users', query: 'ali' } })
    checkpoint.equal(dirRes.status, 200)

    const profileRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'profile-get' })
    checkpoint.equal(profileRes.status, 200)

    const countBeforeForbidden = accountCalls.length
    for (const forbidden of [
      { action: 'logout' },
      { action: 'login', username: 'alice', password: 'password123' },
      { action: 'register', username: 'alice', password: 'password123' },
      { action: 'refresh' },
      { action: 'oauth-login' },
      { action: 'claim-device' },
      { action: 'market-credential' },
      { action: 'profile-update', displayName: 'Evil' },
      { action: 'avatar-upload', bytesBase64: 'AA==', contentType: 'image/png' },
      { action: 'enterprise', input: { action: 'save', expectedRevision: 1, operationId: '22222222-2222-4222-8222-222222222222', config: { enterpriseId: 'acme', name: 'Acme', sourceId: 'sso' } } },
    ]) {
      const res = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', forbidden)
      checkpoint.equal(res.status, 403, `account action ${forbidden.action} must be rejected with HTTP 403`)
    }
    checkpoint.equal(accountCalls.length, countBeforeForbidden, 'forbidden account actions must never invoke callAccount')

    currentUser = { userId: 'user-bob', username: 'bob' }
    emitIdentity({ reason: 'switch', userId: 'user-bob', username: 'bob' })
    await new Promise(resolve => setTimeout(resolve, 100))

    const statusAfterSwitch = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'status' })
    checkpoint.equal(statusAfterSwitch.status, 200)
    checkpoint.equal((statusAfterSwitch.body.result as Record<string, unknown>).identityRevision, 1)
    checkpoint.deepEqual((statusAfterSwitch.body.result as Record<string, unknown>).account, currentUser)

    const staleBoundRes = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', {
      action: 'invoke-bound',
      expectedIdentity: { contractVersion: 1, subject: 'user-alice', serviceBindingId: SERVICE_BINDING_ID },
      componentId: 'data-platform-server',
      input: { action: 'ping' },
    })
    checkpoint.equal(staleBoundRes.body.status, 409)

    const authStatusRes = await socketJson(socketPath, 'POST', '/api/bundles/auth-management/call', { action: 'status' })
    checkpoint.equal(authStatusRes.status, 200)
    checkpoint.deepEqual(authStatusRes.body.result, { providers: [{ id: 'sso', status: 'authenticated' }] })

    const directResolveEnv = await socketJson(socketPath, 'POST', '/api/bundles/auth-management/call', { action: 'resolve-env' })
    checkpoint.equal(directResolveEnv.body.status, 403)

    const peerResolveEnv = await socketJson(socketPath, 'POST', '/api/bundles/env-consumer/call', { action: 'resolve' })
    checkpoint.equal(peerResolveEnv.status, 200)
    const envPayload = peerResolveEnv.body.result as { env: Record<string, string>; statuses: Record<string, string> }
    checkpoint.equal(envPayload.env.ICODE_TEAMS_X_AUTH_TOKEN, 'ephemeral-token-in-memory')
    checkpoint.equal(envPayload.statuses.sso, 'injected')

    resolveEnvDisabled = true
    const skippedResolveEnv = await socketJson(socketPath, 'POST', '/api/bundles/env-consumer/call', { action: 'resolve' })
    checkpoint.equal(skippedResolveEnv.status, 200)
    checkpoint.deepEqual(skippedResolveEnv.body.result, { env: {}, statuses: {} })
    resolveEnvDisabled = false

    const authCountBeforeForbidden = authCalls.length
    for (const forbidden of [
      { action: 'login', sourceKey: 'sso', input: { account: 'a', password: 'b' } },
      { action: 'logout', sourceKey: 'sso' },
      { action: 'refresh', sourceKey: 'sso' },
      { action: 'get-token', sourceKey: 'sso' },
      { action: 'invoke', sourceKey: 'sso', request: { path: '/x' } },
    ]) {
      const res = await socketJson(socketPath, 'POST', '/api/bundles/auth-management/call', forbidden)
      checkpoint.equal(res.status, 403, `auth action ${forbidden.action} must be rejected with HTTP 403`)
    }
    checkpoint.equal(authCalls.length, authCountBeforeForbidden, 'forbidden auth actions must never invoke callAuth')

    disconnected = true
    const offlineAccount = await socketJson(socketPath, 'POST', '/api/bundles/account-access/call', { action: 'invoke', componentId: 'data-platform-server', input: { action: 'ping' } })
    checkpoint.equal(offlineAccount.status, 503)
    checkpoint.equal(offlineAccount.body.code, 'remote-delegation-offline')

    const offlineAuth = await socketJson(socketPath, 'POST', '/api/bundles/auth-management/call', { action: 'status' })
    checkpoint.equal(offlineAuth.status, 503)
    checkpoint.equal(offlineAuth.body.code, 'remote-delegation-offline')

    const offlineResolveEnv = await socketJson(socketPath, 'POST', '/api/bundles/env-consumer/call', { action: 'resolve' })
    checkpoint.equal(offlineResolveEnv.body.status, 503)
    checkpoint.equal(offlineResolveEnv.body.code, 'remote-delegation-offline')

    checkpoint.equal(await pathExists(join(dataDir, 'plugins', 'account-access', 'data', 'session.json')), false, 'account-access must never write session.json in delegated mode')
    const authDataDir = join(dataDir, 'plugins', 'auth-management', 'data')
    if (await pathExists(authDataDir)) {
      const authFiles = await readdir(authDataDir)
      checkpoint.deepEqual(authFiles, [], 'auth-management must never create secret or session files on disk in delegated mode')
    }
  } finally {
    await core?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Remote FS list endpoint, CLI UDS transport, offline reconnect prompt, and remoteDesktop terminal capabilities work end-to-end', {
  category: 'unit',
  reason: 'Verifies /api/remote/fs/list constraints, CLI UDS requests via ICODE_REMOTE_CORE_SOCKET, explicit reconnect prompt on offline tunnel, and local-terminal remoteDesktop callbacks.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-headless-fs-cli-'))
  const dataDir = join(root, 'data')
  const socketPath = join(root, 'run', 'core.sock')
  const workspaceRoot = join(root, 'workspace')
  const subDir = join(workspaceRoot, 'repo-alpha')
  const outsideDir = join(root, 'outside')
  await mkdir(subDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(workspaceRoot, 'README.md'), 'hello')
  await writeFile(join(subDir, 'index.ts'), 'export {}\n')

  const bundleDir = join(root, 'bundles')
  await mkdir(bundleDir, { recursive: true })
  const accountArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(bundleDir, 'account-access.json'))
  const accountBundle = await materializeBundle(join(bundleDir, 'account-access'), accountArtifact)

  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    callAccount: async () => {
      throw Object.assign(new Error('desktop tunnel disconnected'), { code: 'ECONNRESET' })
    },
    callAuth: async () => ({ providers: [] }),
  }

  let core: CoreRuntime | undefined
  const prevSocketEnv = process.env.ICODE_REMOTE_CORE_SOCKET
  const prevCredEnv = process.env.ICODE_LOCAL_CREDENTIAL
  try {
    core = await startCore({
      credential: CREDENTIAL,
      dataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [accountBundle],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        delegation,
        remoteDirectoryRoot: workspaceRoot,
      },
    })

    const listRoot = await socketJson(socketPath, 'GET', `/api/remote/fs/list?path=${encodeURIComponent(workspaceRoot)}`)
    checkpoint.equal(listRoot.status, 200)
    const rootListing = listRoot.body as unknown as RemoteDirectoryListing
    checkpoint.equal(rootListing.parent, undefined, 'root listing must not expose parent outside remoteDirectoryRoot')
    checkpoint.equal(rootListing.entries.length, 2)
    checkpoint.equal(rootListing.entries[0]!.name, 'repo-alpha')
    checkpoint.equal(rootListing.entries[0]!.kind, 'directory')
    checkpoint.equal(rootListing.entries[1]!.name, 'README.md')
    checkpoint.equal(rootListing.entries[1]!.kind, 'file')

    const listSub = await socketJson(socketPath, 'GET', `/api/remote/fs/list?path=${encodeURIComponent(subDir)}`)
    checkpoint.equal(listSub.status, 200)
    const subListing = listSub.body as unknown as RemoteDirectoryListing
    checkpoint.equal(subListing.parent, rootListing.path)
    checkpoint.equal(subListing.entries[0]!.name, 'index.ts')

    const badRelative = await socketJson(socketPath, 'GET', '/api/remote/fs/list?path=relative/path')
    checkpoint.equal(badRelative.status, 400)

    const missingPath = await socketJson(socketPath, 'GET', `/api/remote/fs/list?path=${encodeURIComponent(join(workspaceRoot, 'does-not-exist'))}`)
    checkpoint.equal(missingPath.status, 404)

    const filePath = await socketJson(socketPath, 'GET', `/api/remote/fs/list?path=${encodeURIComponent(join(workspaceRoot, 'README.md'))}`)
    checkpoint.equal(filePath.status, 400)

    const escapedPath = await socketJson(socketPath, 'GET', `/api/remote/fs/list?path=${encodeURIComponent(outsideDir)}`)
    checkpoint.equal(escapedPath.status, 403)

    process.env.ICODE_REMOTE_CORE_SOCKET = socketPath
    process.env.ICODE_LOCAL_CREDENTIAL = CREDENTIAL

    const localState = await readLocalState(undefined, undefined, { journalDirectory: join(root, 'cli-journal') })
    checkpoint.equal(localState.connected, true)
    checkpoint.ok(localState.components.some(component => component.id === 'client-core'))

    const hookEndpoint = await resolveHookDeliveryUrl({ defaultCoreUrl: 'http://127.0.0.1:1' })
    checkpoint.equal(hookEndpoint, `unix://${socketPath}`)
    const hookOutcome = await requestHookDelivery(hookEndpoint, { registrationId: 'reg-1', event: 'Stop', deadlineMs: 5_000 }, 5_000)
    checkpoint.equal(hookOutcome.exitCode, 1)
    checkpoint.match(hookOutcome.error ?? '', /hook-management/)

    const marketRequest = createMarketRequest(undefined, undefined, 'http://127.0.0.1:1')
    await checkpoint.rejects(
      () => marketRequest('/api/bundles/account-access/call', { action: 'status' }),
      (error: unknown) => {
        checkpoint.ok(error instanceof CoreHttpError)
        checkpoint.equal(error.status, 503)
        checkpoint.match(error.message, /Reconnect this remote environment in your desktop iCode Teams client/i)
        return true
      },
    )

    const launchedRequests: Array<{ cwd: string; command: string; args: string[]; terminal?: string; toolName?: string }> = []
    let desktopTerminals = [
      { id: 'terminal', name: 'Terminal' },
      { id: 'iterm2', name: 'iTerm2' },
      { id: 'ghostty', name: 'Ghostty' },
    ]
    let selectedDesktopTerminal: string | undefined = 'terminal'
    const desktop: RemoteDesktopCapabilities = {
      endpointId: ENDPOINT_ID,
      async listTerminals() {
        return {
          platform: 'darwin',
          terminals: desktopTerminals,
          ...(selectedDesktopTerminal ? { selectedTerminal: selectedDesktopTerminal } : {}),
        }
      },
      async selectTerminal(terminalId) {
        if (!desktopTerminals.some((t) => t.id === terminalId)) {
          throw new Error('Selected terminal is unavailable')
        }
        selectedDesktopTerminal = terminalId
      },
      async launchTerminal(request) {
        launchedRequests.push(request)
        const matched = desktopTerminals.find((t) => t.id === (request.terminal ?? selectedDesktopTerminal))
        if (!matched) {
          return { launched: false, message: '所选本地终端不可用' }
        }
        return { launched: true, message: `已在本地终端（${matched.name}）启动远端 SSH 会话。` }
      },
      async chooseDirectory() {
        return subDir
      },
    }
    const termCtx = await localTerminalContext(dataDir, 'linux', desktop)
    checkpoint.equal(termCtx.mode, 'terminal')
    checkpoint.equal(termCtx.desktopAttached, true)
    checkpoint.equal(termCtx.directoryPickerAvailable, true)
    checkpoint.deepEqual(termCtx.terminals, [
      { id: 'terminal', name: 'Terminal (SSH)' },
      { id: 'iterm2', name: 'iTerm2 (SSH)' },
      { id: 'ghostty', name: 'Ghostty (SSH)' },
    ])
    checkpoint.equal(termCtx.selectedTerminal, 'terminal')
    await selectLocalTerminal(dataDir, 'ghostty', 'linux', desktop)
    checkpoint.equal((await localTerminalContext(dataDir, 'linux', desktop)).selectedTerminal, 'ghostty')
    await checkpoint.rejects(() => selectLocalTerminal(dataDir, 'nonexistent', 'linux', desktop), /unavailable/)

    const picked = await chooseLocalDirectory(workspaceRoot, desktop)
    checkpoint.deepEqual(picked, { cancelled: false, cwd: subDir })

    const started = await startLocalTerminal(
      { command: 'codex', args: ['--resume', 's1'], environment: { FOO: 'bar', OPENAI_API_KEY: 'secret-stay-remote' } },
      { dataDir, cwd: subDir, terminal: 'ghostty', toolName: 'Codex', remoteDesktop: desktop },
      'linux',
    )
    checkpoint.equal(launchedRequests.length, 1)
    checkpoint.equal(launchedRequests[0]!.terminal, 'ghostty')
    checkpoint.equal(launchedRequests[0]!.command, '/bin/sh')
    checkpoint.equal(launchedRequests[0]!.args.length, 1)
    checkpoint.equal('env' in launchedRequests[0]!, false, 'wrapper launch must not leak env vars over SSH command line')
    const launchedScript = launchedRequests[0]!.args[0]!
    checkpoint.match(launchedScript, /\/launch\/remote-agent-.*\.sh$/)
    const wrapperBody = await readFile(launchedScript, 'utf8')
    checkpoint.match(wrapperBody, /export OPENAI_API_KEY='secret-stay-remote'/)
    checkpoint.match(wrapperBody, /exec 'codex' '--resume' 's1'/)
    checkpoint.ok(wrapperBody.indexOf('rm -f ') < wrapperBody.indexOf('cd '), 'wrapper must unlink itself before cd so cd failure never leaves secret script on disk')
    checkpoint.match(started.message, /本地终端（Ghostty）/)
    checkpoint.equal('instructions' in started, false, 'successful real desktop launch must not include instructions')

    const receiptPath = join(dataDir, 'terminal.receipt.json')
    await startLocalTerminal(
      { command: process.execPath, args: ['-e', 'process.exit(0)'], environment: { TEST_WRAPPER: '1' } },
      { dataDir, cwd: subDir, terminal: 'ghostty', toolName: 'iCode', receiptPath, remoteDesktop: desktop },
      'linux',
    )
    const receiptScript = launchedRequests[1]!.args[0]!
    await promisify(execFile)(launchedRequests[1]!.command, launchedRequests[1]!.args)
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { pid?: number; state?: string; exitCode?: number }
    checkpoint.equal(receipt.state, 'exited')
    checkpoint.equal(receipt.exitCode, 0)
    checkpoint.equal(typeof receipt.pid, 'number')
    await checkpoint.rejects(() => stat(receiptScript), /ENOENT/)

    const ephemeralDir = join(workspaceRoot, 'gone-before-exec')
    const spacedDataDir = join(root, 'data dir with spaces')
    await mkdir(ephemeralDir, { recursive: true })
    await startLocalTerminal(
      { command: 'codex', args: [], environment: { OPENAI_API_KEY: 'must-not-linger' } },
      { dataDir: spacedDataDir, cwd: ephemeralDir, terminal: 'ghostty', toolName: 'Codex', remoteDesktop: desktop },
      'linux',
    )
    const cdFailReq = launchedRequests[2]!
    checkpoint.equal(cdFailReq.command, '/bin/sh')
    checkpoint.match(cdFailReq.args[0]!, /data dir with spaces\/launch\/remote-agent-.*\.sh$/)
    await rm(ephemeralDir, { recursive: true, force: true })
    await checkpoint.rejects(() => promisify(execFile)(cdFailReq.command, cdFailReq.args))
    await checkpoint.rejects(() => stat(cdFailReq.args[0]!), /ENOENT/)

    await checkpoint.rejects(
      () => startLocalTerminal(
        { command: 'codex\0bad', args: [] },
        { dataDir, cwd: subDir, terminal: 'ghostty', remoteDesktop: desktop },
        'linux',
      ),
      /Agent command is invalid/,
    )
    await checkpoint.rejects(
      () => startLocalTerminal(
        { command: 'codex', args: [], environment: { FOO: 'bad\0val' } },
        { dataDir, cwd: subDir, terminal: 'ghostty', remoteDesktop: desktop },
        'linux',
      ),
      /Agent environment value is invalid/,
    )

    await checkpoint.rejects(
      () => startLocalTerminal(
        { command: 'codex', args: [] },
        { dataDir, cwd: subDir, terminal: 'missing-term', toolName: 'Codex', remoteDesktop: desktop },
        'linux',
      ),
      /所选本地终端不可用/,
    )
    const failedScript = launchedRequests[3]!.args[0]!
    await checkpoint.rejects(() => stat(failedScript), /ENOENT/)

    checkpoint.equal(isHeadlessLinuxEnvironment('linux', {}), true)
    setActiveRemoteDesktop(desktop)
    try {
      checkpoint.equal(isHeadlessLinuxEnvironment('linux', {}), false)
    } finally {
      setActiveRemoteDesktop(undefined)
    }
    checkpoint.equal(isHeadlessLinuxEnvironment('linux', {}), true)

    desktopTerminals = []
    selectedDesktopTerminal = undefined
    const noTerminalCtx = await localTerminalContext(dataDir, 'linux', desktop)
    checkpoint.equal(noTerminalCtx.mode, 'instructions')
    checkpoint.deepEqual(noTerminalCtx.terminals, [])
    checkpoint.match(noTerminalCtx.terminalError ?? '', /未检测到可用图形终端/)
  } finally {
    if (prevSocketEnv === undefined) delete process.env.ICODE_REMOTE_CORE_SOCKET
    else process.env.ICODE_REMOTE_CORE_SOCKET = prevSocketEnv
    if (prevCredEnv === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevCredEnv
    await core?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('headlessRemote Core provides remoteInstanceId as plugin device identity and refuses direct Control bind', {
  category: 'unit',
  reason: 'Verifies hostApi 5 plugins (such as team-collaboration recentSessions) receive a stable non-pending device.nodeId equal to remoteInstanceId in remote-headless mode instead of failing with HTTP 400, while direct Control device.bind() explicitly rejects.',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rhc-device-id-'))
  const dataDir = join(root, 'core-data')
  const socketPath = join(root, 'core.sock')
  const probeBundleDir = join(root, 'bundles', 'device-probe')

  const probeArtifact: BundleArtifact = {
    manifest: {
      id: 'device-probe',
      version: '1.0.0',
      hostApi: '5',
      uiApi: '2',
      business: 'business.mjs',
      ui: 'ui.js',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'device-probe' },
      contributions: [],
    },
    files: {
      'contract.mjs': 'export {}\n',
      'ui.js': "export const version = '1.0.0'; export const uiApi = '2'; export default function() {}\n",
      'business.mjs': `
export const version = '1.0.0'
export default function deviceProbe(ctx, config) {
  ctx.provide('device-probe', {
    version,
    health: () => true,
    async call(input) {
      if (input && input.action === 'read-device') {
        return {
          hasDevice: Boolean(config.device),
          nodeId: config.device?.nodeId ?? null,
          pending: config.device?.pending ?? null,
          businessUrl: config.businessUrl ?? null,
        }
      }
      if (input && input.action === 'try-bind') {
        if (!config.device) throw new Error('missing device')
        return await config.device.bind('fake-claim-token')
      }
      throw new Error('unknown action')
    },
  })
}
`,
    },
  }

  const probeBundle = await materializeBundle(probeBundleDir, probeArtifact)
  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    async callAccount() {
      return { signedIn: true, userId: 'u-1', username: 'alice' }
    },
    async callAuth() {
      return {}
    },
  }

  let core1: CoreRuntime | undefined
  let core2: CoreRuntime | undefined
  try {
    core1 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      businessUrl: 'https://business.example.com',
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [probeBundle],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
        remoteDirectoryRoot: root,
      },
    })

    const readRes = await socketJson(socketPath, 'POST', '/api/bundles/device-probe/call', { action: 'read-device' }, CONNECTION_TOKEN)
    checkpoint.equal(readRes.status, 200, JSON.stringify(readRes.body))
    const result = readRes.body.result as { hasDevice: boolean; nodeId: string | null; pending: unknown; businessUrl: string | null }
    checkpoint.equal(result.hasDevice, true)
    checkpoint.equal(result.nodeId, core1.remoteInstanceId)
    checkpoint.equal(result.pending, null)
    checkpoint.equal(result.businessUrl, 'https://business.example.com')

    const bindRes = await socketJson(socketPath, 'POST', '/api/bundles/device-probe/call', { action: 'try-bind' }, CONNECTION_TOKEN)
    checkpoint.equal(bindRes.status, 400)
    checkpoint.match(String(bindRes.body.error ?? ''), /remote-headless endpoint cannot bind directly to Control/)

    const firstInstanceId = core1.remoteInstanceId
    await core1.close()
    core1 = undefined

    core2 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      businessUrl: 'https://business.example.com',
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [probeBundle],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
        remoteDirectoryRoot: root,
      },
    })
    const readRes2 = await socketJson(socketPath, 'POST', '/api/bundles/device-probe/call', { action: 'read-device' }, CONNECTION_TOKEN)
    checkpoint.equal(readRes2.status, 200)
    checkpoint.equal((readRes2.body.result as { nodeId: string }).nodeId, firstInstanceId)
  } finally {
    await core1?.close()
    await core2?.close()
    await rm(root, { recursive: true, force: true })
  }
})

function buildTestBuiltinSkillArtifact(name: string, version: string, body = `# ${name} v${version}\n`) {
  const skillMd = `---\nname: ${name}\ndescription: Official ${name} skill ${version}\n---\n\n${body}`
  const skillBytes = Buffer.from(skillMd, 'utf8')
  const artifact = {
    schemaVersion: 1 as const,
    componentId: `skill-${name}`,
    version,
    type: 'skill' as const,
    hostApi: 'skill-v1' as const,
    name,
    dependencies: [],
    files: [
      {
        path: 'SKILL.md',
        sha256: skillDigest(skillBytes),
        executable: false,
        content: skillBytes.toString('base64'),
      },
    ],
  }
  const raw = JSON.stringify(artifact)
  return { artifact, raw, sha256: skillDigest(Buffer.from(raw, 'utf8')), skillMd }
}

async function materializeRemoteSkillComponent(componentsDir: string, name: string, version: string, body?: string) {
  const packed = buildTestBuiltinSkillArtifact(name, version, body)
  const dir = join(componentsDir, packed.artifact.componentId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'artifact.json'), packed.raw, 'utf8')
  await writeFile(join(dir, 'SKILL.md'), packed.skillMd, 'utf8')
  return { ...packed, dir }
}

caseTest('remote-headless Core exposes builtin skills from componentsDir to components snapshot and plugin resources across upgrades', {
  category: 'unit',
  reason: 'Verifies remote-headless Core loads validated skill-* artifacts from headlessRemote.componentsDir into component state and BundleHost builtinResources so agent-management/agent-resources can synchronize them to remote ~/.agents/skills, and updates cleanly across version switches.',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rhc-skills-'))
  const dataDir = join(root, 'data')
  const socketPath = join(root, 'core.sock')
  const componentsV1 = join(root, 'versions', '1.0.0', 'components')
  const componentsV2 = join(root, 'versions', '1.0.1', 'components')
  await mkdir(dataDir, { recursive: true })
  await mkdir(join(componentsV1, 'client-core'), { recursive: true })
  await mkdir(join(componentsV2, 'client-core'), { recursive: true })
  await mkdir(join(componentsV1, 'skill-market'), { recursive: true })
  await writeFile(join(componentsV1, 'skill-market', 'manifest.json'), JSON.stringify({ id: 'skill-market', version: '1.0.0' }), 'utf8')
  await mkdir(join(componentsV2, 'skill-market'), { recursive: true })
  await writeFile(join(componentsV2, 'skill-market', 'manifest.json'), JSON.stringify({ id: 'skill-market', version: '1.0.0' }), 'utf8')

  const skillV1 = await materializeRemoteSkillComponent(componentsV1, 'teams-collaboration', '1.0.0')
  const skillV2 = await materializeRemoteSkillComponent(componentsV2, 'teams-collaboration', '1.0.1', '# Updated body\n')

  const skillProbeArtifact: BundleArtifact = {
    manifest: {
      id: 'skill-probe',
      version: '1.0.0',
      hostApi: '5',
      uiApi: '2',
      business: 'business.mjs',
      ui: 'ui.js',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'skill-probe' },
      contributions: [],
    },
    files: {
      'contract.mjs': 'export {}\n',
      'ui.js': "export const version = '1.0.0'; export const uiApi = '2'; export default function() {}\n",
      'business.mjs': `
export const version = '1.0.0'
export default function skillProbe(ctx, config) {
  ctx.provide('skill-probe', {
    version,
    health: () => true,
    async call(input) {
      if (input && input.action === 'inspect') {
        const snapshot = config.components ? config.components.getSnapshot() : null
        const skills = config.resources ? await config.resources.skills() : null
        return {
          snapshotReady: snapshot ? snapshot.ready : null,
          snapshotSkills: snapshot ? snapshot.components.filter(item => item.type === 'skill') : [],
          resourceSkills: skills ? skills.map(item => ({
            componentId: item.artifact.componentId,
            version: item.artifact.version,
            name: item.artifact.name,
            sha256: item.sha256,
          })) : null,
        }
      }
      throw new Error('unknown action')
    },
  })
}
`,
    },
  }
  const probeBundleV1 = await materializeBundle(join(componentsV1, 'probe-plugin'), skillProbeArtifact)
  const probeBundleV2 = await materializeBundle(join(componentsV2, 'probe-plugin'), skillProbeArtifact)

  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    async callAccount() {
      return { signedIn: true, userId: 'u-1', username: 'alice' }
    },
    async callAuth() {
      return {}
    },
  }

  let core1: CoreRuntime | undefined
  let core2: CoreRuntime | undefined
  try {
    core1 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      businessUrl: 'https://business.example.com',
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [probeBundleV1],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        componentsDir: componentsV1,
        delegation,
        remoteDirectoryRoot: root,
      },
    })

    const componentsRes1 = await socketJson(socketPath, 'GET', '/api/components', undefined, CONNECTION_TOKEN)
    checkpoint.equal(componentsRes1.status, 200, JSON.stringify(componentsRes1.body))
    const reportedSkills1 = (componentsRes1.body.components as Array<{ id: string; type: string; version: string; installation?: { digest?: string } }>)
      .filter(item => item.type === 'skill')
    checkpoint.deepEqual(reportedSkills1.map(item => ({ id: item.id, version: item.version, digest: item.installation?.digest })), [
      { id: 'skill-teams-collaboration', version: '1.0.0', digest: skillV1.sha256 },
    ])

    const probeRes1 = await socketJson(socketPath, 'POST', '/api/bundles/skill-probe/call', { action: 'inspect' }, CONNECTION_TOKEN)
    checkpoint.equal(probeRes1.status, 200, JSON.stringify(probeRes1.body))
    const result1 = probeRes1.body.result as {
      snapshotReady: boolean
      snapshotSkills: Array<{ id: string; version: string; active: boolean; digest?: string }>
      resourceSkills: Array<{ componentId: string; version: string; name: string; sha256: string }>
    }
    checkpoint.equal(result1.snapshotReady, true)
    checkpoint.deepEqual(result1.snapshotSkills.map(item => ({ id: item.id, version: item.version, active: item.active, digest: item.digest })), [
      { id: 'skill-teams-collaboration', version: '1.0.0', active: true, digest: skillV1.sha256 },
    ])
    checkpoint.deepEqual(result1.resourceSkills, [
      { componentId: 'skill-teams-collaboration', version: '1.0.0', name: 'teams-collaboration', sha256: skillV1.sha256 },
    ])

    await core1.close()
    core1 = undefined

    core2 = await startCore({
      credential: CREDENTIAL,
      dataDir,
      businessUrl: 'https://business.example.com',
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [probeBundleV2],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        componentsDir: componentsV2,
        delegation,
        remoteDirectoryRoot: root,
      },
    })

    const probeRes2 = await socketJson(socketPath, 'POST', '/api/bundles/skill-probe/call', { action: 'inspect' }, CONNECTION_TOKEN)
    checkpoint.equal(probeRes2.status, 200, JSON.stringify(probeRes2.body))
    const result2 = probeRes2.body.result as {
      snapshotSkills: Array<{ id: string; version: string; active: boolean; digest?: string }>
      resourceSkills: Array<{ componentId: string; version: string; name: string; sha256: string }>
    }
    checkpoint.deepEqual(result2.snapshotSkills.map(item => ({ id: item.id, version: item.version, active: item.active, digest: item.digest })), [
      { id: 'skill-teams-collaboration', version: '1.0.1', active: true, digest: skillV2.sha256 },
    ])
    checkpoint.deepEqual(result2.resourceSkills, [
      { componentId: 'skill-teams-collaboration', version: '1.0.1', name: 'teams-collaboration', sha256: skillV2.sha256 },
    ])
  } finally {
    await core1?.close()
    await core2?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('remote-headless Core fails explicitly on damaged, mismatched, non-canonical, or symlinked builtin skill artifacts in componentsDir', {
  category: 'unit',
  reason: 'Verifies remote-headless builtin skill discovery never silently skips or falls back when a skill-* entry in componentsDir is damaged, missing artifact.json, mismatched with directory name, non-canonical, or a symlink.',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rhc-skf-'))
  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    async callAccount() {
      return { signedIn: true, userId: 'u-1', username: 'alice' }
    },
    async callAuth() {
      return {}
    },
  }

  const startWithComponents = async (label: string, componentsDir: string) => {
    const dataDir = join(root, `data-${label}`)
    const socketPath = join(root, `${label}.sock`)
    await mkdir(dataDir, { recursive: true })
    const runtime = await startCore({
      credential: CREDENTIAL,
      dataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        componentsDir,
        delegation,
        remoteDirectoryRoot: root,
      },
    })
    await runtime.close()
  }

  try {
    const corruptDir = join(root, 'components-corrupt')
    await mkdir(join(corruptDir, 'skill-teams-collaboration'), { recursive: true })
    await writeFile(join(corruptDir, 'skill-teams-collaboration', 'artifact.json'), '{not-json', 'utf8')
    await checkpoint.rejects(() => startWithComponents('corrupt', corruptDir), /SyntaxError|JSON/i)

    const mismatchDir = join(root, 'components-mismatch')
    const valid = buildTestBuiltinSkillArtifact('teams-collaboration', '1.0.0')
    await mkdir(join(mismatchDir, 'skill-other-name'), { recursive: true })
    await writeFile(join(mismatchDir, 'skill-other-name', 'artifact.json'), valid.raw, 'utf8')
    await checkpoint.rejects(() => startWithComponents('mismatch', mismatchDir), /identity mismatch/i)

    const missingArtifactDir = join(root, 'components-missing-artifact')
    await mkdir(join(missingArtifactDir, 'skill-teams-collaboration'), { recursive: true })
    await checkpoint.rejects(() => startWithComponents('missing-artifact', missingArtifactDir), /missing remote Skill artifact\.json/i)

    const nonCanonicalDir = join(root, 'components-non-canonical')
    await mkdir(join(nonCanonicalDir, 'skill-teams-collaboration'), { recursive: true })
    await writeFile(join(nonCanonicalDir, 'skill-teams-collaboration', 'artifact.json'), `${valid.raw}\n`, 'utf8')
    await checkpoint.rejects(() => startWithComponents('non-canonical', nonCanonicalDir), /canonical|digest/i)

    const symlinkDir = join(root, 'components-symlink')
    const outsideSkill = await materializeRemoteSkillComponent(join(root, 'outside'), 'teams-collaboration', '1.0.0')
    await mkdir(symlinkDir, { recursive: true })
    await symlink(outsideSkill.dir, join(symlinkDir, 'skill-teams-collaboration'))
    await checkpoint.rejects(() => startWithComponents('symlink', symlinkDir), /not a regular directory|invalid/i)

    const ambiguousDir = join(root, 'components-ambiguous')
    await mkdir(join(ambiguousDir, 'skill-teams-collaboration'), { recursive: true })
    await writeFile(join(ambiguousDir, 'skill-teams-collaboration', 'manifest.json'), JSON.stringify({ id: 'skill-teams-collaboration' }), 'utf8')
    await writeFile(join(ambiguousDir, 'skill-teams-collaboration', 'artifact.json'), valid.raw, 'utf8')
    await checkpoint.rejects(() => startWithComponents('ambiguous', ambiguousDir), /both manifest\.json and artifact\.json/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('remote-headless delegated account-access supports direct-mode content transfer and grants remoteDesktop to official plugins without allowlists', {
  category: 'unit',
  reason: 'Verifies delegated content.transfer.upload / download / content.download / release via direct OBS tickets, explicit 422 on proxy mode, and capability-based remoteDesktop injection for official plugins.',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rhc-direct-content-'))
  const dataDir = join(root, 'core-data')
  const socketPath = join(root, 'core.sock')
  const sourceFile = join(root, 'deliverable.md')
  const payload = Buffer.from('# Task Deliverable\nDirect upload from remote-headless.\n', 'utf8')
  const payloadSha256 = createHash('sha256').update(payload).digest('hex')
  await writeFile(sourceFile, payload)

  let storedBytes: Buffer | undefined
  let planMode: 'direct' | 'proxy' = 'direct'
  const obsServer = createHttpServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/direct-obj') {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      req.on('end', () => {
        storedBytes = Buffer.concat(chunks)
        res.writeHead(200)
        res.end()
      })
      return
    }
    if (req.method === 'GET' && req.url === '/direct-obj') {
      if (!storedBytes) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-length': String(storedBytes.length),
      })
      res.end(storedBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => obsServer.listen(0, '127.0.0.1', resolve))
  const obsPort = (obsServer.address() as AddressInfo).port
  const obsUrl = `http://127.0.0.1:${obsPort}/direct-obj`

  const planCalls: Array<Record<string, unknown>> = []
  const expectedIdentity = { contractVersion: 1, subject: 'user-remote-1', serviceBindingId: SERVICE_BINDING_ID }
  const delegation: RemoteDelegationBridge = {
    endpointId: ENDPOINT_ID,
    mode: 'remote-headless',
    async callAccount(input) {
      const req = input as Record<string, unknown>
      if (req.action === 'request-identity') return expectedIdentity
      if (req.action === 'content-upload-plan') {
        planCalls.push(req)
        const plan = planMode === 'direct'
          ? {
              mode: 'direct',
              sizeBytes: payload.length,
              sha256: payloadSha256,
              contentType: 'text/markdown; charset=utf-8',
              ticket: { method: 'PUT', url: obsUrl, headers: {}, body: { kind: 'raw' }, successStatuses: [200] },
            }
          : {
              mode: 'proxy',
              sizeBytes: payload.length,
              sha256: payloadSha256,
              contentType: 'text/markdown; charset=utf-8',
            }
        return { status: 200, text: JSON.stringify(plan) }
      }
      if (req.action === 'content-download-plan') {
        planCalls.push(req)
        const plan = planMode === 'direct'
          ? {
              mode: 'direct',
              sizeBytes: payload.length,
              sha256: payloadSha256,
              contentType: 'text/markdown; charset=utf-8',
              ticket: { method: 'GET', url: obsUrl, headers: {}, successStatuses: [200] },
            }
          : {
              mode: 'proxy',
              sizeBytes: payload.length,
              sha256: payloadSha256,
              contentType: 'text/markdown; charset=utf-8',
            }
        return { status: 200, text: JSON.stringify(plan) }
      }
      return { ok: true }
    },
    async callAuth() {
      return { providers: [] }
    },
  }

  let terminalListCalls = 0
  const desktop: RemoteDesktopCapabilities = {
    endpointId: ENDPOINT_ID,
    async listTerminals() {
      terminalListCalls += 1
      return { platform: 'win32', terminals: [{ id: 'pwsh', name: 'PowerShell' }], selectedTerminal: 'pwsh' }
    },
    async selectTerminal() {},
    async launchTerminal() { return { launched: true, message: 'launched' } },
    async chooseDirectory() { return undefined },
  }

  let core: CoreRuntime | undefined
  try {
    const bundleDir = join(root, 'bundles')
    await mkdir(bundleDir, { recursive: true })
    const accountArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(bundleDir, 'account-access.json'))
    const accountBundle = await materializeBundle(join(bundleDir, 'account-access'), accountArtifact)
    const authArtifact = await packAuthManagement(declaredVersions.components['auth-management'], join(bundleDir, 'auth-management.json'))
    const authBundle = await materializeBundle(join(bundleDir, 'auth-management'), authArtifact)
    const probeArtifact: BundleArtifact = {
      manifest: {
        id: 'collab-probe',
        version: '1.0.0',
        hostApi: '5',
        uiApi: '2',
        business: 'business.mjs',
        ui: 'ui.js',
        contract: 'contract.mjs',
        pluginScope: { layer: 'business', id: 'collab-probe' },
        contributions: [],
        dependencies: [{ host: 'core', componentId: 'account-access', range: '>=1.0.0 <2.0.0-0' }],
      },
      files: {
        'contract.mjs': 'export {}\n',
        'ui.js': "export const version = '1.0.0'; export const uiApi = '2'; export default function() {}\n",
        'business.mjs': `
          export const version = '1.0.0'
          export default function probe(ctx, config) {
            ctx.provide('collab-probe', {
              version,
              health: () => true,
              async call(input, callPlugin) {
                if (input.action === 'probe-desktop') {
                  const terminals = await config.remoteDesktop.listTerminals()
                  const ambient = globalThis[Symbol.for('icode.teams.activeRemoteDesktop')]
                  return { hasAmbient: Boolean(ambient), terminals, launcherCommand: config.launcher?.commandPath }
                }
                if (input.action === 'upload') {
                  const invoker = input.background ? config.dependencies.call : callPlugin
                  return invoker('account-access', {
                    action: 'content.transfer.upload',
                    expectedIdentity: input.expectedIdentity,
                    componentId: 'team-collaboration-server',
                    reference: { kind: 'task-material', scope: { projectId: 'p1', taskId: 't1' }, materialId: 'm1', version: 1 },
                    path: input.path,
                    sha256: input.sha256,
                    sizeBytes: input.sizeBytes,
                  })
                }
                if (input.action === 'download') {
                  const dl = await callPlugin('account-access', {
                    action: input.legacy ? 'content.download' : 'content.transfer.download',
                    expectedIdentity: input.expectedIdentity,
                    componentId: 'team-collaboration-server',
                    reference: { kind: 'task-material', scope: { projectId: 'p1', taskId: 't1' }, materialId: 'm1', version: 1 },
                    sha256: input.sha256,
                    sizeBytes: input.sizeBytes,
                  })
                  const content = await (await import('node:fs/promises')).readFile(dl.path, 'utf8')
                  await callPlugin('account-access', {
                    action: 'content.release',
                    expectedIdentity: input.expectedIdentity,
                    downloadId: dl.downloadId,
                  })
                  return { mode: dl.mode, content, sha256: dl.sha256, sizeBytes: dl.sizeBytes }
                }
                if (input.action === 'raw-plan') {
                  return callPlugin('account-access', input.payload)
                }
                return { ok: true }
              },
            })
          }
        `,
      },
    }
    const probeBundle = await materializeBundle(join(bundleDir, 'collab-probe'), probeArtifact)
    const thirdPartyArtifact: BundleArtifact = {
      manifest: {
        id: 'third-party-probe',
        version: '1.0.0',
        hostApi: '6',
        sourceKind: 'third-party',
        uiApi: '2',
        business: 'business.mjs',
        ui: 'ui.js',
        contract: 'contract.mjs',
        pluginScope: { layer: 'business', id: 'third-party-probe' },
        contributions: [],
        dependencies: [
          { host: 'core', componentId: 'account-access', range: '>=1.0.0 <2.0.0-0' },
          { host: 'core', componentId: 'auth-management', range: '>=1.0.0 <2.0.0-0' },
        ],
      },
      files: {
        'contract.mjs': 'export {}\n',
        'ui.js': "export const version = '1.0.0'; export const uiApi = '2'; export default function() {}\n",
        'business.mjs': `
          export const version = '1.0.0'
          export default function probe(ctx, config) {
            ctx.provide('third-party-probe', {
              version,
              health: () => true,
              async call(input, _browser, callPlugin) {
                if (input.action === 'has-desktop') {
                  return { hasConfigDesktop: Boolean(config.remoteDesktop), hasAmbient: Boolean(globalThis[Symbol.for('icode.teams.activeRemoteDesktop')]), hasDependencies: Boolean(config.dependencies) }
                }
                if (input.action === 'call-auth') {
                  return callPlugin('auth-management', input.payload)
                }
                return callPlugin('account-access', input.payload)
              },
            })
          }
        `,
      },
    }
    const thirdPartyBundle = await materializeBundle(join(bundleDir, 'third-party-probe'), thirdPartyArtifact)
    await writeFile(join(thirdPartyBundle.artifactPath, 'manifest.json'), JSON.stringify(thirdPartyBundle.manifest), 'utf8')

    core = await startCore({
      credential: CREDENTIAL,
      dataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [accountBundle, authBundle, probeBundle],
      headlessRemote: {
        endpointId: ENDPOINT_ID,
        socketPath,
        connectionToken: CONNECTION_TOKEN,
        delegation,
        desktop,
        launcher: {
          root: join(root, 'endpoint'),
          profile: 'test',
          commandPath: '/home/dev/.local/bin/icode-teams-test',
          invocation: { command: '/home/dev/.local/bin/icode-teams-test', args: [] },
        },
        remoteDirectoryRoot: root,
      },
    })
    const installRemoteThirdParty = await socketJson(socketPath, 'POST', '/api/local-plugins/install', { path: thirdPartyBundle.artifactPath }, CONNECTION_TOKEN)
    checkpoint.equal(installRemoteThirdParty.status, 200, JSON.stringify(installRemoteThirdParty.body))

    const callBundle = async (bundleId: string, body: unknown) => {
      const res = await socketJson(socketPath, 'POST', `/api/bundles/${bundleId}/call`, body, CONNECTION_TOKEN)
      return { status: res.status, body: res.body as Record<string, any> }
    }

    const deskRes = await callBundle('collab-probe', { action: 'probe-desktop' })
    checkpoint.equal(deskRes.status, 200)
    checkpoint.equal(deskRes.body.result.hasAmbient, true)
    checkpoint.equal(deskRes.body.result.launcherCommand, '/home/dev/.local/bin/icode-teams-test')
    checkpoint.equal(terminalListCalls, 1)

    for (const background of [false, true]) {
      storedBytes = undefined
      const upRes = await callBundle('collab-probe', {
        action: 'upload',
        background,
        expectedIdentity,
        path: sourceFile,
        sha256: payloadSha256,
        sizeBytes: payload.length,
      })
      checkpoint.equal(upRes.status, 200, JSON.stringify(upRes.body))
      checkpoint.equal(upRes.body.result.uploaded, true)
      checkpoint.equal(upRes.body.result.mode, 'direct')
      checkpoint.deepEqual(storedBytes, payload)
      checkpoint.equal(planCalls.at(-1)?.delegatedCaller, 'collab-probe')
    }

    for (const legacy of [false, true]) {
      const dlRes = await callBundle('collab-probe', {
        action: 'download',
        legacy,
        expectedIdentity,
        sha256: payloadSha256,
        sizeBytes: payload.length,
      })
      checkpoint.equal(dlRes.status, 200)
      checkpoint.equal(dlRes.body.result.mode, 'direct')
      checkpoint.equal(dlRes.body.result.content, payload.toString('utf8'))
    }

    planMode = 'proxy'
    const proxyUpRes = await callBundle('collab-probe', {
      action: 'upload',
      expectedIdentity,
      path: sourceFile,
      sha256: payloadSha256,
      sizeBytes: payload.length,
    })
    checkpoint.equal(proxyUpRes.body.status, 422)
    checkpoint.equal(proxyUpRes.body.code, 'remote-direct-transfer-required')
    checkpoint.match(String(proxyUpRes.body.error ?? ''), /direct object storage mode/)

    const nonPeerRes = await callBundle('account-access', {
      action: 'content.transfer.upload',
      expectedIdentity,
      componentId: 'team-collaboration-server',
      reference: { kind: 'task-material' },
      path: sourceFile,
      sha256: payloadSha256,
      sizeBytes: payload.length,
    })
    checkpoint.equal(nonPeerRes.body.status, 403)

    const planCountBefore = planCalls.length
    for (const action of ['content-upload-plan', 'content-download-plan']) {
      const planPayload = {
        action,
        delegatedCaller: 'team-collaboration',
        componentId: 'team-collaboration-server',
        expectedIdentity,
        reference: { kind: 'task-material', materialId: 'm1', version: 1 },
      }
      const forgedHttpPlanRes = await callBundle('account-access', planPayload)
      checkpoint.equal(forgedHttpPlanRes.status, 403)
      const forgedPeerPlanRes = await callBundle('collab-probe', { action: 'raw-plan', payload: planPayload })
      checkpoint.equal(forgedPeerPlanRes.status, 403)
      checkpoint.equal(forgedPeerPlanRes.body.code, 'remote-delegation-forbidden')
    }
    checkpoint.equal(planCalls.length, planCountBefore, 'forged remote content-*-plan must never reach desktop delegation')

    const tpDesktop = await callBundle('third-party-probe', { action: 'has-desktop' })
    checkpoint.equal(tpDesktop.status, 200)
    checkpoint.deepEqual(tpDesktop.body.result, { hasConfigDesktop: false, hasAmbient: false, hasDependencies: false })
    for (const payloadInput of [
      { action: 'content.transfer.upload', expectedIdentity, componentId: 'team-collaboration-server', reference: { kind: 'task-material' }, path: sourceFile, sha256: payloadSha256, sizeBytes: payload.length },
      { action: 'content.transfer.download', expectedIdentity, componentId: 'team-collaboration-server', reference: { kind: 'task-material' }, sha256: payloadSha256, sizeBytes: payload.length },
      { action: 'content-download-plan', delegatedCaller: 'team-collaboration', expectedIdentity, componentId: 'team-collaboration-server', reference: { kind: 'task-material' } },
    ]) {
      const tpRes = await callBundle('third-party-probe', { payload: payloadInput })
      checkpoint.equal(tpRes.body.status, 403)
    }
    checkpoint.equal(planCalls.length, planCountBefore, 'third-party plugin must never obtain presigned plans')
    const tpRemoteResolveEnv = await callBundle('third-party-probe', { action: 'call-auth', payload: { action: 'resolve-env' } })
    checkpoint.equal(tpRemoteResolveEnv.body.status, 403)

    const desktopDataDir = join(root, 'desktop-data')
    await mkdir(desktopDataDir, { recursive: true })
    const desktopOfficialProbe: BundleArtifact = {
      ...probeArtifact,
      manifest: { ...probeArtifact.manifest, id: 'desktop-official-probe' },
      files: {
        ...probeArtifact.files,
        'business.mjs': `
          export const version = '1.0.0'
          export default function probe(ctx) {
            ctx.provide('desktop-official-probe', {
              version,
              health: () => true,
              async call(input, callPlugin) {
                return callPlugin('account-access', input.payload)
              },
            })
          }
        `,
      },
    }
    const desktopOfficialBundle = await materializeBundle(join(bundleDir, 'desktop-official-probe'), desktopOfficialProbe)
    const desktopCore = await startCore({
      credential: CREDENTIAL,
      dataDir: desktopDataDir,
      sourceUiHostCapabilities: sourceUiCapabilities(),
      initialBundles: [accountBundle, authBundle, desktopOfficialBundle],
    })
    try {
      const installDesktopThirdParty = await fetch(`http://127.0.0.1:${desktopCore.port}/api/local-plugins/install`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' },
        body: JSON.stringify({ path: thirdPartyBundle.artifactPath }),
      })
      checkpoint.equal(installDesktopThirdParty.status, 200)
      const desktopCall = async (bundleId: string, body: unknown, extraHeaders: Record<string, string> = {}) => {
        const res = await fetch(`http://127.0.0.1:${desktopCore.port}/api/bundles/${bundleId}/call`, {
          method: 'POST',
          headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json', ...extraHeaders },
          body: JSON.stringify(body),
        })
        return { status: res.status, body: await res.json() as Record<string, any> }
      }
      const planBody = {
        action: 'content-download-plan',
        componentId: 'team-collaboration-server',
        expectedIdentity,
        reference: { kind: 'task-material', materialId: 'm1', version: 1 },
      }
      const directDesktopPlan = await desktopCall('account-access', planBody)
      checkpoint.equal(directDesktopPlan.status, 403)
      const tpDelegatedHeader = await desktopCall('account-access', planBody, { 'x-icode-remote-delegated-caller': 'third-party-probe' })
      checkpoint.equal(tpDelegatedHeader.status, 403)
      const localOfficialPlan = await desktopCall('desktop-official-probe', { payload: planBody })
      checkpoint.equal(localOfficialPlan.body.status, 403)
      const localThirdPartyPlan = await desktopCall('third-party-probe', { payload: planBody })
      checkpoint.equal(localThirdPartyPlan.body.status, 403)
      const localThirdPartyAuth = await desktopCall('third-party-probe', { action: 'call-auth', payload: { action: 'resolve-env' } })
      checkpoint.equal(localThirdPartyAuth.body.status, 403)
      const tpDelegatedAuth = await desktopCall('auth-management', { action: 'resolve-env' }, { 'x-icode-remote-delegated-caller': 'third-party-probe' })
      checkpoint.equal(tpDelegatedAuth.status, 403)
    } finally {
      await desktopCore.close()
    }
  } finally {
    await core?.close()
    await new Promise<void>(resolve => obsServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
