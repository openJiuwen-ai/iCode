// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { load as parseYaml } from 'js-yaml'
import { tarHeader } from '../../../../../engineering/testing/tar-fixtures.js'
import { runServer } from 'verdaccio'
import { fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { exportOfflineReleaseBundle, importOfflineReleaseBundle, verifyOfflineReleaseBundle } from '../../../../../engineering/release/src/offline-release-bundle.js'
import { createTarArchive } from '../../../../../framework/shared/archive/safe-tar.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import {
  INFRA_BUNDLE_REQUIRED_FILES,
  exportInfraBundle,
  verifyInfraBundle,
  type DockerCommandRunner,
} from '../../../../applications/deployment/install/server/offline/export-infra-bundle.js'
import {
  buildOfflineRegistryConfig,
  initLocalPublisherToken,
  normalizePublicUrl,
} from '../../../../applications/deployment/install/server/offline/registry-entrypoint.mjs'
import { runAirgapDualRepoReadinessAudit } from '../../../support/applications/deployment/airgap-dual-repo-readiness-audit.js'
import {
  basicAuthHeader,
  buildSignedExtensionFeedArtifact,
  publishDirectPackageToVerdaccio,
  seedRealMainComponentAndCatalog,
  startRealEnterpriseVerdaccio,
  startRealOfflineVerdaccio,
  startSelfSignedTlsReverseProxy,
} from '../../../support/applications/deployment/real-registry-harness.js'

const execFileAsync = promisify(execFile)

const offlineDir = resolve('operations/applications/deployment/install/server/offline')

interface ComposeService {
  image?: string
  profiles?: string[]
  environment?: Record<string, string>
  depends_on?: Record<string, { condition?: string }>
  healthcheck?: { test?: string[] }
  volumes?: string[]
  ports?: string[]
}

interface ComposeDocument {
  services?: Record<string, ComposeService>
  networks?: Record<string, { driver?: string; internal?: unknown }>
}

