// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runServer } from 'verdaccio'
import { dump } from 'js-yaml'
import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import { packPluginSdkTarball } from '../../../../packages/plugin-sdk/scripts/pack-sdk.js'
import { runPluginCli } from '../../../../packages/plugin-cli/src/index.js'
import { createPluginFeeds, readPluginFeedConfig } from '../../../release/src/plugin-feed.js'
import { pluginRelease, type PluginFeed } from '../../../release/src/private-plugins.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { sha256 } from '../../../release/src/releases.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { dynamicPluginCatalogFromReleases, resolveEnvironmentPlugins } from '../../../../operations/applications/deployment/src/environment-plugins.js'
import { pluginInstallSelection } from '../../../../operations/applications/deployment/src/runtime/plugin-selection.js'
import { parseBusinessYaml } from '../../../../operations/applications/deployment/install/business/yaml-config.js'
import { convertLegacyBusinessYaml } from '../../../../operations/applications/deployment/install/business/legacy-conversion.js'

async function startMultiFeedVerdaccio(root: string): Promise<{ registry: string; token: string; close(): Promise<void> }> {
  const server: Server = await runServer({
    self_path: join(root, 'verdaccio.yaml'),
    storage: join(root, 'storage'),
    secret: randomBytes(16).toString('hex'),
    server: { keepAliveTimeout: 300 },
    auth: { htpasswd: { file: join(root, 'htpasswd'), max_users: 4 } },
    uplinks: {},
    web: { enable: false },
    packages: {
      '@teams-private-*/*': { access: '$authenticated', publish: '$authenticated', unpublish: [] },
      '@icode-teams/*': { access: '$authenticated', publish: '$authenticated', unpublish: [] },
    },
    middlewares: { audit: { enabled: false } },
    max_body_size: '20mb',
    log: { type: 'stdout', format: 'json', level: 'error' },
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('verdaccio did not bind TCP')
  const registry = `http://127.0.0.1:${address.port}/`
  const userResp = await fetch(`${registry}-/user/org.couchdb.user:stage2-bot`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'stage2-bot', password: randomBytes(18).toString('base64url'), type: 'user', roles: [] }),
  })
  if (!userResp.ok) throw new Error(`verdaccio user creation failed: ${userResp.status}`)
  const { token } = await userResp.json() as { token: string }
  return {
    registry,
    token,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
    },
  }
}

const execFileAsync = promisify(execFile)

async function npmPublishDir(pkgDir: string, registry: string, token: string, tag = 'test'): Promise<void> {
  const npmrc = join(pkgDir, '.stage2.npmrc')
  const url = new URL(registry)
  await writeFile(npmrc, `registry=${registry}\n//${url.host}${url.pathname}:_authToken=${token}\n`, { mode: 0o600 })
  try {
    await execFileAsync('npm', ['publish', '--ignore-scripts', '--tag', tag, '--registry', registry, '--userconfig', npmrc], {
      cwd: pkgDir,
      maxBuffer: 4 * 1024 * 1024,
    })
  } finally {
    await rm(npmrc, { force: true })
  }
}

