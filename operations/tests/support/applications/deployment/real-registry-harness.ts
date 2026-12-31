// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runServer } from 'verdaccio'
import { createTarArchive } from '../../../../../framework/shared/archive/safe-tar.js'
import { commitNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { pluginPackageVersion, pluginPayload, pluginRelease, type PluginPublisher } from '../../../../../engineering/release/src/private-plugins.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { buildOfflineRegistryConfig } from '../../../../applications/deployment/install/server/offline/registry-entrypoint.mjs'

const execFileAsync = promisify(execFile)

export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

async function listenVerdaccio(config: object, selfPath: string): Promise<{ server: HttpServer; baseUrl: string; port: number }> {
  const server: HttpServer = await runServer({ ...config, self_path: selfPath })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('verdaccio did not bind a TCP port')
  return { server, baseUrl: `http://127.0.0.1:${address.port}/`, port: address.port }
}

async function seedBcryptUsers(path: string, users: Record<string, string>): Promise<void> {
  const requirePlugin = createRequire(createRequire(import.meta.url).resolve('verdaccio-htpasswd'))
  const { generateHtpasswdLine } = requirePlugin('./utils')
  let body = ''
  for (const [username, password] of Object.entries(users)) {
    body += await generateHtpasswdLine(username, password, { algorithm: 'bcrypt' })
  }
  await writeFile(path, body, { mode: 0o600, flag: 'wx' })
}

async function loginVerdaccioUser(baseUrl: string, username: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}-/user/org.couchdb.user:${username}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: basicAuthHeader(username, password) },
    body: JSON.stringify({ name: username, password, email: `${username}@example.test` }),
  })
  const body = await response.json() as { token?: string }
  if (!response.ok || !body.token) {
    throw new Error(`verdaccio login failed for ${username} (${response.status})`)
  }
  return body.token
}

export async function publishDirectPackageToVerdaccio(
  baseUrl: string,
  authHeader: string,
  pkgName: string,
  version: string,
  tgzBytes: Buffer,
  extraVersionFields: Record<string, unknown> = {},
): Promise<void> {
  const shortName = pkgName.includes('/') ? pkgName.split('/')[1]! : pkgName
  const filename = `${shortName}-${version}.tgz`
  const integrity = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`
  const shasum = createHash('sha1').update(tgzBytes).digest('hex')
  const response = await fetch(`${baseUrl}${encodeURIComponent(pkgName)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    body: JSON.stringify({
      _id: pkgName,
      name: pkgName,
      'dist-tags': { latest: version },
      versions: {
        [version]: {
          name: pkgName,
          version,
          ...extraVersionFields,
          dist: { integrity, shasum, tarball: `${baseUrl}${pkgName}/-/${filename}` },
        },
      },
      _attachments: {
        [filename]: {
          content_type: 'application/octet-stream',
          data: tgzBytes.toString('base64'),
          length: tgzBytes.length,
        },
      },
    }),
  })
  if (!response.ok) {
    throw new Error(`direct publish ${pkgName}@${version} failed (${response.status}): ${await response.text()}`)
  }
}

export interface RealOfflineVerdaccioHandle {
  server: HttpServer
  baseUrl: string
  token: string
  tokenFile: string
  close(): Promise<void>
}

export async function startRealOfflineVerdaccio(
  workDir: string,
  options: {
    repoRoot?: string
    username?: string
    password?: string
    allowAnonymousPrivateRead?: boolean
  } = {},
): Promise<RealOfflineVerdaccioHandle> {
  const repoRoot = resolve(options.repoRoot ?? '.')
  const dataDir = join(workDir, 'data')
  await mkdir(join(dataDir, 'storage'), { recursive: true })
  const htpasswdPath = join(dataDir, 'htpasswd')
  const username = options.username ?? 'offline-publisher'
  const password = options.password ?? 'offline-pass-123'
  await seedBcryptUsers(htpasswdPath, { [username]: password })
  const built = buildOfflineRegistryConfig({
    dataDir,
    pluginsDir: resolve(repoRoot, 'engineering/release/registry/plugins'),
    htpasswdPath,
    listen: '127.0.0.1:4873',
    publicUrl: 'http://127.0.0.1:4873/',
    logLevel: 'error',
  })
  if (options.allowAnonymousPrivateRead) {
    built.config.packages['@teams-private-*/*'] = { access: '$all', publish: '$authenticated', unpublish: [] }
  }
  const { server, baseUrl } = await listenVerdaccio(built.config, join(dataDir, 'config.yaml'))
  try {
    const token = await loginVerdaccioUser(baseUrl, username, password)
    const tokenFile = join(dataDir, 'publisher.token')
    await writeFile(tokenFile, token, { mode: 0o600 })
    return {
      server, baseUrl, token, tokenFile,
      close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
    }
  } catch (error) {
    server.close()
    throw error
  }
}