function tarBlock(headerOptions: { path: string; size?: number; mode?: number; type?: 'File' | 'SymbolicLink'; linkpath?: string }, payload = Buffer.alloc(0)): Buffer {
  const header = tarHeader({
    path: headerOptions.path,
    size: payload.length,
    mode: headerOptions.mode ?? 0o644,
    type: headerOptions.type ?? 'File',
    ...(headerOptions.linkpath ? { linkpath: headerOptions.linkpath } : {}),
  })
  const padding = payload.length % 512 === 0 ? 0 : 512 - (payload.length % 512)
  return Buffer.concat([header, payload, Buffer.alloc(padding)])
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

caseTest('compose.offline.yaml and companion templates satisfy enterprise air-gap contracts', {
  category: 'unit',
  reason: 'Verifies offline compose topology, optional bundled PostgreSQL profile, nginx endpoints, Dockerfile contract, and absence of hardcoded private/external domains.',
}, async () => {
  const composeRaw = await readFile(join(offlineDir, 'compose.offline.yaml'), 'utf8')
  const nginxRaw = await readFile(join(offlineDir, 'nginx.conf.template'), 'utf8')
  const envRaw = await readFile(join(offlineDir, 'env.example'), 'utf8')
  const dockerfileRaw = await readFile(join(offlineDir, 'Dockerfile.registry'), 'utf8')
  const bootstrapRaw = await readFile(join(offlineDir, 'bootstrap-offline-stack.sh'), 'utf8')
  const entrypointRaw = await readFile(join(offlineDir, 'registry-entrypoint.mjs'), 'utf8')

  const compose = parseYaml(composeRaw) as ComposeDocument
  checkpoint.ok(compose.services, 'compose must define services')
  const serviceNames = Object.keys(compose.services ?? {}).sort()
  checkpoint.deepEqual(serviceNames, ['business', 'control', 'nginx', 'postgres', 'registry'])

  const registry = compose.services!.registry!
  const postgres = compose.services!.postgres!
  const control = compose.services!.control!
  const business = compose.services!.business!
  const nginx = compose.services!.nginx!

  checkpoint.deepEqual(postgres.profiles, ['bundled-pg'])
  checkpoint.equal(control.depends_on?.registry?.condition, 'service_healthy')
  checkpoint.equal(business.depends_on?.control?.condition, 'service_healthy')
  checkpoint.equal(business.depends_on?.postgres, undefined, 'business must not hard-depend on profiled postgres service')
  checkpoint.equal(nginx.depends_on?.control?.condition, 'service_healthy')
  checkpoint.equal(nginx.depends_on?.business?.condition, 'service_healthy')
  checkpoint.match(control.environment?.ICODE_NPM_REGISTRY ?? '', /http:\/\/registry:4873\//)
  checkpoint.ok((control.volumes ?? []).includes('${ICODE_DEPLOYMENT_ROOT:?required}/feed-keys:/run/icode-feed-keys:ro'))
  checkpoint.ok((control.volumes ?? []).includes('${ICODE_DEPLOYMENT_ROOT:?required}/ca:/run/icode-ca:ro'))
  checkpoint.ok((control.volumes ?? []).includes('${ICODE_TLS_CERT_FILE:?required}:/run/icode-tls/tls.crt:ro'))
  checkpoint.ok((business.volumes ?? []).includes('${ICODE_DEPLOYMENT_ROOT:?required}/ca:/run/icode-ca:ro'))
  checkpoint.ok((business.volumes ?? []).includes('${ICODE_TLS_CERT_FILE:?required}:/run/icode-tls/tls.crt:ro'))
  checkpoint.equal((control.volumes ?? []).some(v => v.includes('tls.key')), false)
  checkpoint.equal((business.volumes ?? []).some(v => v.includes('tls.key')), false)
  checkpoint.equal(business.environment?.ICODE_DATABASE_URL, '${ICODE_DATABASE_URL:-}')
  checkpoint.equal(business.environment?.ICODE_DATABASE_URL_FILE, '${ICODE_DATABASE_URL_FILE:-}')
  checkpoint.equal(business.environment?.ICODE_PG_URL, '${ICODE_PG_URL:-}')
  checkpoint.equal(business.environment?.ICODE_PG_URL_FILE, '${ICODE_PG_URL_FILE:-}')
  checkpoint.match(business.environment?.NO_PROXY ?? '', /\bmysql\b/)
  checkpoint.equal(postgres.image, '${ICODE_POSTGRES_IMAGE:-postgres:16-alpine}')
  checkpoint.equal(postgres.environment?.POSTGRES_USER, '${ICODE_POSTGRES_USER:-postgres}')
  checkpoint.equal(postgres.environment?.POSTGRES_PASSWORD, '${ICODE_POSTGRES_PASSWORD:-}')
  checkpoint.match((postgres.healthcheck?.test ?? []).join(' '), /pg_isready -h 127\.0\.0\.1/)
  checkpoint.match((registry.healthcheck?.test ?? []).join(' '), /\/-\/teams-publication-contract/)
  checkpoint.equal(compose.networks?.icode_offline?.driver, 'bridge')
  checkpoint.equal(compose.networks?.icode_offline?.internal, '${ICODE_NETWORK_INTERNAL:-false}')

  const forbiddenPattern = /duckdns\.org|ghcr\.io|registry\.npmjs\.org|\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/i
  for (const [name, content] of [
    ['compose.offline.yaml', composeRaw],
    ['nginx.conf.template', nginxRaw],
    ['env.example', envRaw],
    ['Dockerfile.registry', dockerfileRaw],
    ['bootstrap-offline-stack.sh', bootstrapRaw],
    ['registry-entrypoint.mjs', entrypointRaw],
  ] as const) {
    checkpoint.doesNotMatch(content, forbiddenPattern, `${name} must not hardcode external registries, duckdns.org or private LAN IPs`)
  }

  checkpoint.match(nginxRaw, /location ~ "\^\/artifacts\/sha256\/\(\[a-f0-9\]\{64\}\)\$"/)
  checkpoint.match(nginxRaw, /secure_link_md5 "\$secure_link_expires\$\{uri\}__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__"/)
  checkpoint.match(nginxRaw, /location ~ "\^\/\(install\|uninstall\)\\\.\(sh\|ps1\)\$"/)
  checkpoint.match(nginxRaw, /location = \/metrics \{ return 404; \}/)
  checkpoint.match(nginxRaw, /proxy_pass http:\/\/control:45830;/)
  checkpoint.match(nginxRaw, /proxy_pass http:\/\/business:45840;/)
  checkpoint.match(nginxRaw, /proxy_set_header X-Forwarded-Host \$http_host;/)

  for (const dockerfile of [dockerfileRaw, await readFile(join(offlineDir, '../Dockerfile.prebuilt'), 'utf8')]) {
    checkpoint.match(dockerfile, /^FROM node:22\.23\.5-bookworm-slim@sha256:[a-f0-9]{64} AS build$/m)
    checkpoint.match(dockerfile, /ldd \/usr\/local\/bin\/node/)
    checkpoint.match(dockerfile, /cp -L --parents \/usr\/local\/bin\/node \/usr\/local\/LICENSE/)
    checkpoint.match(dockerfile, /\/etc\/ssl\/certs\/ca-certificates\.crt/)
    const final = dockerfile.split('\nFROM scratch\n')
    checkpoint.equal(final.length, 2)
    checkpoint.match(final[1]!, /^COPY --from=build \/runtime\/ \/$/m)
    checkpoint.match(final[1]!, /^USER node$/m)
    checkpoint.doesNotMatch(final[1]!, /^(?:FROM|RUN) |\b(?:npm|npx|yarn|corepack)\b/m)
  }
  checkpoint.match(dockerfileRaw, /RUN npm ci --ignore-scripts/)
  checkpoint.match(dockerfileRaw, /^EXPOSE 4873$/m)
  checkpoint.match(dockerfileRaw, /\/var\/lib\/icode-teams\/registry/)
  checkpoint.match(dockerfileRaw, /\/etc\/icode-teams\/registry/)
  checkpoint.match(dockerfileRaw, /write-notices\.mjs \. \/runtime\/usr\/local 22\.23\.5/)
  const registryPrepare = await readFile('engineering/release/registry/prepare.sh', 'utf8')
  checkpoint.match(registryPrepare, /write-notices\.mjs/)
  checkpoint.match(registryPrepare, /cp .*\/htpasswd" "\$work\/build\/htpasswd"[\s\S]+npm ci --ignore-scripts/)
  checkpoint.match(registryPrepare, /^tar .* htpasswd /m)
  checkpoint.match(dockerfileRaw, /COPY .*registry\/htpasswd \.\/htpasswd\n[\s\S]*?RUN npm ci --ignore-scripts/)
  const ignored = await readFile(join(offlineDir, 'Dockerfile.registry.dockerignore'), 'utf8')
  checkpoint.match(ignored, /^!engineering\/release\/registry\/htpasswd\/\*\*$/m)
  checkpoint.match(registryPrepare, /^tar .* LICENSE NOTICE node_modules/m)

  checkpoint.match(bootstrapRaw, /^#!\/usr\/bin\/env bash$/m)
  checkpoint.match(bootstrapRaw, /^set -euo pipefail$/m)
  checkpoint.match(bootstrapRaw, /^umask 077$/m)
  checkpoint.match(bootstrapRaw, /CREATE ROLE icode_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/)
  checkpoint.match(bootstrapRaw, /GRANT CONNECT, CREATE ON DATABASE icode_teams TO icode_app;/)
  checkpoint.match(bootstrapRaw, /postgresql:\/\/icode_app:/)
  if (process.platform !== 'win32') {
    execFileSync('bash', ['-n', join(offlineDir, 'bootstrap-offline-stack.sh')], { stdio: 'pipe' })
  }
})

caseTest('registry distributions preserve installed package notices and reject missing licenses', {
  category: 'unit',
  reason: 'Runs the shared package and container notice generator against a registry and its separate Node runtime.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-registry-licenses-'))
  try {
    const runtime = join(root, 'node')
    const tar = join(root, 'node_modules/tar-stream')
    await mkdir(tar, { recursive: true })
    await mkdir(join(root, 'plugins/verdaccio-teams-local-storage'), { recursive: true })
    await copyFile('engineering/release/registry/plugins/verdaccio-teams-local-storage/package.json',
      join(root, 'plugins/verdaccio-teams-local-storage/package.json'))
    await mkdir(join(runtime, 'bin'), { recursive: true })
    await copyFile(process.execPath, join(runtime, 'bin/node'))
    await writeFile(join(runtime, 'LICENSE'), 'Node.js license fixture\nembedded library license')
    const pkg = { name: 'tar-stream', version: '3.2.0', license: 'MIT' }
    await writeFile(join(tar, 'package.json'), JSON.stringify(pkg))
    const license = await readFile('node_modules/tar-stream/LICENSE', 'utf8')
    await writeFile(join(tar, 'LICENSE'), license)
    const build = (version = process.versions.node) => execFileSync(process.execPath, ['engineering/release/registry/write-notices.mjs', root, runtime, version], { stdio: 'pipe' })
    await writeFile(join(root, 'package-lock.json'), '{}')
    checkpoint.throws(build, /Missing registry package-lock.json root/)
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { '': { dependencies: { 'tar-stream': pkg.version } }, 'node_modules/tar-stream': pkg } }))
    build()
    checkpoint.equal(await readFile(join(root, 'LICENSE'), 'utf8'), await readFile('LICENSE', 'utf8'))
    const notice = await readFile(join(root, 'NOTICE'), 'utf8')
    checkpoint.ok(notice.includes(license))
    checkpoint.match(notice, /tar-stream@3\.2\.0 +MIT/)
    checkpoint.match(notice, /verdaccio-teams-local-storage@1\.0\.0/)
    checkpoint.doesNotMatch(notice, /Package managers|node_modules\/npm\//)
    checkpoint.match(notice, /Node\.js license fixture\nembedded library license/)
    const sbom = JSON.parse(await readFile(join(root, 'sbom.cdx.json'), 'utf8'))
    checkpoint.deepEqual(sbom.components.map((item: { name: string }) => item.name),
      ['node', 'Node.js LICENSE', 'verdaccio-teams-local-storage', 'tar-stream'])
    checkpoint.equal(sbom.components[0].hashes[0].content, sha256Hex(await readFile(process.execPath)))
    checkpoint.throws(() => build('0.0.0'), /Node runtime version mismatch/)
    await mkdir(join(runtime, 'lib/node_modules/npm'), { recursive: true })
    checkpoint.throws(build, /Unexpected Node runtime contents/)
    await rm(join(runtime, 'lib'), { recursive: true })
    await writeFile(join(runtime, 'LICENSE'), '')
    checkpoint.throws(build, /Empty registry notice source/)
    await writeFile(join(runtime, 'LICENSE'), 'Node.js license fixture')
    for (const [dir, name] of [['matcher', 'caniuse-lite'], ['plugins/verdaccio-teams-local-storage', 'eslint'], ['htpasswd', 'c8']] as const) {
      const extra = join(root, dir, 'node_modules', name)
      await mkdir(extra, { recursive: true })
      await writeFile(join(extra, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: 'MIT' }))
      checkpoint.throws(build, new RegExp('Development dependency in delivery: ' + name))
      await rm(extra, { recursive: true })
    }
    const staleMap = join(tar, 'bundle.js.map')
    await writeFile(staleMap, JSON.stringify({ sources: ['../src/crypt3.ts'] }))
    checkpoint.throws(build, /Unexpected legacy authentication code/)
    await rm(staleMap)
    await rm(join(tar, 'LICENSE'))
    checkpoint.throws(build, /Missing MIT text for tar-stream/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('enterprise package permissions isolate private feeds, market tokens and default publishers', {
  category: 'harness',
  reason: 'Uses the rendered remote.py rules and actual Verdaccio authorization for metadata, tarball, publish and unpublish requests.',
  skip: process.platform === 'win32' && 'remote.py renders POSIX deployment paths',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'registry-package-acl-'))
  const owner = `Bearer ${randomBytes(32).toString('base64url')}`
  const member = `Bearer ${randomBytes(32).toString('base64url')}`
  const market = ['user', 'group'].map(scope => `@teams-${scope}-${randomUUID()}/probe`)
  const control = createServer(async (request, response) => {
    let body = ''
    for await (const bytes of request) body += bytes
    const { name, action } = JSON.parse(body)
    const token = request.headers.authorization
    const allowed = request.url === '/api/plugin-market/registry-authorize' && market.includes(name)
      && (token === owner || (token === member && action === 'read'))
    response.writeHead(allowed ? 200 : 403).end()
  })
  try {
    await new Promise<void>((done, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', done) })
    const address = control.address()
    if (!address || typeof address === 'string') throw new Error('control fixture did not bind TCP')
    const registry = await startRealEnterpriseVerdaccio(root, { controlUrl: `http://127.0.0.1:${address.port}` })
    try {
      const { baseUrl, credentials } = registry
      const main = `Bearer ${credentials.mainPublisher.token}`
      const publisher = `Bearer ${credentials.extPublisher.token}`
      const promoter = `Bearer ${credentials.extPromoter.token}`
      const reader = `Bearer ${credentials.extReader.token}`
      const bytes = Buffer.from('registry-permission-probe')
      const publish = (name: string, auth: string) => publishDirectPackageToVerdaccio(baseUrl, auth, name, '1.0.0', bytes)
      const check = async (name: string, auth: string, status: number, action: 'read' | 'download' | 'unpublish' = 'read') => {
        const suffix = action === 'unpublish' ? '/-rev/1-probe' : action === 'download' ? `/-/${name.split('/').at(-1)}-1.0.0.tgz` : ''
        const response = await fetch(baseUrl + encodeURIComponent(name) + suffix, {
          method: action === 'unpublish' ? 'DELETE' : 'GET', headers: auth ? { authorization: auth } : {},
        })
        const payload = Buffer.from(await response.arrayBuffer())
        checkpoint.equal(response.status, status, `${action} ${name}`)
        if (action === 'download' && status === 200) checkpoint.deepEqual(payload, bytes)
      }
      for (const [name, writer, other] of [
        ['@teams-private-extensions/plugins', publisher, promoter],
        ['@teams-private-extensions/promotions', promoter, publisher],
      ] as const) {
        for (const auth of [main, reader, other]) await checkpoint.rejects(publish(name, auth), /\(403\)/)
        await publish(name, writer)
        await check(name, '', 401)
        await check(name, main, 403, 'download')
        await check(name, reader, 200, 'download')
        await check(name, other, writer === publisher ? 200 : 403)
        await check(name, reader, 403, 'unpublish')
        await check(name, other, 403, 'unpublish')
        await check(name, writer, 201, 'unpublish')
        await check(name, reader, 404)
      }
      for (const name of ['@teams-private-other/plugins', '@teams-private-extensions/plugins-extra']) {
        await check(name, main, 403)
        await checkpoint.rejects(publish(name, main), /\(403\)/)
      }
      for (const name of ['@other/probe', 'plain-probe']) {
        await checkpoint.rejects(publish(name, publisher), /\(403\)/)
        await publish(name, main)
        await check(name, '', 200, 'download')
        await check(name, publisher, 403, 'unpublish')
        await check(name, main, 201, 'unpublish')
      }
      for (const name of market) {
        await check(name, '', 401)
        await checkpoint.rejects(publish(name, member), /\(403\)/)
        await publish(name, owner)
        await check(name, member, 200, 'download')
        await check(name, owner, 405, 'unpublish')
        await check(name, owner, 200)
      }
    } finally {
      registry.server.closeAllConnections()
      await registry.close()
    }
  } finally {
    control.closeAllConnections()
    await new Promise<void>(done => control.close(() => done()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('private offline plugin publication and download require a valid bcrypt login with registration disabled', {
  category: 'harness',
  reason: 'Exercises the real authentication loader, protected private package routes and tarball bytes on loopback without upstreams.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'offline-bcrypt-'))
  const username = 'local-publisher'
  const password = randomUUID()
  const registry = await startRealOfflineVerdaccio(root, { username, password })
  try {
    const file = join(root, 'data', 'htpasswd')
    const initial = await readFile(file, 'utf8')
    checkpoint.match(initial, /^local-publisher:\$2[aby]\$10\$/)
    const signup = await fetch(registry.baseUrl + '-/user/org.couchdb.user:intruder', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'intruder', password: randomUUID() }),
    })
    checkpoint.equal(signup.status, 409)
    checkpoint.equal(Object.hasOwn(await signup.json() as object, 'token'), false)
    const signed = await buildSignedExtensionFeedArtifact(join(root, 'signed'))
    const publish = (authorization: string) => publishDirectPackageToVerdaccio(
      registry.baseUrl, authorization, signed.pluginsPkgName, signed.extVer, signed.extTgz, { teamsPlugin: signed.teamsPlugin },
    )
    const wrong = basicAuthHeader(username, randomUUID())
    await checkpoint.rejects(publish(wrong), /failed \(40[13]\)/)
    await publish('Bearer ' + registry.token)
    const tarball = registry.baseUrl + signed.pluginsPkgName + '/-/plugins-' + signed.extVer + '.tgz'
    for (const authorization of [undefined, wrong]) {
      const response = await fetch(tarball, { headers: authorization ? { authorization } : {} })
      checkpoint.ok([401, 403].includes(response.status))
      await response.arrayBuffer()
    }
    const download = await fetch(tarball, { headers: { authorization: basicAuthHeader(username, password) } })
    checkpoint.equal(download.status, 200)
    checkpoint.deepEqual(Buffer.from(await download.arrayBuffer()), signed.extTgz)
    checkpoint.equal(await readFile(file, 'utf8'), initial)
  } finally {
    await registry.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('buildOfflineRegistryConfig boots real Verdaccio publish-guard and allows Bearer PUT without GitHub OIDC', {
  category: 'unit',
  reason: 'Exercises real Verdaccio + verdaccio-teams-publish-guard + verdaccio-teams-local-storage startup, token initialization, and protected package writes without GitHub OIDC.',
}, async () => {
  const defaults = buildOfflineRegistryConfig()
  checkpoint.equal(defaults.config.teams_disable_oidc_guard, true)
  checkpoint.equal(defaults.config.teams_publication_environment, 'test')
  checkpoint.deepEqual(defaults.config.teams_trusted_github_ids, [])
  checkpoint.deepEqual(defaults.config.teams_promotion_github_ids, [])
  checkpoint.deepEqual(defaults.config.uplinks, {})
  checkpoint.deepEqual(defaults.config.store, { 'teams-local-storage': {} })
  checkpoint.deepEqual(defaults.config.middlewares, { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } })
  checkpoint.equal(defaults.config.max_body_size, '512mb')
  checkpoint.equal(defaults.config.listen, '0.0.0.0:4873')
  checkpoint.equal(defaults.publicUrl, 'http://registry:4873/')
  checkpoint.equal(defaults.config.url_prefix, undefined)
  checkpoint.deepEqual(defaults.config.packages['@teams-private-*/*'], { access: '$authenticated', publish: '$authenticated', unpublish: [] })
  checkpoint.deepEqual(defaults.config.packages['@icode-teams/*'], { access: '$all', publish: '$authenticated', unpublish: [] })
  checkpoint.deepEqual(defaults.config.packages['**'], { access: '$all', publish: '$authenticated', unpublish: [] })
  for (const rule of Object.values(defaults.config.packages)) {
    checkpoint.equal(Object.hasOwn(rule, 'proxy'), false, 'offline registry package rules must not define upstream proxy')
  }

  const prefixed = buildOfflineRegistryConfig({
    publicUrl: 'https://registry.corp.example/npm',
    publicationEnvironment: 'main',
    trustedGithubIds: ['12345'],
    promotionGithubIds: ['67890'],
  })
  checkpoint.equal(prefixed.publicUrl, 'https://registry.corp.example/npm/')
  checkpoint.equal(prefixed.config.url_prefix, '/npm/')
  checkpoint.equal(prefixed.config.teams_publication_environment, 'main')
  checkpoint.deepEqual(prefixed.config.teams_trusted_github_ids, ['12345'])
  checkpoint.deepEqual(prefixed.config.teams_promotion_github_ids, ['67890'])

  checkpoint.throws(() => buildOfflineRegistryConfig({ publicationEnvironment: 'prod' }), /"test" or "main"/)
  checkpoint.throws(() => buildOfflineRegistryConfig({ publicationEnvironment: 'main', trustedGithubIds: [] }), /non-empty/)
  checkpoint.throws(() => buildOfflineRegistryConfig({ publicationEnvironment: 'test', promotionGithubIds: ['123'] }), /empty/)
  checkpoint.throws(() => normalizePublicUrl('ftp://registry.corp.example/'), /http or https/)
  checkpoint.throws(() => buildOfflineRegistryConfig({ maxBodySizeMb: 0 }), /between 1 and 8192/)

  const root = await mkdtemp(join(tmpdir(), 'icode-offline-registry-'))
  let server: Server | undefined
  try {
    const dataDir = join(root, 'data')
    await mkdir(join(dataDir, 'storage'), { recursive: true })
    const htpasswdPath = join(dataDir, 'htpasswd')
    await writeFile(htpasswdPath, '', { mode: 0o600 })
    const built = buildOfflineRegistryConfig({
      dataDir,
      pluginsDir: resolve('engineering/release/registry/plugins'),
      htpasswdPath,
      listen: '127.0.0.1:4873',
      publicUrl: 'http://127.0.0.1:4873/',
      maxUsers: 1,
      logLevel: 'error',
    })
    const running: Server = await runServer({
      ...built.config,
      self_path: join(dataDir, 'config.yaml'),
    })
    server = running
    await new Promise<void>((resolveListen, rejectListen) => {
      running.once('error', rejectListen)
      running.listen(0, '127.0.0.1', resolveListen)
    })
    const address = running.address()
    if (!address || typeof address === 'string') {
      throw new Error('registry did not bind TCP port')
    }
    const baseUrl = `http://127.0.0.1:${address.port}/`

    const contractResponse = await fetch(`${baseUrl}-/teams-publication-contract`)
    checkpoint.equal(contractResponse.status, 200)
    const contract = await contractResponse.json() as { catalogStorage: string; catalogDiscovery: string; releaseFormat: number }
    checkpoint.equal(contract.catalogStorage, 'batches-v1')
    checkpoint.equal(contract.catalogDiscovery, 'batches-v1')
    checkpoint.equal(contract.releaseFormat, 2)

    const unknownResponse = await fetch(`${baseUrl}unlisted-external-package`)
    checkpoint.equal(unknownResponse.status, 404)
    await unknownResponse.arrayBuffer()

    const tokenFile = join(dataDir, 'publisher.token')
    const tokenResult = await initLocalPublisherToken({ registryUrl: baseUrl, tokenFile })
    checkpoint.equal(tokenResult.username, 'publisher')
    checkpoint.ok(tokenResult.token.length > 0)
    checkpoint.equal((await readFile(tokenFile, 'utf8')).trim(), tokenResult.token)
    if (process.platform !== 'win32') {
      checkpoint.equal((await stat(tokenFile)).mode & 0o777, 0o600)
    }

    await checkpoint.rejects(
      initLocalPublisherToken({ registryUrl: baseUrl, tokenFile }),
      /already exists/,
    )

    const secondUser = await fetch(`${baseUrl}-/user/org.couchdb.user:intruder`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'intruder', password: 'not-allowed-password', type: 'user', roles: [] }),
    })
    checkpoint.equal(secondUser.status, 403)
    await secondUser.arrayBuffer()

    const pkgName = '@icode-teams/installation-server-runtime'
    const payloadBytes = Buffer.from('offline-runtime-payload')
    const filename = 'installation-server-runtime-1.0.0.tgz'
    const publishBody = JSON.stringify({
      _id: pkgName,
      name: pkgName,
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: pkgName,
          version: '1.0.0',
          teamsArtifact: {
            schemaVersion: 1,
            releaseFormat: 2,
            metadata: {
              kind: 'installation',
              componentId: 'server-runtime',
              version: '1.0.0',
              platform: 'linux-x64',
              filename,
            },
            files: [{ path: filename, sha256: sha256Hex(payloadBytes), mode: 0o644 }],
          },
          dist: { tarball: `${baseUrl}${pkgName}/-/${filename}` },
        },
      },
      _attachments: {
        [filename]: {
          content_type: 'application/octet-stream',
          data: payloadBytes.toString('base64'),
          length: payloadBytes.length,
        },
      },
    })

    const unauthPut = await fetch(`${baseUrl}${encodeURIComponent(pkgName)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: publishBody,
    })
    checkpoint.equal(unauthPut.status, 401)
    await unauthPut.arrayBuffer()

    const authPut = await fetch(`${baseUrl}${encodeURIComponent(pkgName)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${tokenResult.token}`,
        'content-type': 'application/json',
      },
      body: publishBody,
    })
    checkpoint.equal(authPut.status, 201)
    await authPut.arrayBuffer()

    const fetchedPkg = await fetch(`${baseUrl}${encodeURIComponent(pkgName)}`)
    checkpoint.equal(fetchedPkg.status, 200)
    const pkgMeta = await fetchedPkg.json() as { versions?: Record<string, unknown> }
    checkpoint.ok(pkgMeta.versions?.['1.0.0'])

    const sdkName = '@icode-teams/plugin-sdk'
    const sdkTar = Buffer.from('offline-plugin-sdk-tarball')
    const sdkFilename = 'icode-teams-plugin-sdk-1.1.0.tgz'
    const sdkPut = await fetch(`${baseUrl}${encodeURIComponent(sdkName)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${tokenResult.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        _id: sdkName,
        name: sdkName,
        'dist-tags': { latest: '1.1.0' },
        versions: {
          '1.1.0': {
            name: sdkName,
            version: '1.1.0',
            dist: { tarball: `${baseUrl}${sdkName}/-/${sdkFilename}` },
          },
        },
        _attachments: {
          [sdkFilename]: {
            content_type: 'application/octet-stream',
            data: sdkTar.toString('base64'),
            length: sdkTar.length,
          },
        },
      }),
    })
    checkpoint.equal(sdkPut.status, 201)
    await sdkPut.arrayBuffer()

    const privName = '@teams-private-corp/plugins'
    const privTar = Buffer.from('private-plugin-feed-tarball')
    const privFilename = 'plugins-1.0.0.tgz'
    const privPut = await fetch(`${baseUrl}${encodeURIComponent(privName)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${tokenResult.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        _id: privName,
        name: privName,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: privName,
            version: '1.0.0',
            dist: { tarball: `${baseUrl}${privName}/-/${privFilename}` },
          },
        },
        _attachments: {
          [privFilename]: {
            content_type: 'application/octet-stream',
            data: privTar.toString('base64'),
            length: privTar.length,
          },
        },
      }),
    })
    checkpoint.equal(privPut.status, 201)
    await privPut.arrayBuffer()
    const privAnonGet = await fetch(`${baseUrl}${encodeURIComponent(privName)}`)
    checkpoint.equal(privAnonGet.status, 401)
    await privAnonGet.arrayBuffer()
    const privAuthGet = await fetch(`${baseUrl}${encodeURIComponent(privName)}`, {
      headers: { authorization: `Bearer ${tokenResult.token}` },
    })
    checkpoint.equal(privAuthGet.status, 200)
    await privAuthGet.arrayBuffer()
  } finally {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolveClose, rejectClose) => server!.close(error => error ? rejectClose(error) : resolveClose()))
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('exportInfraBundle and verifyInfraBundle enforce manifest schema, checksums, tamper detection and path safety', {
  category: 'unit',
  caseId: 'dlv-airgap-infra-bundle-verify',
  quality: {
    title: '离线基础设施包导出校验、篡改阻断与路径安全看护',
    summary: '验证含/不含内置 PostgreSQL 的离线镜像包导出与解包校验，阻断外层/镜像层单字节篡改、缺校验文件及路径穿越与符号链接。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'plat-service'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'offline-bootstrap' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'airgap-isolation' },
    ],
    actors: ['admin', 'system'],
    steps: [
      '分别导出包含与不包含 PostgreSQL 的离线基础设施包并校验清单与文件摘要',
      '对归档外层与镜像 tar 注入单字节篡改及移除 SHA256SUMS，确认显式拒收',
      '构造路径穿越与符号链接恶意压缩包，验证校验流程 fail-closed 拦截',
    ],
  },
  reason: 'Verifies offline infra bundle export/verify roundtrips with injectable Docker runner, optional PostgreSQL inclusion, 1-byte tamper detection, and tar path-traversal/symlink rejection.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-infra-bundle-test-'))
  try {
    const dockerCalls: string[][] = []
    let contaminated = false
    const mockDocker: DockerCommandRunner = async args => {
      dockerCalls.push([...args])
      if (args[0] === 'create' || args[0] === 'rm') return
      if (args[0] === 'cp') {
        const dir = args[2]!
        await mkdir(dir)
        if (args[1]!.endsWith(':/opt/icode-teams')) {
          await mkdir(join(dir, 'registry'))
          await writeFile(join(dir, 'registry/package-lock.json'), JSON.stringify({ packages: { '': {} } }))
        } else if (contaminated) {
          const dependency = join(dir, 'node_modules/npm/node_modules/eslint')
          await mkdir(dependency, { recursive: true })
          await writeFile(join(dir, 'node_modules/npm/package.json'), JSON.stringify({ name: 'npm', version: '1.0.0' }))
          await writeFile(join(dependency, 'package.json'), JSON.stringify({ name: 'eslint', version: '10.0.0' }))
        }
        return
      }
      if (args[0] === 'save' && args[1] === '-o' && args[2] && args[3]) {
        const mockContent = Buffer.from(`mock-docker-image:${args[3]}\n`)
        await writeFile(args[2], mockContent)
        return
      }
      throw new Error(`unexpected mock docker command: ${args.join(' ')}`)
    }

    const outWithPg = join(root, 'with-pg')
    const exported = await exportInfraBundle({
      infraVersion: '1.2.0',
      outputDir: outWithPg,
      runtimeImage: 'icode-teams-runtime:1.2.0',
      registryImage: 'icode-teams-registry:1.2.0',
      postgresImage: 'postgres:16-alpine',
      nginxImage: 'nginx:1.27-alpine',
      platform: 'linux-x64',
      createdAt: '2026-12-27T00:00:00.000Z',
      runDocker: mockDocker,
    })

    checkpoint.equal(basename(exported.bundlePath), 'icode-teams-infra-1.2.0.tar.gz')
    checkpoint.equal(exported.manifest.schemaVersion, 1)
    checkpoint.equal(exported.manifest.kind, 'infra-bundle')
    checkpoint.equal(exported.manifest.bundledPostgres, true)
    checkpoint.deepEqual(exported.manifest.images.map(image => image.role), ['runtime', 'registry', 'postgres', 'nginx'])
    checkpoint.deepEqual(Object.keys(exported.manifest.files).sort(), [...INFRA_BUNDLE_REQUIRED_FILES].sort())
    checkpoint.equal(dockerCalls.filter(call => call[0] === 'save').length, 4)
    checkpoint.deepEqual(dockerCalls.filter(call => call[0] === 'create').map(call => call.at(-1)),
      ['icode-teams-runtime:1.2.0', 'icode-teams-registry:1.2.0'])

    const extractDir = join(root, 'extracted')
    const verified = await verifyInfraBundle({ bundlePath: exported.bundlePath, extractDir })
    checkpoint.deepEqual(verified.manifest, exported.manifest)
    checkpoint.equal(verified.bundleSha256, exported.bundleSha256)
    checkpoint.equal(verified.extractedDir, extractDir)

    const outNoPg = join(root, 'without-pg')
    const exportedNoPg = await exportInfraBundle({
      infraVersion: '1.2.1',
      outputDir: outNoPg,
      runtimeImage: 'icode-teams-runtime:1.2.1',
      registryImage: 'icode-teams-registry:1.2.1',
      includePostgres: false,
      platform: 'linux-arm64',
      runDocker: mockDocker,
    })
    checkpoint.equal(exportedNoPg.manifest.bundledPostgres, false)
    checkpoint.deepEqual(exportedNoPg.manifest.images.map(image => image.role), ['runtime', 'registry', 'nginx'])
    const verifiedNoPg = await verifyInfraBundle({ bundlePath: exportedNoPg.bundlePath })
    checkpoint.equal(verifiedNoPg.manifest.bundledPostgres, false)

    contaminated = true
    const before = dockerCalls.length
    await checkpoint.rejects(exportInfraBundle({
      infraVersion: '1.2.2', outputDir: outNoPg, runtimeImage: 'icode-teams-runtime:1.2.2',
      registryImage: 'icode-teams-registry:1.2.2', runDocker: mockDocker,
    }), /Development dependency in delivery: eslint/)
    checkpoint.deepEqual(dockerCalls.slice(before).map(call => call[0]), ['create', 'cp', 'cp', 'rm'])

    const tamperedOuterPath = join(root, 'tampered-outer', 'icode-teams-infra-1.2.0.tar.gz')
    await mkdir(join(root, 'tampered-outer'), { recursive: true })
    const originalBytes = await readFile(exported.bundlePath)
    const flipped = Buffer.from(originalBytes)
    flipped[flipped.length - 1] = (flipped[flipped.length - 1]! ^ 0x01)
    await writeFile(tamperedOuterPath, flipped)
    await writeFile(join(root, 'tampered-outer', 'SHA256SUMS.txt'), await readFile(exported.checksumsPath, 'utf8'))
    await checkpoint.rejects(
      verifyInfraBundle({ bundlePath: tamperedOuterPath }),
      /SHA-256 mismatch/,
    )

    const tamperedInnerStage = join(root, 'tampered-inner-stage')
    await verifyInfraBundle({ bundlePath: exported.bundlePath, extractDir: tamperedInnerStage })
    const runtimeTarPath = join(tamperedInnerStage, 'images', 'runtime.tar')
    const runtimeBytes = Buffer.from(await readFile(runtimeTarPath))
    runtimeBytes[0] = (runtimeBytes[0]! ^ 0xff)
    await writeFile(runtimeTarPath, runtimeBytes)
    const tamperedInnerBundle = join(root, 'tampered-inner', 'icode-teams-infra-1.2.0.tar.gz')
    await mkdir(join(root, 'tampered-inner'), { recursive: true })
    await createTarArchive(
      { file: tamperedInnerBundle, cwd: tamperedInnerStage, gzip: true, portable: true },
      ['infra-manifest.json', ...INFRA_BUNDLE_REQUIRED_FILES, ...exported.manifest.images.map(image => image.file)],
    )
    const innerBundleBytes = await readFile(tamperedInnerBundle)
    await writeFile(
      join(root, 'tampered-inner', 'SHA256SUMS.txt'),
      `${sha256Hex(innerBundleBytes)}  ${basename(tamperedInnerBundle)}\n`,
    )
    await checkpoint.rejects(
      verifyInfraBundle({ bundlePath: tamperedInnerBundle }),
      /image archive integrity mismatch/,
    )

    const missingChecksumsBundle = join(root, 'no-checksums', 'icode-teams-infra-1.2.0.tar.gz')
    await mkdir(join(root, 'no-checksums'), { recursive: true })
    await writeFile(missingChecksumsBundle, originalBytes)
    await checkpoint.rejects(
      verifyInfraBundle({ bundlePath: missingChecksumsBundle }),
      /ENOENT/,
    )

    const traversalDir = join(root, 'traversal')
    await mkdir(traversalDir, { recursive: true })
    const traversalTar = gzipSync(Buffer.concat([
      tarBlock({ path: '../escape.txt' }, Buffer.from('escaped')),
      Buffer.alloc(1024),
    ]))
    const traversalPath = join(traversalDir, 'evil.tar.gz')
    await writeFile(traversalPath, traversalTar)
    await writeFile(join(traversalDir, 'SHA256SUMS.txt'), `${sha256Hex(traversalTar)}  evil.tar.gz\n`)
    await checkpoint.rejects(
      verifyInfraBundle({ bundlePath: traversalPath }),
      /escapes|invalid|warning/i,
    )

    const symlinkDir = join(root, 'symlink')
    await mkdir(symlinkDir, { recursive: true })
    const symlinkTar = gzipSync(Buffer.concat([
      tarBlock({ path: 'bad-link', type: 'SymbolicLink', linkpath: '/etc/passwd' }),
      Buffer.alloc(1024),
    ]))
    const symlinkPath = join(symlinkDir, 'symlink.tar.gz')
    await writeFile(symlinkPath, symlinkTar)
    await writeFile(join(symlinkDir, 'SHA256SUMS.txt'), `${sha256Hex(symlinkTar)}  symlink.tar.gz\n`)
    await checkpoint.rejects(
      verifyInfraBundle({ bundlePath: symlinkPath }),
      /unsupported entry type/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('bootstrap-offline-stack.sh validates --database-url for PostgreSQL, MySQL, and SQLite and enforces mutual exclusion', {
  category: 'unit',
  reason: 'Verifies offline bootstrap CLI accepts external MySQL/PostgreSQL/SQLite URLs via --database-url while rejecting conflicting flags and malformed or unsafe database URLs.',
}, async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'offline-bootstrap-db-'))
  const emptyInfraDir = join(root, 'empty-infra')
  await mkdir(emptyInfraDir, { recursive: true })
  const script = join(offlineDir, 'bootstrap-offline-stack.sh')
  const runBootstrap = (args: string[]) => {
    try {
      execFileSync('bash', [script, ...args], { stdio: 'pipe', encoding: 'utf8' })
      return { exitCode: 0, stderr: '' }
    } catch (error) {
      const failed = error as { status?: number; stderr?: string }
      return { exitCode: failed.status ?? 1, stderr: String(failed.stderr ?? '') }
    }
  }
  try {
    const password = randomUUID()
    const mysql = `mysql://icode_app:${password}@mysql.corp.example:3306`
    const conflictPg = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--pg-url', `postgresql://icode_app:${password}@postgres.corp.example:5432/icode_teams`,
      '--database-url', `${mysql}/icode_teams`,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(conflictPg.exitCode, 0)
    checkpoint.match(conflictPg.stderr, /exactly one of --bundled-pg, --pg-url, or --database-url is required/)

    const conflictBundled = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--bundled-pg',
      '--database-url', `${mysql}/icode_teams`,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(conflictBundled.exitCode, 0)
    checkpoint.match(conflictBundled.stderr, /exactly one of --bundled-pg, --pg-url, or --database-url is required/)

    const badScheme = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--database-url', `mongodb://user:${password}@mongo.corp.example:27017/icode_teams`,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(badScheme.exitCode, 0)
    checkpoint.match(badScheme.stderr, /must use postgresql:\/\/, mysql:\/\/, or sqlite:\/\/\//)

    const badMysqlPath = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--database-url', mysql,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(badMysqlPath.exitCode, 0)
    checkpoint.match(badMysqlPath.stderr, /MySQL requires an explicit host, user, database/)

    const badMysqlIpSsl = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--database-url', `mysql://icode_app:${password}@127.0.0.1:3306/icode_teams?ssl=true`,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(badMysqlIpSsl.exitCode, 0)
    checkpoint.match(badMysqlIpSsl.stderr, /MySQL TLS requires a DNS hostname/)

    const badSqlitePath = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--database-url', 'sqlite:///tmp/unsafe.db',
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(badSqlitePath.exitCode, 0)
    checkpoint.match(badSqlitePath.stderr, /SQLite requires a named \.db or \.sqlite file/)

    const conflictCaSelfSigned = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--bundled-pg',
      '--public-origin', 'https://teams.corp.example:8443',
      '--self-signed',
      '--ca-cert', join(root, 'corp-ca.crt'),
    ])
    checkpoint.notEqual(conflictCaSelfSigned.exitCode, 0)
    checkpoint.match(conflictCaSelfSigned.stderr, /--self-signed cannot be combined with --ca-cert/)

    const validMysql = runBootstrap([
      '--infra-dir', emptyInfraDir,
      '--database-url', `${mysql}/icode_teams?ssl=true`,
      '--public-origin', 'http://teams.corp.example:8080',
    ])
    checkpoint.notEqual(validMysql.exitCode, 0)
    checkpoint.match(validMysql.stderr, /missing infra-manifest\.json/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('offline release bundle exports, verifies, and idempotently imports main artifacts across two real Verdaccio publish-guard instances', {
  category: 'unit',
  reason: 'Replaces permissive HTTP mocks with two real Verdaccio servers running verdaccio-teams-publish-guard and batches-v1 catalog storage so archive export, SHA-256 verification, and idempotent offline import are validated against real registry rules.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'offline-real-verdaccio-roundtrip-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-real-verdaccio-roundtrip' })
  const upstream = await startRealOfflineVerdaccio(join(root, 'upstream'))
  const target = await startRealOfflineVerdaccio(join(root, 'target'))
  try {
    const seeded = await seedRealMainComponentAndCatalog(upstream.baseUrl, upstream.token, join(root, 'seed'), {
      componentId: 'control-host',
      version: '1.5.0',
    })
    const bundleFile = join(root, 'out', 'icode-teams-1.5.0-release.tar.gz')
    const exported = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundleFile,
      releaseVersion: '1.5.0',
    })
    checkpoint.ok(exported.packages.some(pkg => pkg.name === seeded.pkgName && pkg.version === '1.5.0'))

    const verified = await verifyOfflineReleaseBundle({ bundleFile, requireChecksums: true })
    checkpoint.equal(verified.checksumsVerified, true)

    const first = await importOfflineReleaseBundle({
      bundleFile,
      requireChecksums: true,
      targetRegistry: target.baseUrl,
      token: target.token,
      noProxy: '127.0.0.1,localhost',
    })
    checkpoint.equal(first.step1.failuresCount, 0)
    checkpoint.ok(first.step1.versionsImported.includes(`${seeded.pkgName}@1.5.0`))
    checkpoint.equal(first.step2.committed, true)

    const second = await importOfflineReleaseBundle({
      bundleFile,
      requireChecksums: true,
      targetRegistry: target.baseUrl,
      token: target.token,
      noProxy: '127.0.0.1,localhost',
    })
    checkpoint.equal(second.step1.failuresCount, 0)
    checkpoint.equal(second.step1.versionsImportedCount, 0)
    checkpoint.ok(second.step1.versionsSkipped >= 1)
    checkpoint.equal(second.step2.committed, false)

    const fetched = await fetchNpmReleaseCatalog(
      { registry: target.baseUrl, cache: join(root, 'read-cache'), noProxy: '127.0.0.1,localhost', observe: telemetry.observe },
      undefined,
      { releases: [{ componentId: 'control-host', version: '1.5.0' }] },
    )
    const importedRelease = fetched?.catalog.releases['control-host']?.['1.5.0'] as { sha256?: string } | undefined
    checkpoint.equal(importedRelease?.sha256, seeded.relMain.sha256)
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('private plugin feed enforces strict custom CA TLS trust via NODE_EXTRA_CA_CERTS and rejects tampered signatures over HTTPS', {
  category: 'unit',
  caseId: 'dlv-airgap-strict-https-ca-feed',
  quality: {
    title: '私有插件源严格自定义 CA HTTPS 信任与 Ed25519 验签看护',
    summary: '验证自签 HTTPS 内网插件源在未配置 NODE_EXTRA_CA_CERTS 时 fail-closed 拒绝，注入自定义 CA 后正常验签并拦截错误公钥签名。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'plat-control', 'eng-release'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'airgap-isolation' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' },
    ],
    actors: ['admin', 'system'],
    steps: [
      '在真实 Verdaccio 前架设自签 TLS 反向代理并发布签名扩展包',
      '验证未注入自定义 CA 时拉取插件源直接失败，不降级关闭证书校验',
      '注入 NODE_EXTRA_CA_CERTS 后核验正确公钥合并成功、错误公钥触发签名校验失败',
    ],
  },
  skip: process.platform === 'win32' && 'OpenSSL certificate generation requires POSIX test runner',
  reason: 'Ensures offline HTTPS plugin feeds fail closed without custom CA trust, succeed strictly with NODE_EXTRA_CA_CERTS, and reject tampered Ed25519 signatures without disabling certificate verification.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'offline-strict-ca-feed-'))
  const registry = await startRealOfflineVerdaccio(join(root, 'verdaccio'))
  const proxy = await startSelfSignedTlsReverseProxy(join(root, 'tls'), registry.baseUrl)
  try {
    const signed = await buildSignedExtensionFeedArtifact(join(root, 'signed'))
    await publishDirectPackageToVerdaccio(
      registry.baseUrl,
      `Bearer ${registry.token}`,
      signed.pluginsPkgName,
      signed.extVer,
      signed.extTgz,
      { teamsPlugin: signed.teamsPlugin },
    )
    const probeScript = join(root, 'probe-feed.mjs')
    const pluginFeedModule = resolve('engineering/release/src/plugin-feed.ts')
    await writeFile(probeScript, `
import { createPluginFeed } from ${JSON.stringify(pluginFeedModule)};
const [registryUrl, pubKeyFile, tokenFile, cacheDir] = process.argv.slice(2);
const feed = await createPluginFeed({
  id: 'extensions',
  repository: 'example-org/teams-plugins',
  scope: 'teams-private-extensions',
  sourceKind: 'teams',
  ownershipHandoff: ['code-attribution', 'code-attribution-server'],
  registry: registryUrl,
  publicKeyFile: pubKeyFile,
  tokenFile,
  authScheme: 'Bearer',
}, cacheDir, { purpose: 'dev', registry: registryUrl });
const merged = await feed.merge({
  schemaVersion: 2,
  revision: '4'.repeat(64),
  releases: {},
  platform: {},
  bootstrap: {},
  features: {},
  combinations: {},
});
console.log(JSON.stringify({ version: merged.releases['code-attribution-server']?.['1.2.0']?.version ?? null }));
`, { mode: 0o600 })

    const runChild = async (extraCa?: string, pubKey = signed.pubKeyFile) => {
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.NODE_EXTRA_CA_CERTS
      delete env.SSL_CERT_FILE
      delete env.NODE_TLS_REJECT_UNAUTHORIZED
      if (extraCa) env.NODE_EXTRA_CA_CERTS = extraCa
      return execFileAsync(
        process.execPath,
        ['--import', 'tsx', probeScript, proxy.baseUrl, pubKey, registry.tokenFile, join(root, `cache-${randomUUID()}`)],
        { env, timeout: 30_000 },
      )
    }

    await checkpoint.rejects(runChild(undefined), /self-signed|unable to verify|fetch failed/i)

    const trusted = await runChild(proxy.caFile)
    const parsed = JSON.parse(trusted.stdout.trim().split('\n').pop()!) as { version: string | null }
    checkpoint.equal(parsed.version, '1.2.0')

    await checkpoint.rejects(runChild(proxy.caFile, signed.promKeyFile), /invalid private plugin publication signature/)
  } finally {
    await proxy.close()
    await registry.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('airgap dual-repo readiness audit locks all P1 through P7 enterprise air-gap contracts', {
  category: 'harness',
  caseId: 'dlv-airgap-dual-repo-readiness-audit',
  quality: {
    title: '企业断网双仓就绪审计闭环（P1–P7 全契约锁死）',
    summary: '基于真实单角色与企业多角色 Verdaccio 执行 P1–P7 全部七项双仓断网交付契约审计，确保认证导出导入、跨源验签、delivery 合并、Compose CA 挂载与镜像同步全部达标。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'eng-release', 'plat-control', 'plat-service'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'offline-bootstrap' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'airgap-isolation' },
    ],
    actors: ['admin', 'system'],
    steps: [
      '运行 runAirgapDualRepoReadinessAudit 执行 P1–P7 真实双仓与断网契约校验',
      '断言检查项完整覆盖 P1 至 P7 且全部状态为 passed（failedCount=0）',
      '核验每项检查均产出可追溯的实际执行证据',
    ],
  },
  skip: process.platform === 'win32' && 'Enterprise remote.py Verdaccio config audit runs on Linux',
  reason: 'Locks all 7 real-Verdaccio dual-repo readiness contracts (P1 authenticated upstream export, P2 offline authenticated import, P3 enterprise multi-role import, P4 cross-origin signedRegistry verification, P5 delivery.ts dual-repo guard, P6 offline compose feed/CA mounts + strict HTTPS feed verification, and P7 authenticated online mirror feed sync) as permanent regressions.',
}, async () => {
  const report = await runAirgapDualRepoReadinessAudit()
  checkpoint.equal(report.total, 7)
  checkpoint.deepEqual(report.checks.map(item => item.id), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'])
  checkpoint.equal(report.passedCount, 7)
  checkpoint.equal(report.failedCount, 0)
  for (const check of report.checks) {
    checkpoint.equal(check.status, 'passed', `${check.id} regression detected: ${check.evidence}`)
    checkpoint.ok(check.evidence.length > 0, `${check.id} must report concrete evidence`)
  }
})