async function createSdkBackedExternalPlugin(
  pluginDir: string,
  sdkTarball: string,
  options: {
    pluginId: string
    version: string
    sourceKind: 'teams' | 'third-party'
    withDatabase?: boolean
    secretKey?: string
    startup?: 'optional' | 'required'
  },
): Promise<void> {
  await mkdir(join(pluginDir, 'src/client'), { recursive: true })
  await mkdir(join(pluginDir, 'src/service'), { recursive: true })
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
    name: options.pluginId,
    version: options.version,
    type: 'module',
    dependencies: {
      '@icode-teams/plugin-sdk': `file:${sdkTarball}`,
    },
  }, null, 2))
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: pluginDir,
    stdio: 'pipe',
  })
  const serverComponentId = `${options.pluginId}-server`
  await writeFile(join(pluginDir, 'manifest.json'), JSON.stringify({
    id: options.pluginId,
    client: {
      id: options.pluginId,
      version: options.version,
      hostApi: '5',
      startup: options.startup ?? 'optional',
      activation: 'eager',
      business: 'client.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: options.pluginId },
    },
    service: {
      componentId: serverComponentId,
      featureId: options.pluginId,
      version: options.version,
      hostApi: 'server-v5',
      entry: 'service.js',
      contract: 'contract.js',
      ...(options.withDatabase ? { database: { schema: options.pluginId.replace(/-/g, '_') } } : {}),
      pluginScope: { layer: 'business', id: options.pluginId },
    },
    build: {
      clientEntry: 'src/client/index.ts',
      serviceEntry: 'src/service/index.ts',
    },
  }, null, 2))
  await writeFile(join(pluginDir, 'src/client/index.ts'), [
    "import type { PluginContext } from '@icode-teams/plugin-sdk/host'",
    `export const version = ${JSON.stringify(options.version)}`,
    'export default function plugin(ctx: PluginContext) {',
    `  ctx.provide(${JSON.stringify(options.pluginId)}, {`,
    '    version,',
    '    health: () => true,',
    '    async call(input: unknown) {',
    `      return { ok: true, pluginId: ${JSON.stringify(options.pluginId)}, version, echo: input }`,
    '    },',
    '  })',
    '}',
  ].join('\n'))
  const serviceBody = options.withDatabase
    ? [
        "import type { PluginContext, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'",
        `export const version = ${JSON.stringify(options.version)}`,
        'export default async function service(ctx: PluginContext, config?: ServerPluginConfig) {',
        '  const db = config?.database',
        '  if (!db) throw new Error("database required")',
        '  await db.query("CREATE TABLE IF NOT EXISTS kv_items (k TEXT PRIMARY KEY, v TEXT NOT NULL)")',
        `  ctx.provide(${JSON.stringify(serverComponentId)}, {`,
        '    version,',
        '    health: () => true,',
        '    async call(input: { action?: string; key?: string; value?: string }) {',
        '      if (input?.action === "put" && input.key && input.value) {',
        '        const sql = db.dialect === "sqlite" ? "INSERT OR REPLACE INTO kv_items (k, v) VALUES (?, ?)" : "INSERT INTO kv_items (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v"',
        '        await db.query(sql, [input.key, input.value])',
        '        return { ok: true, saved: input.key }',
        '      }',
        '      if (input?.action === "get" && input.key) {',
        '        const sql = db.dialect === "sqlite" ? "SELECT k, v FROM kv_items WHERE k = ?" : "SELECT k, v FROM kv_items WHERE k = $1"',
        '        const res = await db.query<{ k: string; v: string }>(sql, [input.key])',
        '        return { ok: true, row: res.rows[0] ?? null }',
        '      }',
        '      return {',
        '        ok: true,',
        `        componentId: ${JSON.stringify(serverComponentId)},`,
        '        version,',
        '        secrets: config?.secrets ?? null,',
        '        secretKeys: config?.secrets ? Object.keys(config.secrets).sort() : [],',
        '      }',
        '    },',
        '  })',
        '}',
      ].join('\n')
    : [
        "import type { PluginContext, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'",
        `export const version = ${JSON.stringify(options.version)}`,
        'export default async function service(ctx: PluginContext, config?: ServerPluginConfig) {',
        `  ctx.provide(${JSON.stringify(serverComponentId)}, {`,
        '    version,',
        '    health: () => true,',
        '    async call(input: unknown) {',
        '      return {',
        '        ok: true,',
        `        componentId: ${JSON.stringify(serverComponentId)},`,
        '        version,',
        '        echo: input,',
        '        secrets: config?.secrets ?? null,',
        '        secretKeys: config?.secrets ? Object.keys(config.secrets).sort() : [],',
        '      }',
        '    },',
        '  })',
        '}',
      ].join('\n')
  await writeFile(join(pluginDir, 'src/service/index.ts'), serviceBody)
}