export interface RealEnterpriseVerdaccioHandle {
  server: HttpServer
  baseUrl: string
  mainToken: string
  credentials: {
    mainPublisher: { username: string; password: string; token: string }
    extPublisher: { username: string; password: string; token: string }
    extPromoter: { username: string; password: string; token: string }
    extReader: { username: string; password: string; token: string }
  }
  close(): Promise<void>
}

export async function startRealEnterpriseVerdaccio(
  workDir: string,
  options: {
    repoRoot?: string
    controlUrl?: string
    serviceName?: string
    scope?: string
  } = {},
): Promise<RealEnterpriseVerdaccioHandle> {
  const repoRoot = resolve(options.repoRoot ?? '.')
  const scope = options.scope ?? 'teams-private-extensions'
  const dataDir = join(workDir, 'data')
  const configDir = join(workDir, 'cfg')
  const programDir = join(workDir, 'prog')
  await mkdir(join(dataDir, 'storage'), { recursive: true })
  const htpasswdPath = join(dataDir, 'htpasswd')
  const users = {
    'main-publisher': 'main-pass-123',
    'ext-publisher': 'ext-pub-123',
    'ext-promoter': 'ext-prom-123',
    'ext-reader': 'ext-read-123',
  }
  await seedBcryptUsers(htpasswdPath, users)
  const spec = {
    name: options.serviceName ?? 'icode-enterprise',
    version: '6.10.3',
    node_version: '22.23.5',
    config_dir: configDir,
    data_dir: dataDir,
    program_dir: programDir,
    listen_host: '127.0.0.1',
    listen_port: 14901,
    public_url: 'http://127.0.0.1:14901',
    max_body_size_mb: 512,
    publication_environment: 'main',
    trusted_github_ids: ['1001'],
    promotion_github_ids: ['1001'],
    plugin_market_control_url: options.controlUrl,
    registry_publishers: ['main-publisher'],
    private_plugin_publishers: {
      [scope]: {
        publisher: 'ext-publisher',
        reader: 'ext-reader',
        promoter: 'ext-promoter',
      },
    },
  }
  const rendered = execFileSync(
    'python3',
    [
      '-c',
      `import json, sys; sys.path.insert(0, ${JSON.stringify(join(repoRoot, 'engineering/release/registry'))}); import remote; print(remote.render_config(json.loads(sys.argv[1])))`,
      JSON.stringify(spec),
    ],
    { encoding: 'utf8' },
  )
  const config = JSON.parse(rendered) as Record<string, unknown>
  config.plugins = resolve(repoRoot, 'engineering/release/registry/plugins')
  config.teams_disable_oidc_guard = true
  config.log = { type: 'stdout', format: 'json', level: 'error' }
  const { server, baseUrl } = await listenVerdaccio(config, join(dataDir, 'config.yaml'))

  const login = async (username: keyof typeof users) => {
    const password = users[username]
    return { username, password, token: await loginVerdaccioUser(baseUrl, username, password) }
  }
  try {
    const credentials = {
      mainPublisher: await login('main-publisher'),
      extPublisher: await login('ext-publisher'),
      extPromoter: await login('ext-promoter'),
      extReader: await login('ext-reader'),
    }
    return {
      server, baseUrl, mainToken: credentials.mainPublisher.token, credentials,
      close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
    }
  } catch (error) {
    server.close()
    throw error
  }
}

export interface SelfSignedTlsProxyHandle {
  server: HttpsServer
  baseUrl: string
  caFile: string
  certFile: string
  keyFile: string
  close(): Promise<void>
}

export async function startSelfSignedTlsReverseProxy(
  workDir: string,
  targetBaseUrl: string,
): Promise<SelfSignedTlsProxyHandle> {
  await mkdir(workDir, { recursive: true })
  const caKey = join(workDir, 'ca.key')
  const caFile = join(workDir, 'ca.pem')
  const keyFile = join(workDir, 'server.key')
  const csrFile = join(workDir, 'server.csr')
  const certFile = join(workDir, 'server.crt')
  const extFile = join(workDir, 'server.ext')

  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', caKey, '-out', caFile, '-days', '2',
    '-subj', '/CN=icode-test-intranet-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE',
  ])
  await execFileAsync('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', csrFile,
    '-subj', '/CN=127.0.0.1',
  ])
  await writeFile(extFile, 'subjectAltName=IP:127.0.0.1,DNS:localhost\n', { mode: 0o600 })
  await execFileAsync('openssl', [
    'x509', '-req', '-in', csrFile,
    '-CA', caFile, '-CAkey', caKey, '-CAcreateserial',
    '-out', certFile, '-days', '2', '-extfile', extFile,
  ])

  const target = new URL(targetBaseUrl)
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)])
  const server = createHttpsServer({ key, cert }, (req, res) => {
    const forwardedHost = req.headers.host ?? target.host
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port || 80),
        method: req.method,
        path: req.url,
        headers: {
          ...req.headers,
          host: forwardedHost,
          'x-forwarded-host': forwardedHost,
          'x-forwarded-proto': 'https',
        },
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', error => {
      if (!res.headersSent) res.writeHead(502)
      res.end(error.message)
    })
    req.pipe(upstream)
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('tls proxy did not bind a TCP port')
  return {
    server,
    baseUrl: `https://127.0.0.1:${address.port}/`,
    caFile,
    certFile,
    keyFile,
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
  }
}

