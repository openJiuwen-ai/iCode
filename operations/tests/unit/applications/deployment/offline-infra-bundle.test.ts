// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { load as parseYaml } from 'js-yaml'
import { Header } from 'tar'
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
  buildSignedExtensionFeedArtifact,
  publishDirectPackageToVerdaccio,
  seedRealMainComponentAndCatalog,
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
  const header = new Header({
    path: headerOptions.path,
    size: payload.length,
    mode: headerOptions.mode ?? 0o644,
    type: headerOptions.type ?? 'File',
    ...(headerOptions.linkpath ? { linkpath: headerOptions.linkpath } : {}),
  })
  header.encode()
  const padding = payload.length % 512 === 0 ? 0 : 512 - (payload.length % 512)
  return Buffer.concat([header.block!, payload, Buffer.alloc(padding)])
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

  checkpoint.match(dockerfileRaw, /^FROM node:22\.23\.5-bookworm-slim@sha256:/m)
  checkpoint.match(dockerfileRaw, /^USER node$/m)
  checkpoint.match(dockerfileRaw, /^EXPOSE 4873$/m)
  checkpoint.match(dockerfileRaw, /\/var\/lib\/icode-teams\/registry/)
  checkpoint.match(dockerfileRaw, /\/etc\/icode-teams\/registry/)
  checkpoint.match(dockerfileRaw, /write-notices\.mjs \. \/usr\/local/)
  const registryPrepare = await readFile('engineering/release/registry/prepare.sh', 'utf8')
  checkpoint.match(registryPrepare, /write-notices\.mjs/)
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
    const tar = join(root, 'node_modules/tar')
    const spdx = join(runtime, 'lib/node_modules/npm/node_modules/spdx-exceptions')
    await mkdir(tar, { recursive: true })
    await mkdir(spdx, { recursive: true })
    await mkdir(join(runtime, 'include/node'), { recursive: true })
    await writeFile(join(runtime, 'include/node/node_version.h'), '#define NODE_MAJOR_VERSION 22\n#define NODE_MINOR_VERSION 23\n#define NODE_PATCH_VERSION 5\n')
    await writeFile(join(runtime, 'LICENSE'), 'Node.js license fixture')
    await writeFile(join(spdx, 'package.json'), JSON.stringify({ name: 'spdx-exceptions', version: '2.5.0', license: 'CC-BY-3.0' }))
    const pkg = { name: 'tar', version: '8.1.8', license: 'BlueOak-1.0.0' }
    await writeFile(join(tar, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/tar': pkg } }))
    const license = await readFile('node_modules/tar/LICENSE.md', 'utf8')
    await writeFile(join(tar, 'LICENSE.md'), license)
    const build = () => execFileSync(process.execPath, ['engineering/release/registry/write-notices.mjs', root, runtime], { stdio: 'pipe' })
    build()
    checkpoint.equal(await readFile(join(root, 'LICENSE'), 'utf8'), await readFile('LICENSE', 'utf8'))
    const notice = await readFile(join(root, 'NOTICE'), 'utf8')
    checkpoint.ok(notice.includes(license))
    checkpoint.match(notice, /tar@8\.1\.8 +BlueOak-1\.0\.0/)
    checkpoint.match(notice, /spdx-exceptions@2\.5\.0 +CC-BY-3\.0/)
    checkpoint.match(notice, /Copyright © 2010-2015 Linux Foundation/)
    checkpoint.match(notice, /Node\.js license fixture/)
    await rm(join(tar, 'LICENSE.md'))
    checkpoint.throws(build, /Missing BlueOak-1\.0\.0 text for tar/)
  } finally {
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
  reason: 'Verifies offline infra bundle export/verify roundtrips with injectable Docker runner, optional PostgreSQL inclusion, 1-byte tamper detection, and tar path-traversal/symlink rejection.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-infra-bundle-test-'))
  try {
    const dockerCalls: string[][] = []
    const mockDocker: DockerCommandRunner = async args => {
      dockerCalls.push([...args])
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
    checkpoint.equal(dockerCalls.length, 4)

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