caseTest('Stage 2 Layer-1 closed loop: Verdaccio multi-feed + SDK tarball + plugin-cli + sideload + ownership handoff + secrets isolation', {
  category: 'harness',
  reason: 'Exercises the full Stage 2 multi-repo async release, two-tier trust, ownership handoff, SDK tarball, plugin-cli, formal host sideload, dynamic Control catalog merge, and three-part YAML secrets isolation end-to-end.',
}, async test => {
  const previousEnvironment = process.env.ICODE_DEPLOYMENT_ENVIRONMENT
  process.env.ICODE_DEPLOYMENT_ENVIRONMENT = 'test'
  test.after(() => {
    if (previousEnvironment === undefined) delete process.env.ICODE_DEPLOYMENT_ENVIRONMENT
    else process.env.ICODE_DEPLOYMENT_ENVIRONMENT = previousEnvironment
  })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-stage2-e2e-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'stage2 cleanup failed')
  })

  const verdaccio = await startMultiFeedVerdaccio(join(root, 'verdaccio'))
  cleanups.push(() => verdaccio.close())

  const packedSdk = await packPluginSdkTarball(join(root, 'sdk-tarball'))

  const officialKeys = generateKeyPairSync('ed25519')
  const thirdPartyKeys = generateKeyPairSync('ed25519')
  const keysDir = join(root, 'keys')
  await mkdir(keysDir, { recursive: true })
  const officialPriv = join(keysDir, 'official.key')
  const officialPub = join(keysDir, 'official.pub')
  const thirdPartyPriv = join(keysDir, 'acme.key')
  const thirdPartyPub = join(keysDir, 'acme.pub')
  const tokenFile = join(keysDir, 'npm.tok')
  await writeFile(officialPriv, officialKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  await writeFile(officialPub, officialKeys.publicKey.export({ format: 'pem', type: 'spki' }), { mode: 0o600 })
  await writeFile(thirdPartyPriv, thirdPartyKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  await writeFile(thirdPartyPub, thirdPartyKeys.publicKey.export({ format: 'pem', type: 'spki' }), { mode: 0o600 })
  await writeFile(tokenFile, verdaccio.token, { mode: 0o600 })

  const officialNotesDir = join(root, 'official-repo/plugins/official-notes')
  const officialHandoffDir = join(root, 'official-repo/plugins/user-guide')
  const acmeConnectorDir = join(root, 'acme-repo/plugins/acme-connector')
  const acmeAuditDir = join(root, 'acme-repo/plugins/acme-audit')

  await createSdkBackedExternalPlugin(officialNotesDir, packedSdk.tarballPath, {
    pluginId: 'official-notes',
    version: '1.2.0',
    sourceKind: 'teams',
  })
  await createSdkBackedExternalPlugin(officialHandoffDir, packedSdk.tarballPath, {
    pluginId: 'user-guide',
    version: '9.9.0',
    sourceKind: 'teams',
  })
  await createSdkBackedExternalPlugin(acmeConnectorDir, packedSdk.tarballPath, {
    pluginId: 'acme-connector',
    version: '2.1.0',
    sourceKind: 'third-party',
    withDatabase: true,
    secretKey: 'apiToken',
  })
  await createSdkBackedExternalPlugin(acmeAuditDir, packedSdk.tarballPath, {
    pluginId: 'acme-audit',
    version: '1.0.0',
    sourceKind: 'third-party',
    secretKey: 'auditKey',
  })

  assert.equal(await runPluginCli(['check', officialNotesDir, '--source-kind', 'teams', '--json']), 0)
  assert.equal(await runPluginCli(['check', officialHandoffDir, '--source-kind', 'teams', '--json']), 0)
  assert.equal(await runPluginCli(['check', acmeConnectorDir, '--source-kind', 'third-party', '--prefix', 'acme-', '--json']), 0)
  assert.equal(await runPluginCli(['check', acmeAuditDir, '--source-kind', 'third-party', '--prefix', 'acme-', '--json']), 0)

  const officialNotesDist = join(root, 'built/official-notes')
  const acmeConnectorDist = join(root, 'built/acme-connector')
  const acmeAuditDist = join(root, 'built/acme-audit')
  assert.equal(await runPluginCli(['build', officialNotesDir, '--out', officialNotesDist]), 0)
  assert.equal(await runPluginCli(['build', acmeConnectorDir, '--out', acmeConnectorDist]), 0)
  assert.equal(await runPluginCli(['build', acmeAuditDir, '--out', acmeAuditDist]), 0)

  const commitOfficial = '1'.repeat(40)
  const commitAcme = '2'.repeat(40)
  const officialPackOut = join(root, 'packed/official-notes')
  const handoffPackOut = join(root, 'packed/user-guide')
  const acmePackOut = join(root, 'packed/acme-connector')

  assert.equal(await runPluginCli([
    'pack', officialNotesDir, '--out', officialPackOut, '--sign',
    '--repository', 'official/extensions', '--commit', commitOfficial,
    '--scope', 'teams-private-official', '--source-kind', 'teams', '--key-file', officialPriv,
  ]), 0)
  assert.equal(await runPluginCli([
    'pack', officialHandoffDir, '--out', handoffPackOut, '--sign',
    '--repository', 'official/extensions', '--commit', commitOfficial,
    '--scope', 'teams-private-official', '--source-kind', 'teams',
    '--ownership-handoff', 'user-guide,user-guide-server', '--key-file', officialPriv,
  ]), 0)
  assert.equal(await runPluginCli([
    'pack', acmeConnectorDir, '--out', acmePackOut, '--sign',
    '--repository', 'acme/plugins', '--commit', commitAcme,
    '--scope', 'teams-private-acme', '--source-kind', 'third-party',
    '--prefix', 'acme-', '--key-file', thirdPartyPriv,
  ]), 0)

  for (const dir of [
    join(officialPackOut, 'official-notes'),
    join(officialPackOut, 'official-notes-server'),
    join(handoffPackOut, 'user-guide'),
    join(handoffPackOut, 'user-guide-server'),
    join(acmePackOut, 'acme-connector'),
    join(acmePackOut, 'acme-connector-server'),
  ]) {
    await npmPublishDir(dir, verdaccio.registry, verdaccio.token, 'test')
  }

  const officialFeed: PluginFeed = {
    id: 'official-extensions',
    repository: 'official/extensions',
    scope: 'teams-private-official',
    sourceKind: 'teams',
    ownershipHandoff: ['user-guide', 'user-guide-server'],
    registry: verdaccio.registry,
    publicKeyFile: officialPub,
    tokenFile,
  }
  const thirdPartyFeed: PluginFeed = {
    id: 'acme-internal',
    repository: 'acme/plugins',
    scope: 'teams-private-acme',
    sourceKind: 'third-party',
    prefix: 'acme-',
    registry: verdaccio.registry,
    publicKeyFile: thirdPartyPub,
    tokenFile,
  }
  const feedConfigFile = join(root, 'private-plugins.json')
  await writeFile(feedConfigFile, JSON.stringify([officialFeed, thirdPartyFeed], null, 2), { mode: 0o600 })
  const loadedFeeds = await readPluginFeedConfig(feedConfigFile, feedConfigFile)
  assert.ok(Array.isArray(loadedFeeds) && loadedFeeds.length === 2)

  const baseUserGuideBytes = Buffer.from(JSON.stringify({
    manifest: {
      id: 'user-guide',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'client.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'user-guide' },
    },
    files: { 'client.js': 'export default function() {}', 'contract.js': '' },
  }))
  const baseUserGuideRelease: ReleaseManifest = {
    componentId: 'user-guide',
    version: '1.0.0',
    type: 'feature',
    hostApi: '5',
    sourceKind: 'teams',
    businessScope: { id: 'user-guide', role: 'client', owner: 'icode-teams/base' },
    dependencies: [],
    publisher: 'icode-teams-official',
    artifact: 'artifact.json',
    sha256: sha256(baseUserGuideBytes),
    size: baseUserGuideBytes.length,
    source: { ref: 'main', commit: '0'.repeat(40) },
  }
  const baseCatalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: 'a'.repeat(64),
    releases: {
      'user-guide': { '1.0.0': baseUserGuideRelease },
    },
    features: {},
    combinations: {},
    bootstrap: {},
    platform: {},
  }

  const feeds = await createPluginFeeds(loadedFeeds, join(root, 'feed-cache'), { purpose: 'dev' })
  const merged = await feeds.merge(baseCatalog)
  assert.deepEqual(Object.keys(merged.releases['user-guide']!).sort(), ['1.0.0', '9.9.0'])
  assert.equal((merged.releases['official-notes']?.['1.2.0'] as ReleaseManifest | undefined)?.sourceKind, 'teams')
  assert.equal((merged.releases['acme-connector']?.['2.1.0'] as ReleaseManifest | undefined)?.sourceKind, 'third-party')
  assert.equal((merged.releases['acme-connector-server']?.['2.1.0'] as ReleaseManifest | undefined)?.sourceKind, 'third-party')

  const allMergedReleases = Object.values(merged.releases).flatMap(versions => Object.values(versions) as ReleaseManifest[])
  const dynamicCatalog = dynamicPluginCatalogFromReleases(allMergedReleases)
  const envResolved = resolveEnvironmentPlugins({
    defaults: ['official-notes', 'acme-connector', 'user-guide'],
    disabled: [],
    config: { 'acme-connector': { region: 'cn-north' } },
    secrets: { 'acme-connector': { apiToken: 'tok-acme-live' } },
  }, dynamicCatalog)
  assert.ok(envResolved.defaultComponents.includes('acme-connector'))
  assert.ok(envResolved.defaultComponents.includes('acme-connector-server'))
  assert.ok(envResolved.defaultComponents.includes('official-notes-server'))
  const selected = await pluginInstallSelection(['acme-connector', 'official-notes'], allMergedReleases, envResolved.policy)
  assert.ok(selected.targets.some(t => t.componentId === 'acme-connector' && t.version === '2.1.0'))
  assert.ok(selected.targets.some(t => t.componentId === 'acme-connector-server' && t.version === '2.1.0'))
  assert.ok(selected.targets.some(t => t.componentId === 'official-notes-server' && t.version === '1.2.0'))

  const control = await createTeamsServer({
    dataFile: join(root, 'control/server.json'),
    artifactArchiveDir: join(root, 'control/archive'),
    artifactArchiveOrigin: 'http://127.0.0.1:18089',
    artifactArchiveSigningKey: 's'.repeat(43),
    environmentPlugins: { defaults: ['acme-connector', 'official-notes'], disabled: [], config: {} },
    localReleaseSource: {
      catalog: async () => baseCatalog,
      artifact: async () => baseUserGuideBytes,
    },
    pluginFeed: loadedFeeds,
    initialAdmin: { username: 'admin', password: 'stage2-admin-password' },
    observationEnabled: false,
  })
  cleanups.push(() => control.close())

  const loginResp = await fetch(`${control.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'stage2-admin-password' }),
  })
  assert.equal(loginResp.status, 200)
  const { accessToken } = await loginResp.json() as { accessToken: string }
  const releasesResp = await fetch(`${control.url}/api/releases`, {
    headers: { authorization: `Bearer ${accessToken}` },
  })
  assert.equal(releasesResp.status, 200)
  const releasesList = await releasesResp.json() as Array<{ componentId: string; version: string; sourceKind?: string }>
  assert.ok(releasesList.some(item => item.componentId === 'user-guide' && item.version === '9.9.0'))
  assert.ok(releasesList.some(item => item.componentId === 'official-notes-server' && item.version === '1.2.0'))
  assert.ok(releasesList.some(item => item.componentId === 'acme-connector-server' && item.version === '2.1.0'))

  const acmeArtifactBytes = Buffer.from(await readFile(join(acmePackOut, 'acme-connector/artifact.json')))
  const spoofedTeamsBytes = Buffer.from(acmeArtifactBytes.toString('utf8').replace('"sourceKind":"third-party"', '"sourceKind":"teams"'))
  assert.throws(() => pluginRelease(thirdPartyFeed, commitAcme, spoofedTeamsBytes), /unauthorized/)
  const requiredStartupBytes = Buffer.from(acmeArtifactBytes.toString('utf8').replace('"startup":"optional"', '"startup":"required"'))
  assert.throws(() => pluginRelease(thirdPartyFeed, commitAcme, requiredStartupBytes), /unauthorized/)
  assert.throws(() => pluginRelease({ ...thirdPartyFeed, prefix: undefined }, commitAcme, acmeArtifactBytes), /invalid private plugin publisher/)
  const unhandedFeeds = await createPluginFeeds({ ...officialFeed, ownershipHandoff: undefined }, join(root, 'unhanded-cache'), { purpose: 'dev' })
  await assert.rejects(unhandedFeeds.merge(baseCatalog), /conflicting private plugin ownership|unauthorized/)

  const coreCred = 'stage2-core-cred'
  const core = await startCore({
    port: 0,
    credential: coreCred,
    dataDir: join(root, 'core-data'),
    sideloadDirs: [acmeConnectorDist],
  })
  cleanups.push(() => core.close())
  const coreCall = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-connector/call`, {
    method: 'POST',
    headers: { authorization: `Bearer ${coreCred}`, 'content-type': 'application/json' },
    body: JSON.stringify({ probe: 'sideload-client' }),
  })
  assert.equal(coreCall.status, 200)
  const coreBody = await coreCall.json() as { result: { ok: boolean; pluginId: string; version: string } }
  assert.equal(coreBody.result.ok, true)
  assert.equal(coreBody.result.pluginId, 'acme-connector')
  assert.equal(coreBody.result.version, '2.1.0')

  const businessHost = await createBusinessHost({
    dataDir: join(root, 'business-host-data'),
    token: 'stage2-mgmt-token',
    callToken: 'stage2-call-token',
    observationEnabled: false,
    pg: { url: `sqlite://${join(root, 'stage2-business.sqlite')}` },
    sideloadDirs: [acmeConnectorDist, acmeAuditDist],
    pluginSecrets: {
      'acme-connector': { apiToken: 'secret-acme-connector-only' },
      'acme-audit': { auditKey: 'secret-acme-audit-only' },
    },
  })
  cleanups.push(() => businessHost.close())

  const putResp = await fetch(`${businessHost.url}/components/acme-connector-server/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer stage2-call-token', 'content-type': 'application/json' },
    body: JSON.stringify({ input: { action: 'put', key: 'migration-check', value: 'idempotent-ok' } }),
  })
  const putText = await putResp.text()
  assert.equal(putResp.status, 200, putText)
  const getResp = await fetch(`${businessHost.url}/components/acme-connector-server/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer stage2-call-token', 'content-type': 'application/json' },
    body: JSON.stringify({ input: { action: 'get', key: 'migration-check' } }),
  })
  assert.equal(getResp.status, 200)
  const getBody = await getResp.json() as { ok: boolean; row: { k: string; v: string } }
  assert.deepEqual(getBody.row, { k: 'migration-check', v: 'idempotent-ok' })

  const connectorSecretsResp = await fetch(`${businessHost.url}/components/acme-connector-server/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer stage2-call-token', 'content-type': 'application/json' },
    body: JSON.stringify({ input: { action: 'inspect' } }),
  })
  const connectorSecrets = await connectorSecretsResp.json() as { secrets: Record<string, string>; secretKeys: string[] }
  assert.deepEqual(connectorSecrets.secrets, { apiToken: 'secret-acme-connector-only' })
  assert.deepEqual(connectorSecrets.secretKeys, ['apiToken'])

  const auditSecretsResp = await fetch(`${businessHost.url}/components/acme-audit-server/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer stage2-call-token', 'content-type': 'application/json' },
    body: JSON.stringify({ input: { action: 'inspect' } }),
  })
  const auditSecrets = await auditSecretsResp.json() as { secrets: Record<string, string>; secretKeys: string[] }
  assert.deepEqual(auditSecrets.secrets, { auditKey: 'secret-acme-audit-only' })
  assert.deepEqual(auditSecrets.secretKeys, ['auditKey'])

  const envVars: NodeJS.ProcessEnv = {
    NPM_TOKEN: 'npm-tok-123',
    DB_URL: `postgresql://icode_app:${randomBytes(24).toString('hex')}@127.0.0.1:5432/icode_teams`,
    ADMIN_PASS: 'super-secret-admin-pass',
    ACME_API_TOKEN: 'secret-acme-connector-only',
  }
  const threePartYaml = dump({
    instance: 'stage2-e2e',
    environment: 'test',
    server: { ssh: 'teams-stage2-host' },
    bootstrap: { version: '1.0.0-test.1' },
    deployment: { strategy: 'latest', scope: 'server' },
    artifacts: {
      registry: verdaccio.registry,
      token: '${NPM_TOKEN}',
      feeds: [officialFeed, thirdPartyFeed],
    },
    database: { connection: '${DB_URL}', name: 'icode_teams' },
    access: { url: 'https://stage2.example.com', certificate: '/etc/ssl/s2.crt', privateKey: '/etc/ssl/s2.key' },
    account: { admin: { username: 'admin', password: '${ADMIN_PASS}' } },
    plugins: {
      defaults: ['official-notes', 'acme-connector'],
      disabled: [],
      config: { 'acme-connector': { region: 'cn-north' } },
      secrets: { 'acme-connector': { apiToken: '${ACME_API_TOKEN}' } },
    },
  })
  const parsedYaml = parseBusinessYaml(threePartYaml, envVars)
  assert.equal(parsedYaml.artifacts.feeds?.length, 2)
  assert.equal(parsedYaml.plugins.secrets?.['acme-connector']?.apiToken, 'secret-acme-connector-only')

  const legacyYaml = dump({
    instance: 'legacy-e2e',
    environment: 'test',
    server: { ssh: 'teams-legacy-host' },
    bootstrap: { version: '1.0.0-test.1' },
    deployment: { strategy: 'latest', scope: 'server' },
    artifacts: { registry: verdaccio.registry, token: '${NPM_TOKEN}' },
    chrysArchive: { signingKey: 'a'.repeat(43), serviceToken: 'legacy-chrys-service-token' },
    database: { connection: '${DB_URL}', name: 'icode_teams' },
    access: { url: 'https://legacy.example.com', certificate: '/etc/ssl/l.crt', privateKey: '/etc/ssl/l.key' },
    account: { admin: { username: 'admin', password: '${ADMIN_PASS}' } },
    domains: { requirementIntake: { enabled: true } },
  })
  const convertedYaml = convertLegacyBusinessYaml(legacyYaml, envVars, {
    legacyEnv: { ICODE_GITHUB_TOKEN_KEY: 'gh-legacy-key', ICODE_FEISHU_APP_ID: 'cli_legacy_app' },
    legacyPluginFeed: officialFeed,
  })
  const parsedConverted = parseBusinessYaml(convertedYaml, envVars)
  assert.equal(parsedConverted.artifacts.feeds?.length, 1)
  assert.equal(parsedConverted.plugins.secrets?.['scm-platform']?.githubTokenKey, 'gh-legacy-key')
  assert.equal(parsedConverted.plugins.secrets?.['requirement-intake']?.feishuAppId, 'cli_legacy_app')
  assert.equal(parsedConverted.plugins.secrets?.['agent-adapter-icode']?.chrysArchiveToken, 'legacy-chrys-service-token')
})