export async function buildSignedExtensionFeedArtifact(
  workDir: string,
  options: {
    signingRegistry?: string
    componentId?: string
    featureId?: string
    version?: string
    scope?: string
    commit?: string
    ownershipHandoff?: string[]
  } = {},
) {
  await mkdir(workDir, { recursive: true })
  const componentId = options.componentId ?? 'code-attribution-server'
  const featureId = options.featureId ?? 'code-attribution'
  const version = options.version ?? '1.2.0'
  const scope = options.scope ?? 'teams-private-extensions'
  const commit = options.commit ?? 'c'.repeat(40)
  const ownershipHandoff = options.ownershipHandoff ?? [featureId, componentId]

  const pubKeys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const promKeys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const pubKeyFile = join(workDir, 'publisher.pub')
  const promKeyFile = join(workDir, 'promoter.pub')
  await writeFile(pubKeyFile, pubKeys.publicKey, { mode: 0o644 })
  await writeFile(promKeyFile, promKeys.publicKey, { mode: 0o644 })

  const extDir = join(workDir, 'ext-pkg', 'package')
  await mkdir(extDir, { recursive: true })
  const artifactBytes = Buffer.from(JSON.stringify({
    componentId,
    featureId,
    version,
    hostApi: 'server-v5',
    sourceKind: 'teams',
    pluginScope: { layer: 'business', id: featureId },
    dependencies: [],
    files: {
      'contract.json': '{}',
      'business.js': `export const version=${JSON.stringify(version)};export default ()=>{};`,
    },
  }))
  const extVer = pluginPackageVersion(componentId, version)
  const pluginsPkgName = `@${scope}/plugins`
  const promotionsPkgName = `@${scope}/promotions`
  await writeFile(join(extDir, 'package.json'), JSON.stringify({ name: pluginsPkgName, version: extVer }))
  await writeFile(join(extDir, 'artifact.json'), artifactBytes)
  const extTgzFile = join(workDir, 'ext.tgz')
  await createTarArchive({ file: extTgzFile, cwd: join(workDir, 'ext-pkg'), gzip: true, portable: true }, [
    'package/package.json',
    'package/artifact.json',
  ])
  const extTgz = await readFile(extTgzFile)

  const feedOwner: PluginPublisher = {
    id: 'extensions',
    repository: 'example-org/teams-plugins',
    scope,
    sourceKind: 'teams',
    ownershipHandoff,
  }
  const release = pluginRelease(feedOwner, commit, artifactBytes)
  const signedPayload = pluginPayload(feedOwner, commit, release, options.signingRegistry)
  const pubSig = sign(null, Buffer.from(signedPayload), pubKeys.privateKey).toString('base64')
  const promoPayload = JSON.stringify({
    schemaVersion: 1,
    channel: 'prod',
    publication: signedPayload,
    deploymentId: 'd'.repeat(64),
    planId: 'e'.repeat(64),
    runId: '42',
    confirmedBy: '1001',
    confirmedAt: '2026-12-28T00:00:00.000Z',
    evidence: `https://github.com/${feedOwner.repository}/actions/runs/42`,
  })
  const promoSig = sign(null, Buffer.from(promoPayload), promKeys.privateKey).toString('base64')

  const promoDir = join(workDir, 'promo-pkg', 'package')
  await mkdir(promoDir, { recursive: true })
  await writeFile(join(promoDir, 'package.json'), JSON.stringify({ name: promotionsPkgName, version: extVer }))
  const promoTgzFile = join(workDir, 'promo.tgz')
  await createTarArchive({ file: promoTgzFile, cwd: join(workDir, 'promo-pkg'), gzip: true, portable: true }, [
    'package/package.json',
  ])
  const promoTgz = await readFile(promoTgzFile)

  return {
    pubKeyFile,
    promKeyFile,
    pubKeys,
    promKeys,
    feedOwner,
    pluginsPkgName,
    promotionsPkgName,
    extVer,
    extTgz,
    promoTgz,
    release,
    commit,
    teamsPlugin: { payload: signedPayload, signature: pubSig },
    teamsPromotion: { payload: promoPayload, signature: promoSig },
  }
}

export async function seedRealMainComponentAndCatalog(
  baseUrl: string,
  token: string,
  workDir: string,
  options: { componentId?: string; version?: string; commit?: string } = {},
) {
  const componentId = options.componentId ?? 'control-host'
  const version = options.version ?? '1.5.0'
  const commit = options.commit ?? 'a'.repeat(40)
  const compDir = join(workDir, 'main-comp', 'package')
  await mkdir(join(compDir, 'payload'), { recursive: true })
  const binBytes = Buffer.from(`main-${componentId}-${version}`)
  const baseRel = {
    componentId,
    version,
    type: 'platform' as const,
    hostApi: 'server-host-v1',
    publisher: 'icode-teams-official',
    artifact: 'bundle.json',
    size: binBytes.length,
    sha256: sha256(binBytes),
    builtAt: '2026-12-28T00:00:00.000Z',
    dependencies: [],
    source: { ref: 'refs/heads/main', commit },
  }
  const snapBytes = releaseSnapshotBytes(baseRel)
  const releaseJsonBytes = Buffer.from(JSON.stringify(baseRel, null, 2))
  const metaSha = releaseMetadataSha256(baseRel)
  await writeFile(join(compDir, 'payload', 'release.json'), releaseJsonBytes)
  await writeFile(join(compDir, 'payload', 'bundle.json'), binBytes)
  const pkgName = `@icode-teams/component-${componentId}`
  const files = [
    { path: 'bundle.json', sha256: sha256(binBytes), mode: 0o644 },
    { path: 'release.json', sha256: metaSha, mode: 0o644 },
  ]
  const teamsArtifact = {
    schemaVersion: 1,
    releaseFormat: 2,
    metadata: {
      kind: 'component',
      componentId,
      version,
      hostApi: 'server-host-v1',
      dependencies: [],
      publication: { source: baseRel.source, metadataSha256: metaSha },
    },
    files,
  }
  await writeFile(join(compDir, 'package.json'), JSON.stringify({ name: pkgName, version, teamsArtifact }))
  const tgzPath = join(workDir, `${componentId}-${version}.tgz`)
  await createTarArchive({ file: tgzPath, cwd: join(workDir, 'main-comp'), gzip: true, portable: true }, [
    'package/package.json',
    'package/payload/release.json',
    'package/payload/bundle.json',
  ])
  const tgzBytes = await readFile(tgzPath)
  await publishDirectPackageToVerdaccio(baseUrl, `Bearer ${token}`, pkgName, version, tgzBytes, { teamsArtifact })

  const integrity = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`
  const relMain = {
    ...baseRel,
    npmArtifact: {
      registry: baseUrl,
      name: pkgName,
      version,
      integrity,
      tarball: `${baseUrl}${pkgName}/-/component-${componentId}-${version}.tgz`,
      releaseFormat: 2 as const,
      description: { sha256: sha256(snapBytes), size: snapBytes.length },
    },
  }
  const combBody = {
    schemaVersion: 2 as const,
    version,
    scope: 'real-verdaccio-release',
    source: baseRel.source,
    operationKey: 'b'.repeat(64),
    createdAt: '2026-12-28T00:00:00.000Z',
    projectDefault: false,
    runtimes: [],
    members: [{
      componentId: relMain.componentId,
      version: relMain.version,
      sha256: relMain.sha256,
      metadataSha256: releaseMetadataSha256(relMain),
      source: relMain.source,
      builtAt: relMain.builtAt,
      hostApi: relMain.hostApi,
      dependencies: [],
      npmArtifact: relMain.npmArtifact,
    }],
  }
  const comb = { ...combBody, id: combinationId(combBody) }
  const telemetry = setupTelemetry({ serviceName: 'real-registry-harness-seed' })
  try {
    await commitNpmReleaseCatalog(
      { registry: baseUrl, cache: join(workDir, 'seed-cat-cache'), token, noProxy: '127.0.0.1,localhost', observe: telemetry.observe },
      {
        catalog: {
          schemaVersion: 2,
          revision: '4'.repeat(64),
          releases: { [componentId]: { [version]: relMain } },
          platform: {},
          bootstrap: {},
          features: {},
          combinations: { [comb.id]: comb },
        },
      },
    )
  } finally {
    await telemetry.shutdown()
  }
  return { relMain, comb, pkgName }
}
